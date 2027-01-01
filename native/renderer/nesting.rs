use serde::{Deserialize, Serialize};

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Input {
    width: usize,
    height: usize,
    width_inches: f64,
    height_inches: f64,
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Request {
    footprints: Vec<Input>,
    width: usize,
    height: usize,
    max_sheets: usize,
    keep_upright: bool,
}
struct Shape {
    width: usize,
    height: usize,
    // Offsets use the page stride, so placement tests need no division.
    cells: Vec<usize>,
}
#[derive(Serialize)]
struct Placement {
    index: usize,
    x: usize,
    y: usize,
    rotation: u8,
}
fn shape(f: &Input, source: &[u8], rotate: bool, stride: usize) -> Shape {
    let (sw, sh, pw, ph) = if rotate {
        (
            f.height,
            f.width,
            f.height_inches * 25.,
            f.width_inches * 25.,
        )
    } else {
        (
            f.width,
            f.height,
            f.width_inches * 25.,
            f.height_inches * 25.,
        )
    };
    let (w, h) = (pw.ceil() as usize, ph.ceil() as usize);
    let mut data = vec![0u8; w * h];
    for y in 0..sh {
        for x in 0..sw {
            let i = if rotate {
                (f.height - 1 - x) * f.width + y
            } else {
                y * sw + x
            };
            if source[i] == 0 {
                continue;
            }
            let x0 = (x as f64 * pw / sw as f64).floor() as usize;
            let x1 = ((x + 1) as f64 * pw / sw as f64).ceil() as usize;
            let y0 = (y as f64 * ph / sh as f64).floor() as usize;
            let y1 = ((y + 1) as f64 * ph / sh as f64).ceil() as usize;
            for gy in y0..y1 {
                for gx in x0..x1 {
                    data[gy * w + gx] = 1;
                }
            }
        }
    }
    // The existing two-cell square padding preserves conservative clearance.
    let padded = super::expand(
        &super::Footprint {
            data,
            width: w,
            height: h,
            x: 0,
            y: 0,
            rotation: false,
        },
        2,
    );
    let cells = padded
        .data
        .iter()
        .enumerate()
        .filter_map(|(i, &v)| (v != 0).then_some(i / padded.width * stride + i % padded.width))
        .collect();
    Shape {
        width: padded.width,
        height: padded.height,
        cells,
    }
}
fn plans(request: Request, data: &[u8]) -> Vec<Vec<Vec<Placement>>> {
    let mut offset = 0;
    let variants: Vec<_> = request
        .footprints
        .iter()
        .map(|f| {
            let bytes = &data[offset..offset + f.width * f.height];
            offset += bytes.len();
            let mut shapes = vec![shape(f, bytes, false, request.width)];
            if !request.keep_upright {
                shapes.push(shape(f, bytes, true, request.width));
            }
            shapes
        })
        .collect();
    assert_eq!(offset, data.len());
    let indices: Vec<_> = (0..variants.len()).collect();
    let mut by_area = indices.clone();
    by_area.sort_by_key(|&i| std::cmp::Reverse(variants[i][0].cells.len()));
    let mut by_height = indices.clone();
    by_height.sort_by(|&a, &b| {
        request.footprints[b]
            .height_inches
            .total_cmp(&request.footprints[a].height_inches)
    });
    let reverse = indices.iter().rev().copied().collect();
    let mut result = vec![];
    'orders: for order in [indices, reverse, by_area, by_height] {
        let mut pages: Vec<(Vec<u8>, Vec<Placement>)> = vec![];
        for index in order {
            let mut choice = None;
            for page in 0..=pages.len() {
                for (turn, s) in variants[index].iter().enumerate() {
                    if s.width > request.width || s.height > request.height {
                        continue;
                    }
                    'search: for y in 0..=request.height - s.height {
                        for x in 0..=request.width - s.width {
                            let offset = y * request.width + x;
                            if pages
                                .get(page)
                                .is_some_and(|p| s.cells.iter().any(|&i| p.0[offset + i] != 0))
                            {
                                continue;
                            }
                            let bottom = y + s.height;
                            if choice.is_none_or(|(_, cx, _, _, cb)| {
                                bottom < cb || (bottom == cb && x < cx)
                            }) {
                                choice = Some((page, x, y, turn, bottom));
                            }
                            break 'search;
                        }
                    }
                }
                if choice.is_some() {
                    break;
                }
            }
            let Some((page, x, y, turn, _)) = choice else {
                continue 'orders;
            };
            if page == pages.len() {
                pages.push((vec![0; request.width * request.height], vec![]));
            }
            for &i in &variants[index][turn].cells {
                pages[page].0[y * request.width + x + i] = 1;
            }
            pages[page].1.push(Placement {
                index,
                x,
                y,
                rotation: if turn == 0 { 0 } else { 90 },
            });
            if pages.len() > request.max_sheets {
                continue 'orders;
            }
        }
        result.push(pages.into_iter().map(|p| p.1).collect());
    }
    result
}

// Inputs are internal, validated proof masks. Each call owns all search memory.
#[no_mangle]
pub unsafe extern "C" fn contour_plans(
    config: *const u8,
    config_len: usize,
    data: *const u8,
    data_len: usize,
    length: *mut u32,
) -> *mut u8 {
    let request = serde_json::from_slice(std::slice::from_raw_parts(config, config_len)).unwrap();
    let result = plans(request, std::slice::from_raw_parts(data, data_len));
    let bytes = serde_json::to_vec(&result).unwrap().into_boxed_slice();
    length.write_unaligned(bytes.len() as u32);
    Box::into_raw(bytes) as *mut u8
}
