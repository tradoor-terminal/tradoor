//! Kraken spot and Kraken Futures' multi-collateral perpetuals.
//!
//! Spot pairs are named as Kraken's v2 API writes them, `BTC/USD` — the REST
//! OHLC endpoint takes that name too. Perpetuals are `PF_XBTUSD`. Both are
//! `…:BTCUSD` here.

use std::collections::HashMap;

use serde_json::Value;

use crate::catalog::{change, decimals_of, num, product, unique, Product};
use crate::{shape, Venue, VenueError};

pub const SPOT: &str = "https://api.kraken.com";
pub const FUTURES: &str = "https://futures.kraken.com";
/// Quotes a spot pair is listed under here.
const SPOT_QUOTES: [&str; 4] = ["USD", "USDT", "USDC", "EUR"];
/// Currencies whose pairs with each other are kept whatever the quote, so
/// USD/CHF and USD/CAD join EUR/USD. The yen is left out: Kraken's USD/JPY
/// trades a few dozen times a day across a spread of points.
const FIAT: [&str; 6] = ["USD", "EUR", "GBP", "AUD", "CHF", "CAD"];

pub fn spot_pairs_url() -> String {
    format!("{SPOT}/0/public/AssetPairs")
}

pub fn spot_tickers_url() -> String {
    format!("{SPOT}/0/public/Ticker")
}

pub fn futures_instruments_url() -> String {
    format!("{FUTURES}/derivatives/api/v3/instruments")
}

pub fn futures_tickers_url() -> String {
    format!("{FUTURES}/derivatives/api/v3/tickers")
}

/// Kraken's old names for two coins; its v2 API uses the usual ones.
fn coin(name: &str) -> &str {
    match name {
        "XBT" => "BTC",
        "XDG" => "DOGE",
        other => other,
    }
}

/// The coin's usual name, where even Kraken's v2 API keeps an older one: Nano
/// is XNO elsewhere (KuCoin, Crypto.com) but still `NANO/USD` here, so only
/// the market is renamed and the native name stays Kraken's.
fn usual(name: &str) -> &str {
    match name {
        "NANO" => "XNO",
        other => other,
    }
}

fn result(body: &str) -> Result<Value, VenueError> {
    let mut v: Value = serde_json::from_str(body)?;
    if let Some(e) = v["error"].as_array().and_then(|e| e.first()) {
        return Err(VenueError::Api { code: -1, message: e.as_str().unwrap_or_default().to_string() });
    }
    Ok(v.get_mut("result").map(Value::take).unwrap_or(Value::Null))
}

/// Online spot pairs quoted in the dollar, its stablecoins or the euro, and
/// currency pairs.
/// Tickers are keyed by Kraken's pair name; `o` is today's open.
pub fn parse_spot(pairs: &str, tickers: Option<&str>) -> Result<Vec<Product>, VenueError> {
    let stats = match tickers {
        Some(t) => result(t)?,
        None => Value::Null,
    };
    let pairs = result(pairs)?;
    let pairs = pairs.as_object().ok_or_else(|| shape("kraken pairs"))?;
    let list = pairs
        .iter()
        .filter(|(_, p)| p["status"] == "online")
        .filter_map(|(key, p)| {
            let (base, quote) = p["wsname"].as_str()?.split_once('/')?;
            let (base, quote) = (coin(base), coin(quote));
            if !SPOT_QUOTES.contains(&quote) && !(FIAT.contains(&base) && FIAT.contains(&quote)) {
                return None;
            }
            let t = &stats[key];
            let last = num(t["c"].get(0));
            let volume = num(t["v"].get(1)).zip(last).map(|(v, l)| v * l);
            product(Venue::KrakenSpot, usual(base), usual(quote), &format!("{base}/{quote}"), p["pair_decimals"].as_u64().map(|d| d as u8), volume, last, change(num(t.get("o")), last))
        })
        .collect();
    Ok(unique(list))
}

/// Tradeable perpetuals (`PF_…`).
pub fn parse_futures(instruments: &str, tickers: Option<&str>) -> Result<Vec<Product>, VenueError> {
    let stats: HashMap<String, Value> = match tickers {
        Some(t) => serde_json::from_str::<Value>(t)?["tickers"].as_array().map(|rows| rows.iter().filter_map(|r| Some((r["symbol"].as_str()?.to_string(), r.clone()))).collect()).unwrap_or_default(),
        None => HashMap::new(),
    };
    let v: Value = serde_json::from_str(instruments)?;
    let list = v["instruments"]
        .as_array()
        .ok_or_else(|| shape("kraken instruments"))?
        .iter()
        .filter(|i| i["tradeable"] == true && i["type"] == "flexible_futures")
        .filter_map(|i| {
            let symbol = i["symbol"].as_str()?;
            symbol.strip_prefix("PF_")?;
            let (base, quote) = (coin(i["base"].as_str()?), i["quote"].as_str()?);
            let t = stats.get(symbol);
            let last = t.and_then(|t| num(t.get("last")));
            product(Venue::KrakenPerp, base, quote, symbol, num(i.get("tickSize")).and_then(decimals_of), t.and_then(|t| num(t.get("volumeQuote"))), last, change(t.and_then(|t| num(t.get("open24h"))), last))
        })
        .collect();
    Ok(unique(list))
}


// ---------------------------------------------------------------- trades

pub use trades::TRADES;

/// Its public trade stream (see feed): addresses, frames, and the trade read from one.
mod trades {
    use serde_json::Value;

    use crate::feed::{no_reply, num, quoted, Print, TradeFeed};
    use crate::Venue;

    pub const TRADES: TradeFeed = TradeFeed { urls, subscribe, ping, reply: no_reply, gzipped: false, most_symbols: usize::MAX, read };

    fn urls(venue: Venue) -> &'static [&'static str] {
        if venue == Venue::KrakenPerp { &["wss://futures.kraken.com/ws/v1"] } else { &["wss://ws.kraken.com/v2"] }
    }

    fn subscribe(venue: Venue, symbols: &[String]) -> Vec<String> {
        if venue == Venue::KrakenPerp {
            vec![format!("{{\"event\":\"subscribe\",\"feed\":\"trade\",\"product_ids\":[{}]}}", quoted(symbols))]
        } else {
            vec![format!("{{\"method\":\"subscribe\",\"params\":{{\"channel\":\"trade\",\"symbol\":[{}]}}}}", quoted(symbols))]
        }
    }

    fn ping(venue: Venue) -> Option<String> {
        Some(if venue == Venue::KrakenPerp { "{\"event\":\"ping\"}" } else { "{\"method\":\"ping\"}" }.to_string())
    }

    fn read<'a>(venue: Venue, frame: &'a Value, into: &mut Vec<Print<'a>>) {
        if venue == Venue::KrakenSpot {
            if frame["channel"] != "trade" {
                return;
            }
            let Some(rows) = frame["data"].as_array() else { return };
            for r in rows {
                let (Some(symbol), Some(price), Some(qty)) = (r["symbol"].as_str(), num(&r["price"]), num(&r["qty"])) else { continue };
                into.push(Print { symbol, price, qty, buy: r["side"] == "buy", at: 0 });
            }
            return;
        }
        // One trade a frame, or a snapshot of the last few on subscribing.
        let rows: Vec<&Value> = match frame["feed"].as_str() {
            Some("trade") => vec![frame],
            Some("trade_snapshot") => frame["trades"].as_array().map(|r| r.iter().collect()).unwrap_or_default(),
            _ => return,
        };
        for r in rows {
            let (Some(symbol), Some(price), Some(qty)) = (r["product_id"].as_str().or_else(|| frame["product_id"].as_str()), num(&r["price"]), num(&r["qty"])) else { continue };
            into.push(Print { symbol, price, qty, buy: r["side"] == "buy", at: r["time"].as_i64().unwrap_or_default() });
        }
    }
}

// ---------------------------------------------------------- liquidations

pub use liquidations::LIQUIDATIONS;

/// Its public liquidation stream (see feed). Typed on the trade feed.
mod liquidations {
    use serde_json::json;

    use crate::feed::{Hit, Lookup, LiquidationFeed, secs, number, int, value, hit, coin_of};

    pub const LIQUIDATIONS: LiquidationFeed = LiquidationFeed { silence: secs(120), ..LiquidationFeed::new("kraken-perp", "wss://futures.kraken.com/ws/v1", subscribe, parse) };

    /// Kraken spells bitcoin XBT.
    fn product(coin: &str) -> String {
        format!("PF_{}USD", if coin == "BTC" { "XBT" } else { coin })
    }

    fn subscribe(tickers: &[String], _: &Lookup) -> Vec<String> {
        let products: Vec<String> = tickers.iter().map(|t| product(coin_of(t))).collect();
        vec![json!({ "event": "subscribe", "feed": "trade", "product_ids": products }).to_string(), json!({ "event": "subscribe", "feed": "heartbeat" }).to_string()]
    }

    /// Kraken's trade feed types each trade; a `liquidation` is the forced order
    /// taking liquidity, so a `sell` closes a long. Sizes are in coins.
    pub fn parse(text: &str, _: &Lookup) -> Vec<Hit> {
        let v = value(text);
        if v["feed"] != "trade" || v["type"] != "liquidation" {
            return Vec::new();
        }
        let Some(coin) = v["product_id"].as_str().and_then(|p| p.strip_prefix("PF_")).and_then(|p| p.strip_suffix("USD")) else { return Vec::new() };
        let coin = if coin == "XBT" { "BTC" } else { coin };
        hit("kraken-perp", coin, int(&v["time"]), number(&v["price"]), number(&v["qty"]), v["side"] == "sell").into_iter().collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    // Captured 2026-09-23, trimmed.
    #[test]
    fn spot_pairs_use_the_v2_names() {
        let pairs = r#"{"error":[],"result":{
            "XXBTZUSD":{"altname":"XBTUSD","wsname":"XBT/USD","base":"XXBT","quote":"ZUSD","pair_decimals":1,"status":"online"},
            "XDGUSD":{"altname":"XDGUSD","wsname":"XDG/USD","pair_decimals":7,"status":"online"},
            "XXBTZJPY":{"altname":"XBTJPY","wsname":"XBT/JPY","pair_decimals":0,"status":"online"},
            "XBTCHF":{"altname":"XBTCHF","wsname":"XBT/CHF","pair_decimals":0,"status":"online"},
            "USDCHF":{"altname":"USDCHF","wsname":"USD/CHF","pair_decimals":5,"status":"online"},
            "ZUSDZJPY":{"altname":"USDJPY","wsname":"USD/JPY","pair_decimals":3,"status":"online"}}}"#;
        let tickers = r#"{"error":[],"result":{"XXBTZUSD":{"c":["86583.8","0.35"],"v":["511.3","2948.9"],"o":"86199.0"}}}"#;
        let p = parse_spot(pairs, Some(tickers)).unwrap();
        let btc = p.iter().find(|p| p.symbol == "BTCUSD").unwrap();
        assert_eq!((btc.market.as_str(), btc.native.as_deref(), btc.price_decimals), ("kraken-spot:BTCUSD", Some("BTC/USD"), Some(1)));
        assert!((btc.quote_volume_24h.unwrap() - 2948.9 * 86583.8).abs() < 1.0);
        assert!(p.iter().any(|p| p.native.as_deref() == Some("DOGE/USD")));
        assert!(!p.iter().any(|p| p.quote == "JPY"));
        assert!(p.iter().any(|p| p.market == "kraken-spot:USDCHF"));
        assert!(!p.iter().any(|p| p.symbol == "BTCCHF"));
    }

    // Captured 2026-12-23, trimmed: Nano trades as XNO elsewhere, as NANO here.
    #[test]
    fn nano_is_xno_with_its_kraken_name_kept() {
        let pairs = r#"{"error":[],"result":{
            "NANOUSD":{"altname":"NANOUSD","wsname":"NANO/USD","base":"NANO","quote":"ZUSD","pair_decimals":6,"status":"online"},
            "NANOEUR":{"altname":"NANOEUR","wsname":"NANO/EUR","base":"NANO","quote":"ZEUR","pair_decimals":6,"status":"online"}}}"#;
        let tickers = r#"{"error":[],"result":{"NANOUSD":{"c":["0.219605","24.27834343"],"v":["24396.30675003","43007.31722200"],"o":"0.219586"}}}"#;
        let p = parse_spot(pairs, Some(tickers)).unwrap();
        let usd = p.iter().find(|p| p.native.as_deref() == Some("NANO/USD")).unwrap();
        assert_eq!((usd.market.as_str(), usd.base.as_str(), usd.price_decimals), ("kraken-spot:XNOUSD", "XNO", Some(6)));
        assert_eq!(usd.last_price, Some(0.219605));
        let eur = p.iter().find(|p| p.symbol == "XNOEUR").unwrap();
        assert_eq!(eur.native.as_deref(), Some("NANO/EUR"));
        assert!(!p.iter().any(|p| p.base == "NANO"));
    }

    #[test]
    fn futures_keep_the_perpetuals() {
        let instruments = r#"{"result":"success","instruments":[
            {"symbol":"PI_XBTUSD","type":"futures_inverse","tradeable":true,"tickSize":0.5},
            {"symbol":"PF_XBTUSD","type":"flexible_futures","base":"BTC","quote":"USD","tradeable":true,"tickSize":1},
            {"symbol":"PF_ETHUSD","type":"flexible_futures","base":"ETH","quote":"USD","tradeable":true,"tickSize":0.1}]}"#;
        let tickers = r#"{"tickers":[{"symbol":"PF_XBTUSD","last":86591,"open24h":85547,"volumeQuote":440322339.7}]}"#;
        let p = parse_futures(instruments, Some(tickers)).unwrap();
        assert_eq!(p.iter().map(|p| p.market.as_str()).collect::<Vec<_>>(), ["kraken-perp:BTCUSD", "kraken-perp:ETHUSD"]);
        assert_eq!((p[0].native.as_deref(), p[0].price_decimals, p[1].price_decimals), (Some("PF_XBTUSD"), Some(0), Some(1)));
        assert_eq!(p[0].last_price, Some(86591.0));
    }
}


// ---------------------------------------------------------------- candles

/// Bars a futures chart request returns at most.
pub const FUTURES_CANDLES: u32 = 2000;

fn minutes(interval: tradoor_core::Interval) -> Option<u32> {
    use tradoor_core::Interval as I;
    Some(match interval {
        I::M1 => 1,
        I::M5 => 5,
        I::M15 => 15,
        I::M30 => 30,
        I::H1 => 60,
        I::H4 => 240,
        I::D1 => 1440,
        _ => return None,
    })
}

/// Futures bars of `native` (`PF_XBTUSD`) opening in `[from, to]`.
pub fn futures_klines_url(native: &str, interval: tradoor_core::Interval, from: i64, to: i64) -> Option<String> {
    let name = match interval {
        tradoor_core::Interval::H12 => "12h",
        other => {
            minutes(other)?;
            other.as_str()
        }
    };
    Some(format!("{FUTURES}/api/charts/v1/trade/{native}/{name}?from={}&to={}", from.div_euclid(1000), to.div_euclid(1000)))
}

/// `{candles: [{time ms, open, high, low, close, volume}]}`, volume in coins.
pub fn parse_futures_klines(body: &str) -> Result<Vec<crate::OwnedKline>, VenueError> {
    let v: Value = serde_json::from_str(body)?;
    let rows = v["candles"].as_array().ok_or_else(|| shape("kraken futures candles"))?;
    let mut out = rows
        .iter()
        .map(|k| {
            let s = |key: &str| k[key].as_str().map(str::to_string).ok_or_else(|| shape(format!("kraken futures candle {key}")));
            let volume = crate::kline::rounded(&s("volume")?).ok_or_else(|| shape("kraken futures volume"))?;
            Ok(crate::OwnedKline { open_time: k["time"].as_i64().ok_or_else(|| shape("kraken futures time"))?, open: s("open")?, high: s("high")?, low: s("low")?, close: s("close")?, volume, quote_volume: None, taker_buy_volume: None, trades: None })
        })
        .collect::<Result<Vec<_>, VenueError>>()?;
    out.sort_by_key(|k| k.open_time);
    Ok(out)
}

#[cfg(test)]
mod candle_tests {
    use super::*;

    #[test]
    fn futures_candles() {
        let futures = r#"{"candles":[{"time":1762346640000,"open":"102747","high":"102749","low":"102718","close":"102733","volume":"3.372300000000001"}]}"#;
        let k = parse_futures_klines(futures).unwrap();
        assert_eq!((k[0].open_time, k[0].volume.as_str()), (1_762_346_640_000, "3.3723"), "float noise rounded off");
    }
}
