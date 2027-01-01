use serde::{Deserialize, Serialize};
use std::io::Cursor;
use tiny_skia::{
    FillRule, FilterQuality, Paint, Path, PathBuilder, Pattern, Pixmap, Rect, SpreadMode, Stroke,
    Transform,
};
mod alpha;
mod bounds;
mod composite;
mod nesting;
use bounds::bounds;
mod path;
mod png_decode;
use path::{parse, path};

type Result<T> = std::result::Result<T, String>;
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Sticker {
    native_width: f64,
    native_height: f64,
    scale_x: f64,
    scale_y: f64,
    transform: [f64; 6],
    border: f64,
    color: [u8; 3],
    fill_rule: u8,
    cut_path: String,
    cached_border_path: Option<String>,
    cached_print_path: Option<String>,
    x: f64,
    y: f64,
    rotation: bool,
}
#[derive(Serialize, Default)]
#[serde(rename_all = "camelCase")]
struct Check {
    pixel_width: u32,
    pixel_height: u32,
    depth: u8,
    cut_bounds: Option<[f64; 4]>,
    artwork_path_overlap: f64,
    border_components: usize,
    cached_border_bounds: Option<[f64; 4]>,
    cached_border_overlap: Option<f64>,
    cached_border_components: usize,
    cached_border_holes: bool,
    cached_print_bounds: Option<[f64; 4]>,
    cached_print_overlap: Option<f64>,
}
struct Footprint {
    data: Vec<u8>,
    width: usize,
    height: usize,
    x: i32,
    y: i32,
    rotation: bool,
}
pub struct Renderer {
    sheet: Pixmap,
    sheet_transform: Transform,
    footprints: Vec<Footprint>,
    response: Vec<u8>,
    png: Vec<u8>,
}
fn pixmap(width: usize, height: usize) -> Result<Pixmap> {
    Pixmap::new(
        u32::try_from(width).map_err(|_| "Image width overflow")?,
        u32::try_from(height).map_err(|_| "Image height overflow")?,
    )
    .ok_or_else(|| "Cannot allocate renderer pixels".into())
}
// The viewBox's default xMidYMid meet transform uses f32 throughout resvg.
fn viewbox(w: usize, h: usize, x: f64, y: f64, width: f64, height: f64) -> Transform {
    let (x, y, width, height) = (x as f32, y as f32, width as f32, height as f32);
    let scale = (w as f32 / width).min(h as f32 / height);
    Transform::from_row(
        scale,
        0.,
        0.,
        scale,
        -x * scale + (w as f32 - width * scale) / 2.,
        -y * scale + (h as f32 - height * scale) / 2.,
    )
}
fn raster_path(
    p: &Path,
    w: usize,
    h: usize,
    ts: Transform,
    rule: FillRule,
    stroke: Option<f32>,
) -> Result<tiny_skia::Mask> {
    let mut image = tiny_skia::Mask::new(w as u32, h as u32).ok_or("Cannot allocate path mask")?;
    image.fill_path(p, rule, true, ts);
    if let Some(width) = stroke {
        let stroke = Stroke {
            width,
            line_cap: tiny_skia::LineCap::Round,
            line_join: tiny_skia::LineJoin::Round,
            ..Stroke::default()
        };
        if let Some(outline) = p.stroke(
            &stroke,
            tiny_skia::PathStroker::compute_resolution_scale(&ts),
        ) {
            image.fill_path(&outline, FillRule::Winding, true, ts);
        }
    }
    for a in image.data_mut() {
        *a = u8::from(*a >= 128);
    }
    Ok(image)
}
// Masks contain only 0 and 1. Count sixteen pixels with one SIMD bitmask.
fn mask_count(data: &[u8]) -> usize {
    let mut count = 0;
    let mut chunks = data.chunks_exact(16);
    for chunk in &mut chunks {
        #[cfg(target_arch = "wasm32")]
        unsafe {
            use core::arch::wasm32::*;
            count +=
                i8x16_bitmask(i8x16_shl(v128_load(chunk.as_ptr().cast()), 7)).count_ones() as usize;
        }
        #[cfg(not(target_arch = "wasm32"))]
        {
            count += chunk.iter().map(|&value| value as usize).sum::<usize>();
        }
    }
    count
        + chunks
            .remainder()
            .iter()
            .map(|&value| value as usize)
            .sum::<usize>()
}
fn agreement(a: &[u8], b: &[u8]) -> f64 {
    let (mut intersection, mut union) = (0usize, 0usize);
    for (&a, &b) in a.iter().zip(b) {
        intersection += (a & b) as usize;
        union += (a | b) as usize;
    }
    if union == 0 {
        0.
    } else {
        intersection as f64 / union as f64
    }
}
fn flood(data: &[u8], w: usize, start: usize, value: u8, seen: &mut [u8], queue: &mut Vec<usize>) {
    queue.clear();
    queue.push(start);
    while let Some(seed) = queue.pop() {
        if seen[seed] != 0 {
            continue;
        }
        let row = seed / w * w;
        let mut left = seed;
        let mut right = seed + 1;
        while left > row && data[left - 1] == value && seen[left - 1] == 0 {
            left -= 1;
        }
        while right < row + w && data[right] == value && seen[right] == 0 {
            right += 1;
        }
        seen[left..right].fill(1);
        for adjacent in [
            row.checked_sub(w),
            if row + w < data.len() {
                Some(row + w)
            } else {
                None
            },
        ]
        .into_iter()
        .flatten()
        {
            let mut in_run = false;
            for x in left - row..right - row {
                let i = adjacent + x;
                let matches = data[i] == value && seen[i] == 0;
                if matches && !in_run {
                    queue.push(i);
                }
                in_run = matches;
            }
        }
    }
}
fn fill_holes(data: &mut [u8], w: usize, h: usize) {
    let mut seen = vec![0; data.len()];
    let mut queue = Vec::new();
    for i in (0..w)
        .chain((h - 1) * w..h * w)
        .chain((0..h).flat_map(|y| [y * w, y * w + w - 1]))
    {
        if data[i] == 0 && seen[i] == 0 {
            flood(data, w, i, 0, &mut seen, &mut queue);
        }
    }
    for (v, s) in data.iter_mut().zip(seen) {
        if s == 0 {
            *v = 1;
        }
    }
}
fn components(data: &[u8], w: usize) -> usize {
    let mut seen = vec![0; data.len()];
    let mut queue = Vec::new();
    let mut count = 0;
    for i in 0..data.len() {
        if data[i] != 0 && seen[i] == 0 {
            count += 1;
            flood(data, w, i, 1, &mut seen, &mut queue);
        }
    }
    count
}
fn decode_pixels(bytes: &[u8]) -> Result<(Vec<u8>, u32, u32, u8)> {
    if let Some((data, width, height)) = png_decode::rgba(bytes)? {
        return Ok((data, width, height, 8));
    }
    let mut decoder = png::Decoder::new(Cursor::new(bytes));
    decoder.set_limits(png::Limits { bytes: usize::MAX });
    decoder.set_transformations(png::Transformations::normalize_to_color8());
    decoder.ignore_checksums(false);
    let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
    let depth = reader.info().bit_depth as u8;
    let mut data = vec![
        0;
        reader
            .output_buffer_size()
            .ok_or("PNG dimensions overflow")?
    ];
    let info = reader.next_frame(&mut data).map_err(|e| e.to_string())?;
    reader.finish().map_err(|e| e.to_string())?;
    data.truncate(info.buffer_size());
    let rgba = match info.color_type {
        png::ColorType::Rgba => data,
        png::ColorType::Rgb => data
            .chunks_exact(3)
            .flat_map(|v| [v[0], v[1], v[2], 255])
            .collect(),
        png::ColorType::Grayscale => data.iter().flat_map(|&v| [v, v, v, 255]).collect(),
        png::ColorType::GrayscaleAlpha => data
            .chunks_exact(2)
            .flat_map(|v| [v[0], v[0], v[0], v[1]])
            .collect(),
        _ => return Err("Unsupported decoded PNG layout".into()),
    };
    Ok((rgba, info.width, info.height, depth))
}
fn decode(bytes: &[u8]) -> Result<(Pixmap, u8)> {
    let (mut rgba, width, height, depth) = decode_pixels(bytes)?;
    // Exact tiny-skia integer premultiplication, also used by resvg's PNG path.
    let mut pixels = rgba.chunks_exact_mut(16);
    for block in &mut pixels {
        #[cfg(target_arch = "wasm32")]
        unsafe {
            use core::arch::wasm32::*;
            let value = v128_load(block.as_ptr().cast());
            let alpha = v128_or(
                u8x16_swizzle(
                    value,
                    u8x16(3, 3, 3, 3, 7, 7, 7, 7, 11, 11, 11, 11, 15, 15, 15, 15),
                ),
                i32x4_splat(0xff000000u32 as i32),
            );
            let lo = i16x8_add(
                i16x8_mul(u16x8_extend_low_u8x16(value), u16x8_extend_low_u8x16(alpha)),
                i16x8_splat(128),
            );
            let hi = i16x8_add(
                i16x8_mul(
                    u16x8_extend_high_u8x16(value),
                    u16x8_extend_high_u8x16(alpha),
                ),
                i16x8_splat(128),
            );
            let lo = u16x8_shr(i16x8_add(lo, u16x8_shr(lo, 8)), 8);
            let hi = u16x8_shr(i16x8_add(hi, u16x8_shr(hi, 8)), 8);
            v128_store(block.as_mut_ptr().cast(), u8x16_narrow_i16x8(lo, hi));
        }
        #[cfg(not(target_arch = "wasm32"))]
        for p in block.chunks_exact_mut(4) {
            for c in 0..3 {
                let v = p[c] as u32 * p[3] as u32 + 128;
                p[c] = ((v + (v >> 8)) >> 8) as u8;
            }
        }
    }
    for p in pixels.into_remainder().chunks_exact_mut(4) {
        for c in 0..3 {
            let v = p[c] as u32 * p[3] as u32 + 128;
            p[c] = ((v + (v >> 8)) >> 8) as u8;
        }
    }
    Ok((
        Pixmap::from_vec(
            rgba,
            tiny_skia::IntSize::from_wh(width, height).ok_or("Invalid PNG size")?,
        )
        .ok_or("Invalid PNG pixels")?,
        depth,
    ))
}
fn bitmap(target: &mut Pixmap, image: &Pixmap, rect: Rect, ts: Transform) {
    let pattern_ts = Transform::from_row(
        rect.width() / image.width() as f32,
        0.,
        0.,
        rect.height() / image.height() as f32,
        rect.x(),
        rect.y(),
    );
    let paint = Paint {
        shader: Pattern::new(
            image.as_ref(),
            SpreadMode::Pad,
            FilterQuality::Bicubic,
            1.,
            pattern_ts,
        ),
        ..Paint::default()
    };
    target.fill_rect(rect, &paint, ts, None);
}
// Borders contain only transparent pixels and two opaque colors. Uniform
// bicubic support can be painted directly; edge tiles retain the same sampler.
fn border_bitmap(target: &mut Pixmap, image: &Pixmap, rect: Rect, ts: Transform) {
    let Some(device) = rect.transform(ts) else {
        return;
    };
    let local = Transform::from_row(
        rect.width() / image.width() as f32,
        0.,
        0.,
        rect.height() / image.height() as f32,
        rect.x(),
        rect.y(),
    );
    let transform = ts.pre_concat(local);
    let Some(inverse) = transform.invert() else {
        return;
    };
    let pattern = Paint {
        shader: Pattern::new(
            image.as_ref(),
            SpreadMode::Pad,
            FilterQuality::Bicubic,
            1.,
            transform,
        ),
        ..Paint::default()
    };
    let (sw, sh) = (image.width() as usize, image.height() as usize);
    let left = device.left().floor().max(0.) as usize;
    let right = device.right().ceil().min(target.width() as f32).max(0.) as usize;
    let top = device.top().floor().max(0.) as usize;
    let bottom = device.bottom().ceil().min(target.height() as f32).max(0.) as usize;
    for y in (top..bottom).step_by(16) {
        for x in (left..right).step_by(16) {
            let Some(tile) = Rect::from_ltrb(
                (x as f32).max(device.left()),
                (y as f32).max(device.top()),
                ((x + 16) as f32).min(device.right()).min(right as f32),
                ((y + 16) as f32).min(device.bottom()).min(bottom as f32),
            ) else {
                continue;
            };
            let mut corners = [
                tiny_skia::Point::from_xy(tile.left(), tile.top()),
                tiny_skia::Point::from_xy(tile.right(), tile.top()),
                tiny_skia::Point::from_xy(tile.left(), tile.bottom()),
                tiny_skia::Point::from_xy(tile.right(), tile.bottom()),
            ];
            inverse.map_points(&mut corners);
            let minx = (corners.iter().map(|p| p.x).fold(f32::INFINITY, f32::min) - 3.)
                .floor()
                .max(0.) as usize;
            let miny = (corners.iter().map(|p| p.y).fold(f32::INFINITY, f32::min) - 3.)
                .floor()
                .max(0.) as usize;
            let maxx = ((corners
                .iter()
                .map(|p| p.x)
                .fold(f32::NEG_INFINITY, f32::max)
                + 3.)
                .ceil()
                .max(0.) as usize)
                .min(sw - 1);
            let maxy = ((corners
                .iter()
                .map(|p| p.y)
                .fold(f32::NEG_INFINITY, f32::max)
                + 3.)
                .ceil()
                .max(0.) as usize)
                .min(sh - 1);
            let (minx, miny) = (minx.min(sw - 1), miny.min(sh - 1));
            let offset = (miny * sw + minx) * 4;
            let color = &image.data()[offset..offset + 4];
            let mut uniform = true;
            'scan: for sy in miny..=maxy {
                for sx in minx..=maxx {
                    if image.data()[(sy * sw + sx) * 4..(sy * sw + sx) * 4 + 4] != *color {
                        uniform = false;
                        break 'scan;
                    }
                }
            }
            if uniform && color[3] == 0 {
                continue;
            }
            if uniform
                && color[3] == 255
                && tile.left().fract() == 0.
                && tile.top().fract() == 0.
                && tile.right().fract() == 0.
                && tile.bottom().fract() == 0.
            {
                let stride = target.width() as usize * 4;
                for row in tile.top() as usize..tile.bottom() as usize {
                    for pixel in target.data_mut()[row * stride + tile.left() as usize * 4
                        ..row * stride + tile.right() as usize * 4]
                        .chunks_exact_mut(4)
                    {
                        pixel.copy_from_slice(color);
                    }
                }
                continue;
            }
            let mut solid = Paint {
                force_hq_pipeline: true,
                ..Paint::default()
            };
            let paint = if uniform && color[3] == 255 {
                solid.set_color_rgba8(color[0], color[1], color[2], 255);
                &solid
            } else {
                &pattern
            };
            target.fill_path(
                &PathBuilder::from_rect(tile),
                paint,
                FillRule::Winding,
                Transform::identity(),
                None,
            );
        }
    }
}
impl Renderer {
    fn new(width: f64, height: f64) -> Result<Self> {
        let (w, h) = (
            (width * 300. / 72.).round() as usize,
            (height * 300. / 72.).round() as usize,
        );
        let mut sheet = pixmap(w, h)?;
        let ts = viewbox(w, h, 0., 0., width, height);
        let mut paint = Paint::default();
        paint.set_color_rgba8(255, 255, 255, 255);
        let rect =
            Rect::from_xywh(0., 0., width as f32, height as f32).ok_or("Invalid sheet bounds")?;
        sheet.fill_path(
            &PathBuilder::from_rect(rect),
            &paint,
            FillRule::Winding,
            ts,
            None,
        );
        Ok(Self {
            sheet,
            sheet_transform: ts,
            footprints: vec![],
            response: vec![],
            png: vec![],
        })
    }
    // Keep rendering separate from config parsing to reduce first-use WASM compilation.
    #[inline(never)]
    fn add(&mut self, s: Sticker, png: &[u8]) -> Result<Check> {
        let (image, depth) = decode(png)?;
        let (nw, nh) = (s.native_width, s.native_height);
        let resolution = 1f64.min(1600. / nw.max(nh));
        let (width, height) = (
            (nw * resolution).ceil() as usize,
            (nh * resolution).ceil() as usize,
        );
        let rule = if s.fill_rule == 1 {
            FillRule::Winding
        } else {
            FillRule::EvenOdd
        };
        let tokens = parse(&s.cut_path)?;
        let source = path(&tokens, 1., 1., None)?;
        let mut check = Check {
            pixel_width: image.width(),
            pixel_height: image.height(),
            depth,
            cut_bounds: bounds(&source),
            ..Check::default()
        };
        let cut = raster_path(
            &source,
            width,
            height,
            viewbox(width, height, 0., 0., nw, nh),
            rule,
            None,
        )?;
        let (mut intersection, mut union) = (0usize, 0usize);
        let native = depth == 8
            && nw == width as f64
            && nh == height as f64
            && image.width() as usize == width
            && image.height() as usize == height;
        if native {
            for (&cut, pixel) in cut.data().iter().zip(image.data().chunks_exact(4)) {
                let printed = u8::from(pixel[3] > 0);
                intersection += (printed & cut) as usize;
                union += (printed | cut) as usize;
            }
        } else {
            union = mask_count(cut.data());
            let sampled = depth == 8
                && unsafe {
                    alpha::sample(
                        image.data().as_ptr(),
                        image.width() as usize,
                        image.height() as usize,
                        nw as f32,
                        nh as f32,
                        width,
                        height,
                        |start, end, value| {
                            if value != 0 {
                                let covered = if end == start + 1 {
                                    cut.data()[start] as usize
                                } else {
                                    mask_count(&cut.data()[start..end])
                                };
                                intersection += covered;
                                union += end - start - covered;
                            }
                        },
                    ) != 0
                };
            if !sampled {
                let mut raster = pixmap(width, height)?;
                bitmap(
                    &mut raster,
                    &image,
                    Rect::from_xywh(0., 0., nw as f32, nh as f32)
                        .ok_or("Invalid artwork bounds")?,
                    viewbox(width, height, 0., 0., nw, nh),
                );
                for (&cut, pixel) in cut.data().iter().zip(raster.data().chunks_exact(4)) {
                    if pixel[3] > 0 {
                        intersection += cut as usize;
                        union += 1 - cut as usize;
                    }
                }
            }
        }
        check.artwork_path_overlap = if union == 0 {
            0.
        } else {
            intersection as f64 / union as f64
        };
        let (w, h, b) = (nw * s.scale_x, nh * s.scale_y, s.border);
        let (pw, ph) = (
            ((w + 2. * b) * 300. / 72.).ceil() as usize,
            ((h + 2. * b) * 300. / 72.).ceil() as usize,
        );
        let ts = viewbox(pw, ph, -b, -b, w + 2. * b, h + 2. * b);
        let shape = path(&tokens, s.scale_x, s.scale_y, None)?;
        let mut border = raster_path(&shape, pw, ph, ts, rule, Some((2. * b) as f32))?;
        fill_holes(border.data_mut(), pw, ph);
        let mut footprint = border.data().to_vec();
        check.border_components = components(border.data(), pw);
        if let Some(ref text) = s.cached_border_path {
            let p = path(&parse(text)?, 1., 1., Some(1))?;
            check.cached_border_bounds = bounds(&p);
            let cached = raster_path(&p, pw, ph, ts, FillRule::Winding, None)?;
            for (v, &c) in footprint.iter_mut().zip(cached.data()) {
                *v |= c;
            }
            check.cached_border_components = components(cached.data(), pw);
            let mut solid = cached.clone();
            fill_holes(solid.data_mut(), pw, ph);
            check.cached_border_holes = solid != cached;
            check.cached_border_overlap = Some(agreement(cached.data(), border.data()));
            border = cached;
        }
        if let Some(ref text) = s.cached_print_path {
            if text == &s.cut_path {
                check.cached_print_bounds = check.cut_bounds;
                check.cached_print_overlap = Some(agreement(cut.data(), cut.data()));
            } else {
                let p = path(&parse(text)?, 1., 1., None)?;
                check.cached_print_bounds = bounds(&p);
                check.cached_print_overlap = Some(agreement(
                    raster_path(
                        &p,
                        width,
                        height,
                        viewbox(width, height, 0., 0., nw, nh),
                        rule,
                        None,
                    )?
                    .data(),
                    cut.data(),
                ));
            }
        }
        drop((cut, tokens, source, shape));
        // Turn the binary mask into three palette indices in place. Guide
        // pixels remain nonzero, so later neighbor tests see the same shape.
        let border = border.data_mut();
        for y in 0..ph {
            for x in 0..pw {
                let i = y * pw + x;
                let edge = border[i] != 0
                    && (x < 3
                        || x >= pw.saturating_sub(3)
                        || y < 3
                        || y >= ph.saturating_sub(3)
                        || border[i - 3] == 0
                        || border[i + 3] == 0
                        || border[i - pw * 3] == 0
                        || border[i + pw * 3] == 0);
                if edge {
                    border[i] = 2;
                }
            }
        }
        let t = s.transform.map(|value| value as f32);
        let placement = self
            .sheet_transform
            .pre_concat(Transform::from_row(t[0], t[1], t[2], t[3], t[4], t[5]));
        let palette = [
            [0, 0, 0, 0],
            [s.color[0], s.color[1], s.color[2], 255],
            [218, 0, 122, 255],
        ];
        let border_rect = Rect::from_xywh(
            -b as f32,
            -b as f32,
            (w + 2. * b) as f32,
            (h + 2. * b) as f32,
        )
        .ok_or("Invalid border bounds")?;
        if composite::draw::<true>(
            &mut self.sheet,
            border,
            pw,
            ph,
            &palette,
            border_rect,
            placement,
        )
        .is_none()
        {
            let mut border_image = pixmap(pw, ph)?;
            for (pixel, &index) in border_image
                .data_mut()
                .chunks_exact_mut(4)
                .zip(border.iter())
            {
                pixel.copy_from_slice(&palette[index as usize]);
            }
            border_bitmap(&mut self.sheet, &border_image, border_rect, placement);
        }
        let image_rect =
            Rect::from_xywh(0., 0., w as f32, h as f32).ok_or("Invalid artwork bounds")?;
        if composite::draw::<false>(
            &mut self.sheet,
            image.data(),
            image.width() as usize,
            image.height() as usize,
            &palette,
            image_rect,
            placement,
        )
        .is_none()
        {
            bitmap(&mut self.sheet, &image, image_rect, placement);
        }
        self.footprints.push(Footprint {
            data: footprint,
            width: pw,
            height: ph,
            x: (s.x * 300.).round() as i32,
            y: (s.y * 300.).round() as i32,
            rotation: s.rotation,
        });
        Ok(check)
    }
}
#[no_mangle]
pub extern "C" fn create(width: f64, height: f64) -> *mut Renderer {
    match Renderer::new(width, height) {
        Ok(r) => Box::into_raw(Box::new(r)),
        Err(_) => std::ptr::null_mut(),
    }
}
#[no_mangle]
pub unsafe extern "C" fn destroy(r: *mut Renderer) {
    drop(Box::from_raw(r));
}
#[no_mangle]
pub unsafe extern "C" fn add(
    r: *mut Renderer,
    config: *const u8,
    len: usize,
    png: *const u8,
    png_len: usize,
) -> u32 {
    let r = &mut *r;
    let result = serde_json::from_slice(std::slice::from_raw_parts(config, len))
        .map_err(|e| e.to_string())
        .and_then(|s| r.add(s, std::slice::from_raw_parts(png, png_len)));
    match result {
        Ok(check) => {
            r.response = serde_json::to_vec(&check).unwrap();
            1
        }
        Err(error) => {
            r.response = match error.strip_prefix("path:") {
                Some(message) => {
                    serde_json::to_vec(&serde_json::json!({"pathError":message})).unwrap()
                }
                None => serde_json::to_vec(&error).unwrap(),
            };
            0
        }
    }
}
#[no_mangle]
pub unsafe extern "C" fn response_ptr(r: *const Renderer) -> *const u8 {
    (*r).response.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn response_len(r: *const Renderer) -> usize {
    (*r).response.len()
}
#[no_mangle]
pub unsafe extern "C" fn footprint_ptr(r: *const Renderer, i: usize) -> *const u8 {
    (&(*r).footprints)[i].data.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn footprint_len(r: *const Renderer, i: usize) -> usize {
    (&(*r).footprints)[i].data.len()
}
#[no_mangle]
pub unsafe extern "C" fn footprint_width(r: *const Renderer, i: usize) -> usize {
    (&(*r).footprints)[i].width
}
#[no_mangle]
pub unsafe extern "C" fn footprint_height(r: *const Renderer, i: usize) -> usize {
    (&(*r).footprints)[i].height
}
#[no_mangle]
pub unsafe extern "C" fn finish(r: *mut Renderer) -> u32 {
    let r = &mut *r;
    for p in r.sheet.data_mut().chunks_exact_mut(4) {
        let c = tiny_skia::PremultipliedColorU8::from_rgba(p[0], p[1], p[2], p[3])
            .unwrap()
            .demultiply();
        p.copy_from_slice(&[c.red(), c.green(), c.blue(), c.alpha()]);
    }
    let mut encoder = png::Encoder::new(&mut r.png, r.sheet.width(), r.sheet.height());
    encoder.set_compression(png::Compression::Fastest);
    encoder.set_color(png::ColorType::Rgba);
    encoder.set_depth(png::BitDepth::Eight);
    let result = encoder
        .write_header()
        .and_then(|mut writer| writer.write_image_data(r.sheet.data()));
    if let Err(e) = result {
        r.response = serde_json::to_vec(&e.to_string()).unwrap();
        0
    } else {
        1
    }
}
#[no_mangle]
pub unsafe extern "C" fn png_ptr(r: *const Renderer) -> *const u8 {
    (*r).png.as_ptr()
}
#[no_mangle]
pub unsafe extern "C" fn png_len(r: *const Renderer) -> usize {
    (*r).png.len()
}

fn expand(f: &Footprint, r: usize) -> Footprint {
    let (source, sw, sh) = if f.rotation {
        let mut data = vec![0; f.data.len()];
        for y in 0..f.height {
            for x in 0..f.width {
                data[x * f.height + f.height - 1 - y] = f.data[y * f.width + x];
            }
        }
        (data, f.height, f.width)
    } else {
        (f.data.clone(), f.width, f.height)
    };
    let (w, h) = (sw + 2 * r, sh + 2 * r);
    let mut padded = vec![0; w * h];
    let mut horizontal = vec![0; w * h];
    let mut data = vec![0; w * h];
    for y in 0..sh {
        padded[(y + r) * w + r..(y + r) * w + r + sw]
            .copy_from_slice(&source[y * sw..(y + 1) * sw]);
    }
    for y in 0..h {
        let mut count = padded[y * w..y * w + r + 1]
            .iter()
            .map(|&v| v as usize)
            .sum::<usize>();
        for x in 0..w {
            horizontal[y * w + x] = u8::from(count > 0);
            if x >= r {
                count -= padded[y * w + x - r] as usize;
            }
            if x + r + 1 < w {
                count += padded[y * w + x + r + 1] as usize;
            }
        }
    }
    for x in 0..w {
        let mut count = (0..=r)
            .map(|y| horizontal[y * w + x] as usize)
            .sum::<usize>();
        for y in 0..h {
            data[y * w + x] = u8::from(count > 0);
            if y >= r {
                count -= horizontal[(y - r) * w + x] as usize;
            }
            if y + r + 1 < h {
                count += horizontal[(y + r + 1) * w + x] as usize;
            }
        }
    }
    Footprint {
        data,
        width: w,
        height: h,
        x: f.x - r as i32,
        y: f.y - r as i32,
        rotation: false,
    }
}
#[derive(Deserialize)]
struct Pair {
    a: usize,
    b: usize,
}
#[no_mangle]
pub unsafe extern "C" fn collisions(
    r: *mut Renderer,
    pairs: *const u8,
    len: usize,
    radius: usize,
) -> u32 {
    let r = &mut *r;
    let pairs: Vec<Pair> = match serde_json::from_slice(std::slice::from_raw_parts(pairs, len)) {
        Ok(p) => p,
        Err(e) => {
            r.response = serde_json::to_vec(&e.to_string()).unwrap();
            return 0;
        }
    };
    let mut expanded: Vec<Option<Footprint>> = (0..r.footprints.len()).map(|_| None).collect();
    let mut result = vec![];
    for (i, p) in pairs.iter().enumerate() {
        for index in [p.a, p.b] {
            let Some(slot) = expanded.get_mut(index) else {
                r.response = b"\"Invalid footprint index\"".to_vec();
                return 0;
            };
            if slot.is_none() {
                *slot = Some(expand(&r.footprints[index], radius));
            }
        }
        let a = expanded[p.a].as_ref().unwrap();
        let b = expanded[p.b].as_ref().unwrap();
        let mut collision = false;
        'rows: for y in a.y.max(b.y)..(a.y + a.height as i32).min(b.y + b.height as i32) {
            for x in a.x.max(b.x)..(a.x + a.width as i32).min(b.x + b.width as i32) {
                if a.data[(y - a.y) as usize * a.width + (x - a.x) as usize] != 0
                    && b.data[(y - b.y) as usize * b.width + (x - b.x) as usize] != 0
                {
                    collision = true;
                    break 'rows;
                }
            }
        }
        if collision {
            result.push(i);
        }
    }
    r.response = serde_json::to_vec(&result).unwrap();
    1
}

// Validation callers need visibility, not a copied RGBA bitmap. Keep 16-bit
// samples here so alpha rounding matches PNGjs instead of dropping low bytes.
#[no_mangle]
pub unsafe extern "C" fn inspect_png(input: *const u8, len: usize) -> u32 {
    let inspect = || -> Result<bool> {
        if let Some((data, _, _)) = png_decode::rgba(std::slice::from_raw_parts(input, len))? {
            return Ok(data.chunks_exact(4).any(|p| p[3] != 0));
        }
        let mut decoder = png::Decoder::new(Cursor::new(std::slice::from_raw_parts(input, len)));
        decoder.set_limits(png::Limits { bytes: usize::MAX });
        decoder.set_transformations(png::Transformations::EXPAND);
        decoder.ignore_checksums(false);
        let mut reader = decoder.read_info().map_err(|e| e.to_string())?;
        let mut data = vec![
            0;
            reader
                .output_buffer_size()
                .ok_or("PNG dimensions overflow")?
        ];
        let info = reader.next_frame(&mut data).map_err(|e| e.to_string())?;
        reader.finish().map_err(|e| e.to_string())?;
        let channels = match info.color_type {
            png::ColorType::Rgba => 4,
            png::ColorType::GrayscaleAlpha => 2,
            _ => return Ok(true),
        };
        let visible = if info.bit_depth == png::BitDepth::Sixteen {
            data[..info.buffer_size()]
                .chunks_exact(channels * 2)
                .any(|p| u16::from_be_bytes([p[channels * 2 - 2], p[channels * 2 - 1]]) >= 129)
        } else {
            data[..info.buffer_size()]
                .chunks_exact(channels)
                .any(|p| p[channels - 1] != 0)
        };
        Ok(visible)
    };
    match inspect() {
        Ok(false) => 1,
        Ok(true) => 2,
        Err(_) => 0,
    }
}
