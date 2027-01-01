// This Source Code Form is subject to the terms of the Mozilla Public
// License, v. 2.0. If a copy of the MPL was not distributed with this
// file, You can obtain one at http://mozilla.org/MPL/2.0/.
// Adapted from bbox_with_transform in zimond/resvg 3495d870,
// crates/usvg-tree/src/lib.rs. Paths here already have their transform applied.
use kurbo::{CubicBez, ParamCurveExtrema, Point};
use tiny_skia::{Path, PathSegment, Rect};

pub fn bounds(path: &Path) -> Option<[f64; 4]> {
    let first = path.points().first()?;
    let (mut x, mut y) = (first.x, first.y);
    let (mut left, mut top, mut right, mut bottom) = (x, y, x, y);
    for segment in path.segments() {
        match segment {
            PathSegment::MoveTo(p) | PathSegment::LineTo(p) => {
                x = p.x;
                y = p.y;
                left = left.min(x);
                top = top.min(y);
                right = right.max(x);
                bottom = bottom.max(y);
            }
            PathSegment::CubicTo(a, b, p) => {
                let curve = CubicBez::new(
                    Point::new(x as f64, y as f64),
                    Point::new(a.x as f64, a.y as f64),
                    Point::new(b.x as f64, b.y as f64),
                    Point::new(p.x as f64, p.y as f64),
                );
                let r = curve.bounding_box();
                left = left.min(r.x0 as f32);
                top = top.min(r.y0 as f32);
                right = right.max(r.x1 as f32);
                bottom = bottom.max(r.y1 as f32);
                x = p.x;
                y = p.y;
            }
            // Validated Cricut paths contain only M/L/C/Z commands.
            _ => {}
        }
    }
    let r = Rect::from_xywh(left, top, right - left, bottom - top)?;
    Some([
        r.x() as f64,
        r.y() as f64,
        r.width() as f64,
        r.height() as f64,
    ])
}
