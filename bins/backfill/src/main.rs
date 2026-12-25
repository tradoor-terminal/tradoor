//! `tradoor-backfill binance-perp:BTCUSDT --from 2021-09-01 --track`
//!
//! Downloads every closed minute since `--from`, rolls it up into hours and
//! days, and writes the partitions and manifest. Safe to re-run: anything already
//! on disk is skipped.
//!
//! `tradoor-backfill bitget-perp --mend` asks again for the minutes missing from
//! inside the files; with `--count` it only says how many there are.

mod hydromancer;

use std::path::PathBuf;
use std::time::Instant;

use anyhow::Context;
use clap::Parser;
use tradoor_core::Interval;
use tradoor_ingest::{Config, Ingest};
use tradoor_store::{now_ms, DataDir, Db};
use tradoor_venues::{binance, MarketRef, Venue};

#[derive(Parser)]
#[command(about = "Download and store candle history")]
struct Args {
    /// Markets as venue:SYMBOL, e.g. binance-perp:BTCUSDT. With --mend, a venue
    /// alone (bitget-perp) is every market of it whose minutes are stored.
    #[arg(required = true)]
    markets: Vec<String>,
    /// First UTC day to keep, YYYY-MM-DD.
    #[arg(long, required_unless_present_any = ["lean", "mend"])]
    from: Option<String>,
    #[arg(long, env = "TRADOOR_DATA_DIR", default_value = "./data")]
    data_dir: PathBuf,
    /// Index partitions and log runs in Postgres. Without it only files are written.
    #[arg(long, env = "DATABASE_URL")]
    database_url: Option<String>,
    /// Also hand the markets to the recorder, which keeps them current.
    #[arg(long)]
    track: bool,
    /// Use REST only, skipping data.binance.vision.
    #[arg(long)]
    no_archives: bool,
    #[arg(long, env = "BINANCE_SPOT_REST", default_value = binance::SPOT_REST)]
    binance_spot_rest: String,
    /// tradoor's market list, where exchanges' own names for markets are read
    /// (Deribit's BTC-PERPETUAL): the server's /api/catalog.
    #[arg(long, env = "TRADOOR_CATALOG_URL")]
    catalog: Option<String>,
    /// An exchange's own name for a market it names otherwise than usual, as
    /// venue:SYMBOL=NAME (okx-perp:XAUTUSDT=XAUT-USDT-SWAP). Repeatable.
    #[arg(long)]
    native: Vec<String>,
    /// Write the markets' stored files again in today's smaller form, and
    /// nothing else: no exchange is asked.
    #[arg(long)]
    lean: bool,
    /// Ask again for the minutes missing from inside the markets' stored files,
    /// since --from if it is given, and nothing else. The newest file goes first
    /// and each is written before the next is begun: stop it at any time, and
    /// run it again to go on.
    #[arg(long, conflicts_with_all = ["lean", "track", "hydromancer"])]
    mend: bool,
    /// With --mend: only say what is missing and how long it would take. No
    /// exchange is asked and nothing written.
    #[arg(long, requires = "mend")]
    count: bool,
    /// Hyperliquid perpetuals: first keep the minutes Hydromancer's free copy
    /// has (from 2025-11-18), which Hyperliquid no longer serves, then sync.
    #[arg(long)]
    hydromancer: bool,
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    tracing_subscriber::fmt().with_target(false).init();
    // This process's share of every exchange's allowance: see tradoor_limits.
    tradoor_limits::init(tradoor_limits::Role::Backfill);
    let args = Args::parse();
    let from = match &args.from {
        Some(from) => tradoor_core::time::parse_iso(from).context("--from must be YYYY-MM-DD")?,
        None => 0,
    };
    let data = DataDir::new(&args.data_dir);
    let mut markets = Vec::new();
    for m in &args.markets {
        match (MarketRef::parse(m), Venue::parse(m)) {
            (Some(market), _) => markets.push(market),
            (None, Some(venue)) if args.mend => {
                for stored in data.markets()?.into_iter().filter(|s| s.venue == venue) {
                    if !data.periods(&stored, Interval::M1)?.is_empty() {
                        markets.push(stored);
                    }
                }
            }
            _ => anyhow::bail!("not a market: {m} (expected venue:SYMBOL, e.g. binance-perp:BTCUSDT)"),
        }
    }

    let mut db = match &args.database_url {
        Some(url) if !args.count => {
            let mut db = Db::connect(url).await.context("connecting to Postgres")?;
            db.migrate().await?;
            Some(db)
        }
        _ => None,
    };
    let native = args.native.iter().map(|n| n.split_once('=').map(|(m, name)| (m.to_string(), name.to_string())).with_context(|| format!("--native {n}: expected venue:SYMBOL=NAME"))).collect::<anyhow::Result<_>>()?;
    let config = Config { binance_spot_rest: args.binance_spot_rest.clone(), use_archives: !args.no_archives, native, catalog: args.catalog.clone(), ..Config::default() };
    let ingest = Ingest::new(data, config)?;

    if args.count {
        return count(&ingest, &markets, from);
    }
    if args.mend {
        return mend(&ingest, &markets, from, db).await;
    }

    if args.lean {
        for market in &markets {
            let (before, after) = ingest.rewrite_lean(market, db.as_mut()).await.with_context(|| format!("rewriting {market}"))?;
            tracing::info!(%market, before, after, "rewritten lean");
        }
        return Ok(());
    }

    if args.hydromancer {
        let first = tradoor_core::time::parse_iso(hydromancer::FIRST).expect("a date");
        let days = hydromancer::import(ingest.data(), &markets, from.max(first), now_ms() - 86_400_000).await?;
        tracing::info!(days, "Hydromancer's minutes kept");
    }

    // A market goes to the recorder once its years are written, not before: the
    // recorder would otherwise read the same years alongside. One that fails is
    // reported and the rest go on; it goes to the recorder too if anything of it
    // is stored, which asks again for what was refused (`Ingest::hands_over`).
    let mut failed = Vec::new();
    for market in &markets {
        let run = match db.as_ref() {
            Some(db) => Some(db.start_run("backfill", Some(market)).await?),
            None => None,
        };
        let started = Instant::now();
        let result = ingest.sync_market(market, from, now_ms(), db.as_mut()).await;
        if let (Some(db), Some(id)) = (db.as_ref(), run) {
            let stats = result.as_ref().map(|s| serde_json::to_value(s).unwrap_or_default()).unwrap_or_default();
            db.finish_run(id, result.is_ok(), stats, result.as_ref().err().map(ToString::to_string)).await?;
        }
        if let (true, Some(db)) = (args.track && ingest.hands_over(market, &result), db.as_ref()) {
            db.track(market, from).await?;
        }
        match result {
            Ok(stats) => {
                tracing::info!(%market, elapsed = ?started.elapsed(), ?stats, "backfill finished");
            }
            Err(e) => {
                tracing::error!(%market, error = %e, "backfill failed, moving on");
                failed.push(market.to_string());
            }
        }
    }
    if !failed.is_empty() {
        anyhow::bail!("{} of {} markets failed: {}", failed.len(), markets.len(), failed.join(" "));
    }
    Ok(())
}

/// `--mend --count`: what is missing from each market's stored minutes, and about how long asking for it takes.
fn count(ingest: &Ingest, markets: &[MarketRef], from: i64) -> anyhow::Result<()> {
    println!("{:<28} {:>12} {:>9} {:>8} {:>9} {:>9}", "market", "minutes held", "missing", "holes", "requests", "hours");
    let (mut requests, mut hours) = (0, 0.0);
    for market in markets {
        let m = ingest.count_missing(market, from).with_context(|| format!("reading {market}"))?;
        let takes = ingest.requests_per_minute(market).map_or(0.0, |a_minute| m.requests as f64 / a_minute / 60.0);
        println!("{:<28} {:>12} {:>9} {:>8} {:>9} {:>9.1}", market.to_string(), m.held, m.missing, m.holes, m.requests, takes);
        requests += m.requests;
        hours += takes;
    }
    println!("{} markets, {requests} requests, about {hours:.1} hours one after another", markets.len());
    Ok(())
}

/// `--mend`: each market in turn, one that fails left for another run.
async fn mend(ingest: &Ingest, markets: &[MarketRef], from: i64, mut db: Option<Db>) -> anyhow::Result<()> {
    let mut failed = Vec::new();
    for market in markets {
        let run = match db.as_ref() {
            Some(db) => Some(db.start_run("mend", Some(market)).await?),
            None => None,
        };
        let started = Instant::now();
        let result = ingest.mend_market(market, from, db.as_mut()).await;
        if let (Some(db), Some(id)) = (db.as_ref(), run) {
            let stats = result.as_ref().map(|m| serde_json::to_value(m).unwrap_or_default()).unwrap_or_default();
            db.finish_run(id, result.is_ok(), stats, result.as_ref().err().map(ToString::to_string)).await?;
        }
        match result {
            Ok(done) => tracing::info!(%market, elapsed = ?started.elapsed(), ?done, "mended"),
            Err(e) => {
                tracing::error!(%market, error = %e, "not all mended, moving on");
                failed.push(market.to_string());
            }
        }
    }
    if !failed.is_empty() {
        anyhow::bail!("{} of {} markets not all mended, run it again for: {}", failed.len(), markets.len(), failed.join(" "));
    }
    Ok(())
}
