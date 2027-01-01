// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto and contributors, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

/**
 * Pack per-venue taker flow from `OtherMarkets` into the compact format
 * `Chart::set_cvd_venues` expects for CVD Aggregated's hover Delta table,
 * Candles/Delta bars display modes, and dual-pane aggregated divergences.
 * Loaded lazily so charts without CVD Aggregated pay zero worker bundle cost.
 */
const COINS = ['', 'BTC', 'ETH', 'SOL', 'XRP', 'BNB', 'DOGE', 'HYPE', 'SUI', 'ADA', 'LINK', 'AVAX'];
const VENUES =
  'Binance,Bybit,OKX,Bitget,Coinbase,Hyperliquid,Kraken,Gate,HTX,Bitfinex,Bitstamp,BingX,BloFin,Aster,Deribit,Lighter,Bitunix,KuCoin,MEXC,Crypto.com:cryptocom,HashKey,WOOFi Pro:woofi,Nado,Upbit,Bithumb'.split(
    ',',
  );

export function packCvdVenues(inputs: readonly number[], others: { names: string; cols: Float64Array }, n: number): { meta: string; values: Float64Array } {
  const kind = inputs[0] ?? 0;
  const usd = (inputs[2] ?? 0) === 1;
  const coin = COINS[inputs[1] ?? 0];
  const suffix = coin ? `:${coin}` : '';
  const idx = new Map(others.names.split('\n').map((s, i) => [s, i] as const));
  const rows: [string, Float64Array, Float64Array][] = [];
  const cols = others.cols;
  for (let k = 0; k < VENUES.length; k += 1) {
    if ((inputs[k + 5] ?? (k < 6 ? 1 : 0)) === 0) continue;
    const [label, custom] = VENUES[k]!.split(':');
    const key = custom ?? label!.toLowerCase();
    const pi = kind !== 1 ? idx.get(`${key}-perp${suffix}`) : undefined;
    const si = kind !== 0 ? idx.get(`${key}-spot${suffix}`) : undefined;
    if (pi === undefined && si === undefined) continue;
    const gross = new Float64Array(n).fill(Number.NaN);
    const delta = new Float64Array(n).fill(Number.NaN);
    let any = false;
    for (let i = 0; i < n; i += 1) {
      let g = 0;
      let d = 0;
      let has = false;
      for (const m of [pi, si]) {
        if (m === undefined) continue;
        const b = m * 6 * n + i;
        const h = cols[b + n]!;
        const l = cols[b + 2 * n]!;
        const c = cols[b + 3 * n]!;
        const v = cols[b + 4 * n]!;
        const buy = cols[b + 5 * n]!;
        if (!Number.isFinite(v) || !Number.isFinite(c)) continue;
        const bd = Number.isFinite(buy) && buy >= 0 ? 2 * buy - v : h > l ? v * ((2 * (c - l)) / (h - l) - 1) : 0;
        g += usd ? v * c : v;
        d += usd ? bd * c : bd;
        has = true;
      }
      if (has) {
        gross[i] = g;
        delta[i] = d;
        any = true;
      }
    }
    if (any) rows.push([label!, gross, delta]);
  }
  const values = new Float64Array(rows.length * 2 * n);
  rows.forEach((r, i) => {
    values.set(r[1], i * 2 * n);
    values.set(r[2], i * 2 * n + n);
  });
  const header = `${+usd}\t${+((inputs[36] ?? 1) !== 0)}\t${inputs[34] ?? 1}\t${inputs[35] ?? 3}\t${n}\t${inputs[4] ?? 0}\t${inputs[33] ?? 0}`;
  return { meta: [header, ...rows.map((r) => r[0])].join('\n'), values };
}
