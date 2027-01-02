// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! tradoor-server — the small API next to the static files.
//!
//! It serves the market catalogue, drawings and workspaces, and (in development)
//! the candle partitions and the built web app. Market data does not normally
//! pass through it: the browser streams from the exchanges directly and reads
//! history as static files, which nginx and the CDN serve in production. The one
//! exception is the relay (`relay.rs`), which a browser falls back to only when
//! its network blocks the exchanges' names.

mod account;
mod alert_shape;
mod alert_watch;
mod alerts;
mod announce;
mod promos;
mod api;
mod catalog;
mod closes;
mod depth;
mod discord;
mod dns;
mod drives;
mod drawings;
mod econ;
mod favourites;
mod flow;
mod footprint;
mod heatmap;
mod heatmap_history;
mod footprint_gaps;
mod footprint_gate;
mod footprint_history;
mod footprint_lighter;
mod footprint_lighter_files;
mod sealed;
mod seconds;
mod screener;
mod settled;
mod sizes;
mod tape;
mod ihsg;
mod import;
mod hl_liquidations;
mod inflate;
mod indices;
mod journal;
mod limits;
mod liq_map;
mod local;
mod messenger;
mod notify;
mod liquidations;
mod long_short;
mod open_interest;
mod pictures;
mod archive;
mod funding;
mod gate_channel;
mod history_import;
mod presence;
mod push;
mod scripts;
mod username;
mod relay;
mod rule_watch;
mod research;
mod session;
mod showcase;
mod spaghetti;
mod signals;
mod snapshots;
mod span;
mod telegram;
mod trade_counts;
mod trade_relay;
mod bitget_oauth;
mod bybit_oauth;
mod trades;
mod training;
mod workspaces;

use std::net::SocketAddr;
use std::path::PathBuf;
use std::sync::Arc;

use anyhow::Context;
use clap::{Parser, Subcommand};
use tradoor_store::{DataDir, Db};
use tradoor_venues::binance;

#[derive(Parser)]
#[command(about = "tradoor API server")]
struct Cli {
    #[command(subcommand)]
    command: Option<Command>,
    #[arg(long, env = "DATABASE_URL", global = true, hide_env_values = true)]
    database_url: Option<String>,
    #[arg(long, env = "TRADOOR_DATA_DIR", default_value = "./data", global = true)]
    data_dir: PathBuf,
    #[arg(long, env = "TRADOOR_BIND", default_value = "127.0.0.1:8080")]
    bind: SocketAddr,
    /// Serve the built web app from here as well (development and single-box setups).
    #[arg(long, env = "TRADOOR_WEB_DIR")]
    web_dir: Option<PathBuf>,
    #[arg(long, env = "BINANCE_SPOT_REST", default_value = binance::SPOT_REST)]
    binance_spot_rest: String,
    /// Tickers whose liquidations are kept for 24 hours, gathered from every
    /// perpetual exchange. An empty list turns the collection off.
    #[arg(long, env = "TRADOOR_LIQUIDATIONS", default_value = "BTCUSDT,ETHUSDT,SOLUSDT,HYPEUSDT,XAUUSDT", value_delimiter = ',')]
    liquidations: Vec<String>,
    /// Coins whose open interest is recorded from the start; a chart asking for
    /// another adds it. An empty list turns the recording off.
    #[arg(long, env = "TRADOOR_OPEN_INTEREST", default_value = "BTC,ETH,SOL,XAU", value_delimiter = ',')]
    open_interest: Vec<String>,
    /// A Telegram bot's token (from @BotFather), for alerts sent to a chat.
    /// Without it the Telegram section of Settings says it is not set up.
    #[arg(long, env = "TRADOOR_TELEGRAM_TOKEN", default_value = "", hide_env_values = true)]
    telegram_token: String,
    /// A Discord bot (discord.com/developers): its token, the application's
    /// client id and secret, and the server readers are added to so the bot may
    /// write to them. Without all four the Discord section says it is not set up.
    #[arg(long, env = "TRADOOR_DISCORD_TOKEN", default_value = "", hide_env_values = true)]
    discord_token: String,
    #[arg(long, env = "TRADOOR_DISCORD_CLIENT_ID", default_value = "")]
    discord_client_id: String,
    #[arg(long, env = "TRADOOR_DISCORD_CLIENT_SECRET", default_value = "", hide_env_values = true)]
    discord_client_secret: String,
    #[arg(long, env = "TRADOOR_DISCORD_GUILD_ID", default_value = "")]
    discord_guild_id: String,
    /// The role a reader is given on that server, by id. The bot needs Manage
    /// Roles and its own role above this one. Unset, no role is given.
    #[arg(long, env = "TRADOOR_DISCORD_ROLE_ID", default_value = "")]
    discord_role_id: String,
    /// The site's address (https://your-domain), for the link in a Telegram
    /// message that opens its chart. Without it the messages carry none.
    #[arg(long, env = "TRADOOR_SITE_URL", default_value = "")]
    site_url: String,
    /// Footprint history to read from the files Binance, Bitget, Gate and Lighter
    /// publish of every trade, as market@first-day — binance-perp:BTCUSDT@2026-01-01.
    /// Empty reads none: the history is then what the server recorded itself.
    #[arg(long, env = "TRADOOR_FOOTPRINT_HISTORY", default_value = "", value_delimiter = ',')]
    footprint_history: Vec<String>,

    /// Days of trades told apart by size to read from Binance's archive of every
    /// trade, for those this server did not record whole: at most a month, some two
    /// gigabytes of downloads the first time. The footprint's minutes of those days
    /// are put right from the same files, and on Bybit and Bitget from theirs: some
    /// five gigabytes more the first time, 180 MB a day after. 0 for none.
    #[arg(long, env = "TRADOOR_TRADE_SIZE_DAYS", default_value_t = 0)]
    trade_size_days: i64,
    /// A key of 32 characters or more opens the owner's status page
    /// (/online.html): readers on screen, Telegram accounts, the server's state.
    /// Without one the page has nothing to read.
    #[arg(long, env = "TRADOOR_ADMIN_KEY", default_value = "", hide_env_values = true)]
    admin_key: String,
    /// Local mode: a server of one's own, with no Telegram or Discord bot to
    /// sign in through. It keeps one account, its owner's, and answers nobody
    /// else: browsers on this machine sign in to it at once (see local.rs).
    #[arg(long, env = "TRADOOR_LOCAL_MODE", action = clap::ArgAction::Set, default_value_t = false, value_parser = clap::builder::BoolishValueParser::new(), num_args = 0..=1, default_missing_value = "true")]
    local_mode: bool,
    /// In local mode, the password other devices sign in with: 12 characters
    /// or more. Without it only the machine the server runs on gets in.
    #[arg(long, env = "TRADOOR_LOCAL_PASSWORD", default_value = "", hide_env_values = true)]
    local_password: String,
}

#[derive(Subcommand)]
enum Command {
    /// Run the HTTP server (the default).
    Serve,
    /// Import drawings exported from rsalianto (JSON lines; see scripts/export-rsalianto-drawings.sh).
    ImportDrawings {
        file: PathBuf,
        /// The browser id they go to (Settings → Browser id); without it they are nobody's until adopted.
        #[arg(long, default_value = "")]
        owner: String,
    },
    /// Give the drawings and workspace that have no owner — everything from
    /// before browsers had ids — to one browser id (Settings → Browser id).
    Adopt { owner: String },
    /// Replay the screener's four-hour rules over a long history of the coins
    /// it screens and write each pattern, with what was known at its entry and
    /// the bars after, as JSON lines (see research.rs). Needs no database.
    SignalResearch {
        out: PathBuf,
        #[arg(long, default_value_t = signals::COINS)]
        coins: usize,
        /// Four-hour bars read per coin: 3000 is some five hundred days.
        #[arg(long, default_value_t = 3000)]
        bars: usize,
    },
    /// History from before the recording, once (see history_import.rs). Needs no database.
    #[command(subcommand)]
    ImportHistory(ImportStep),
}

#[derive(Subcommand)]
enum ImportStep {
    /// Fetch the coins' history into a folder; the API key in TRADOOR_HISTORY_KEY.
    Fetch {
        #[arg(long, value_delimiter = ',', default_value = "BTC,ETH,SOL,XAU")]
        coins: Vec<String>,
        #[arg(long)]
        out: PathBuf,
    },
    /// Add a fetched folder under the history this server keeps in --data-dir.
    Merge { from: PathBuf },
}

/// Connections for the requests readers make, and how long one of their queries may run.
const REQUEST_CONNECTIONS: usize = 24;
const REQUEST_STATEMENT_MS: u64 = 20_000;
/// Connections for the recorders and watchers working in the background.
const WORK_CONNECTIONS: usize = 12;

/// A pool of `size` connections to Postgres. Whoever asks for one waits ten
/// seconds at most and then fails, as a statement does past `statement_ms`: the
/// defaults were two connections a core and no limit on either, and with three
/// hundred readers at once every request waited behind the one before it until
/// none was answered at all.
fn pool(url: &str, size: usize, statement_ms: Option<u64>) -> anyhow::Result<deadpool_postgres::Pool> {
    let secs = |s| Some(std::time::Duration::from_secs(s));
    deadpool_postgres::Config {
        url: Some(url.to_string()),
        // A transaction left open cannot hold its connection either.
        options: statement_ms.map(|ms| format!("-c statement_timeout={ms} -c idle_in_transaction_session_timeout={}", 3 * ms)),
        pool: Some(deadpool_postgres::PoolConfig { max_size: size, timeouts: deadpool_postgres::Timeouts { wait: secs(10), create: secs(10), recycle: secs(5) }, ..Default::default() }),
        ..Default::default()
    }
    .create_pool(Some(deadpool_postgres::Runtime::Tokio1), tokio_postgres::NoTls)
    .context("creating the connection pool")
}

#[tokio::main]
async fn main() -> anyhow::Result<()> {
    // Huge pages off for this process: with the host's THP "always", every malloc
    // arena ends up wholly resident in 2 MB pages (~950 MB held for far less in use).
    #[cfg(target_os = "linux")]
    unsafe {
        libc::prctl(libc::PR_SET_THP_DISABLE, 1, 0, 0, 0);
    }
    tracing_subscriber::fmt().with_target(false).init();
    // This process's share of every exchange's allowance: see tradoor_limits.
    tradoor_limits::init(tradoor_limits::Role::Server);
    let cli = Cli::parse();
    match &cli.command {
        Some(Command::ImportHistory(ImportStep::Fetch { coins, out })) => return history_import::fetch(coins, out).await,
        Some(Command::ImportHistory(ImportStep::Merge { from })) => return history_import::merge(from, &cli.data_dir),
        _ => {}
    }
    if let Some(Command::SignalResearch { out, coins, bars }) = &cli.command {
        return research::run(cli.binance_spot_rest.clone(), out, *coins, *bars).await;
    }
    let database_url = cli.database_url.clone().context("DATABASE_URL is required")?;

    // Migrations run on a dedicated connection before the pool opens, so every
    // pooled connection starts on the current schema.
    let mut db = Db::connect(&database_url).await.context("connecting to Postgres")?;
    db.migrate().await?;

    let pool = pool(&database_url, REQUEST_CONNECTIONS, Some(REQUEST_STATEMENT_MS))?;

    match cli.command.unwrap_or(Command::Serve) {
        Command::ImportDrawings { file, owner } => {
            if !owner.is_empty() && !api::valid_owner(&owner) {
                anyhow::bail!("--owner must be a browser id: 16 to 64 letters, digits and dashes");
            }
            import::run(&pool, &file, &owner).await
        }
        Command::SignalResearch { .. } | Command::ImportHistory(_) => unreachable!("run before the database"),
        Command::Adopt { owner } => {
            if !api::valid_owner(&owner) {
                anyhow::bail!("a browser id is 16 to 64 letters, digits and dashes — copy it from Settings");
            }
            let client = pool.get().await?;
            let drawings = client.execute("UPDATE drawing SET owner = $1 WHERE owner = ''", &[&owner]).await?;
            // The browser's own workspace, if it saved one, stays; the old shared one is dropped then.
            let workspaces = client.execute("UPDATE workspace w SET owner = $1 WHERE owner = '' AND NOT EXISTS (SELECT 1 FROM workspace o WHERE o.owner = $1 AND o.id = w.id)", &[&owner]).await?;
            tracing::info!(drawings, workspaces, owner = api::short_owner(&owner), "adopted");
            Ok(())
        }
        Command::Serve => {
            let tickers: Vec<String> = cli.liquidations.iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
            if let Some(bad) = tickers.iter().find(|t| !liquidations::is_ticker(t)) {
                anyhow::bail!("TRADOOR_LIQUIDATIONS: {bad:?} is not a ticker — write them like BTCUSDT,ETHUSDT");
            }
            let doh = dns::Doh::new()?;
            let coins: Vec<String> = cli.open_interest.iter().map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).collect();
            if let Some(bad) = coins.iter().find(|c| open_interest::Coin::parse(c).is_none()) {
                anyhow::bail!("TRADOOR_OPEN_INTEREST: {bad:?} is not a coin — write them like BTC,ETH,1000PEPE");
            }
            // Background work has connections of its own, so a burst of readers and a
            // recorder's writes never wait on each other; its queries may run long.
            let work = self::pool(&database_url, WORK_CONNECTIONS, None)?;
            let archive = Arc::new(archive::Archive::new(&cli.data_dir));
            let open_interest = if coins.is_empty() { None } else { Some(open_interest::Recorder::start(work.clone(), coins, archive.clone(), &doh).await?) };
            let funding = match &open_interest {
                Some(oi) => Some(funding::Recorder::start(work.clone(), oi.clone(), &doh)?),
                None => None,
            };
            archive::start(work.clone(), archive.clone());
            let long_short = match &open_interest {
                Some(oi) => Some(long_short::Recorder::start(work.clone(), oi.clone(), archive.clone(), &doh)?),
                None => None,
            };
            let token = cli.telegram_token.trim().to_string();
            let sessions = session::Sessions::load(pool.clone()).await?;
            let announcements = announce::Board::load(pool.clone()).await?;
            let promos = promos::Promos::load(pool.clone()).await?;
            let messenger = messenger::Messenger::load(pool.clone()).await?;
            let local = if cli.local_mode {
                let local = local::Local::start(&pool, &sessions, cli.local_password.trim()).await.context("starting local mode")?;
                if local.has_password() {
                    tracing::info!("local mode: browsers here and elsewhere sign in with the password");
                } else if cli.bind.ip().is_loopback() {
                    tracing::info!(addr = %cli.bind, "local mode: browsers on this machine sign in at once");
                } else {
                    tracing::warn!(addr = %cli.bind, "local mode with no TRADOOR_LOCAL_PASSWORD: only browsers on this machine can sign in, other devices are refused");
                }
                Some(Arc::new(local))
            } else {
                None
            };
            let telegram = if token.is_empty() { None } else { Some(telegram::Telegram::start(pool.clone(), token, &doh, sessions.clone())?) };
            let discord_keys = [&cli.discord_token, &cli.discord_client_id, &cli.discord_client_secret, &cli.discord_guild_id].map(|k| k.trim().to_string());
            let discord = if discord_keys.iter().any(|k| k.is_empty()) {
                None
            } else {
                let [token, client_id, secret, guild] = discord_keys;
                let role = Some(cli.discord_role_id.trim().to_string()).filter(|r| !r.is_empty());
                Some(discord::Discord::start(pool.clone(), token, client_id, secret, guild, role, &doh)?)
            };
            // Web push needs no keys of anyone's: a server that cannot start it still serves.
            let push = match push::Push::start(pool.clone(), &doh, Some(cli.site_url.trim()).filter(|s| !s.is_empty())).await {
                Ok(push) => Some(push),
                Err(e) => {
                    tracing::warn!(error = %e, "web push not started");
                    None
                }
            };
            let notify = notify::Notifier::new(telegram.clone(), discord.clone(), push.clone());
            let catalog = Arc::new(catalog::Catalog::new(cli.binance_spot_rest.clone(), &doh)?);
            let indices = indices::Indices::start(pool.clone(), &doh, &cli.data_dir)?;
            catalog.list_indices(indices.clone());
            catalog.keep_fresh();
            let econ = econ::Calendar::start(&doh)?;
            let screener = screener::Screener::start(&doh, &cli.data_dir, catalog.clone())?;
            let screener_history = screener.clone();
            let closes = closes::Keeper::start(&doh, screener.clone())?;
            alert_watch::start(work.clone(), doh.clone(), catalog.clone(), notify.clone());
            rule_watch::start(work.clone(), &doh, catalog.clone(), notify.clone());
            let flow = Some(flow::Flow::start(work.clone(), doh.clone(), catalog.clone(), notify.clone()));
            tape::start(&cli.data_dir);
            settled::start(work.clone(), &cli.data_dir);
            sizes::start(work.clone(), &cli.data_dir, &doh, cli.trade_size_days)?;
            let footprint = footprint::Footprint::start(work.clone(), doh.clone(), catalog.clone());
            snapshots::start(work.clone(), &cli.data_dir);
            pictures::start(work.clone(), &cli.data_dir);
            let heatmap = heatmap::Heatmap::start(work.clone(), doh.clone());
            depth::Recorder::start(work.clone(), heatmap, &doh)?;
            heatmap_history::start(work.clone(), doh.clone());
            let history: Vec<String> = cli.footprint_history.iter().map(|h| h.trim().to_string()).filter(|h| !h.is_empty()).collect();
            footprint_history::start(work.clone(), &doh, cli.data_dir.join("footprint-archive"), history, cli.trade_size_days)?;
            journal::start(work.clone(), &doh, catalog.clone());
            let site = Some(cli.site_url.trim().to_string()).filter(|s| !s.is_empty());
            signals::start(work.clone(), &doh, catalog.clone(), notify.clone(), site);
            let training = training::Live::new();
            training::start(work.clone(), doh.clone(), training.clone());
            let presence = presence::Presence::start(&cli.admin_key, work.clone());
            let liq_map = if open_interest.is_some() { Some(liq_map::LiqMap::new(&doh, DataDir::new(&cli.data_dir))?) } else { None };
            let gate_channel = gate_channel::Channel::start(work.clone(), &doh)?;
            let state = api::AppState {
                gate_channel,
                liq_map,
                screener,
                closes,
                econ,
                open_interest,
                funding,
                archive,
                long_short,
                flow,
                telegram,
                discord,
                push,
                notify,
                liquidations: (!tickers.is_empty()).then(|| liquidations::Collector::start(work.clone(), tickers, doh.clone())),
                pool,
                work,
                presence,
                data: DataDir::new(&cli.data_dir),
                catalog,
                showcase: Arc::default(),
                relay: relay::Relay::new(doh.clone())?,
                limits: Arc::new(limits::Limits::default()),
                indices,
                training,
                sessions,
                announcements,
                promos,
                messenger,
                local,
            };
            showcase::start(state.clone(), &doh)?;
            let app = api::router(state, cli.data_dir.clone(), cli.web_dir.clone());
            let listener = tokio::net::TcpListener::bind(cli.bind).await.with_context(|| format!("binding {}", cli.bind))?;
            tracing::info!(addr = %cli.bind, "listening");
            // Docker stops the container with SIGTERM and kills it ten seconds later;
            // answering at once keeps a deploy's gap to the new server's start-up.
            // Requests in flight get three seconds to finish.
            let (stop, stopped) = tokio::sync::watch::channel(false);
            tokio::spawn(async move {
                shutdown().await;
                tracing::info!("shutting down");
                let _ = stop.send(true);
            });
            let mut grace = stopped.clone();
            // Local mode tells this machine's browsers by the connection's own address.
            let serve = axum::serve(listener, app.into_make_service_with_connect_info::<SocketAddr>()).with_graceful_shutdown(async move {
                let mut stopped = stopped;
                let _ = stopped.wait_for(|s| *s).await;
            });
            tokio::select! {
                r = serve => r?,
                _ = async {
                    let _ = grace.wait_for(|s| *s).await;
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;
                } => {}
            }
            // As late as can be, so that the least is missed; the database may be going down as well.
            let _ = tokio::time::timeout(std::time::Duration::from_secs(4), footprint.stop()).await;
            screener_history.write().await;
            Ok(())
        }
    }
}

/// SIGTERM (docker stop) or Ctrl+C.
async fn shutdown() {
    #[cfg(unix)]
    {
        let mut term = tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate()).expect("SIGTERM handler");
        tokio::select! {
            _ = tokio::signal::ctrl_c() => {}
            _ = term.recv() => {}
        }
    }
    #[cfg(not(unix))]
    let _ = tokio::signal::ctrl_c().await;
}
