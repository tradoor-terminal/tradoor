//! The shape layer: every triangle and long line of a frame, drawn in order —
//! on the GPU where the browser gives a worker WebGL2, and with a 2D canvas
//! where it does not (iOS before 17, WebKit without a GPU). The 2D path is
//! slower but draws the same frame, so a chart opens everywhere.

use tradoor_render::{Color, Frame};
use wasm_bindgen::{JsCast, JsValue};
use web_sys::{OffscreenCanvas, WebGl2RenderingContext as GL, WebGlBuffer, WebGlProgram, WebGlShader, WebGlUniformLocation, WebGlVertexArrayObject, WebglLoseContext};

/// The corners of triangles as they come, or with a width the four corners of each stretch of a line, from its
/// points `a` and `b`. A width below zero is the squares that fill the notch a thick line leaves at each turn, none
/// at its ends: `c` is the point after, `z` the one before. Nothing where a point is `GAP`, a break, nor between two
/// strokes side by side where `Frame::polyline` leaves it out.
const VERTEX: &str = "#version 300 es
layout(location=0)in vec2 a;\
layout(location=1)in vec4 color;\
layout(location=2)in vec2 b;\
layout(location=3)in vec2 c;\
layout(location=4)in vec2 z;\
uniform vec2 size;\
uniform float width;\
out vec4 v;\
void main(){\
vec2 p=a,d=b-a;\
if(width!=0.){\
vec2 side=vec2(gl_VertexID&1,gl_VertexID>>1)-.5;\
bool joint=width<0.;\
p=joint?b+side*width:(side.x>0.?b:a)+vec2(-d.y,d.x)/length(d)*side.y*width;\
if(max(max(a.y,b.y),joint?c.y:0.)>9e8||!joint&&(a==b||z.x==a.x&&a.x<b.x&&b.x==c.x&&b.x-a.x<=min(width,1.)&&a.y>=min(b.y,c.y)-.25&&a.y<=max(b.y,c.y)+.25))p=vec2(-9);\
}\
p=p/size*2.-1.;\
gl_Position=vec4(p.x,-p.y,0,1);\
v=color;\
}";

const FRAGMENT: &str = "#version 300 es
precision mediump float;\
in vec4 v;\
out vec4 color;\
void main(){color=v;}";

pub struct Gl {
    canvas: OffscreenCanvas,
    gl: GL,
    program: WebGlProgram,
    vao: WebGlVertexArrayObject,
    positions: WebGlBuffer,
    colors: WebGlBuffer,
    /// `size` and `width`.
    uniforms: [Option<WebGlUniformLocation>; 2],
    /// Long lines' points, and how they are read: a step on a stretch, not a corner.
    points: WebGlBuffer,
    /// What the three buffers hold at most, in bytes.
    room: [usize; 3],
    lines: WebGlVertexArrayObject,
}

/// A browser allows a page about sixteen live WebGL contexts and quietly kills the
/// oldest past that. A context otherwise lives until the collector finds its
/// canvas, long after its chart is gone — so a few tab switches blank a chart.
/// Giving it back the moment the chart goes keeps the count to the charts shown.
impl Drop for Gl {
    fn drop(&mut self) {
        if let Ok(Some(ext)) = self.gl.get_extension("WEBGL_lose_context") {
            ext.unchecked_into::<WebglLoseContext>().lose_context();
        }
    }
}

fn compile(gl: &GL, kind: u32, source: &str) -> Result<WebGlShader, JsValue> {
    let shader = gl.create_shader(kind).ok_or(REFUSED)?;
    gl.shader_source(&shader, source);
    gl.compile_shader(&shader);
    if gl.get_shader_parameter(&shader, GL::COMPILE_STATUS).as_bool() != Some(true) {
        return Err(JsValue::from_str(&gl.get_shader_info_log(&shader).unwrap_or_default()));
    }
    Ok(shader)
}

/// A vertex array, bound for the buffers that follow it.
fn array(gl: &GL) -> Result<WebGlVertexArrayObject, JsValue> {
    let vao = gl.create_vertex_array().ok_or(REFUSED)?;
    gl.bind_vertex_array(Some(&vao));
    Ok(vao)
}

/// What a browser short of graphics memory is said to have done.
const REFUSED: &str = "could not create a graphics object";

/// The canvas made as large as the frame, in its own pixels.
fn fit(canvas: &OffscreenCanvas, frame: &Frame) -> (u32, u32) {
    let [w, h] = [frame.width, frame.height].map(|v| (v * frame.dpr).round().max(1.0) as u32);
    if canvas.width() != w {
        canvas.set_width(w);
    }
    if canvas.height() != h {
        canvas.set_height(h);
    }
    (w, h)
}

/// A buffer, bound for what is said of it next.
fn buffer(gl: &GL) -> Result<WebGlBuffer, JsValue> {
    let buffer = gl.create_buffer().ok_or(REFUSED)?;
    gl.bind_buffer(GL::ARRAY_BUFFER, Some(&buffer));
    Ok(buffer)
}

/// The program, vertex arrays and buffers a frame is drawn with: made with the
/// context, and again when a lost context is given back.
fn parts(gl: GL, canvas: OffscreenCanvas) -> Result<Gl, JsValue> {
    let program = gl.create_program().ok_or(REFUSED)?;
    gl.attach_shader(&program, &compile(&gl, GL::VERTEX_SHADER, VERTEX)?);
    gl.attach_shader(&program, &compile(&gl, GL::FRAGMENT_SHADER, FRAGMENT)?);
    gl.link_program(&program);
    if gl.get_program_parameter(&program, GL::LINK_STATUS).as_bool() != Some(true) {
        return Err(JsValue::from_str(&gl.get_program_info_log(&program).unwrap_or_default()));
    }

    let lines = array(&gl)?;
    let points = buffer(&gl)?;
    for at in [0, 2, 3, 4] {
        gl.enable_vertex_attrib_array(at);
        gl.vertex_attrib_divisor(at, 1);
    }
    let vao = array(&gl)?;
    let positions = buffer(&gl)?;
    gl.enable_vertex_attrib_array(0);
    gl.vertex_attrib_pointer_with_i32(0, 2, GL::FLOAT, false, 0, 0);
    let colors = buffer(&gl)?;
    gl.enable_vertex_attrib_array(1);
    gl.vertex_attrib_pointer_with_i32(1, 4, GL::UNSIGNED_BYTE, true, 0, 0);

    gl.enable(GL::BLEND);
    gl.blend_func_separate(GL::SRC_ALPHA, GL::ONE_MINUS_SRC_ALPHA, GL::ONE, GL::ONE_MINUS_SRC_ALPHA);
    let uniforms = ["size", "width"].map(|name| gl.get_uniform_location(&program, name));
    Ok(Gl { canvas, gl, program, vao, positions, colors, uniforms, points, room: [0; 3], lines })
}

impl Gl {
    pub fn new(canvas: OffscreenCanvas) -> Result<Self, JsValue> {
        let options = js_sys::Object::new();
        for (key, value) in [("antialias", true), ("alpha", true), ("depth", false), ("stencil", false), ("preserveDrawingBuffer", false)] {
            js_sys::Reflect::set(&options, &key.into(), &value.into())?;
        }
        let gl: GL = canvas.get_context_with_context_options("webgl2", &options)?.ok_or("WebGL2 is not available in this browser")?.dyn_into()?;
        parts(gl, canvas)
    }

    /// The context back after the browser took it — iOS takes a page's when it
    /// is put away or short of memory. Nothing made on it before survives, so
    /// it is all made again, and the next frame fills the buffers anew.
    pub fn restore(&mut self) -> Result<(), JsValue> {
        // The context itself is kept: what is left behind takes it with it (`drop`).
        let (gl, canvas) = (self.gl.clone(), self.canvas.clone());
        std::mem::forget(std::mem::replace(self, parts(gl, canvas)?));
        Ok(())
    }

    pub fn draw(&mut self, frame: &Frame) {
        let gl = &self.gl;
        // A lost context draws nothing, whatever it is asked: the frame waits for it to come back.
        if gl.is_context_lost() {
            return;
        }
        let (w, h) = fit(&self.canvas, frame);
        gl.viewport(0, 0, w as i32, h as i32);
        gl.disable(GL::SCISSOR_TEST);
        let bg = frame.background;
        // See-through where the page draws a layer under the chart (the order book
        // heatmap). The canvas is premultiplied: a clear background is clear in every channel.
        let a = f32::from(bg.a) / 255.0;
        gl.clear_color(f32::from(bg.r) / 255.0 * a, f32::from(bg.g) / 255.0 * a, f32::from(bg.b) / 255.0 * a, a);
        gl.clear(GL::COLOR_BUFFER_BIT);
        if frame.batches.is_empty() {
            return;
        }

        gl.use_program(Some(&self.program));
        // Written over the last frame's, with room to grow: a buffer made anew each frame costs as much as the chart.
        // The points last: that buffer stays bound, and the lines below are read from it.
        // SAFETY: the views are handed straight to buffer calls that copy them,
        // with no allocation in between that could move WASM memory.
        let mut fill = |at: usize, buffer: &WebGlBuffer, data: &js_sys::Object, bytes: usize| {
            gl.bind_buffer(GL::ARRAY_BUFFER, Some(buffer));
            if bytes > self.room[at] {
                self.room[at] = bytes * 3 / 2;
                gl.buffer_data_with_i32(GL::ARRAY_BUFFER, self.room[at] as i32, GL::DYNAMIC_DRAW);
            }
            gl.buffer_sub_data_with_i32_and_array_buffer_view(GL::ARRAY_BUFFER, 0, data);
        };
        unsafe {
            fill(0, &self.positions, &js_sys::Float32Array::view(&frame.positions), frame.positions.len() * 4);
            fill(1, &self.colors, &js_sys::Uint8Array::view(frame.colors.as_flattened()), frame.colors.len() * 4);
            fill(2, &self.points, &js_sys::Float32Array::view(frame.points.as_flattened()), frame.points.len() * 8);
        }
        let [size, line] = self.uniforms.each_ref().map(Option::as_ref);
        gl.uniform2f(size, frame.width, frame.height);
        for batch in frame.batches.iter().filter(|b| b.count > 0) {
            match batch.clip {
                Some(c) => {
                    gl.enable(GL::SCISSOR_TEST);
                    let x = (c.x * frame.dpr).floor();
                    let y = ((frame.height - c.bottom()) * frame.dpr).floor();
                    gl.scissor(x as i32, y as i32, (c.w * frame.dpr).ceil().max(0.0) as i32, (c.h * frame.dpr).ceil().max(0.0) as i32);
                }
                None => gl.disable(GL::SCISSOR_TEST),
            }
            let Some((width, c)) = batch.line else {
                gl.bind_vertex_array(Some(&self.vao));
                gl.uniform1f(line, 0.0);
                gl.draw_arrays(GL::TRIANGLES, batch.first as i32, batch.count as i32);
                continue;
            };
            gl.bind_vertex_array(Some(&self.lines));
            for (at, point) in [(4, 0), (0, 1), (2, 2), (3, 3)] {
                gl.vertex_attrib_pointer_with_i32(at, 2, GL::FLOAT, false, 0, (batch.first + point) as i32 * 8 - 8);
            }
            let [r, g, b, a] = [c.r, c.g, c.b, c.a].map(|v| f32::from(v) / 255.0);
            gl.vertex_attrib4f(1, r, g, b, a);
            gl.uniform1f(line, width);
            gl.draw_arrays_instanced(GL::TRIANGLE_STRIP, 0, 4, batch.count as i32 - 1);
            if width > 1.5 && batch.count > 2 {
                gl.uniform1f(line, -width);
                gl.draw_arrays_instanced(GL::TRIANGLE_STRIP, 0, 4, batch.count as i32 - 2);
            }
        }
    }
}

/// A frame's triangles on a 2D canvas: runs of one colour filled as one path,
/// so the two triangles of a rectangle meet without a seam.
pub struct Flat {
    canvas: OffscreenCanvas,
    ctx: web_sys::OffscreenCanvasRenderingContext2d,
}

impl Flat {
    pub fn new(canvas: OffscreenCanvas) -> Result<Self, JsValue> {
        let ctx = canvas.get_context("2d")?.ok_or(REFUSED)?.dyn_into()?;
        Ok(Self { canvas, ctx })
    }

    pub fn draw(&mut self, frame: &Frame) {
        let ctx = &self.ctx;
        fit(&self.canvas, frame);
        let dpr = f64::from(frame.dpr);
        let _ = ctx.set_transform(dpr, 0.0, 0.0, dpr, 0.0, 0.0);
        ctx.set_fill_style_str(&frame.background.css());
        ctx.fill_rect(0.0, 0.0, f64::from(frame.width), f64::from(frame.height));
        fill_triangles(ctx, frame);
    }
}

/// A frame's dashed lines and then its triangles drawn on a 2D canvas as it stands, over what it holds.
pub fn fill_triangles(ctx: &web_sys::OffscreenCanvasRenderingContext2d, frame: &Frame) {
    for s in &frame.strokes {
        ctx.set_stroke_style_str(&s.color.css());
        ctx.set_line_width(f64::from(s.width));
        let _ = ctx.set_line_dash(&js_sys::Array::of2(&s.dash.into(), &s.gap.into()));
        ctx.begin_path();
        ctx.move_to(f64::from(s.from.0), f64::from(s.from.1));
        ctx.line_to(f64::from(s.to.0), f64::from(s.to.1));
        ctx.stroke();
    }
    let (p, c) = (&frame.positions, &frame.colors);
    for batch in frame.batches.iter().filter(|b| b.count > 0) {
        ctx.save();
        if let Some(clip) = batch.clip {
            ctx.begin_path();
            ctx.rect(f64::from(clip.x), f64::from(clip.y), f64::from(clip.w), f64::from(clip.h));
            ctx.clip();
        }
        let (first, last) = (batch.first as usize, (batch.first + batch.count) as usize);
        let mut run = None;
        // A path is begun and not yet filled.
        let mut open = false;
        let mut second = false;
        for v in (first..last).step_by(3) {
            if v + 2 >= last {
                break;
            }
            // A triangle is one colour: the engine gives its three vertices the same.
            let color = c[v];
            if run != Some(color) {
                if open {
                    ctx.fill();
                    open = false;
                }
                let [r, g, b, a] = color;
                ctx.set_fill_style_str(&Color { r, g, b, a }.css());
                run = Some(color);
            }
            let at = |i: usize| (f64::from(p[i * 2]), f64::from(p[i * 2 + 1]));
            let (a, b, d) = (at(v), at(v + 1), at(v + 2));
            // The two halves of an upright rectangle, as `Frame::rect` gives them: filled as one, which costs the
            // browser far less than a path does. Of the run's colour, so it goes in no matter in what order.
            if second {
                second = false;
                continue;
            }
            if v + 5 < last && c[v + 3] == color && a.1 == b.1 && a.0 == d.0 && b.0 > a.0 && d.1 > a.1 && at(v + 3) == b && at(v + 4) == (b.0, d.1) && at(v + 5) == d {
                ctx.fill_rect(a.0, a.1, b.0 - a.0, d.1 - a.1);
                second = true;
                continue;
            }
            // Every triangle turned the same way: a run is filled as one path by
            // the nonzero rule, where two that overlap turning opposite ways cancel
            // out. A line's joints are squares turning against it, and a brush
            // stroke came out of a picture in dashes.
            let (b, d) = if (b.0 - a.0) * (d.1 - a.1) < (b.1 - a.1) * (d.0 - a.0) { (d, b) } else { (b, d) };
            if !open {
                ctx.begin_path();
                open = true;
            }
            ctx.move_to(a.0, a.1);
            ctx.line_to(b.0, b.1);
            ctx.line_to(d.0, d.1);
        }
        if open {
            ctx.fill();
        }
        ctx.restore();
    }
}

/// Whichever layer the browser allows.
pub enum Surface {
    Gpu(Gl),
    Flat(Flat),
}

impl Surface {
    pub fn new(canvas: OffscreenCanvas) -> Result<Self, JsValue> {
        match Gl::new(canvas.clone()) {
            Ok(gl) => Ok(Self::Gpu(gl)),
            // A refused WebGL2 context leaves the canvas free for a 2D one.
            Err(gpu) => Flat::new(canvas).map(Self::Flat).map_err(|_| gpu),
        }
    }

    pub fn draw(&mut self, frame: &Frame) {
        match self {
            Self::Gpu(gl) => gl.draw(frame),
            Self::Flat(flat) => flat.draw(frame),
        }
    }

    /// Made again on a context the browser gave back; a 2D canvas has nothing to lose.
    pub fn restore(&mut self) -> Result<(), JsValue> {
        match self {
            Self::Gpu(gl) => gl.restore(),
            Self::Flat(_) => Ok(()),
        }
    }

    /// `webgl2` or `2d`, for the status line and for tests.
    pub fn kind(&self) -> &'static str {
        match self {
            Self::Gpu(_) => "webgl2",
            Self::Flat(_) => "2d",
        }
    }
}
