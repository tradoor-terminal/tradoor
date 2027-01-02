// SPDX-License-Identifier: AGPL-3.0-only
// Tradoor Terminal © 2026 rsalianto, https://github.com/tradoor-terminal/tradoor (terms: LICENSING.md)

//! tradoor-wasm — what the browser worker calls.
//!
//! Numbers cross the boundary as typed arrays and plain values, never as JSON:
//! the browser's own `JSON.parse` reads exchange messages, and this side
//! receives only what it needs. The chart itself lives in `tradoor-render`;
//! this crate uploads its frames.

mod gl;
mod js;
mod text;

use js_sys::{Array, Object};
use tradoor_codec::TickCandles;
use tradoor_core::chart::{prior_profile, profile_spec_for};
use tradoor_core::indicators::profile::ProfileBasis;
use tradoor_core::indicators::{ema, rsi, stoch_rsi};
use tradoor_core::live::{Kline, LiveBar, LiveFeed};
use tradoor_core::studies::STUDIES;
use tradoor_core::timeframe::fold;
use tradoor_core::{ChartTimeframe, Interval};
use tradoor_render::drawings::Dash;
use tradoor_render::{Anchor, Chart, DrawingKind, DrawingShape, DrawingStyle, Event, Magnet};
use wasm_bindgen::prelude::*;

use crate::js::{candles, columns, get, obj, opt, set, with_taker};

#[wasm_bindgen]
extern "C" {
    /// What makes a drawing's lines of its points (web/src/engine/figures.ts), or nothing while its file is on its way.
    #[wasm_bindgen(js_name = tradoorFigure)]
    fn figure(kind: u32, numbers: &[f64]) -> Vec<f64>;
}

#[wasm_bindgen(start)]
pub fn start() {
    std::panic::set_hook(Box::new(|info| web_sys::console::error_1(&JsValue::from_str(&format!("tradoor engine panic: {info}")))));
}

fn timeframe(tf: &str) -> Result<ChartTimeframe, JsValue> {
    ChartTimeframe::parse(tf).ok_or_else(|| JsValue::from_str("unknown timeframe"))
}

/// A drawing's style: a flat object of strings (numbers and booleans are read too).
fn style(value: &JsValue) -> DrawingStyle {
    let entries = Object::entries(&Object::from(value.clone()));
    let pairs: Vec<(String, String)> = entries
        .iter()
        .filter_map(|e| {
            let e = Array::from(&e);
            let key = e.get(0).as_string()?;
            let v = e.get(1);
            let text = v.as_string().or_else(|| v.as_f64().map(tradoor_core::format::plain)).or_else(|| v.as_bool().map(|b| if b { "1".into() } else { "0".into() }))?;
            Some((key, text))
        })
        .collect();
    DrawingStyle::from_pairs(pairs.iter().map(|(k, v)| (k.as_str(), v.as_str())))
}

#[wasm_bindgen]
pub struct ChartEngine {
    chart: Chart,
    gl: gl::Surface,
    text: text::TextLayer,
    /// What moves over the chart, on a 2D canvas over the other two: the crosshair, the scales and the countdown, then the liquidation feed.
    over: text::TextLayer,
    /// No hit of the feed was on it as last drawn: with none to show either, it is left as it is.
    feed_blank: bool,
    /// The chart's words are on their canvas, too many for the layer over it.
    words_apart: bool,
    /// When a frame was last asked for.
    asked: i64,
    /// The size it is shown at, to go back to after drawing a picture larger.
    size: (f32, f32, f32),
}

#[wasm_bindgen]
impl ChartEngine {
    #[wasm_bindgen(constructor)]
    /// `flat` draws shapes with the 2D canvas even where WebGL2 is there — the
    /// path older iPhones take, forced so it can be looked at anywhere.
    pub fn new(gl_canvas: web_sys::OffscreenCanvas, text_canvas: web_sys::OffscreenCanvas, over_canvas: web_sys::OffscreenCanvas, tf: &str, flat: bool) -> Result<ChartEngine, JsValue> {
        let mut chart = Chart::new(timeframe(tf)?);
        chart.set_made(figure);
        // Both alike: the chart's words are on the one or the other.
        let mut text = text::TextLayer::new(text_canvas)?;
        let mut over = text::TextLayer::new(over_canvas)?;
        text.centre();
        over.centre();
        chart.set_char_width(text.char_width(chart.theme().font_px));
        let gl = if flat { gl::Surface::Flat(gl::Flat::new(gl_canvas)?) } else { gl::Surface::new(gl_canvas)? };
        chart.set_smooth_lines(matches!(gl, gl::Surface::Gpu(_)));
        Ok(Self { chart, gl, text, over, size: (0.0, 0.0, 1.0), feed_blank: false, words_apart: false, asked: 0 })
    }

    /// The shapes' GPU context is back after the browser took it away: made
    /// ready again, and the chart drawn anew on the next frame.
    pub fn restore_gpu(&mut self) -> Result<(), JsValue> {
        self.gl.restore()?;
        self.chart.touch();
        Ok(())
    }

    /// What draws the shapes: `webgl2`, or `2d` where a worker has no WebGL2.
    pub fn renderer(&self) -> String {
        self.gl.kind().to_string()
    }

    pub fn resize(&mut self, width: f32, height: f32, dpr: f32) {
        self.size = (width, height, dpr);
        self.chart.resize(width, height, dpr);
    }

    /// Draw the chart as it stands into `canvas` at `scale` the pixels, for a
    /// picture to keep. The 2D renderer draws it: a still costs nothing to draw
    /// slowly, and its pixels can be read back where a GPU canvas in a worker
    /// cannot be counted on to hold them. The owl is the page's to add
    /// (lib/capture-title).
    pub fn draw_into(&mut self, shapes: web_sys::OffscreenCanvas, labels: web_sys::OffscreenCanvas, scale: f32, now: f64) -> Result<(), JsValue> {
        let (width, height, dpr) = self.size;
        let mut surface = gl::Surface::Flat(gl::Flat::new(shapes)?);
        let mut text = text::TextLayer::new(labels)?;
        let smooth = matches!(self.gl, gl::Surface::Gpu(_));
        self.chart.set_smooth_lines(false);
        self.chart.resize(width, height, dpr * scale);
        self.chart.touch();
        // In the layers it has on screen: a label's box over what the chart says under it.
        let frame = self.chart.render_base(now as i64);
        surface.draw(frame);
        text.centre();
        let own = text.draw(frame, false, false);
        self.chart.render_over(now as i64);
        text.draw_layer((!own).then(|| self.chart.frame()), self.chart.over(), false);
        text.draw_layer(None, self.chart.render_feed(now as i64), false);
        // Back to the size and the renderer it is shown at.
        self.chart.set_smooth_lines(smooth);
        self.chart.resize(width, height, dpr);
        self.chart.touch();
        Ok(())
    }

    pub fn set_timeframe(&mut self, tf: &str) -> Result<(), JsValue> {
        self.chart.set_timeframe(timeframe(tf)?);
        Ok(())
    }

    pub fn set_countdown(&mut self, on: bool) {
        self.chart.set_countdown(on);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn set_candles(&mut self, time: &[f64], open: &[f64], high: &[f64], low: &[f64], close: &[f64], volume: &[f64], buy: &[f64]) {
        self.chart.set_candles(with_taker(candles(time, open, high, low, close, volume), buy));
    }

    /// Closed bars from before those held, for the drawings that add bars up from further back.
    #[allow(clippy::too_many_arguments)]
    pub fn set_before(&mut self, time: &[f64], open: &[f64], high: &[f64], low: &[f64], close: &[f64], volume: &[f64], buy: &[f64]) {
        self.chart.set_before(with_taker(candles(time, open, high, low, close, volume), buy));
    }

    /// The daily bars the chart's own were folded from, for key levels that open
    /// inside a bar longer than a day. Empty clears them.
    pub fn set_days(&mut self, time: &[f64], open: &[f64], high: &[f64], low: &[f64], close: &[f64]) {
        let volume = vec![0.0; time.len()];
        self.chart.set_days(candles(time, open, high, low, close, &volume));
    }

    /// A formula's lines, fills and marks from the formula module, a bar each of the chart's closed bars, and with `live` the forming one.
    pub fn set_formula(&mut self, id: &str, label: &str, meta: &str, values: &[f64], live: bool) {
        self.chart.set_formula(id, label, meta, values, live);
    }

    /// The formulas still on the chart, comma-separated ids: the rest are let go.
    pub fn keep_formulas(&mut self, ids: &str) {
        self.chart.keep_formulas(ids);
    }

    /// VWAP levels' hourly bars, or with `daily` their daily ones.
    #[allow(clippy::too_many_arguments)]
    pub fn set_level_bars(&mut self, daily: bool, time: &[f64], open: &[f64], high: &[f64], low: &[f64], close: &[f64], volume: &[f64]) {
        self.chart.set_level_bars(daily, candles(time, open, high, low, close, volume));
    }

    pub fn set_live(&mut self, open_time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64) {
        self.chart.set_live(Some(LiveBar { open_time: open_time as i64, open, high, low, close, volume, closed: false }));
    }

    pub fn clear_live(&mut self) {
        self.chart.set_live(None);
    }

    /// One liquidation to ping beside the candles: `at` is when it reached us.
    pub fn push_liquidation(&mut self, usd: f64, long: bool, mark: u8, at: f64) {
        self.chart.push_liquidation(usd, long, mark, at as i64);
    }

    /// Exchange `index`'s mark, drawn on the feed rows of hits from there.
    pub fn set_mark(&mut self, index: u8, box_size: f32, spec: &str) {
        self.text.set_mark(index, box_size, spec);
        self.over.set_mark(index, box_size, spec);
        self.chart.touch();
    }

    pub fn clear_liquidations(&mut self) {
        self.chart.clear_liquidations();
    }

    pub fn set_studies(&mut self, raw: &str) {
        self.chart.set_studies(raw);
    }

    /// The liquidation levels study's ladder from the server: dollars a row, `step` apart from `low`.
    pub fn set_liq_levels(&mut self, low: f64, step: f64, long: &[f64], short: &[f64]) {
        self.chart.set_liq_levels(tradoor_render::chart::LiqLadder { low, step, long: long.to_vec(), short: short.to_vec() });
    }

    /// Summed open interest from the server: candles of one step, oldest first.
    pub fn set_open_interest(&mut self, time: &[f64], open: &[f64], high: &[f64], low: &[f64], close: &[f64]) {
        let n = time.len().min(open.len()).min(high.len()).min(low.len()).min(close.len());
        self.chart.set_open_interest((0..n).map(|i| (time[i] as i64, [open[i], high[i], low[i], close[i]])).collect());
    }

    pub fn set_styles(&mut self, raw: &str) {
        self.chart.set_styles(raw);
    }

    pub fn set_hidden(&mut self, raw: &str) {
        self.chart.set_hidden(raw);
    }

    /// TPO options as `key=value;key=value`, named as the TPO settings name them.
    pub fn set_tpo_settings(&mut self, raw: &str) {
        self.chart.set_tpo_settings(raw);
    }

    /// Profiles expanded, merged and split by hand, as `e=t,t;m=t;s=t`.
    pub fn set_tpo_edits(&mut self, raw: &str) {
        self.chart.set_tpo_edits(raw);
    }

    /// The reader's time zone, as minutes east of UTC.
    pub fn set_utc_offset(&mut self, minutes: i32) {
        self.chart.set_utc_offset(minutes);
    }

    /// `1d`, `1w`, `1M`, `asia`, `london`, `ny`, `intraday` or `custom` draws
    /// TPO profiles of that period; empty, candles.
    pub fn set_tpo(&mut self, raw: &str) {
        self.chart.set_tpo(raw);
    }

    /// 1: logarithmic, 2: upside down, 4: at the left edge, 8: in per cent, 16: indexed to 100, 32: fitted to
    /// the bars alone, 64: locked to their width.
    pub fn set_scale(&mut self, flags: u8) {
        self.chart.set_scale_ways(flags & 8 != 0, flags & 16 != 0, flags & 32 != 0, flags & 64 != 0);
        self.chart.set_log_scale(flags & 1 != 0);
        self.chart.set_invert_scale(flags & 2 != 0);
        self.chart.set_axis_left(flags & 4 != 0);
    }

    /// The best bid and ask now, NaN for none.
    pub fn set_quote(&mut self, bid: f64, ask: f64) {
        self.chart.set_quote(bid, ask);
    }

    /// Negative clears the override.
    pub fn set_price_decimals(&mut self, decimals: i32) {
        self.chart.set_price_decimals(usize::try_from(decimals).ok());
    }

    /// Prices counted in billions, written `1.75T` and `761.80B`: the market-cap indices.
    pub fn set_price_billions(&mut self, billions: bool) {
        self.chart.set_price_billions(billions);
    }

    pub fn set_pane_weights(&mut self, raw: &str) {
        self.chart.set_pane_weights(raw);
    }

    /// RSI and Stoch RSI in one pane, or each in its own.
    pub fn set_pct_apart(&mut self, apart: bool) {
        self.chart.set_pct_apart(apart);
    }

    pub fn set_theme_value(&mut self, key: &str, value: &str) -> bool {
        let ok = self.chart.set_theme_value(key, value);
        // Bold text is wider: the layout's character width is measured again either way.
        if ok && (key == "fontPx" || key == "fontBold") {
            self.text.bold = self.chart.theme().font_bold;
            self.over.bold = self.text.bold;
            self.text.centre();
            self.over.centre();
            let width = self.text.char_width(self.chart.theme().font_px);
            self.chart.set_char_width(width);
        }
        ok
    }

    /// Another market's candles are on the way: hold what is drawn, dimmed.
    pub fn set_loading(&mut self, loading: bool) {
        self.chart.set_loading(loading);
    }

    pub fn set_message(&mut self, message: &str) {
        self.chart.set_message((!message.is_empty()).then(|| message.to_string()));
    }

    /// `[{id, kind, points: [{time, price}], label, style: {key: string}}]`.
    pub fn set_drawings(&mut self, list: &Array) {
        let shapes = list
            .iter()
            .filter_map(|v| {
                let kind = DrawingKind::parse(&get(&v, "kind")?.as_string()?)?;
                let points = Array::from(&get(&v, "points")?)
                    .iter()
                    .filter_map(|p| Some(Anchor { time: get(&p, "time")?.as_f64()?, price: get(&p, "price")?.as_f64()? }))
                    .collect();
                Some(DrawingShape {
                    id: get(&v, "id").and_then(|i| i.as_f64()).map(|i| i as i64),
                    kind,
                    points,
                    label: get(&v, "label").and_then(|l| l.as_string()),
                    style: get(&v, "style").map_or_else(DrawingStyle::default, |s| style(&s)),
                    timeframe: get(&v, "timeframe").and_then(|t| t.as_string()).and_then(|t| ChartTimeframe::parse(&t)),
                })
            })
            .collect();
        self.chart.set_drawings(shapes);
    }

    /// One drawing's words while they are typed.
    pub fn set_words(&mut self, id: f64, words: String) {
        self.chart.set_words(id as i64, words);
    }

    /// NaN clears the selection.
    pub fn set_selected(&mut self, id: f64) {
        self.chart.set_selected((!id.is_nan()).then_some(id as i64));
    }

    /// Shows an indicator picked, by its id; none with an empty one.
    pub fn set_picked(&mut self, id: String) {
        self.chart.set_picked(id);
    }

    /// The indicator a click there picks; empty with none.
    pub fn pick_at(&self, x: f32, y: f32) -> String {
        self.chart.pick_at(self.chart.chart_x(x), y).to_string()
    }

    /// An empty string selects the pointer; `style` is what the new drawing will get.
    pub fn set_tool(&mut self, tool: &str, tool_style: &JsValue) {
        let s = if tool_style.is_object() { style(tool_style) } else { DrawingStyle::default() };
        self.chart.set_tool_styled(DrawingKind::parse(tool), s);
    }

    pub fn set_shift(&mut self, shift: bool) {
        self.chart.set_shift(shift);
    }

    pub fn set_ctrl(&mut self, ctrl: bool) {
        self.chart.set_ctrl(ctrl);
    }

    /// The press under way is a finger's: alerts wait for a hold.
    pub fn set_touch(&mut self, touch: bool) {
        self.chart.set_touch(touch);
    }

    /// `off`, `weak` or `strong`.
    pub fn set_magnet(&mut self, mode: &str) {
        self.chart.set_magnet(match mode {
            "weak" => Magnet::Weak,
            "strong" => Magnet::Strong,
            _ => Magnet::Off,
        });
    }

    pub fn reset_view(&mut self) {
        self.chart.reset_view();
    }

    pub fn bar_spacing(&self) -> f64 {
        self.chart.bar_spacing()
    }

    pub fn set_view(&mut self, spacing: f64, right: f64) {
        self.chart.set_view(spacing, right);
    }

    /// NaN: none, a double-click opens the usual way.
    pub fn set_view_default(&mut self, spacing: f64, right: f64) {
        self.chart.set_view_default(Some((spacing, right)));
    }

    /// Zooms in on a box of the page's, its top left corner and the one across; with NaN, back from the last one.
    pub fn zoom_box(&mut self, x0: f32, y0: f32, x1: f32, y1: f32) {
        if x0.is_nan() {
            self.chart.zoom_back();
        } else {
            self.chart.zoom_box((self.chart.chart_x(x0), y0), (self.chart.chart_x(x1), y1));
        }
    }

    pub fn set_auto_scale(&mut self, on: bool) {
        self.chart.set_auto_scale(on);
    }

    /// NaN shows every bar.
    pub fn show_range(&mut self, days: f64) {
        self.chart.show_range((!days.is_nan()).then_some(days));
    }

    /// The bars from `from` to `to`, in ms, fill the plot.
    pub fn show_span(&mut self, from: f64, to: f64) {
        self.chart.show_span(from as i64, to as i64);
    }

    pub fn pointer_move(&mut self, x: f32, y: f32) {
        self.chart.pointer_move(self.chart.chart_x(x), y);
    }

    pub fn pointer_down(&mut self, x: f32, y: f32, button: u16) {
        self.chart.pointer_down(self.chart.chart_x(x), y, button);
    }

    pub fn pointer_up(&mut self, x: f32, y: f32) {
        self.chart.pointer_up(self.chart.chart_x(x), y);
    }

    pub fn pointer_hold(&mut self, x: f32, y: f32) {
        self.chart.pointer_hold(self.chart.chart_x(x), y);
    }

    pub fn pointer_leave(&mut self) {
        self.chart.pointer_leave();
    }

    /// The open time under this chart's own crosshair, for the other charts of
    /// a layout keeping them in step; undefined while it has none.
    pub fn crosshair_time(&self) -> Option<f64> {
        self.chart.crosshair_time().map(|t| t as f64)
    }

    /// Another chart's crosshair time, drawn here; undefined takes it away.
    pub fn set_linked_crosshair(&mut self, time: Option<f64>) {
        self.chart.set_linked_crosshair(time.map(|t| t as i64));
    }

    /// The time at the plot's right edge; undefined before there are bars.
    pub fn edge_time(&self) -> Option<f64> {
        self.chart.edge_time().map(|t| t as f64)
    }

    /// Scrolled so the right edge is where another chart of the layout has its own.
    pub fn set_edge_time(&mut self, time: f64) {
        self.chart.set_edge_time(time as i64);
    }

    pub fn set_replay(&mut self, on: bool) {
        self.chart.set_replay(on);
    }

    pub fn set_apart(&mut self, on: bool) {
        self.chart.set_apart(on);
    }

    pub fn bar_time_at(&self, x: f32) -> Option<f64> {
        self.chart.bar_time_at(x).map(|t| t as f64)
    }

    pub fn show_newest(&mut self) {
        self.chart.show_newest();
    }

    pub fn pin_view(&mut self, time: f64) {
        self.chart.pin_view(time as i64);
    }

    pub fn right_room(&self) -> f64 {
        self.chart.right_room()
    }

    pub fn double_click(&mut self, x: f32, y: f32) {
        self.chart.double_click(self.chart.chart_x(x), y);
    }

    pub fn wheel(&mut self, x: f32, y: f32, dx: f32, dy: f32, pin: bool) -> bool {
        self.chart.wheel(self.chart.chart_x(x), y, dx, dy, pin)
    }

    pub fn key(&mut self, key: &str) -> bool {
        self.chart.key(key)
    }

    /// The price at a height on the chart's main pane: where a line dragged from the page lands.
    /// With an `x` (left out, it comes as NaN), the crosshair's there: where the magnet holds it, if it does.
    pub fn price_at(&self, y: f32, #[wasm_bindgen(unchecked_optional_param_type = "number")] x: f32) -> f64 {
        self.chart.held_at(self.chart.chart_x(x), y).unwrap_or_else(|| self.chart.price_at_y(y))
    }

    /// The reader's drawing under a right-click, -1 when none.
    pub fn drawing_menu_at(&self, x: f32, y: f32) -> f64 {
        self.chart.drawing_menu_at(self.chart.chart_x(x), y).map_or(-1.0, |id| id as f64)
    }

    pub fn cursor(&self) -> String {
        self.chart.cursor().css().to_string()
    }

    pub fn visible_from(&self) -> f64 {
        self.chart.visible_from()
    }

    pub fn precision(&self) -> u32 {
        self.chart.precision() as u32
    }

    /// Draw what changed since the last frame: the chart, or only what moves over it.
    /// Returns 2 for the chart, 1 for the crosshair or the countdown alone, else 0.
    pub fn draw(&mut self, now: f64) -> u8 {
        let now = now as i64;
        // Frames stop while the page is away or the computer asleep, and a browser may have let the pictures go.
        if now - self.asked > 1000 {
            self.chart.touch();
        }
        self.asked = now;
        let chart = self.chart.needs_render(now);
        if chart {
            self.chart.render_base(now);
            let frame = self.chart.frame();
            self.gl.draw(frame);
            // Room before the first bar is where the tree stands.
            self.words_apart = self.text.draw(frame, self.chart.visible_from() < 0.0, self.chart.has_stickers());
        }
        // Over a chart drawn anew, whose panes may have moved, too.
        let over = chart || self.chart.needs_over(now);
        if over {
            self.chart.render_over(now);
        }
        if over || self.chart.needs_feed(now) {
            let blank = {
                let feed = self.chart.render_feed(now);
                feed.vertex_count() == 0 && feed.texts.is_empty() && feed.icons.is_empty()
            };
            let under = (!self.words_apart).then(|| self.chart.frame());
            if over {
                self.over.draw_layer(under, self.chart.over(), true);
                if !blank {
                    self.over.draw_layer(None, self.chart.feed(), false);
                }
            } else if !(blank && self.feed_blank) {
                self.over.draw_feed(under, self.chart.over(), self.chart.feed());
            }
            self.feed_blank = blank;
        }
        u8::from(chart) + u8::from(over)
    }

    pub fn take_events(&mut self) -> Array {
        self.chart
            .take_events()
            .into_iter()
            .map(|e| {
                let o = obj();
                // One of each kind of field is set in one place: written out at every event they were a kilobyte.
                let number = |key: &str, v: f64| set(&o, key, v);
                let spots = |points: Vec<Anchor>| set(&o, "points", points.iter().map(|p| JsValue::from(js::point(p.time, p.price))).collect::<Array>());
                let name = match e {
                    Event::DrawingCreated { kind, points, pane } => {
                        set(&o, "kind", kind.as_str());
                        if let Some(group) = pane {
                            set(&o, "pane", group.as_str());
                        }
                        spots(points);
                        "drawingCreated"
                    }
                    Event::SelectionChanged(id) => {
                        set(&o, "id", opt(id.map(|i| i as f64)));
                        "selection"
                    }
                    Event::DeleteRequested(id) => {
                        number("id", id as f64);
                        "delete"
                    }
                    Event::DrawingChanged { id, points } => {
                        number("id", id as f64);
                        spots(points);
                        "drawingChanged"
                    }
                    Event::DrawingSized { id, size } => {
                        number("id", id as f64);
                        number("size", f64::from(size));
                        "drawingSized"
                    }
                    Event::EditRequested(id) => {
                        number("id", id as f64);
                        "editRequested"
                    }
                    Event::Inside(id) => {
                        number("id", id as f64);
                        "inside"
                    }
                    Event::ToolFinished => "toolFinished",
                    Event::NeedHistory { before } => {
                        number("before", before as f64);
                        "needHistory"
                    }
                    Event::Newest => "newest",
                    Event::PaneWeightsChanged(value) => {
                        set(&o, "value", value);
                        "paneWeights"
                    }
                    Event::FootprintTableChanged(row) => {
                        number("value", f64::from(row));
                        "footprintTable"
                    }
                    Event::AlertMoved { id, price } => {
                        number("id", id as f64);
                        number("price", price);
                        "alertMoved"
                    }
                    Event::AutoScaleChanged(on) => {
                        set(&o, "value", on);
                        "autoScale"
                    }
                };
                set(&o, "type", name);
                JsValue::from(o)
            })
            .collect()
    }

    pub fn legend(&self) -> JsValue {
        let l = self.chart.legend();
        let o = obj();
        set(&o, "index", opt(l.index.map(|i| i as f64)));
        set(&o, "time", l.time as f64);
        set(&o, "ohlc", l.ohlc);
        set(&o, "change", l.change);
        set(&o, "up", l.up);
        set(&o, "volume", l.volume);
        let values = obj();
        for (k, v) in l.values {
            set(&values, &k, v);
        }
        set(&o, "values", values);
        match l.cursor {
            Some((y, price)) => {
                let c = obj();
                set(&c, "y", f64::from(y));
                set(&c, "price", price);
                set(&c, "lineY", f64::from(l.cross.0));
                set(&c, "linePrice", l.cross.1);
                set(&o, "cursor", c);
            }
            None => set(&o, "cursor", JsValue::NULL),
        }
        set(&o, "axisX", f64::from(l.axis_x));
        let panes = Array::new();
        for (group, top, over) in l.panes {
            let p = obj();
            set(&p, "group", group);
            set(&p, "top", f64::from(top));
            set(&p, "over", over);
            panes.push(&p);
        }
        set(&o, "panes", panes);
        set(&o, "barX", opt(l.bar_x.map(f64::from)));
        match l.alert {
            Some((id, y)) => {
                let a = obj();
                set(&a, "id", id as f64);
                set(&a, "y", f64::from(y));
                set(&o, "alert", a);
            }
            None => set(&o, "alert", JsValue::NULL),
        }
        match l.live {
            Some((id, y)) => {
                let a = obj();
                set(&a, "id", id as f64);
                set(&a, "y", f64::from(y));
                set(&o, "live", a);
            }
            None => set(&o, "live", JsValue::NULL),
        }
        match l.flow {
            Some((index, x, y)) => {
                let m = obj();
                set(&m, "index", index as f64);
                set(&m, "x", f64::from(x));
                set(&m, "y", f64::from(y));
                set(&o, "flow", m);
            }
            None => set(&o, "flow", JsValue::NULL),
        }
        match l.footprint {
            Some(cell) => {
                let c = obj();
                set(&c, "time", cell.time as f64);
                set(&c, "price", cell.price);
                set(&c, "step", cell.step);
                set(&c, "buy", cell.buy);
                set(&c, "sell", cell.sell);
                set(&c, "x", f64::from(cell.x));
                set(&c, "y", f64::from(cell.y));
                set(&o, "footprint", c);
            }
            None => set(&o, "footprint", JsValue::NULL),
        }
        match l.tpo {
            Some(h) => {
                let t = obj();
                set(&t, "start", h.start as f64);
                set(&t, "end", h.end as f64);
                set(&t, "prev", opt(h.prev.map(|v| v as f64)));
                set(&t, "next", opt(h.next.map(|v| v as f64)));
                set(&t, "expanded", h.expanded);
                set(&t, "merged", h.merged);
                set(&t, "splitAt", opt(h.split_at.map(|v| v as f64)));
                let prices = Array::new();
                for (name, price) in h.prices {
                    let pair = Array::new();
                    pair.push(&JsValue::from(name));
                    pair.push(&JsValue::from(price));
                    prices.push(&pair);
                }
                set(&t, "prices", prices);
                set(&o, "tpo", t);
            }
            None => set(&o, "tpo", JsValue::NULL),
        }
        match l.mark {
            Some((x, y, accent, bear)) => {
                let m = obj();
                set(&m, "x", f64::from(x));
                set(&m, "y", f64::from(y));
                set(&m, "accent", accent.css());
                set(&m, "bear", bear.css());
                set(&o, "mark", m);
            }
            None => set(&o, "mark", JsValue::NULL),
        }
        o.into()
    }

    /// The market's active price alerts, as `[id, price, id, price, …]`.
    /// `[id, price, rgba, dash, width, …]`: see `alert_lines`.
    pub fn set_alerts(&mut self, flat: &[f64]) {
        self.chart.set_alerts(alert_lines(flat));
    }

    /// Minutes whose taker flow ran hard, as `[at, price, net, radius, …]`, the hardest first.
    pub fn set_flow(&mut self, flat: &[f64]) {
        let marks = flat
            .chunks_exact(4)
            .filter(|c| c[1].is_finite() && c[1] > 0.0 && c[2].is_finite())
            .map(|c| tradoor_render::chart::FlowMark { at: c[0] as i64, price: c[1], net: c[2], r: c[3] as f32 })
            .collect();
        self.chart.set_flow(marks);
    }

    /// Volume by price, flat: for each bar, its time, how many levels follow,
    /// the most and least its delta reached, then each level as price, coins
    /// bought, coins sold. One array rather than a tree of objects, because a
    /// busy screen is fifty thousand numbers. `fitted`: the rows join as the
    /// chart zooms out, rather than each covering `grid` as the reader set it.
    pub fn set_footprint(&mut self, flat: &[f64], grid: f64, fitted: bool) {
        let mut bars = Vec::new();
        let mut i = 0usize;
        while i + 3 < flat.len() {
            let time = flat[i] as i64;
            let count = flat[i + 1].max(0.0) as usize;
            let (max_delta, min_delta) = (finite_or_zero(flat[i + 2]), finite_or_zero(flat[i + 3]));
            i += 4;
            let end = (i + count * 3).min(flat.len());
            let levels = flat[i..end]
                .chunks_exact(3)
                .filter(|c| c[0].is_finite() && c[0] > 0.0 && c[1].is_finite() && c[2].is_finite())
                .map(|c| (c[0], c[1], c[2]))
                .collect::<Vec<_>>();
            i = end;
            if !levels.is_empty() {
                bars.push(tradoor_render::footprint::Bar { time, levels, max_delta, min_delta });
            }
        }
        self.chart.set_footprint(bars, grid, fitted);
    }

    pub fn set_footprint_shown(&mut self, shown: bool) {
        self.chart.set_footprint_shown(shown);
    }

    /// `mode;valueArea;stats;profile;tableRow` — the mode by name, then 0 or 1, then a row's height.
    pub fn set_footprint_options(&mut self, raw: &str) {
        self.chart.set_footprint_options(raw);
    }

    pub fn studies(&self) -> Array {
        self.chart
            .studies_meta()
            .into_iter()
            .map(|s| {
                let o = obj();
                set(&o, "id", s.id);
                set(&o, "label", s.label);
                set(&o, "group", s.group);
                set(&o, "hidden", s.hidden);
                let lines: Array = s
                    .lines
                    .into_iter()
                    .map(|(id, label, color, width)| {
                        let l = obj();
                        set(&l, "id", id);
                        set(&l, "label", label);
                        set(&l, "color", color.css());
                        set(&l, "width", width);
                        JsValue::from(l)
                    })
                    .collect();
                set(&o, "lines", lines);
                let stats: Array = s
                    .stats
                    .into_iter()
                    .map(|(label, value)| {
                        let st = obj();
                        set(&st, "label", label);
                        set(&st, "value", value);
                        JsValue::from(st)
                    })
                    .collect();
                set(&o, "stats", stats);
                JsValue::from(o)
            })
            .collect()
    }
}

/// A `.tdc` payload (already inflated) as `{interval, time, open, high, low, close, volume}`.
#[wasm_bindgen]
pub fn decode_partition(bytes: &[u8]) -> Result<Object, JsValue> {
    let ticks = TickCandles::decode(bytes).map_err(|e| JsValue::from_str(&e.to_string()))?;
    let o = columns(&ticks.to_candles());
    set(&o, "interval", ticks.interval.as_str());
    Ok(o)
}

/// Where the chart bar holding `t` opens: a 2D bar on even days from the
/// epoch, a 2W one on every other Monday, a 3M one on the quarter.
#[wasm_bindgen]
pub fn bar_start(tf: &str, t: f64) -> Result<f64, JsValue> {
    Ok(timeframe(tf)?.align(t as i64) as f64)
}

/// Fold candles into a chart timeframe, dropping a bucket that has not closed.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn fold_candles(tf: &str, time: &[f64], open: &[f64], high: &[f64], low: &[f64], close: &[f64], volume: &[f64], buy: &[f64], now: f64) -> Result<Object, JsValue> {
    Ok(columns(&fold(&with_taker(candles(time, open, high, low, close, volume), buy), timeframe(tf)?, now as i64)))
}

/// Where a timeframe's bars come from: `{interval, group, base, live, barMs, baseMs}`.
#[wasm_bindgen]
pub fn timeframe_info(name: &str) -> Result<Object, JsValue> {
    let tf = timeframe(name)?;
    let source = tf.source();
    let approx = |i: Interval| i.ms().unwrap_or(30 * tradoor_core::time::DAY) as f64;
    let o = obj();
    set(&o, "timeframe", name);
    set(&o, "interval", source.interval.as_str());
    set(&o, "group", source.group);
    set(&o, "base", tf.history_base().as_str());
    set(&o, "live", tf.live_interval().as_str());
    set(&o, "barMs", approx(source.interval) * f64::from(source.group));
    set(&o, "baseMs", approx(tf.history_base()));
    set(&o, "intervalMs", approx(source.interval));
    Ok(o)
}

#[wasm_bindgen]
pub fn study_catalog() -> Array {
    STUDIES
        .iter()
        .map(|d| {
            let o = obj();
            set(&o, "kind", d.kind.as_str());
            set(&o, "short", d.short);
            set(&o, "group", d.group.as_str());
            let params: Array = d
                .params
                .iter()
                .map(|p| {
                    let po = obj();
                    set(&po, "name", p.name);
                    set(&po, "default", p.default);
                    set(&po, "min", p.min);
                    set(&po, "max", p.max);
                    set(&po, "step", p.step);
                    JsValue::from(po)
                })
                .collect();
            set(&o, "params", params);
            JsValue::from(o)
        })
        .collect()
}

/// The forming bar for one market and interval.
#[wasm_bindgen]
pub struct LiveFeedEngine {
    feed: LiveFeed,
}

#[wasm_bindgen]
impl LiveFeedEngine {
    #[wasm_bindgen(constructor)]
    pub fn new(tf: &str) -> Result<LiveFeedEngine, JsValue> {
        Ok(Self { feed: LiveFeed::new(timeframe(tf)?) })
    }

    #[allow(clippy::too_many_arguments)]
    pub fn apply_kline(&mut self, open_time: f64, open: f64, high: f64, low: f64, close: f64, volume: f64, last_trade_id: f64, closed: bool) -> bool {
        self.feed.apply_kline(Kline { open_time: open_time as i64, open, high, low, close, volume, last_trade_id: last_trade_id as i64, closed })
    }

    pub fn apply_trade(&mut self, time: f64, price: f64, qty: f64, last_trade_id: f64) -> bool {
        self.feed.apply_trade(time as i64, price, qty, last_trade_id as i64)
    }

    /// `{time, open, high, low, close, volume, closed}` or null.
    pub fn bar(&self) -> JsValue {
        match self.feed.current() {
            None => JsValue::NULL,
            Some(b) => {
                let o = obj();
                set(&o, "time", b.open_time as f64);
                set(&o, "open", b.open);
                set(&o, "high", b.high);
                set(&o, "low", b.low);
                set(&o, "close", b.close);
                set(&o, "volume", b.volume);
                set(&o, "closed", b.closed);
                o.into()
            }
        }
    }
}

/// The session a timeframe's profile describes and the interval it is built from.
#[wasm_bindgen]
pub fn profile_spec(tf: &str) -> Result<JsValue, JsValue> {
    Ok(match profile_spec_for(timeframe(tf)?) {
        None => JsValue::NULL,
        Some(spec) => {
            let o = obj();
            set(&o, "session", spec.session.source().interval.as_str());
            set(&o, "from", spec.from.as_str());
            o.into()
        }
    })
}

/// Indicator values on the last closed bar, and the prior session's profile
/// levels built from `src_*` candles at the profile's source interval.
#[wasm_bindgen]
#[allow(clippy::too_many_arguments)]
pub fn indicator_values(
    tf: &str,
    time: &[f64],
    open: &[f64],
    high: &[f64],
    low: &[f64],
    close: &[f64],
    volume: &[f64],
    src_time: &[f64],
    src_open: &[f64],
    src_high: &[f64],
    src_low: &[f64],
    src_close: &[f64],
    src_volume: &[f64],
    basis: &str,
) -> Result<JsValue, JsValue> {
    let tf = timeframe(tf)?;
    let bars = candles(time, open, high, low, close, volume);
    let Some(last) = bars.last() else { return Ok(JsValue::NULL) };
    let closes: Vec<Option<f64>> = bars.iter().map(|c| Some(c.close)).collect();
    let (r, s) = (rsi(&closes, 14), stoch_rsi(&closes, 14, 14, 3, 3));
    let at = |v: &[Option<f64>]| opt(v.last().copied().flatten());
    let o = obj();
    set(&o, "time", last.open_time as f64);
    set(&o, "close", last.close);
    for (key, length) in [("ema12", 12), ("ema25", 25), ("ema200", 200)] {
        set(&o, key, at(&ema(&closes, length)));
    }
    set(&o, "rsi14", at(&r));
    set(&o, "stochK", at(&s.k));
    set(&o, "stochD", at(&s.d));
    if let Some(spec) = profile_spec_for(tf) {
        let basis = if basis == "tpo" { ProfileBasis::Tpo } else { ProfileBasis::Volume };
        let source = candles(src_time, src_open, src_high, src_low, src_close, src_volume);
        if let Some(found) = prior_profile(last.open_time, &source, spec, basis) {
            let p = obj();
            set(&p, "session", spec.session.source().interval.as_str());
            set(&p, "vah", found.vah);
            set(&p, "val", found.val);
            set(&p, "poc", found.poc);
            set(&o, "profile", p);
        }
    }
    Ok(o.into())
}

/// Alert levels off the flat array the page sends: `[id, price, rgba, dash,
/// width, …]` — `rgba` as `0xrrggbbaa`, 0 for the theme's colour; `dash` 1
/// solid, 2 dashed, 3 dotted, 0 for dashed; `width` 0 for a pixel.
/// A figure off the wire, or nothing where it is not a number.
fn finite_or_zero(v: f64) -> f64 {
    if v.is_finite() { v } else { 0.0 }
}

fn alert_lines(flat: &[f64]) -> Vec<tradoor_render::chart::AlertLine> {
    flat.chunks_exact(5)
        .filter(|c| c[1].is_finite() && c[1] > 0.0)
        .map(|c| {
            let mut line = tradoor_render::chart::AlertLine::at(c[0] as i64, c[1]);
            if c[2] > 0.0 && c[2] <= f64::from(u32::MAX) {
                let v = c[2] as u32;
                line.color = Some(tradoor_render::color::Color { r: (v >> 24) as u8, g: (v >> 16) as u8, b: (v >> 8) as u8, a: v as u8 });
            }
            line.dash = match c[3] as u8 {
                1 => Dash::Solid,
                3 => Dash::Dotted,
                _ => Dash::Dashed,
            };
            if c[4].is_finite() && c[4] > 0.0 {
                line.width = (c[4] as f32).min(4.0);
            }
            line
        })
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use tradoor_render::chart::AlertLine;
    use tradoor_render::color::Color;

    #[test]
    fn alert_lines_read_their_style_off_the_flat_array() {
        let lines = alert_lines(&[7.0, 84_345.0, 0.0, 0.0, 0.0, 8.0, 84_000.0, f64::from(0xf236_4580_u32), 1.0, 2.0]);
        assert_eq!(lines[0], AlertLine::at(7, 84_345.0), "nothing set: the default line");
        assert_eq!(lines[1].color, Some(Color { r: 0xf2, g: 0x36, b: 0x45, a: 0x80 }));
        assert_eq!((lines[1].dash, lines[1].width), (Dash::Solid, 2.0));
        assert!(alert_lines(&[7.0, 84_345.0]).is_empty(), "the old two-number form is not misread");
    }
}

