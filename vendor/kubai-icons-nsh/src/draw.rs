//! Draws a frame of an icon, which `kubai-icons` writes as SVG, on NSH canvases.
//!
//! A canvas has no masks and no filters, so these are drawn as what they do:
//!
//! - A mask that cuts simple shapes out is a clip to what is outside of them.
//!   For any other, the cut is erased from a canvas that holds nothing but
//!   what the mask is on. So an icon is one or more canvases on top of each
//!   other.
//! - The drop shadow is the canvas's own.
//! - The light on a top edge is white laid over what is inside the shape and
//!   outside of the same shape a little further down.

use std::collections::HashMap;
use std::sync::Arc;

use nsh_core::Color;
use nsh_core::canvas::{
    CanvasGradient, CanvasOp, Composite, Drawing, FillRule, LineCap, LineJoin, Num, Paint, Path,
    PathOp, ViewPaint, svg_path,
};
use nsh_core::geometry::{Percentage, Point, px};
use roxmltree::{Document, Node};

/// The colour of a part that takes the text colour around the icon, as
/// `kubai-icons` is given it. `@` and an opacity may follow it.
pub(crate) const CURRENT: &str = "currentColor";

/// Canvases on top of each other, as opaque together as the layer says. An
/// icon is drawn on one or more layers, from the bottom up.
#[derive(Debug, Clone, PartialEq)]
pub(crate) struct Layer {
    pub(crate) drawings: Vec<Arc<Drawing>>,
    pub(crate) opacity: f32,
}

/// Draws `svg` at `scale` points per unit, with the point `origin` of the SVG
/// at the canvas's top left corner.
pub(crate) fn layers(
    svg: &str,
    scale: f64,
    origin: [f64; 2],
) -> Result<Vec<Layer>, roxmltree::Error> {
    let document = Document::parse(svg)?;
    let ids = document
        .descendants()
        .filter_map(|node| Some((node.attribute("id")?, node)))
        .collect();
    let mut canvas = Canvas {
        ids,
        scale,
        layers: vec![Building::default()],
        clips: Vec::new(),
        shadow: None,
        casters: Vec::new(),
        painted: 0,
        faded: 0,
    };
    let at = Place {
        matrix: Matrix([
            scale,
            0.0,
            0.0,
            scale,
            -origin[0] * scale,
            -origin[1] * scale,
        ]),
        alpha: 1.0,
        style: Style::default(),
        sheet: Sheet::default(),
    };
    canvas.children(document.root_element(), &at);
    let mut layers: Vec<Layer> = Vec::new();
    let mut last = None;
    for building in canvas.layers {
        let sheet = building.sheet.unwrap_or_default();
        let drawing = Arc::new(building.finish());
        match layers.last_mut().filter(|_| last == Some(sheet)) {
            Some(layer) => layer.drawings.push(drawing),
            None => layers.push(Layer {
                drawings: vec![drawing],
                opacity: sheet.opacity,
            }),
        }
        last = Some(sheet);
    }
    Ok(layers)
}

#[derive(Debug, Clone, Copy, PartialEq)]
struct Matrix([f64; 6]);

impl Matrix {
    const IDENTITY: Matrix = Matrix([1.0, 0.0, 0.0, 1.0, 0.0, 0.0]);

    fn then(self, inner: Matrix) -> Matrix {
        let ([a, b, c, d, e, f], [g, h, i, j, k, l]) = (self.0, inner.0);
        Matrix([
            a * g + c * h,
            b * g + d * h,
            a * i + c * j,
            b * i + d * j,
            a * k + c * l + e,
            b * k + d * l + f,
        ])
    }

    fn translate(x: f64, y: f64) -> Matrix {
        Matrix([1.0, 0.0, 0.0, 1.0, x, y])
    }

    fn inverse(self) -> Option<Matrix> {
        let [a, b, c, d, e, f] = self.0;
        let det = a * d - b * c;
        if !det.is_finite() || det.abs() <= 1e-12 {
            return None;
        }
        let inv = 1.0 / det;
        let out = Matrix([
            d * inv,
            -b * inv,
            -c * inv,
            a * inv,
            (c * f - d * e) * inv,
            (b * e - a * f) * inv,
        ]);
        out.0.iter().all(|v| v.is_finite()).then_some(out)
    }

    /// Reads a `transform` attribute.
    fn parse(text: &str) -> Matrix {
        let mut matrix = Matrix::IDENTITY;
        for call in text.split_inclusive(')') {
            let Some((name, rest)) = call.split_once('(') else {
                continue;
            };
            let v = numbers(rest.trim_end_matches(')'));
            let get = |i: usize| v.get(i).copied();
            let step = match name.trim_matches([' ', ',']) {
                "translate" => Matrix::translate(get(0).unwrap_or(0.0), get(1).unwrap_or(0.0)),
                "scale" => {
                    let x = get(0).unwrap_or(1.0);
                    Matrix([x, 0.0, 0.0, get(1).unwrap_or(x), 0.0, 0.0])
                }
                "rotate" => {
                    let (sin, cos) = get(0).unwrap_or(0.0).to_radians().sin_cos();
                    let turn = Matrix([cos, sin, -sin, cos, 0.0, 0.0]);
                    match (get(1), get(2)) {
                        (Some(x), Some(y)) => Matrix::translate(x, y)
                            .then(turn)
                            .then(Matrix::translate(-x, -y)),
                        _ => turn,
                    }
                }
                "skewX" => {
                    let lean = get(0).unwrap_or(0.0).to_radians().tan();
                    Matrix([1.0, 0.0, lean, 1.0, 0.0, 0.0])
                }
                "matrix" => <[f64; 6]>::try_from(v).map_or(Matrix::IDENTITY, Matrix),
                _ => Matrix::IDENTITY,
            };
            matrix = matrix.then(step);
        }
        matrix
    }
}

fn numbers(text: &str) -> Vec<f64> {
    text.split([' ', ','])
        .filter_map(|part| part.parse().ok())
        .collect()
}

/// The attributes that elements take over from those around them.
#[derive(Debug, Clone, Copy)]
struct Style<'a> {
    fill: &'a str,
    stroke: &'a str,
    fill_opacity: f64,
    stroke_opacity: f64,
    width: f64,
    cap: LineCap,
    join: LineJoin,
    dashes: Option<&'a str>,
    offset: f64,
}

impl Default for Style<'_> {
    fn default() -> Self {
        Style {
            // What the `<svg>` element of every icon says.
            fill: "none",
            stroke: "none",
            fill_opacity: 1.0,
            stroke_opacity: 1.0,
            width: 1.0,
            cap: LineCap::Butt,
            join: LineJoin::Miter,
            dashes: None,
            offset: 0.0,
        }
    }
}

/// What is on the same sheet is as opaque together as the sheet is.
#[derive(Debug, Clone, Copy, PartialEq)]
struct Sheet {
    opacity: f32,
    /// The group that is faded, or 0.
    group: usize,
}

impl Default for Sheet {
    fn default() -> Self {
        Sheet {
            opacity: 1.0,
            group: 0,
        }
    }
}

/// Where an element is drawn, and how.
#[derive(Debug, Clone, Copy)]
struct Place<'a> {
    matrix: Matrix,
    alpha: f64,
    style: Style<'a>,
    sheet: Sheet,
}

fn number(node: Node, name: &str) -> Option<f64> {
    node.attribute(name)?.parse().ok()
}

impl<'a> Place<'a> {
    fn inside(&self, node: Node<'a, '_>) -> Place<'a> {
        let mut place = *self;
        if let Some(transform) = node.attribute("transform") {
            place.matrix = place.matrix.then(Matrix::parse(transform));
        }
        place.alpha *= number(node, "opacity").unwrap_or(1.0);
        let style = &mut place.style;
        if let Some(fill) = node.attribute("fill") {
            style.fill = fill;
        }
        if let Some(stroke) = node.attribute("stroke") {
            style.stroke = stroke;
        }
        style.fill_opacity = number(node, "fill-opacity").unwrap_or(style.fill_opacity);
        style.stroke_opacity = number(node, "stroke-opacity").unwrap_or(style.stroke_opacity);
        style.width = number(node, "stroke-width").unwrap_or(style.width);
        style.cap = match node.attribute("stroke-linecap") {
            Some("round") => LineCap::Round,
            Some("square") => LineCap::Square,
            Some(_) => LineCap::Butt,
            None => style.cap,
        };
        style.join = match node.attribute("stroke-linejoin") {
            Some("round") => LineJoin::Round,
            Some("bevel") => LineJoin::Bevel,
            Some(_) => LineJoin::Miter,
            None => style.join,
        };
        style.dashes = node.attribute("stroke-dasharray").or(style.dashes);
        style.offset = number(node, "stroke-dashoffset").unwrap_or(style.offset);
        place
    }
}

/// The geometry of an element.
#[derive(Debug, Clone)]
struct Shape {
    path: Path,
    rule: FillRule,
}

fn constant(value: f64) -> Num {
    Num::Const(value as f32)
}

fn rectangle([x, y, w, h]: [f64; 4]) -> PathOp {
    PathOp::Rect([x, y, w, h].map(constant))
}

/// Everything an icon may reach, in its own units.
const EVERYWHERE: [f64; 4] = [-200.0, -200.0, 400.0, 400.0];

impl Shape {
    /// `rule` is the attribute that says which parts of the path are inside.
    fn of(node: Node, rule: &str) -> Option<Shape> {
        let get = |name| number(node, name).unwrap_or(0.0);
        let round = |rx: f64, ry: f64| -> Path {
            [
                PathOp::Ellipse {
                    geometry: [get("cx"), get("cy"), rx, ry, 0.0].map(constant),
                    start: constant(0.0),
                    end: constant(std::f64::consts::TAU),
                    ccw: false,
                },
                PathOp::Close,
            ]
            .into()
        };
        let path = match node.tag_name().name() {
            "path" => svg_path(node.attribute("d")?),
            "circle" => round(get("r"), get("r")),
            "ellipse" => round(get("rx"), get("ry")),
            "rect" => {
                let sides = [get("x"), get("y"), get("width"), get("height")];
                let radius = get("rx").min(sides[2] / 2.0).min(sides[3] / 2.0);
                if radius > 0.0 {
                    [PathOp::RoundRect(
                        sides.map(constant),
                        [constant(radius); 4],
                    )]
                    .into()
                } else {
                    [rectangle(sides)].into()
                }
            }
            _ => return None,
        };
        let rule = match node.attribute(rule) {
            Some("evenodd") => FillRule::EvenOdd,
            _ => FillRule::NonZero,
        };
        Some(Shape { path, rule })
    }

    /// Paths that, each clipped to by the even-odd rule, leave what is outside
    /// of the shape.
    fn outside(&self) -> Vec<Path> {
        let parts = self.parts();
        let areas = parts.iter().map(|part| area(&flat(part)));
        // Parts that turn the same way add up, and may overlap. If they do
        // not, some are the holes of others.
        let turns: Vec<bool> = areas.map(|area| area > 0.0).collect();
        let adds_up = self.rule == FillRule::NonZero && turns.windows(2).all(|t| t[0] == t[1]);
        let around = |path: &[PathOp]| -> Path {
            std::iter::once(rectangle(EVERYWHERE))
                .chain(path.iter().cloned())
                .collect()
        };
        if adds_up {
            parts.into_iter().map(around).collect()
        } else if self.rule == FillRule::EvenOdd {
            vec![around(&self.path)]
        } else {
            // Each part that adds, with the holes in it.
            let flats: Vec<_> = parts.iter().map(|part| flat(part)).collect();
            let largest = flats
                .iter()
                .map(|points| area(points))
                .fold(
                    0.0,
                    |most: f64, area| {
                        if area.abs() > most.abs() { area } else { most }
                    },
                );
            let (whole, holes): (Vec<usize>, Vec<usize>) =
                (0..parts.len()).partition(|index| turns[*index] == (largest > 0.0));
            let mut paths: Vec<Vec<PathOp>> =
                whole.iter().map(|index| parts[*index].to_vec()).collect();
            for hole in holes {
                let around = |index: &usize| contains(&flats[*index], flats[hole][0]);
                if let Some(at) = whole.iter().position(around) {
                    paths[at].extend_from_slice(parts[hole]);
                }
            }
            paths.iter().map(|path| around(path)).collect()
        }
    }

    /// The parts of the path that are apart from each other.
    fn parts(&self) -> Vec<&[PathOp]> {
        let starts = |op: &PathOp| {
            matches!(
                op,
                PathOp::MoveTo(..)
                    | PathOp::Ellipse { .. }
                    | PathOp::Rect(_)
                    | PathOp::RoundRect(..)
            )
        };
        let mut at: Vec<usize> = (0..self.path.len())
            .filter(|index| starts(&self.path[*index]))
            .collect();
        at.push(self.path.len());
        at.windows(2)
            .map(|ends| &self.path[ends[0]..ends[1]])
            .collect()
    }

    /// The top and the bottom of the shape, unless it is flat.
    fn extent(&self) -> Option<[f64; 2]> {
        let points: Vec<[f64; 2]> = self.parts().into_iter().flat_map(flat).collect();
        let [across, down] = [0, 1].map(|axis| {
            points
                .iter()
                .fold([f64::INFINITY, f64::NEG_INFINITY], |[low, high], point| {
                    [low.min(point[axis]), high.max(point[axis])]
                })
        });
        (across[1] > across[0] && down[1] > down[0]).then_some(down)
    }
}

/// One part of a path as straight lines.
fn flat(part: &[PathOp]) -> Vec<[f64; 2]> {
    /// How many lines a curve becomes.
    const STEPS: usize = 12;
    let v = |num: &Num| f64::from(num.get(|_| 0.0));
    let mut points: Vec<[f64; 2]> = Vec::new();
    for op in part {
        let from = points.last().copied().unwrap_or_default();
        let mut curve = |controls: &[[f64; 2]]| {
            points.extend((1..=STEPS).map(|step| {
                let t = step as f64 / STEPS as f64;
                // De Casteljau's.
                let mut points: Vec<[f64; 2]> = std::iter::once(from)
                    .chain(controls.iter().copied())
                    .collect();
                while points.len() > 1 {
                    points = points
                        .windows(2)
                        .map(|p| std::array::from_fn(|i| p[0][i] + (p[1][i] - p[0][i]) * t))
                        .collect();
                }
                points[0]
            }));
        };
        match op {
            PathOp::MoveTo(x, y) | PathOp::LineTo(x, y) => points.push([v(x), v(y)]),
            PathOp::QuadTo([a, b, x, y]) => curve(&[[v(a), v(b)], [v(x), v(y)]]),
            PathOp::CubicTo([a, b, c, d, x, y]) => {
                curve(&[[v(a), v(b)], [v(c), v(d)], [v(x), v(y)]]);
            }
            PathOp::Ellipse {
                geometry: [x, y, rx, ry, _],
                ..
            } => points.extend((0..=4 * STEPS).map(|step| {
                let turn = step as f64 / (4 * STEPS) as f64 * std::f64::consts::TAU;
                [v(x) + v(rx) * turn.cos(), v(y) + v(ry) * turn.sin()]
            })),
            PathOp::Rect([x, y, w, h]) | PathOp::RoundRect([x, y, w, h], _) => {
                let (left, top) = (v(x), v(y));
                let (right, bottom) = (left + v(w), top + v(h));
                points.extend([[left, top], [right, top], [right, bottom], [left, bottom]]);
            }
            PathOp::Close => points.extend(points.first().copied()),
            // `Shape::of` makes no others.
            _ => {}
        }
    }
    points
}

/// The area inside of `points`, below zero if they go round the other way.
fn area(points: &[[f64; 2]]) -> f64 {
    let next = points.iter().cycle().skip(1);
    points
        .iter()
        .zip(next)
        .map(|(p, q)| (p[0] * q[1] - q[0] * p[1]) / 2.0)
        .sum()
}

/// Whether the point is inside of the area `points` go round.
fn contains(points: &[[f64; 2]], [x, y]: [f64; 2]) -> bool {
    let next = points.iter().cycle().skip(1);
    points
        .iter()
        .zip(next)
        .filter(|(p, q)| {
            (p[1] > y) != (q[1] > y) && x < p[0] + (y - p[1]) / (q[1] - p[1]) * (q[0] - p[0])
        })
        .count()
        % 2
        == 1
}

/// The straight lines that a stroke along `points` shows.
fn drawn(points: &[[f64; 2]], style: &Style) -> Vec<[[f64; 2]; 2]> {
    let lines = points.windows(2).map(|pair| [pair[0], pair[1]]);
    let mut dashes = style.dashes.map(numbers).unwrap_or_default();
    if !dashes.iter().any(|dash| *dash > 0.0) {
        return lines.collect();
    }
    if dashes.len() % 2 == 1 {
        dashes.extend(dashes.clone());
    }
    let mut left = style.offset.rem_euclid(dashes.iter().sum());
    let mut index = 0;
    while left >= dashes[index] {
        left -= dashes[index];
        index = (index + 1) % dashes.len();
    }
    let mut left = dashes[index] - left;
    let mut shown = Vec::new();
    for [from, to] in lines {
        let length = (to[0] - from[0]).hypot(to[1] - from[1]);
        let at = |along: f64| std::array::from_fn(|i| from[i] + (to[i] - from[i]) * along / length);
        let mut along = 0.0;
        while along < length {
            let end = (along + left).min(length);
            if index % 2 == 0 {
                shown.push([at(along), at(end)]);
            }
            left -= end - along;
            along = end;
            if left <= 1e-9 {
                index = (index + 1) % dashes.len();
                left = dashes[index].max(1e-6);
            }
        }
    }
    shown
}

#[derive(Debug, Clone, Copy, Default)]
struct SavedState {
    matrix: Option<Matrix>,
    alpha: Option<f64>,
    dashed: Option<bool>,
}

/// A canvas being recorded.
#[derive(Debug, Default)]
struct Building {
    ops: Vec<CanvasOp>,
    view_paints: Vec<(u32, ViewPaint)>,
    /// The sheet the canvas belongs to, once something is on it.
    sheet: Option<Sheet>,
    /// Clips that are still open.
    open: usize,
    /// Saved states corresponding to unmatched `CanvasOp::Save` calls.
    saved: Vec<SavedState>,
    /// The state the canvas is known to be in.
    matrix: Option<Matrix>,
    alpha: Option<f64>,
    dashed: Option<bool>,
}

impl Building {
    fn save(&mut self) {
        self.ops.push(CanvasOp::Save);
        self.saved.push(SavedState {
            matrix: self.matrix,
            alpha: self.alpha,
            dashed: self.dashed,
        });
    }

    fn restore(&mut self) {
        self.ops.push(CanvasOp::Restore);
        if let Some(state) = self.saved.pop() {
            self.matrix = state.matrix;
            self.alpha = state.alpha;
            self.dashed = state.dashed;
        } else {
            (self.matrix, self.alpha, self.dashed) = (None, None, None);
        }
    }

    /// Emits a relative `CanvasOp::Transform` instead of `CanvasOp::SetTransform`
    /// so backends whose `setTransform` overwrites the device-pixel-ratio base
    /// matrix (NSH Web 0.11.x) keep HiDPI and zoom scaling intact.
    fn place(&mut self, matrix: Matrix) {
        let current = self.matrix.unwrap_or(Matrix::IDENTITY);
        if current == matrix {
            self.matrix = Some(matrix);
            return;
        }
        let Some(inverse) = current.inverse() else {
            return;
        };
        let delta = inverse.then(matrix);
        if !delta.0.iter().all(|v| v.is_finite()) {
            return;
        }
        let ops = delta.0.map(constant);
        let applied = Matrix(delta.0.map(|v| f64::from(v as f32)));
        if applied.0 == Matrix::IDENTITY.0 {
            return;
        }
        self.ops.push(CanvasOp::Transform(ops));
        self.matrix = Some(current.then(applied));
    }

    fn alpha(&mut self, alpha: f64) {
        if self.alpha != Some(alpha) {
            self.ops.push(CanvasOp::GlobalAlpha(constant(alpha)));
            self.alpha = Some(alpha);
        }
    }

    fn clip(&mut self, clip: &Clip) {
        self.save();
        self.open += 1;
        self.push_clip(clip);
    }

    /// Clips until the state is restored.
    fn push_clip(&mut self, clip: &Clip) {
        match clip {
            Clip::Path(matrix, path, rule) => {
                self.place(*matrix);
                self.ops.push(CanvasOp::Clip(Some(path.clone()), *rule));
            }
            Clip::Union(shapes) => {
                self.ops.push(CanvasOp::BeginPath);
                for (matrix, shape) in shapes {
                    if matrix.inverse().is_none() {
                        continue;
                    }
                    self.place(*matrix);
                    self.ops
                        .extend(shape.path.iter().cloned().map(CanvasOp::Path));
                }
                self.ops.push(CanvasOp::Clip(None, FillRule::NonZero));
            }
        }
    }

    fn unclip(&mut self) {
        self.restore();
        self.open -= 1;
    }

    fn close(&mut self) {
        while self.open > 0 {
            self.unclip();
        }
    }

    fn finish(mut self) -> Drawing {
        self.close();
        Drawing {
            ops: self.ops,
            view_paints: self.view_paints,
            ..Drawing::default()
        }
    }

    /// Sets what lines, or areas, are painted with.
    fn ink(&mut self, ink: &Ink, strokes: bool) {
        let paint = match ink {
            Ink::Solid(color) => Paint::Color(*color),
            Ink::Gradient(gradient) => Paint::Gradient(Arc::new(gradient.clone())),
            Ink::Current => {
                let view = if strokes {
                    ViewPaint::StrokeCurrentColor
                } else {
                    ViewPaint::FillCurrentColor
                };
                self.view_paints.push((self.ops.len() as u32, view));
                Paint::Color(Color::BLACK)
            }
        };
        self.ops.push(if strokes {
            CanvasOp::StrokeStyle(paint)
        } else {
            CanvasOp::FillStyle(paint)
        });
    }

    fn stroke_style(&mut self, style: &Style) {
        self.ops.push(CanvasOp::LineWidth(constant(style.width)));
        self.ops.push(CanvasOp::LineCap(style.cap));
        self.ops.push(CanvasOp::LineJoin(style.join));
        if style.join == LineJoin::Miter {
            // SVG's, where a canvas starts with 10.
            self.ops.push(CanvasOp::MiterLimit(4.0));
        }
        let dashes: Vec<f64> = style.dashes.map(numbers).unwrap_or_default();
        let dashed = dashes.iter().any(|dash| *dash > 0.0);
        if dashed || self.dashed != Some(false) {
            let dashes = if dashed { dashes } else { Vec::new() };
            self.ops.push(CanvasOp::LineDash(
                dashes.iter().map(|dash| px(*dash as f32)).collect(),
            ));
            self.dashed = Some(dashed);
        }
        if dashed {
            self.ops
                .push(CanvasOp::LineDashOffset(constant(style.offset)));
        }
    }
}

#[derive(Debug, Clone)]
enum Clip {
    Path(Matrix, Path, FillRule),
    Union(Vec<(Matrix, Shape)>),
}

impl Clip {
    fn moved(self, by: Matrix) -> Clip {
        match self {
            Clip::Path(matrix, path, rule) => Clip::Path(by.then(matrix), path, rule),
            Clip::Union(shapes) => Clip::Union(
                shapes
                    .into_iter()
                    .map(|(matrix, shape)| (by.then(matrix), shape))
                    .collect(),
            ),
        }
    }
}

/// What a shape is painted with.
enum Ink {
    Solid(Color),
    /// The text colour around the icon.
    Current,
    Gradient(CanvasGradient),
}

#[derive(Debug, Clone, Copy)]
struct Shadow {
    color: Color,
    blur: f64,
    offset: [f64; 2],
}

/// A shape in a mask, or one that is lit.
struct Cut<'a> {
    shape: Shape,
    place: Place<'a>,
    clips: Vec<Clip>,
}

impl Cut<'_> {
    fn fills(&self) -> bool {
        let style = &self.place.style;
        style.fill != "none" && self.place.alpha * style.fill_opacity > 0.0
    }

    fn strokes(&self) -> bool {
        let style = &self.place.style;
        style.stroke != "none" && self.place.alpha * style.stroke_opacity > 0.0
    }

    /// Whether it brings back what the ones before it cut out.
    fn is_back(&self) -> bool {
        self.place.style.fill == "#fff" || self.place.style.stroke == "#fff"
    }

    /// Clips to what is outside of its area.
    fn outside(&self) -> impl Iterator<Item = Clip> {
        let matrix = self.place.matrix;
        let paths = self.shape.outside().into_iter();
        paths.map(move |path| Clip::Path(matrix, path, FillRule::EvenOdd))
    }

    /// Clips to what is outside of it, if they are a few simple ones.
    fn simple(&self) -> Option<Vec<Clip>> {
        let opaque = self.place.alpha * self.place.style.fill_opacity >= 1.0;
        (opaque && !self.is_back() && !self.strokes() && self.clips.is_empty())
            .then(|| self.outside().collect())
    }

    /// Whether it is painted as thick lines, not just outlined.
    fn is_drawn(&self) -> bool {
        self.strokes() && self.place.style.width > 1.5
    }

    /// The straight lines it is made of, whose ends and corners are taken for
    /// round ones.
    fn lines(&self) -> Vec<(Matrix, PathOp)> {
        let style = &self.place.style;
        let half = style.width / 2.0;
        let parts = self.shape.parts().into_iter();
        parts
            .flat_map(|part| drawn(&flat(part), style))
            .map(|[from, to]| {
                let (x, y) = (to[0] - from[0], to[1] - from[1]);
                let length = x.hypot(y);
                let [cos, sin] = if length > 0.0 {
                    [x / length, y / length]
                } else {
                    [1.0, 0.0]
                };
                let along = Matrix([cos, sin, -sin, cos, from[0], from[1]]);
                let line = PathOp::RoundRect(
                    [-half, -half, length + style.width, style.width].map(constant),
                    [constant(half); 4],
                );
                (self.place.matrix.then(along), line)
            })
            .collect()
    }

    /// Clips to what is outside of its lines.
    fn beside(&self) -> impl Iterator<Item = Clip> {
        self.lines().into_iter().map(|(matrix, line)| {
            let path = [rectangle(EVERYWHERE), line].into();
            Clip::Path(matrix, path, FillRule::EvenOdd)
        })
    }

    /// Clips to what is outside of its area and of its lines.
    fn beyond(&self) -> Vec<Clip> {
        let mut clips = Vec::new();
        // What is half clear counts as either.
        if self.place.alpha < 0.5 {
            return clips;
        }
        if self.fills() {
            clips.extend(self.outside());
        }
        if self.strokes() {
            clips.extend(self.beside());
        }
        clips
    }
}

struct Canvas<'a, 'i> {
    ids: HashMap<&'a str, Node<'a, 'i>>,
    scale: f64,
    layers: Vec<Building>,
    /// The clips around what is being drawn.
    clips: Vec<Clip>,
    shadow: Option<Shadow>,
    /// The paths that cast it, and whether their lines do.
    casters: Vec<(Path, bool)>,
    /// How many times something was painted.
    painted: usize,
    /// How many groups were faded as a whole.
    faded: usize,
}

fn elements<'a, 'i>(node: Node<'a, 'i>) -> impl Iterator<Item = Node<'a, 'i>> {
    node.children().filter(|child| child.is_element())
}

/// What is inside an element, as it is written.
fn inside<'a>(node: Node<'a, '_>) -> &'a str {
    match (node.first_child(), node.last_child()) {
        (Some(first), Some(last)) => {
            &node.document().input_text()[first.range().start..last.range().end]
        }
        _ => "",
    }
}

impl<'a, 'i: 'a> Canvas<'a, 'i> {
    fn layer(&mut self) -> &mut Building {
        self.layers.last_mut().expect("there is always one")
    }

    /// Goes on on a canvas of its own, inside the same clips.
    fn new_layer(&mut self) {
        self.layer().close();
        let mut layer = Building::default();
        for clip in &self.clips {
            layer.clip(clip);
        }
        self.layers.push(layer);
    }

    fn clip(&mut self, clip: Clip) {
        self.layer().clip(&clip);
        self.clips.push(clip);
    }

    fn unclip(&mut self, count: usize) {
        for _ in 0..count {
            self.layer().unclip();
            self.clips.pop();
        }
    }

    fn referred(&self, node: Node<'a, 'i>, attribute: &str) -> Option<Node<'a, 'i>> {
        self.link(node.attribute(attribute)?)
    }

    fn link(&self, value: &str) -> Option<Node<'a, 'i>> {
        let id = value.strip_prefix("url(#")?.strip_suffix(')')?;
        self.ids.get(id).copied()
    }

    fn children(&mut self, parent: Node<'a, 'i>, place: &Place<'a>) {
        let mut nodes = elements(parent).peekable();
        while let Some(node) = nodes.next() {
            let mask = self.referred(node, "mask");
            let (Some(mask), None) = (mask, node.attribute("transform")) else {
                self.element(node, place);
                continue;
            };
            // Neighbours with the same cuts share a canvas.
            let mut run = vec![node];
            while let Some(next) = nodes.next_if(|next| {
                next.attribute("transform").is_none()
                    && self
                        .referred(*next, "mask")
                        .is_some_and(|other| inside(other) == inside(mask))
            }) {
                run.push(next);
            }
            self.masked(mask, place, |canvas| {
                for node in run {
                    canvas.unmasked(node, &place.inside(node));
                }
            });
        }
    }

    fn element(&mut self, node: Node<'a, 'i>, place: &Place<'a>) {
        let place = place.inside(node);
        match self.referred(node, "mask") {
            Some(mask) => {
                let around = Place {
                    alpha: 1.0,
                    ..place
                };
                self.masked(mask, &around, |canvas| canvas.unmasked(node, &place));
            }
            None => self.unmasked(node, &place),
        }
    }

    /// Runs `draw`, without what `mask` cuts out.
    fn masked(
        &mut self,
        mask: Node<'a, 'i>,
        place: &Place<'a>,
        draw: impl FnOnce(&mut Canvas<'a, 'i>),
    ) {
        let mask_place = Place {
            alpha: 1.0,
            style: Style::default(),
            ..*place
        };
        let mut cuts = Vec::new();
        let mut fade = None;
        for node in elements(mask) {
            let fill = node.attribute("fill").unwrap_or("none");
            if fill.starts_with("url(") {
                fade = self.link(fill);
            } else if fill != "#fff" || node.tag_name().name() != "rect" {
                self.gather(node, &mask_place, &[], &mut cuts);
            }
        }
        cuts.retain(|cut| cut.fills() || cut.strokes());
        let clips: Option<Vec<Vec<Clip>>> = cuts.iter().map(Cut::simple).collect();
        let clips = clips.map(|clips| clips.concat());
        match clips {
            Some(clips) if fade.is_none() => {
                let count = clips.len();
                for clip in clips {
                    self.clip(clip);
                }
                draw(self);
                self.unclip(count);
            }
            _ => {
                if self.layer().sheet.is_some() {
                    self.new_layer();
                }
                let first = self.layers.len() - 1;
                draw(self);
                let fade = fade.map(|fade| self.gradient(fade, None));
                for layer in &mut self.layers[first..] {
                    layer.save();
                    if let Some(Some(fade)) = &fade {
                        layer.place(place.matrix);
                        layer.alpha(1.0);
                        layer
                            .ops
                            .push(CanvasOp::Composite(Composite::DestinationIn));
                        layer
                            .ops
                            .push(CanvasOp::FillStyle(Paint::Gradient(Arc::new(fade.clone()))));
                        layer.ops.push(CanvasOp::FillRect(EVERYWHERE.map(constant)));
                    }
                    layer.restore();
                    cut_out(layer, &cuts);
                }
            }
        }
    }

    fn unmasked(&mut self, node: Node<'a, 'i>, place: &Place<'a>) {
        if place.alpha <= 0.0 {
            return;
        }
        let place = &self.faded(node, place);
        let clip = self.clip_of(node, place);
        let clipped = usize::from(clip.is_some());
        if let Some(clip) = clip {
            self.clip(clip);
        }
        match self.referred(node, "filter") {
            Some(filter) if composite(filter) == Some("out") => {
                let mut cuts = Vec::new();
                if let Some(shape) = Shape::of(node, "fill-rule") {
                    cuts.push(Cut {
                        shape,
                        place: *place,
                        clips: Vec::new(),
                    });
                }
                for child in elements(node) {
                    self.gather(child, place, &[], &mut cuts);
                }
                self.casters = casters(&cuts);
                self.shadow = shadow(filter, &place.matrix, self.scale);
                let before = self.painted;
                self.content(node, place);
                self.shadow = None;
                // Each part cast its shadow on those before it.
                if self.painted > before + 1 {
                    self.content(node, place);
                }
            }
            Some(filter) => {
                self.content(node, place);
                self.light(node, place, filter);
            }
            None => self.content(node, place),
        }
        self.unclip(clipped);
    }

    /// Fades an element that is painted more than once as a whole, so that what
    /// is below does not show through.
    fn faded(&mut self, node: Node<'a, 'i>, place: &Place<'a>) -> Place<'a> {
        if place.alpha >= 1.0 || node.attribute("opacity").is_none() {
            return *place;
        }
        let mut shapes = Vec::new();
        if let Some(shape) = Shape::of(node, "fill-rule") {
            shapes.push(Cut {
                shape,
                place: *place,
                clips: Vec::new(),
            });
        }
        for child in elements(node) {
            self.gather(child, place, &[], &mut shapes);
        }
        let paints = |cut: &Cut| usize::from(cut.fills()) + usize::from(cut.strokes());
        if shapes.iter().map(paints).sum::<usize>() < 2 {
            return *place;
        }
        self.faded += 1;
        Place {
            alpha: 1.0,
            sheet: Sheet {
                opacity: place.sheet.opacity * place.alpha as f32,
                group: self.faded,
            },
            ..*place
        }
    }

    /// The clip that `node` has itself.
    fn clip_of(&self, node: Node<'a, 'i>, place: &Place<'a>) -> Option<Clip> {
        let clip = self.referred(node, "clip-path")?;
        let mut shapes: Vec<_> = elements(clip)
            .filter_map(|node| {
                let shape = Shape::of(node, "clip-rule")?;
                Some((place.inside(node).matrix, shape))
            })
            .collect();
        Some(if shapes.len() == 1 {
            let (matrix, shape) = shapes.remove(0);
            Clip::Path(matrix, shape.path, shape.rule)
        } else {
            Clip::Union(shapes)
        })
    }

    /// Every shape in `node`, and what it is clipped to.
    fn gather(
        &self,
        node: Node<'a, 'i>,
        around: &Place<'a>,
        clips: &[Clip],
        cuts: &mut Vec<Cut<'a>>,
    ) {
        let place = around.inside(node);
        let mut clips = clips.to_vec();
        clips.extend(self.clip_of(node, &place));
        if let Some(shape) = Shape::of(node, "fill-rule") {
            cuts.push(Cut {
                shape,
                place,
                clips,
            });
        } else {
            for child in elements(node) {
                self.gather(child, &place, &clips, cuts);
            }
        }
    }

    fn content(&mut self, node: Node<'a, 'i>, place: &Place<'a>) {
        if node.tag_name().name() == "g" {
            self.children(node, place);
        } else if let Some(shape) = Shape::of(node, "fill-rule") {
            self.paint(&shape, place);
        }
    }

    fn paint(&mut self, shape: &Shape, place: &Place<'a>) {
        let style = &place.style;
        if let Some((ink, opacity)) = self.ink(style.fill, shape) {
            let path = shape.path.clone();
            self.ink_with(
                ink,
                opacity,
                place,
                style.fill_opacity,
                CanvasOp::Fill(Some(path), shape.rule),
            );
        }
        if let Some((ink, opacity)) = self.ink(style.stroke, shape).filter(|_| style.width > 0.0) {
            let path = shape.path.clone();
            self.ink_with(
                ink,
                opacity,
                place,
                style.stroke_opacity,
                CanvasOp::Stroke(Some(path)),
            );
        }
    }

    /// `opacity` is that of the canvas, `more` that of the paint.
    fn ink_with(&mut self, ink: Ink, opacity: f32, place: &Place, more: f64, op: CanvasOp) {
        let alpha = place.alpha * more;
        if alpha <= 0.0 {
            return;
        }
        let sheet = Sheet {
            opacity: opacity * place.sheet.opacity,
            ..place.sheet
        };
        if self.layer().sheet.is_some_and(|other| other != sheet) {
            self.new_layer();
        }
        self.painted += 1;
        let strokes = matches!(op, CanvasOp::Stroke(_));
        let shadow = self.shadow.filter(|_| {
            let (CanvasOp::Fill(Some(path), _) | CanvasOp::Stroke(Some(path))) = &op else {
                return false;
            };
            let casts = |(caster, lines): &(Path, bool)| caster == path && *lines == strokes;
            self.casters.iter().any(casts)
        });
        let layer = self.layer();
        layer.sheet = Some(sheet);
        let singular = place.matrix.inverse().is_none();
        if singular {
            layer.save();
        }
        layer.place(place.matrix);
        layer.alpha(alpha);
        if strokes {
            layer.stroke_style(&place.style);
        }
        layer.ink(&ink, strokes);
        if let Some(shadow) = shadow {
            layer.ops.push(CanvasOp::ShadowColor(shadow.color));
            layer.ops.push(CanvasOp::ShadowBlur(px(shadow.blur as f32)));
            let [x, y] = shadow.offset.map(|v| px(v as f32));
            layer.ops.push(CanvasOp::ShadowOffset(Point { x, y }));
        }
        layer.ops.push(op);
        if shadow.is_some() {
            layer.ops.push(CanvasOp::ShadowColor(Color::TRANSPARENT));
        }
        if singular {
            layer.restore();
        }
    }

    /// What `value` paints `shape` with, and how opaque its canvas is.
    fn ink(&self, value: &str, shape: &Shape) -> Option<(Ink, f32)> {
        if value == "none" {
            return None;
        }
        if let Some(rest) = value.strip_prefix(CURRENT) {
            let opacity = rest.strip_prefix('@').and_then(|text| text.parse().ok());
            return Some((Ink::Current, opacity.unwrap_or(1.0)));
        }
        let ink = match self.link(value) {
            Some(gradient) => Ink::Gradient(self.gradient(gradient, Some(shape))?),
            None => Ink::Solid(Color::parse(value)?),
        };
        Some((ink, 1.0))
    }

    /// A gradient from the top of `shape` to its bottom, or without one, from
    /// where to where it says itself.
    fn gradient(&self, node: Node, shape: Option<&Shape>) -> Option<CanvasGradient> {
        let ends = ["y1", "y2"].map(|name| number(node, name).unwrap_or(0.0));
        let [from, to] = match shape {
            Some(shape) => {
                let [top, bottom] = shape.extent()?;
                ends.map(|end| top + (bottom - top) * end)
            }
            None => ends,
        };
        let at = |y: f64| Point {
            x: px(0.0),
            y: px(y as f32),
        };
        let mut gradient = CanvasGradient::linear(at(from), at(to));
        for stop in elements(node) {
            let Color(color) = Color::parse(stop.attribute("stop-color")?)?;
            let alpha = number(stop, "stop-opacity").unwrap_or(1.0);
            let color = Color(color & 0xFFFF_FF00 | (alpha * 255.0).round() as u32);
            let offset = number(stop, "offset").unwrap_or(0.0);
            // They are in order already.
            gradient.stops.push((Percentage(offset as f32), color));
        }
        Some(gradient)
    }

    /// Lights the top edge of what `node` shows.
    fn light(&mut self, node: Node<'a, 'i>, around: &Place<'a>, filter: Node<'a, 'i>) {
        let blur = step(filter, "feGaussianBlur").and_then(|blur| number(blur, "stdDeviation"));
        let (Some(dy), Some(blur), Some([.., alpha])) = (offset(filter), blur, last_matrix(filter))
        else {
            return;
        };
        let mut lit = Vec::new();
        if node.tag_name().name() == "g" {
            for child in elements(node) {
                self.gather(child, around, &[], &mut lit);
            }
        } else if let Some(shape) = Shape::of(node, "fill-rule") {
            lit.push(Cut {
                shape,
                place: *around,
                clips: Vec::new(),
            });
        }
        lit.retain(|cut| cut.fills() || cut.is_drawn());
        let beyond = |cut: &Cut| -> Vec<Clip> {
            if cut.is_drawn() {
                cut.beside().collect()
            } else {
                cut.outside().collect()
            }
        };
        // The light ends softly, which shows on a large icon only.
        let bands: &[f64] = if blur * self.scale < 0.4 {
            &[0.0]
        } else {
            &[-1.0, 0.0, 1.0]
        };
        let [_, _, c, d, _, _] = around.matrix.0;
        let white = alpha / bands.len() as f64 * 255.0;
        let white = Color::rgba(255, 255, 255, white.round() as u8);
        for band in bands {
            let dy = dy + band * blur;
            let down = Matrix::translate(c * dy, d * dy);
            for (index, cut) in lit.iter().enumerate() {
                let mut clips = cut.clips.clone();
                clips.push(if cut.is_drawn() {
                    let lines = cut.lines().into_iter().map(|(matrix, line)| {
                        let path = [line].into();
                        let rule = FillRule::NonZero;
                        (matrix, Shape { path, rule })
                    });
                    Clip::Union(lines.collect())
                } else {
                    let Shape { path, rule } = &cut.shape;
                    Clip::Path(cut.place.matrix, path.clone(), *rule)
                });
                // Where two shapes are lit, they are lit once.
                clips.extend(lit[..index].iter().flat_map(beyond));
                for clip in lit.iter().flat_map(beyond) {
                    clips.push(clip.moved(down));
                }
                let count = clips.len();
                for clip in clips {
                    self.clip(clip);
                }
                let layer = self.layer();
                layer.place(around.matrix);
                layer.alpha(around.alpha);
                layer.ops.push(CanvasOp::Composite(Composite::Overlay));
                layer.ops.push(CanvasOp::FillStyle(Paint::Color(white)));
                layer.ops.push(CanvasOp::FillRect(EVERYWHERE.map(constant)));
                self.unclip(count);
            }
        }
    }
}

/// What casts the shadow of a group. A path that is painted more than once, as
/// an area and its outline are, casts one.
fn casters(cuts: &[Cut]) -> Vec<(Path, bool)> {
    let mut casters: Vec<(&Cut, bool)> = Vec::new();
    // How much of the shadow a paint makes up.
    let weight = |(cut, lines): (&Cut, bool)| match lines {
        true if cut.is_drawn() => 1.0 + cut.place.style.width,
        true => 0.0,
        false => 1.0,
    };
    for cut in cuts {
        let paints = [(cut.fills(), false), (cut.strokes(), true)];
        for (_, lines) in paints.into_iter().filter(|(paints, _)| *paints) {
            let same = |(other, _): &&mut (&Cut, bool)| other.shape.path == cut.shape.path;
            match casters.iter_mut().find(same) {
                Some(caster) if weight(*caster) < weight((cut, lines)) => *caster = (cut, lines),
                Some(_) => {}
                None => casters.push((cut, lines)),
            }
        }
    }
    let kept = casters.into_iter();
    kept.map(|(cut, lines)| (cut.shape.path.clone(), lines))
        .collect()
}

/// Erases what `cuts` cut out of a canvas.
fn cut_out(layer: &mut Building, cuts: &[Cut]) {
    for (index, cut) in cuts.iter().enumerate() {
        if cut.is_back() {
            continue;
        }
        // What comes back is not erased to begin with.
        let back = cuts[index + 1..].iter().filter(|later| later.is_back());
        let clips = [cut.clips.clone(), back.flat_map(Cut::beyond).collect()].concat();
        for clip in &clips {
            layer.clip(clip);
        }
        layer.save();
        layer
            .ops
            .push(CanvasOp::Composite(Composite::DestinationOut));
        let style = &cut.place.style;
        let path = &cut.shape.path;
        layer.place(cut.place.matrix);
        if cut.fills() {
            layer.alpha(cut.place.alpha * style.fill_opacity);
            layer.ink(&Ink::Solid(Color::BLACK), false);
            let fill = CanvasOp::Fill(Some(path.clone()), cut.shape.rule);
            layer.ops.push(fill);
        }
        if cut.strokes() {
            let alpha = cut.place.alpha * style.stroke_opacity;
            // What is half erased already is not erased again.
            if cut.fills() && alpha < 1.0 {
                for clip in cut.outside() {
                    layer.push_clip(&clip);
                }
                layer.place(cut.place.matrix);
            }
            layer.alpha(alpha);
            layer.stroke_style(style);
            layer.ink(&Ink::Solid(Color::BLACK), true);
            layer.ops.push(CanvasOp::Stroke(Some(path.clone())));
        }
        layer.restore();
        for _ in &clips {
            layer.unclip();
        }
    }
}

fn step<'a, 'i>(filter: Node<'a, 'i>, name: &str) -> Option<Node<'a, 'i>> {
    elements(filter)
        .filter(|node| node.tag_name().name() == name)
        .last()
}

fn composite<'a>(filter: Node<'a, '_>) -> Option<&'a str> {
    step(filter, "feComposite")?.attribute("operator")
}

fn offset(filter: Node) -> Option<f64> {
    number(step(filter, "feOffset")?, "dy")
}

/// The colour and the opacity the last step of a filter gives.
fn last_matrix(filter: Node) -> Option<[f64; 4]> {
    let values = numbers(step(filter, "feColorMatrix")?.attribute("values")?);
    Some([
        *values.get(4)?,
        *values.get(9)?,
        *values.get(14)?,
        *values.get(18)?,
    ])
}

/// A shadow is in points, whatever the canvas's transform.
fn shadow(filter: Node, matrix: &Matrix, scale: f64) -> Option<Shadow> {
    let [r, g, b, a] = last_matrix(filter)?.map(|v| (v * 255.0).round() as u8);
    let [_, _, c, d, _, _] = matrix.0;
    let dy = offset(filter)?;
    let deviation = number(step(filter, "feGaussianBlur")?, "stdDeviation")?;
    Some(Shadow {
        color: Color::rgba(r, g, b, a),
        // Twice the deviation, as in CSS.
        blur: 2.0 * deviation * scale,
        offset: [c * dy, d * dy],
    })
}
