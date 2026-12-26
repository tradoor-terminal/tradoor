//! A frame: coloured triangles for the GPU layer, text for the 2D layer.

use crate::color::Color;

#[derive(Clone, Copy, Debug, PartialEq, Default)]
pub struct Rect {
    pub x: f32,
    pub y: f32,
    pub w: f32,
    pub h: f32,
}

impl Rect {
    pub fn contains(&self, x: f32, y: f32) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }

    pub fn right(&self) -> f32 {
        self.x + self.w
    }

    pub fn bottom(&self) -> f32 {
        self.y + self.h
    }
}

/// A run of triangles sharing one clip rectangle.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Batch {
    pub first: u32,
    pub count: u32,
    pub clip: Option<Rect>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Align {
    Left,
    Center,
    Right,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Baseline {
    Top,
    Middle,
    Bottom,
}

#[derive(Clone, Debug, PartialEq)]
pub struct TextCmd {
    pub x: f32,
    pub y: f32,
    pub text: String,
    pub color: Color,
    pub align: Align,
    pub baseline: Baseline,
    pub size: f32,
    /// A filled box behind the text, the way an axis badge is drawn.
    pub background: Option<Color>,
    /// A box with soft corners and more room: a position's label.
    pub soft: bool,
    /// In bold whatever the theme says: a fill badge's B or S.
    pub bold: bool,
    pub clip: Option<Rect>,
}

/// A badge the platform draws for us — the venue's own mark, whose artwork the
/// engine never holds. Only where, how big, and how strongly it shows.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct IconCmd {
    /// Centre of the square the mark is drawn in.
    pub x: f32,
    pub y: f32,
    pub size: f32,
    pub alpha: u8,
    /// Which mark: the platform numbers them, the engine only passes it on.
    pub mark: u8,
    pub clip: Option<Rect>,
}

/// An upright or level dashed line, for a 2D canvas to stroke: hundreds of dashes filled as one path cost
/// the browser's graphics process more than the rest of the layer together.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Stroke {
    /// Its ends, x and y, on the middle of the device pixels it covers.
    pub from: (f32, f32),
    pub to: (f32, f32),
    pub width: f32,
    pub dash: f32,
    pub gap: f32,
    pub color: Color,
}

#[derive(Debug, Default, Clone)]
pub struct Frame {
    pub width: f32,
    pub height: f32,
    pub dpr: f32,
    pub background: Color,
    /// x, y per vertex, CSS pixels.
    pub positions: Vec<f32>,
    /// r, g, b, a per vertex.
    pub colors: Vec<[u8; 4]>,
    pub batches: Vec<Batch>,
    pub texts: Vec<TextCmd>,
    pub icons: Vec<IconCmd>,
    /// Its dashed lines, under all the rest, where `stroked`.
    pub strokes: Vec<Stroke>,
    /// For a 2D canvas: dashed lines, all upright or level, are kept as lines rather than as a rectangle a dash.
    pub stroked: bool,
    /// Soften slanted drawing lines with a one-pixel fade at their edges. For a
    /// GPU surface, where multisampling alone leaves a thin slanted line
    /// stepped and beaded; a 2D canvas smooths its own edges, and fills a
    /// triangle in one colour, so it is not asked.
    pub smooth: bool,
}

/// Upright marks a pixel or so wide, one a bar. Zoomed out so far that several bars stand on one
/// pixel column (`crowded`), theirs are drawn as one, as far as they reach together and in the
/// colour of the last that reached further: a screen of thirty thousand bars has two thousand columns.
#[derive(Default)]
pub struct Marks {
    crowded: bool,
    x: f32,
    top: f32,
    bottom: f32,
    width: f32,
    color: Color,
}

impl Marks {
    pub fn new(crowded: bool) -> Self {
        Self { crowded, ..Self::default() }
    }

    pub fn add(&mut self, f: &mut Frame, x: f32, y0: f32, y1: f32, width: f32, color: Color) {
        let (top, bottom) = (y0.min(y1), y0.max(y1));
        if self.crowded && self.width > 0.0 && self.x == x {
            if top < self.top || bottom > self.bottom {
                (self.top, self.bottom, self.color) = (self.top.min(top), self.bottom.max(bottom), color);
            }
            return;
        }
        self.done(f);
        *self = Self { crowded: self.crowded, x, top, bottom, width, color };
    }

    /// The one still held, drawn: at the end of them.
    pub fn done(&mut self, f: &mut Frame) {
        if self.width > 0.0 {
            f.crisp_rect(self.x - self.width / 2.0, self.top, self.width, self.bottom - self.top, self.color);
            self.width = 0.0;
        }
    }
}

impl Frame {
    /// Start a frame, keeping the buffers' capacity from the last one.
    pub fn begin(&mut self, width: f32, height: f32, dpr: f32, background: Color) {
        self.width = width;
        self.height = height;
        self.dpr = dpr.max(0.5);
        self.background = background;
        self.positions.clear();
        self.colors.clear();
        self.batches.clear();
        self.texts.clear();
        self.icons.clear();
        self.strokes.clear();
        self.batches.push(Batch { first: 0, count: 0, clip: None });
    }

    pub fn vertex_count(&self) -> usize {
        self.positions.len() / 2
    }

    pub fn clip(&mut self, clip: Option<Rect>) {
        let first = self.vertex_count() as u32;
        let last = self.batches.last_mut().unwrap();
        if last.clip == clip {
            return;
        }
        if last.count == 0 {
            last.clip = clip;
        } else {
            self.batches.push(Batch { first, count: 0, clip });
        }
    }

    /// The price scale to the left: what was drawn left of `split` (the plot)
    /// moves right by the scale's width, what was right of it (the scale) to the
    /// left edge. A run clipped to one side moves with its clip; an unclipped
    /// triangle by its middle, and one across the whole width stays.
    pub fn swap_sides(&mut self, split: f32) {
        let width = self.width;
        let shift = move |lo: f32, hi: f32| if lo < 1.0 && hi > width - 1.0 { 0.0 } else if lo + hi < split * 2.0 { width - split } else { -split };
        // A clip on one side: the shift for all it holds, the clip moved with it.
        let side = |clip: &mut Option<Rect>| {
            let r = clip.as_mut().filter(|r| r.x >= 1.0 || r.right() <= width - 1.0)?;
            let d = shift(r.x, r.right());
            r.x += d;
            Some(d)
        };
        for b in &mut self.batches {
            let whole = side(&mut b.clip);
            let (from, to) = (b.first as usize * 2, (b.first + b.count) as usize * 2);
            for tri in self.positions[from..to].chunks_exact_mut(6) {
                let d = whole.unwrap_or_else(|| shift(tri[0].min(tri[2]).min(tri[4]), tri[0].max(tri[2]).max(tri[4])));
                tri[0] += d;
                tri[2] += d;
                tri[4] += d;
            }
        }
        for t in &mut self.texts {
            t.x += side(&mut t.clip).unwrap_or_else(|| {
                let d = shift(t.x, t.x);
                // The canvas's edge cut a label half off the plot; now the scale would show the rest.
                if d > 0.0 && t.clip.is_none() {
                    t.clip = Some(Rect { x: width - split, y: 0.0, w: split, h: self.height });
                }
                d
            });
        }
        for i in &mut self.icons {
            i.x += side(&mut i.clip).unwrap_or_else(|| shift(i.x, i.x));
        }
        for s in &mut self.strokes {
            let d = shift(s.from.0, s.to.0);
            s.from.0 += d;
            s.to.0 += d;
        }
    }

    fn vertex(&mut self, x: f32, y: f32, c: Color) {
        self.positions.extend_from_slice(&[x, y]);
        self.ink(c);
    }

    pub fn triangle(&mut self, a: (f32, f32), b: (f32, f32), c: (f32, f32), color: Color) {
        if color.a > 0 {
            self.positions.extend_from_slice(&[a.0, a.1, b.0, b.1, c.0, c.1]);
            self.ink(color);
        }
    }

    fn quad(&mut self, a: (f32, f32), b: (f32, f32), c: (f32, f32), d: (f32, f32), color: Color) {
        if color.a > 0 {
            self.four(a, b, c, d);
            self.ink(color);
        }
    }

    /// Four corners as two triangles, `b` and `c` the ones they share, their colour still to come (`ink`).
    fn four(&mut self, a: (f32, f32), b: (f32, f32), c: (f32, f32), d: (f32, f32)) {
        self.positions.extend_from_slice(&[a.0, a.1, b.0, b.1, c.0, c.1, b.0, b.1, d.0, d.1, c.0, c.1]);
    }

    /// The colour of the corners stored without one yet: a line's or a shade's thousands in one go.
    fn ink(&mut self, c: Color) {
        let n = self.vertex_count();
        self.batches.last_mut().unwrap().count += (n - self.colors.len()) as u32;
        self.colors.resize(n, [c.r, c.g, c.b, c.a]);
    }

    pub fn rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: Color) {
        if w <= 0.0 || h <= 0.0 {
            return;
        }
        self.quad((x, y), (x + w, y), (x, y + h), (x + w, y + h), color);
    }

    /// A rectangle fading from `top` at its upper edge to `bottom` at its lower.
    pub fn gradient_rect(&mut self, x: f32, y: f32, w: f32, h: f32, top: Color, bottom: Color) {
        if w <= 0.0 || h <= 0.0 {
            return;
        }
        for (a, b, c) in [((x, y, top), (x + w, y, top), (x, y + h, bottom)), ((x + w, y, top), (x + w, y + h, bottom), (x, y + h, bottom))] {
            self.vertex(a.0, a.1, a.2);
            self.vertex(b.0, b.1, b.2);
            self.vertex(c.0, c.1, c.2);
        }
    }

    pub fn snap(&self, v: f32) -> f32 {
        (v * self.dpr).round() / self.dpr
    }

    /// Edges snapped to device pixels, so a one-pixel line is one device row
    /// rather than two half-covered ones.
    pub fn crisp_rect(&mut self, x: f32, y: f32, w: f32, h: f32, color: Color) {
        let min = 1.0 / self.dpr;
        let (x0, y0) = (self.snap(x), self.snap(y));
        let (x1, y1) = (self.snap(x + w), self.snap(y + h));
        self.rect(x0, y0, (x1 - x0).max(min), (y1 - y0).max(min), color);
    }

    pub fn hline(&mut self, x0: f32, x1: f32, y: f32, width: f32, color: Color) {
        let w = width.max(1.0 / self.dpr);
        self.crisp_rect(x0.min(x1), y - w / 2.0, (x1 - x0).abs(), w, color);
    }

    pub fn vline(&mut self, x: f32, y0: f32, y1: f32, width: f32, color: Color) {
        let w = width.max(1.0 / self.dpr);
        self.crisp_rect(x - w / 2.0, y0.min(y1), w, (y1 - y0).abs(), color);
    }

    pub fn line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, width: f32, color: Color) {
        if color.a > 0 {
            self.lay((x0, y0), (x1, y1), width);
            self.ink(color);
        }
    }

    /// The corners of a line, its colour still to come (`ink`).
    fn lay(&mut self, (x0, y0): (f32, f32), (x1, y1): (f32, f32), width: f32) {
        let (dx, dy) = (x1 - x0, y1 - y0);
        // Pixels, whose squares fit: `hypot` guards against those that do not, at several times the cost.
        // Straight up or down, as most of a line zoomed far out: its own length.
        let len = if dx == 0.0 { dy.abs() } else { (dx * dx + dy * dy).sqrt() };
        if len == 0.0 || !len.is_finite() || self.beyond((x0, y0), (x1, y1), width) {
            return;
        }
        let (nx, ny) = (-dy / len * width / 2.0, dx / len * width / 2.0);
        self.four((x0 + nx, y0 + ny), (x1 + nx, y1 + ny), (x0 - nx, y0 - ny), (x1 - nx, y1 - ny));
    }

    /// A line with soft edges where `smooth` is on and it is slanted; see `smooth`.
    pub fn smooth_line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, width: f32, color: Color) {
        let (dx, dy) = (x1 - x0, y1 - y0);
        let len = dx.hypot(dy);
        if !self.smooth || dx == 0.0 || dy == 0.0 || len == 0.0 || !len.is_finite() {
            self.line(x0, y0, x1, y1, width, color);
            return;
        }
        if self.beyond((x0, y0), (x1, y1), width) {
            return;
        }
        // One device pixel of fade each side, taken from the solid core so the
        // line covers as much as it did: core + two half-covered fades = width.
        let fade = 1.0 / self.dpr;
        let solid = if width >= fade { color } else { color.with_alpha((f32::from(color.a) * width / fade) as u8) };
        let core = ((width - fade) / 2.0).max(0.0);
        let (ux, uy) = (-dy / len, dx / len);
        if core > 0.0 {
            self.line(x0, y0, x1, y1, core * 2.0, solid);
        }
        let clear = solid.with_alpha(0);
        for side in [1.0f32, -1.0] {
            let (ix, iy) = (ux * core * side, uy * core * side);
            let (ox, oy) = (ux * (core + fade) * side, uy * (core + fade) * side);
            let (a, b) = ((x0 + ix, y0 + iy), (x1 + ix, y1 + iy));
            let (c, d) = ((x0 + ox, y0 + oy), (x1 + ox, y1 + oy));
            self.vertex(a.0, a.1, solid);
            self.vertex(b.0, b.1, solid);
            self.vertex(c.0, c.1, clear);
            self.vertex(b.0, b.1, solid);
            self.vertex(d.0, d.1, clear);
            self.vertex(c.0, c.1, clear);
        }
    }

    /// `dashed_line` with `smooth_line`'s edges.
    pub fn smooth_dashed_line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, width: f32, color: Color, dash: f32, gap: f32) {
        let len = (x1 - x0).hypot(y1 - y0);
        if !self.smooth || x0 == x1 || y0 == y1 || len == 0.0 || !len.is_finite() {
            self.dashed_line(x0, y0, x1, y1, width, color, dash, gap);
            return;
        }
        let (ux, uy) = ((x1 - x0) / len, (y1 - y0) / len);
        let Some((mut d, end)) = self.dashes_shown((x0, y0), (x1, y1), len, width, dash + gap) else { return };
        while d < end {
            let e = (d + dash).min(len);
            self.smooth_line(x0 + ux * d, y0 + uy * d, x0 + ux * e, y0 + uy * e, width, color);
            d += dash + gap;
        }
    }

    pub fn dashed_line(&mut self, x0: f32, y0: f32, x1: f32, y1: f32, width: f32, color: Color, dash: f32, gap: f32) {
        let len = (x1 - x0).hypot(y1 - y0);
        if len == 0.0 || !len.is_finite() {
            return;
        }
        if self.stroked {
            let w = width.max(1.0 / self.dpr);
            // Its edges on device pixels, as `crisp_rect` puts them.
            let middle = |v: f32| (self.snap(v - w / 2.0) + self.snap(v + w / 2.0)) / 2.0;
            let (from, to) = if x0 == x1 { ((middle(x0), y0), (middle(x0), y1)) } else { ((x0, middle(y0)), (x1, middle(y0))) };
            self.strokes.push(Stroke { from, to, width: self.snap(w).max(1.0 / self.dpr), dash, gap, color });
            return;
        }
        let (ux, uy) = ((x1 - x0) / len, (y1 - y0) / len);
        let horizontal = y0 == y1;
        let Some((mut d, end)) = self.dashes_shown((x0, y0), (x1, y1), len, width, dash + gap) else { return };
        while d < end {
            let e = (d + dash).min(len);
            if horizontal {
                self.hline(x0 + ux * d, x0 + ux * e, y0, width, color);
            } else if x0 == x1 {
                self.vline(x0, y0 + uy * d, y0 + uy * e, width, color);
            } else {
                self.line(x0 + ux * d, y0 + uy * d, x0 + ux * e, y0 + uy * e, width, color);
            }
            d += dash + gap;
        }
    }

    /// Both ends past the same edge of the frame, by more than `width`: nothing
    /// of the line between them shows. A brush stroke or path drawn on a longer
    /// chart runs thousands of segments off a minute chart's edges.
    fn beyond(&self, a: (f32, f32), b: (f32, f32), width: f32) -> bool {
        if self.width <= 0.0 || self.height <= 0.0 {
            return false;
        }
        let (lo_x, hi_x, lo_y, hi_y) = (-width, self.width + width, -width, self.height + width);
        (a.0 < lo_x && b.0 < lo_x) || (a.0 > hi_x && b.0 > hi_x) || (a.1 < lo_y && b.1 < lo_y) || (a.1 > hi_y && b.1 > hi_y)
    }

    /// Where along a dashed line, from its start, the dashes on the frame run:
    /// from the first whole dash at its edge — so the pattern stays where it is
    /// as the line moves — to where it leaves. A channel drawn days long on a
    /// minute chart reaches a hundred thousand pixels past the frame, and was
    /// dashed all the way, every frame.
    fn dashes_shown(&self, (x0, y0): (f32, f32), (x1, y1): (f32, f32), len: f32, width: f32, period: f32) -> Option<(f32, f32)> {
        if self.width <= 0.0 || self.height <= 0.0 || period <= 0.0 {
            return Some((0.0, len));
        }
        let m = width + period;
        // Liang–Barsky: the share of the line, 0 to 1, inside the frame and a margin.
        let (dx, dy) = (x1 - x0, y1 - y0);
        let (mut t0, mut t1) = (0.0f32, 1.0f32);
        for (p, q) in [(-dx, x0 + m), (dx, self.width + m - x0), (-dy, y0 + m), (dy, self.height + m - y0)] {
            if p == 0.0 {
                if q < 0.0 {
                    return None;
                }
            } else {
                let r = q / p;
                if p < 0.0 {
                    t0 = t0.max(r);
                } else {
                    t1 = t1.min(r);
                }
            }
        }
        (t0 < t1).then(|| ((t0 * len / period).floor() * period, t1 * len))
    }

    /// A line's points where more than two of them fall on each pixel column, less those that would not
    /// show: of a column the furthest up and down, in the order they come. None: as few as they come.
    fn thinned(&self, points: &[(f32, f32)]) -> Option<Vec<(f32, f32)>> {
        let (first, last) = (points.first()?, points.last()?);
        if points.len() as f32 <= 2.0 + 2.1 * self.dpr * (last.0 - first.0).abs() {
            return None;
        }
        let column = |p: (f32, f32)| (p.0 * self.dpr) as i32;
        let mut out: Vec<(f32, f32)> = Vec::with_capacity(4096);
        for &p in points {
            // A column's furthest up and down, in the order they come: its third point takes the place of one, or
            // lies between them.
            if let [_, .., a, b] = &mut out[..]
                && column(*a) == column(p)
                && column(*b) == column(p)
            {
                let way = b.1 - a.1;
                if (p.1 - b.1) * way >= 0.0 {
                    *b = p;
                } else if (p.1 - a.1) * way < 0.0 {
                    (*a, *b) = (*b, p);
                }
                continue;
            }
            out.push(p);
        }
        if out.last() != Some(last) {
            out.push(*last);
        }
        Some(out)
    }

    pub fn polyline(&mut self, points: &[(f32, f32)], width: f32, color: Color) {
        if color.a == 0 {
            return;
        }
        let fewer = self.thinned(points);
        let points = fewer.as_deref().unwrap_or(points);
        for (i, w) in points.windows(2).enumerate() {
            let (a, b) = (w[0], w[1]);
            // Pixel columns side by side, each a stroke up or down: where the next passes the end of this one,
            // what joins them lies under the two. Half the triangles of a line zoomed far out.
            if a.0 < b.0
                && b.0 - a.0 <= width.min(1.0)
                && i > 0
                && points[i - 1].0 == a.0
                && let Some(c) = points.get(i + 2).filter(|c| c.0 == b.0)
                && a.1 >= b.1.min(c.1) - 0.25
                && a.1 <= b.1.max(c.1) + 0.25
            {
                continue;
            }
            self.lay(a, b, width);
        }
        self.ink(color);
        // Squares at the joints fill the notch a thick line leaves at each turn.
        if width > 1.5 && points.len() > 2 {
            for &p in &points[1..points.len() - 1] {
                if !self.beyond(p, p, width) {
                    self.rect(p.0 - width / 2.0, p.1 - width / 2.0, width, width, color);
                }
            }
        }
    }

    /// A stroke as one band, each stretch of it meeting the next edge to edge:
    /// no piece laid over another, so a see-through colour (a highlighter's)
    /// is as even along it as across it.
    pub fn ribbon(&mut self, points: &[(f32, f32)], width: f32, color: Color) {
        let n = points.len();
        if n < 2 {
            return;
        }
        let half = width / 2.0;
        let edge = |i: usize| {
            let (p, q) = (points[i.saturating_sub(1)], points[(i + 1).min(n - 1)]);
            let (dx, dy) = (q.0 - p.0, q.1 - p.1);
            let len = dx.hypot(dy).max(f32::EPSILON);
            let (nx, ny) = (-dy / len * half, dx / len * half);
            let c = points[i];
            ((c.0 + nx, c.1 + ny), (c.0 - nx, c.1 - ny))
        };
        let mut last = edge(0);
        for i in 1..n {
            let next = edge(i);
            self.triangle(last.0, last.1, next.0, color);
            self.triangle(next.0, last.1, next.1, color);
            last = next;
        }
    }

    /// A line through `points`, its dashes running on across the corners: bars
    /// closer together than a dash would otherwise draw it solid.
    pub fn dashed_polyline(&mut self, points: &[(f32, f32)], width: f32, color: Color, dash: f32, gap: f32) {
        let (mut on, mut left) = (true, dash);
        let fewer = self.thinned(points);
        for w in fewer.as_deref().unwrap_or(points).windows(2) {
            let (dx, dy) = (w[1].0 - w[0].0, w[1].1 - w[0].1);
            let len = dx.hypot(dy);
            if len <= 0.0 || !len.is_finite() {
                continue;
            }
            let (ux, uy) = (dx / len, dy / len);
            let mut d = 0.0;
            while d < len {
                let step = left.min(len - d);
                if on {
                    self.line(w[0].0 + ux * d, w[0].1 + uy * d, w[0].0 + ux * (d + step), w[0].1 + uy * (d + step), width, color);
                }
                d += step;
                left -= step;
                if left <= 0.0 {
                    on = !on;
                    left = if on { dash } else { gap };
                }
            }
        }
    }

    /// A band between two lines sampled at the same x positions.
    pub fn band(&mut self, upper: &[(f32, f32)], lower: &[(f32, f32)], color: Color) {
        if color.a == 0 {
            return;
        }
        let n = upper.len().min(lower.len());
        let mut j = 0;
        for i in 1..n {
            // Of points closer together than two a pixel, one a pixel.
            if i + 1 < n && (upper[i].0 - upper[j].0).abs() * self.dpr < 0.95 && (upper[i].0 - upper[i - 1].0).abs() * self.dpr < 0.48 {
                continue;
            }
            self.four(upper[j], lower[j], upper[i], lower[i]);
            j = i;
        }
        self.ink(color);
    }

    pub fn circle(&mut self, cx: f32, cy: f32, r: f32, color: Color) {
        // Eight sides read as an octagon past a few pixels across.
        let segments = ((r * 4.0) as usize).clamp(8, 40);
        let turn = rotation(segments);
        let mut at = (1.0, 0.0);
        for _ in 0..segments {
            let next = rotated(at, turn);
            self.triangle((cx, cy), (cx + r * at.0, cy + r * at.1), (cx + r * next.0, cy + r * next.1), color);
            at = next;
        }
    }

    /// A circle's outline, for marking the one under the pointer.
    pub fn ring(&mut self, cx: f32, cy: f32, r: f32, width: f32, color: Color) {
        let segments = ((r * 4.0) as usize).clamp(8, 40);
        let turn = rotation(segments);
        let (inner, outer) = ((r - width / 2.0).max(0.1), r + width / 2.0);
        let mut at = (1.0f32, 0.0f32);
        for _ in 0..segments {
            let next = rotated(at, turn);
            let ((c0, s0), (c1, s1)) = (at, next);
            self.triangle((cx + inner * c0, cy + inner * s0), (cx + outer * c0, cy + outer * s0), (cx + outer * c1, cy + outer * s1), color);
            self.triangle((cx + inner * c0, cy + inner * s0), (cx + outer * c1, cy + outer * s1), (cx + inner * c1, cy + inner * s1), color);
            at = next;
        }
    }

    pub fn stroke_rect(&mut self, x: f32, y: f32, w: f32, h: f32, width: f32, color: Color) {
        let (l, r, t, b) = (x.min(x + w), x.max(x + w), y.min(y + h), y.max(y + h));
        self.hline(l, r, t, width, color);
        self.hline(l, r, b, width, color);
        self.vline(l, t, b, width, color);
        self.vline(r, t, b, width, color);
    }

    #[allow(clippy::too_many_arguments)]
    pub fn text(&mut self, x: f32, y: f32, text: impl Into<String>, color: Color, align: Align, baseline: Baseline, size: f32, background: Option<Color>, clip: Option<Rect>) {
        self.texts.push(TextCmd { x, y, text: text.into(), color, align, baseline, size, background, soft: false, bold: false, clip });
    }

    /// Text in a box of its own, with soft corners: a position's label.
    #[allow(clippy::too_many_arguments)]
    pub fn boxed(&mut self, x: f32, y: f32, text: impl Into<String>, color: Color, align: Align, baseline: Baseline, size: f32, background: Color, clip: Option<Rect>) {
        self.texts.push(TextCmd { x, y, text: text.into(), color, align, baseline, size, background: Some(background), soft: true, bold: false, clip });
    }

    /// Empties those of the first `written` texts that reach into `b`, whole: half a number says
    /// another number. `share` is the font's character width for its size.
    pub fn clear_texts(&mut self, written: usize, b: Rect, share: f32) {
        for t in self.texts.iter_mut().take(written) {
            // Where its middle is from the point it is set at, in sizes, and its left, in widths.
            let y = t.y + (0.5 - 0.5 * f32::from(t.baseline as u8)) * t.size;
            // Most are of other rows: their width is not asked for.
            if (y - b.y - b.h / 2.0).abs() < (b.h + t.size) / 2.0 {
                let w = t.text.chars().count() as f32 * t.size * share;
                let x = t.x - 0.5 * f32::from(t.align as u8) * w;
                if x + w > b.x && x < b.right() {
                    t.text.clear();
                }
            }
        }
    }

    pub fn icon(&mut self, x: f32, y: f32, size: f32, alpha: u8, mark: u8, clip: Option<Rect>) {
        if alpha == 0 || size <= 0.0 {
            return;
        }
        self.icons.push(IconCmd { x, y, size, alpha, mark, clip });
    }
}

/// Cosine and sine of a turn in `segments` steps, from their series: a circle is
/// never cut into fewer than eight, where they are good to a millionth, and the
/// library's trigonometry weighs 8 kB of wasm for handling any angle at all.
fn rotation(segments: usize) -> (f32, f32) {
    let x = std::f32::consts::TAU / segments as f32;
    let x2 = x * x;
    (1.0 - x2 / 2.0 * (1.0 - x2 / 12.0 * (1.0 - x2 / 30.0)), x * (1.0 - x2 / 6.0 * (1.0 - x2 / 20.0 * (1.0 - x2 / 42.0))))
}

fn rotated((c, s): (f32, f32), (dc, ds): (f32, f32)) -> (f32, f32) {
    (c * dc - s * ds, s * dc + c * ds)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn swapping_sides_puts_the_scale_left_and_keeps_full_width_runs() {
        let mut f = Frame::default();
        f.begin(100.0, 50.0, 1.0, Color::rgba(0xff));
        f.rect(0.0, 0.0, 100.0, 1.0, Color::rgba(0xffffffff));
        f.clip(Some(Rect { x: 0.0, y: 0.0, w: 80.0, h: 50.0 }));
        f.rect(70.0, 10.0, 20.0, 5.0, Color::rgba(0xffffffff));
        f.clip(None);
        f.rect(82.0, 20.0, 16.0, 5.0, Color::rgba(0xffffffff));
        f.swap_sides(80.0);
        let xs = |v: usize| f.positions[v * 2];
        assert_eq!((xs(0), xs(1)), (0.0, 100.0), "the full-width line stays");
        assert_eq!(xs(6), 90.0, "the plot's run moves by the scale's width");
        assert_eq!(f.batches[1].clip.map(|r| r.x), Some(20.0));
        assert_eq!(xs(12), 2.0, "the scale's label to the left edge");
    }

    #[test]
    fn a_line_of_many_points_a_pixel_keeps_each_columns_furthest() {
        let mut f = Frame::default();
        f.begin(100.0, 1000.0, 2.0, Color::hex(0));
        let points: Vec<(f32, f32)> = (0..20_000).map(|i| (i as f32 / 200.0, ((i * 7919) % 1009) as f32)).collect();
        let fewer = f.thinned(&points).unwrap();
        assert!(fewer.len() <= 402, "{}", fewer.len());
        assert_eq!((fewer[0], fewer.last()), (points[0], points.last()));
        let ends = |of: &[(f32, f32)], c: i32| of.iter().filter(|p| (p.0 * 2.0) as i32 == c).fold((f32::MAX, f32::MIN), |m, p| (m.0.min(p.1), m.1.max(p.1)));
        for c in 0..200 {
            assert_eq!(ends(&fewer, c), ends(&points, c), "column {c}");
        }
        assert!(fewer.windows(2).all(|w| w[0].0 <= w[1].0), "in the order they come");
        let sparse: Vec<(f32, f32)> = points.iter().step_by(100).copied().collect();
        assert_eq!(f.thinned(&sparse), None, "few enough to draw as they are");
    }

    #[test]
    fn strokes_side_by_side_that_touch_are_not_joined() {
        let white = Color::hex(0xffffff);
        let lines = |points: &[(f32, f32)]| {
            let mut f = Frame::default();
            f.begin(100.0, 100.0, 1.0, Color::hex(0));
            let before = f.positions.len();
            f.polyline(points, 1.0, white);
            f.positions.len() - before
        };
        let one = lines(&[(10.0, 10.0), (10.0, 40.0)]);
        assert_eq!(lines(&[(10.0, 10.0), (10.0, 40.0), (11.0, 30.0), (11.0, 60.0)]), 2 * one, "the second passes the first's end");
        assert_eq!(lines(&[(10.0, 10.0), (10.0, 40.0), (11.0, 50.0), (11.0, 60.0)]), 3 * one, "a gap between them is joined");
        assert_eq!(lines(&[(10.0, 10.0), (10.0, 40.0), (14.0, 30.0), (14.0, 60.0)]), 3 * one, "and so are two apart");
    }

    #[test]
    fn a_smooth_slanted_line_fades_out_at_its_edges() {
        let mut f = Frame::default();
        f.begin(100.0, 100.0, 1.0, Color::hex(0));
        let white = Color::hex(0xffffff);
        f.smooth_line(10.0, 10.0, 90.0, 60.0, 2.0, white);
        assert_eq!(f.vertex_count(), 6, "plain until asked");

        f.begin(100.0, 100.0, 1.0, Color::hex(0));
        f.smooth = true;
        f.smooth_line(10.0, 10.0, 90.0, 60.0, 2.0, white);
        assert_eq!(f.vertex_count(), 18, "a core and a fade each side");
        let clear = f.colors.iter().filter(|c| c[3] == 0).count();
        assert_eq!(clear, 6, "the fades' outer edges are transparent");
        f.begin(100.0, 100.0, 1.0, Color::hex(0));
        f.smooth_line(10.0, 50.0, 90.0, 50.0, 2.0, white);
        assert_eq!(f.vertex_count(), 6, "a level line is crisp already");
    }

    #[test]
    fn a_dashed_line_far_past_the_frame_is_dashed_only_where_it_shows() {
        let white = Color::hex(0xffffff);
        let dashes = |f: &mut Frame, x0: f32, y0: f32, x1: f32, y1: f32| {
            f.begin(1_000.0, 500.0, 1.0, Color::hex(0));
            f.dashed_line(x0, y0, x1, y1, 1.0, white, 6.0, 4.0);
            f.vertex_count() / 6
        };
        let mut f = Frame::default();
        assert_eq!(dashes(&mut f, 0.0, 100.0, 1_000.0, 120.0), 101, "a line across the frame, dashed end to end");
        // Two hundred thousand pixels long, from far off the left: what shows is dashed, not the rest.
        let long = dashes(&mut f, -199_000.0, 100.0, 1_000.0, 120.0);
        assert!((100..=104).contains(&long), "{long} dashes");
        assert_eq!(dashes(&mut f, -5_000.0, -50.0, -10.0, -40.0), 0, "a line wholly off the frame draws nothing");
        // The pattern keeps its place along the line: a dash starts on a multiple of dash and gap from its start.
        f.begin(1_000.0, 500.0, 1.0, Color::hex(0));
        f.dashed_line(-1_005.0, 100.0, 1_000.0, 100.0, 1.0, white, 6.0, 4.0);
        let first = f.positions.chunks(2).map(|p| p[0]).fold(f32::INFINITY, f32::min);
        assert!(((first + 1_005.0) % 10.0).abs() < 1e-3, "starts at {first}");
    }

    #[test]
    fn a_path_draws_only_the_segments_on_the_frame() {
        let mut f = Frame::default();
        f.begin(1_000.0, 500.0, 1.0, Color::hex(0));
        // Ten thousand points from far off the left to the middle of the frame.
        let points: Vec<(f32, f32)> = (0..10_000).map(|i| (-99_500.0 + i as f32 * 10.0, 200.0 + (i % 7) as f32)).collect();
        f.polyline(&points, 2.0, Color::hex(0xffffff));
        // Quads: a segment each, and a square at each joint between.
        let quads = f.vertex_count() / 6;
        assert!((95..=105).contains(&quads), "{quads} drawn, of 9,999 segments and 9,998 joints");
    }

    #[test]
    fn batches_split_on_clip_changes_only() {
        let mut f = Frame::default();
        f.begin(100.0, 100.0, 2.0, Color::hex(0));
        f.rect(0.0, 0.0, 10.0, 10.0, Color::hex(0xffffff));
        f.clip(Some(Rect { x: 0.0, y: 0.0, w: 50.0, h: 50.0 }));
        f.clip(Some(Rect { x: 0.0, y: 0.0, w: 50.0, h: 50.0 }));
        f.rect(0.0, 0.0, 10.0, 10.0, Color::hex(0xffffff));
        f.rect(0.0, 0.0, 10.0, 10.0, Color::TRANSPARENT);
        assert_eq!(f.batches.len(), 2);
        assert_eq!((f.batches[0].count, f.batches[1].first, f.batches[1].count), (6, 6, 6));
        assert_eq!(f.colors.len() * 2, f.positions.len());
    }

    #[test]
    fn crisp_rects_land_on_device_pixels() {
        let mut f = Frame::default();
        f.begin(100.0, 100.0, 2.0, Color::hex(0));
        f.crisp_rect(10.3, 5.1, 0.1, 3.0, Color::hex(0xffffff));
        for v in &f.positions {
            assert_eq!((v * 2.0).fract(), 0.0, "{v} is not on a device pixel");
        }
    }
}
