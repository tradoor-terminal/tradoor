//! The text layer: a 2D canvas over the GPU one.

use tradoor_render::{Align, Baseline, Color, Frame, Rect};
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{OffscreenCanvas, OffscreenCanvasRenderingContext2d as Ctx, Path2d};

/// One filled path of the venue's mark, with the group transform it sits under.
struct MarkPath {
    path: Path2d,
    fill: String,
    tx: f64,
    ty: f64,
    scale: f64,
}

/// An exchange's mark: its paths, and the side of the square they are drawn in.
#[derive(Default)]
struct Mark {
    paths: Vec<MarkPath>,
    size: f64,
}

/// Words of the chart's own as few as this are written on the layer over it.
const FEW_WORDS: usize = 64;

pub struct TextLayer {
    canvas: OffscreenCanvas,
    ctx: Ctx,
    /// Numbered as the page numbers exchanges; a liquidation names its mark by index.
    marks: Vec<Mark>,
    /// Every text in bold, as the theme asks.
    pub bold: bool,
    /// How far under a font's own middle a digit's is, for each pixel of its size: text set by its middle
    /// stands in the middle of its box, whatever the font. 0 until `centre`d.
    pub middle: f32,
    /// Nothing is on it: most charts have no words of their own, and it is then not wiped with every price.
    blank: bool,
}

fn font(size: f32, bold: bool) -> String {
    format!("{}{}px ui-monospace, SFMono-Regular, Menlo, Consolas, \"Liberation Mono\", monospace", if bold { "bold " } else { "" }, tradoor_core::format::plain(f64::from(size)))
}

impl TextLayer {
    pub fn new(canvas: OffscreenCanvas) -> Result<Self, JsValue> {
        let ctx: Ctx = canvas.get_context("2d")?.ok_or("2D canvas is not available")?.dyn_into()?;
        Ok(Self { canvas, ctx, marks: Vec::new(), bold: false, middle: 0.0, blank: false })
    }

    /// Exchange `index`'s mark, one path a line as `tx|ty|scale|fill|d`. An
    /// empty spec clears it, and a path the browser cannot parse is left out.
    pub fn set_mark(&mut self, index: u8, box_size: f32, spec: &str) {
        let index = usize::from(index);
        if self.marks.len() <= index {
            self.marks.resize_with(index + 1, Mark::default);
        }
        let paths = spec
            .lines()
            .filter_map(|line| {
                let mut parts = line.splitn(5, '|');
                let tx = tradoor_core::format::parse_number(parts.next()?)?;
                let ty = tradoor_core::format::parse_number(parts.next()?)?;
                let scale = tradoor_core::format::parse_number(parts.next()?)?;
                let fill = parts.next()?.to_string();
                let path = Path2d::new_with_path_string(parts.next()?).ok()?;
                Some(MarkPath { path, fill, tx, ty, scale })
            })
            .collect();
        self.marks[index] = Mark { paths, size: f64::from(box_size).max(1.0) };
    }

    /// The exchange marks on the liquidation feed's rows.
    fn draw_marks(&self, frame: &Frame) {
        let ctx = &self.ctx;
        for icon in &frame.icons {
            let Some(mark) = self.marks.get(usize::from(icon.mark)).filter(|m| !m.paths.is_empty()) else { continue };
            ctx.save();
            if let Some(c) = icon.clip {
                ctx.begin_path();
                ctx.rect(f64::from(c.x), f64::from(c.y), f64::from(c.w), f64::from(c.h));
                ctx.clip();
            }
            ctx.set_global_alpha(f64::from(icon.alpha) / 255.0);
            let size = f64::from(icon.size);
            let _ = ctx.translate(f64::from(icon.x) - size / 2.0, f64::from(icon.y) - size / 2.0);
            let _ = ctx.scale(size / mark.size, size / mark.size);
            for p in &mark.paths {
                ctx.save();
                let _ = ctx.translate(p.tx, p.ty);
                let _ = ctx.scale(p.scale, p.scale);
                ctx.set_fill_style_str(&p.fill);
                ctx.fill_with_path_2d(&p.path);
                ctx.restore();
            }
            ctx.restore();
        }
        ctx.set_global_alpha(1.0);
    }

    /// Axis labels are monospace, so one glyph's width sizes every label.
    pub fn char_width(&self, size: f32) -> f32 {
        self.ctx.set_font(&font(size, self.bold));
        self.ctx.measure_text("0").map_or(size * 0.6, |m| m.width() as f32)
    }

    pub fn centre(&mut self) {
        self.ctx.set_font(&font(100.0, self.bold));
        // The digit's top over the font's middle, and over the line it stands on: its own middle is half that down.
        let top = |from: &str| {
            self.ctx.set_text_baseline(from);
            self.ctx.measure_text("0").map_or(0.0, |m| m.actual_bounding_box_ascent()) as f32
        };
        let off = (top("middle") - top("alphabetic") / 2.0) / 100.0;
        // A browser that does not measure it says no number.
        self.middle = if off.abs() < 0.5 { off } else { 0.0 };
    }

    /// The chart's own words. False: so few that the layer over the chart is to write them with its own, and this
    /// canvas is left blank: one of the whole screen more, wiped and shown with every frame, costs the browser far more.
    /// `tree`: the page may stamp its tree on it (start-tree.ts), so it is wiped all the same, or each frame's stays.
    pub fn draw(&mut self, frame: &Frame, tree: bool) -> bool {
        let few = frame.texts.len() <= FEW_WORDS && frame.icons.is_empty();
        let blank = few && !tree;
        if !(blank && self.blank) {
            self.begin(frame, true);
        }
        self.blank = blank;
        if !few {
            self.texts(frame, None);
            self.draw_marks(frame);
        }
        !few
    }

    /// A frame of its own on this canvas — the crosshair's and the scales', or the
    /// liquidation feed's: its shapes filled here rather than on the GPU, then its text and
    /// marks. Not `clear`ed, it goes over what the canvas holds. `under`: a chart whose words are written first.
    pub fn draw_layer(&mut self, under: Option<&Frame>, frame: &Frame, clear: bool) {
        self.begin(frame, clear);
        if let Some(chart) = under {
            self.texts(chart, None);
        }
        crate::gl::fill_triangles(&self.ctx, frame);
        self.texts(frame, None);
        self.draw_marks(frame);
    }

    /// The feed moved, and nothing under it: its pane alone is wiped and drawn again, the lines and the few
    /// words `over` has there (names by the scale) and then the rows. The words beside it are what costs.
    pub fn draw_feed(&mut self, under: Option<&Frame>, over: &Frame, feed: &Frame) {
        self.begin(feed, false);
        if let Some(pane) = feed.batches.last().and_then(|b| b.clip) {
            // On whole pixels: short of the words beside the pane, and all of its last row, which a new hit rises from.
            let dpr = f64::from(feed.dpr);
            let (up, down) = (|v: f32| (f64::from(v) * dpr).ceil() / dpr, |v: f32| (f64::from(v) * dpr).floor() / dpr);
            let (x, y) = (up(pane.x + 2.0), up(pane.y + 1.0));
            let (w, h) = (down(pane.right() - 2.0) - x, up(pane.bottom()) - y);
            let ctx = &self.ctx;
            ctx.save();
            ctx.begin_path();
            ctx.rect(x, y, w, h);
            ctx.clip();
            ctx.clear_rect(x, y, w, h);
            if let Some(chart) = under {
                self.texts(chart, Some(pane));
            }
            crate::gl::fill_triangles(ctx, over);
            self.texts(over, Some(pane));
            ctx.restore();
        }
        self.draw_layer(None, feed, false);
    }

    /// The canvas at the frame's size and scale, and wiped if `clear`.
    fn begin(&self, frame: &Frame, clear: bool) {
        let (w, h) = ((frame.width * frame.dpr).round().max(1.0) as u32, (frame.height * frame.dpr).round().max(1.0) as u32);
        if self.canvas.width() != w {
            self.canvas.set_width(w);
        }
        if self.canvas.height() != h {
            self.canvas.set_height(h);
        }
        let dpr = f64::from(frame.dpr);
        let _ = self.ctx.set_transform(dpr, 0.0, 0.0, dpr, 0.0, 0.0);
        if clear {
            self.ctx.clear_rect(0.0, 0.0, f64::from(frame.width), f64::from(frame.height));
        }
    }

    /// The frame's text. A canvas's state is costly to change — a font is parsed
    /// again each time it is set, and a clip is a save, a path and a restore — so
    /// texts in a row under the same clip share it, and a font, alignment or
    /// colour is set only when it is not the one already in place. With `pane`, those that reach into it alone.
    fn texts(&self, frame: &Frame, pane: Option<Rect>) {
        let ctx = &self.ctx;
        let mut clip: Option<Rect> = None;
        // What the canvas holds now; none where a restore may have put back another.
        let mut size: Option<(f32, bool)> = None;
        let mut align: Option<Align> = None;
        let mut baseline: Option<Baseline> = None;
        let mut color: Option<Color> = None;
        for t in &frame.texts {
            if pane.is_some_and(|p| t.x < p.x || t.x > p.right() || t.y < p.y - t.size * 0.6 || t.y > p.bottom() + t.size * 0.6) {
                continue;
            }
            // A text whole inside its clip needs none, and each is a save, a path and a restore. A monospace
            // letter is three fifths of its size wide; round one with a box of its own there is the box's margin too.
            let (wide, room) = (t.text.len() as f32 * t.size * 0.61, if t.background.is_some() { 10.0 } else { 1.0 });
            let left = t.x - 0.5 * f32::from(t.align as u8) * wide;
            let own = t.clip.filter(|c| !t.text.is_ascii() || left - room < c.x || left + wide + room > c.right() || t.y - t.size - room < c.y || t.y + t.size + room > c.bottom());
            if own != clip {
                if clip.is_some() {
                    ctx.restore();
                    (size, align, baseline, color) = (None, None, None, None);
                }
                if let Some(c) = own {
                    ctx.save();
                    ctx.begin_path();
                    ctx.rect(f64::from(c.x), f64::from(c.y), f64::from(c.w), f64::from(c.h));
                    ctx.clip();
                }
                clip = own;
            }
            if size != Some((t.size, t.bold)) {
                ctx.set_font(&font(t.size, self.bold || t.bold));
                size = Some((t.size, t.bold));
            }
            if align != Some(t.align) {
                ctx.set_text_align(match t.align {
                    Align::Left => "left",
                    Align::Center => "center",
                    Align::Right => "right",
                });
                align = Some(t.align);
            }
            if baseline != Some(t.baseline) {
                ctx.set_text_baseline(match t.baseline {
                    Baseline::Top => "top",
                    Baseline::Middle => "middle",
                    Baseline::Bottom => "bottom",
                });
                baseline = Some(t.baseline);
            }
            // On whole device pixels: a line's height on the price scale is seldom whole, and words set between
            // two rows of pixels come out soft, smeared over both.
            let snap = |v: f32| f64::from((v * frame.dpr).round() / frame.dpr);
            let (x, y) = (snap(t.x), snap(if t.baseline == Baseline::Middle { t.y + self.middle * t.size } else { t.y }));
            if let Some(bg) = t.background {
                let width = ctx.measure_text(&t.text).map_or(0.0, |m| m.width());
                let left = match t.align {
                    Align::Left => x,
                    Align::Center => x - width / 2.0,
                    Align::Right => x - width,
                };
                let height = f64::from(t.size) + 4.0;
                let top = match t.baseline {
                    Baseline::Top => y - 2.0,
                    Baseline::Middle => y - height / 2.0,
                    Baseline::Bottom => y - height + 2.0,
                };
                // A soft box (a position's) has more room and soft corners: drawn as two crossed
                // rectangles, a corner's pixels short. A plain one is a rectangle.
                ctx.set_fill_style_str(&bg.css());
                if t.soft {
                    let (l, tp, w, h) = (left - 7.0, top - 2.0, width + 14.0, height + 4.0);
                    ctx.fill_rect(l + 2.0, tp, w - 4.0, h);
                    ctx.fill_rect(l, tp + 2.0, w, h - 4.0);
                } else {
                    ctx.fill_rect(left - 3.0, top, width + 6.0, height);
                }
                color = Some(bg);
            }
            if color != Some(t.color) {
                ctx.set_fill_style_str(&t.color.css());
                color = Some(t.color);
            }
            let _ = ctx.fill_text(&t.text, x, y);
        }
        if clip.is_some() {
            ctx.restore();
        }
    }
}
