/*
Ported from tiny-skia 0.10, BSD-3-Clause.
Sources: https://github.com/RazrFalcon/tiny-skia/tree/v0.10.0
  src/pipeline/highp.rs (bicubic, sampler_4x4, load/store_8888)
  src/shaders/pattern.rs (filter selection)
  src/scan/path_aa.rs (SuperBlitter coverage), src/edge.rs (fixed-point rounding)
The SVG transform follows resvg 0.34.1 at zimond/resvg commit 3495d870.

Copyright (c) 2011 Google Inc. All rights reserved.
Copyright (c) 2020 Yevhenii Reizner All rights reserved.

Redistribution and use in source and binary forms, with or without
modification, are permitted provided that the following conditions are
met:

  * Redistributions of source code must retain the above copyright
    notice, this list of conditions and the following disclaimer.

  * Redistributions in binary form must reproduce the above copyright
    notice, this list of conditions and the following disclaimer in
    the documentation and/or other materials provided with the
    distribution.

  * Neither the name of the copyright holder nor the names of its
    contributors may be used to endorse or promote products derived
    from this software without specific prior written permission.

THIS SOFTWARE IS PROVIDED BY THE COPYRIGHT HOLDERS AND CONTRIBUTORS
"AS IS" AND ANY EXPRESS OR IMPLIED WARRANTIES, INCLUDING, BUT NOT
LIMITED TO, THE IMPLIED WARRANTIES OF MERCHANTABILITY AND FITNESS FOR
A PARTICULAR PURPOSE ARE DISCLAIMED. IN NO EVENT SHALL THE COPYRIGHT
OWNER OR CONTRIBUTORS BE LIABLE FOR ANY DIRECT, INDIRECT, INCIDENTAL,
SPECIAL, EXEMPLARY, OR CONSEQUENTIAL DAMAGES (INCLUDING, BUT NOT
LIMITED TO, PROCUREMENT OF SUBSTITUTE GOODS OR SERVICES; LOSS OF USE,
DATA, OR PROFITS; OR BUSINESS INTERRUPTION) HOWEVER CAUSED AND ON ANY
THEORY OF LIABILITY, WHETHER IN CONTRACT, STRICT LIABILITY, OR TORT
(INCLUDING NEGLIGENCE OR OTHERWISE) ARISING IN ANY WAY OUT OF THE USE
OF THIS SOFTWARE, EVEN IF ADVISED OF THE POSSIBILITY OF SUCH DAMAGE.
*/

#[no_mangle]
pub extern "C" fn alloc(len: usize) -> *mut u8 {
    let mut v = Vec::new();
    if v.try_reserve_exact(len).is_err() {
        return std::ptr::null_mut();
    }
    v.resize(len, 0u8);
    Box::into_raw(v.into_boxed_slice()) as *mut u8
}
#[no_mangle]
pub unsafe extern "C" fn free(ptr: *mut u8, len: usize) {
    drop(Box::from_raw(std::ptr::slice_from_raw_parts_mut(ptr, len)));
}
fn near(t: f32) -> f32 {
    t * (t * (t * (-21.0f32 / 18.0) + 27.0f32 / 18.0) + 9.0f32 / 18.0) + 1.0f32 / 18.0
}
fn far(t: f32) -> f32 {
    (t * t) * ((7.0f32 / 18.0) * t - 6.0f32 / 18.0)
}
pub(crate) fn axis(
    n: usize,
    size: usize,
    inverse: f32,
    translate: f32,
) -> Option<(Vec<usize>, Vec<f32>)> {
    let mut idx = Vec::new();
    idx.try_reserve_exact(n * 4).ok()?;
    idx.resize(n * 4, 0);
    let mut weights = Vec::new();
    weights.try_reserve_exact(n * 4).ok()?;
    weights.resize(n * 4, 0.);
    for i in 0..n {
        let center = (i as f32 + 0.5) * inverse + translate;
        let shifted = center + 0.5;
        let fraction = shifted - shifted.floor();
        let opposite = 1. - fraction;
        let offset = i * 4;
        weights[offset..offset + 4].copy_from_slice(&[
            far(opposite),
            near(opposite),
            near(fraction),
            far(fraction),
        ]);
        let mut position = center - 1.5;
        for j in 0..4 {
            idx[offset + j] = (position as usize).min(size - 1);
            position += 1.;
        }
    }
    Some((idx, weights))
}
#[no_mangle]
pub unsafe extern "C" fn alpha(
    ptr: *const u8,
    sw: usize,
    sh: usize,
    nw: f32,
    nh: f32,
    w: usize,
    h: usize,
    out: *mut u8,
) -> u32 {
    let output = std::slice::from_raw_parts_mut(out, w * h);
    sample(ptr, sw, sh, nw, nh, w, h, |start, end, value| {
        output[start..end].fill(value);
    })
}

// Report occupied runs directly when a caller only needs overlap statistics.
// The exported alpha function above keeps the exact mask-producing interface.
pub(crate) unsafe fn sample(
    ptr: *const u8,
    sw: usize,
    sh: usize,
    nw: f32,
    nh: f32,
    w: usize,
    h: usize,
    mut mark: impl FnMut(usize, usize, u8),
) -> u32 {
    let input = std::slice::from_raw_parts(ptr, sw * sh * 4);
    let scale = (w as f32 / nw).min(h as f32 / nh);
    let left = (w as f32 - nw * scale) / 2.;
    let top = (h as f32 - nh * scale) / 2.;
    let sx = scale * (nw / sw as f32);
    let sy = scale * (nh / sh as f32);
    let ix = 1. / sx;
    let iy = 1. / sy;
    let tx = -left * ix;
    let ty = -top * iy;
    if !(sx > 0. && sy > 0. && ix.is_finite() && iy.is_finite() && tx.is_finite() && ty.is_finite())
        || (sx == 1. && sy == 1.)
    {
        return 0;
    }
    let Some((xs, wx)) = axis(w, sw, ix, tx) else {
        return 0;
    };
    let Some((ys, wy)) = axis(h, sh, iy, ty) else {
        return 0;
    };
    let stride = sw + 1;
    let Some(len) = stride.checked_mul(sh.min(4)) else {
        return 0;
    };
    let mut integral = Vec::new();
    if integral.try_reserve_exact(len).is_err() {
        return 0;
    }
    integral.resize(len, 0u32);
    let mut row_ids = [usize::MAX; 4];
    let mut lut = [0f32; 256];
    for i in 0..256 {
        lut[i] = i as f32 * (1.0f32 / 255.0);
    }
    let quarter = |edge: f32| -> i32 { ((edge * 256.) as i32 + 32) >> 6 };
    let lq = quarter(left);
    let rq = quarter(left + nw * scale);
    let tq = quarter(top);
    let bq = quarter(top + nh * scale);
    let mut coverage = Vec::new();
    if coverage.try_reserve_exact(w).is_err() {
        return 0;
    }
    for x in 0..w {
        coverage.push(
            (((x + 1) * 4) as i32)
                .min(rq)
                .saturating_sub(((x * 4) as i32).max(lq))
                .max(0),
        );
    }
    for y in 0..h {
        let yo = y * 4;
        let ny = (((y + 1) * 4) as i32).min(bq) - ((y * 4) as i32).max(tq);
        if ny <= 0 {
            continue;
        }
        // Keep horizontal prefix sums only for the source rows sampled here.
        // Four rows suffice even at clamped edges, and old rows are reused as
        // the sampling window advances. No full-image summed-area buffer.
        let needed = &ys[yo..yo + 4];
        let mut slots = [0usize; 4];
        let mut count = 0;
        for (index, &line) in needed.iter().enumerate() {
            if needed[..index].contains(&line) {
                continue;
            }
            let slot = if let Some(slot) = row_ids[..sh.min(4)].iter().position(|&row| row == line)
            {
                slot
            } else {
                let slot = row_ids[..sh.min(4)]
                    .iter()
                    .position(|row| !needed.contains(row))
                    .unwrap();
                let mut sum = 0;
                let mut x = 0;
                #[cfg(target_arch = "wasm32")]
                {
                    use core::arch::wasm32::*;
                    while x + 4 <= sw {
                        let pixels = v128_load(input.as_ptr().add((line * sw + x) * 4).cast());
                        let alpha = u32x4_shr(pixels, 24);
                        let zero = i32x4_splat(0);
                        let one = i32x4_splat(1);
                        let classes = i32x4_add(
                            v128_and(u32x4_gt(alpha, zero), one),
                            v128_and(u32x4_ge(alpha, i32x4_splat(64)), one),
                        );
                        let prefix = i32x4_add(classes, i32x4_shuffle::<3, 4, 5, 6>(zero, classes));
                        let prefix = i32x4_add(prefix, i32x4_shuffle::<2, 3, 4, 5>(zero, prefix));
                        let prefix = i32x4_add(prefix, i32x4_splat(sum as i32));
                        sum = i32x4_extract_lane::<3>(prefix) as u32;
                        v128_store(
                            integral.as_mut_ptr().add(slot * stride + x + 1).cast(),
                            prefix,
                        );
                        x += 4;
                    }
                }
                for x in x..sw {
                    let a = input[(line * sw + x) * 4 + 3];
                    sum += if a == 0 {
                        0
                    } else if a >= 64 {
                        2
                    } else {
                        1
                    };
                    integral[slot * stride + x + 1] = sum;
                }
                row_ids[slot] = line;
                slot
            };
            slots[count] = slot * stride;
            count += 1;
        }
        let region = |first: usize, last: usize| -> u32 {
            slots[..count]
                .iter()
                .map(|&row| integral[row + last] - integral[row + first])
                .sum()
        };
        let full = (ny * 64
            - if bq >= (y * 4 + 4) as i32 && tq <= (y * 4 + 3) as i32 {
                1
            } else {
                0
            }) as f32
            / 255.;
        // A uniform support region proves the same answer for the whole run.
        // Mixed runs retain the exact per-pixel Mitchell sampling below.
        for start in (0..w).step_by(16) {
            let end = (start + 16).min(w);
            if coverage[start] > 0 && coverage[end - 1] > 0 {
                let first = xs[start * 4];
                let last = xs[(end - 1) * 4 + 3] + 1;
                let total = region(first, last);
                if total == 0 {
                    continue;
                }
                if total as usize == (last - first) * count * 2 {
                    mark(y * w + start, y * w + end, 1);
                    continue;
                }
            }
            for x in start..end {
                let nx = coverage[x];
                if nx == 0 {
                    continue;
                }
                let xo = x * 4;
                let first = xs[xo];
                let last = xs[xo + 3] + 1;
                let total = region(first, last);
                if total == 0 {
                    continue;
                }
                if total as usize == (last - first) * count * 2 {
                    mark(y * w + x, y * w + x + 1, 1);
                    continue;
                }
                let cov = if nx == 4 {
                    full
                } else {
                    (nx * ny * 16).min(255) as f32 / 255.
                };
                let mut value = 0f32;
                for j in 0..4 {
                    for k in 0..4 {
                        let weight = wx[xo + k] * wy[yo + j];
                        let sample = lut
                            [*input.get_unchecked((ys[yo + j] * sw + xs[xo + k]) * 4 + 3) as usize];
                        value += weight * sample;
                    }
                }
                mark(
                    y * w + x,
                    y * w + x + 1,
                    ((value.clamp(0., 1.) * cov) * 255. > 0.5) as u8,
                );
            }
        }
    }
    1
}
