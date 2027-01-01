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

#[cfg(target_arch = "wasm32")]
use core::arch::wasm32::*;
use tiny_skia::{Pixmap, Rect, Transform};

// The supported sheet transforms are axis-aligned or quarter-turns. Hoist the
// bicubic indices and weights out of the pixel loop while retaining f32 order.
pub fn draw<const UNIFORM: bool>(
    target: &mut Pixmap,
    image: &Pixmap,
    rect: Rect,
    placement: Transform,
) -> Option<()> {
    let local = Transform::from_row(
        rect.width() / image.width() as f32,
        0.,
        0.,
        rect.height() / image.height() as f32,
        rect.x(),
        rect.y(),
    );
    let inverse = placement.pre_concat(local).invert()?;
    if inverse.is_identity() || inverse.is_translate() {
        return None;
    }
    let rotated = inverse.sx == 0. && inverse.sy == 0.;
    if !rotated && (inverse.kx != 0. || inverse.ky != 0.) {
        return None;
    }
    let device = rect.transform(placement)?;
    let (w, h) = (target.width() as usize, target.height() as usize);
    let (sw, sh) = (image.width() as usize, image.height() as usize);
    let (xs, wx) = super::alpha::axis(
        if rotated { h } else { w },
        sw,
        if rotated { inverse.kx } else { inverse.sx },
        inverse.tx,
    )?;
    let (ys, wy) = super::alpha::axis(
        if rotated { w } else { h },
        sh,
        if rotated { inverse.ky } else { inverse.sy },
        inverse.ty,
    )?;
    let left = device.left().floor().max(0.) as usize;
    let right = device.right().ceil().min(w as f32).max(0.) as usize;
    let top = device.top().floor().max(0.) as usize;
    let bottom = device.bottom().ceil().min(h as f32).max(0.) as usize;
    let quarter = |edge: f32| -> i32 { ((edge * 256.) as i32 + 32) >> 6 };
    let (lq, rq, tq, bq) = (
        quarter(device.left()),
        quarter(device.right()),
        quarter(device.top()),
        quarter(device.bottom()),
    );
    let norm = 1f32 / 255.;
    let mut lut = [0f32; 256];
    for i in 0..256 {
        lut[i] = i as f32 * norm;
    }
    for y in top..bottom {
        let ny = ((y * 4 + 4) as i32).min(bq) - ((y * 4) as i32).max(tq);
        if ny <= 0 {
            continue;
        }
        for x in left..right {
            let nx = ((x * 4 + 4) as i32).min(rq) - ((x * 4) as i32).max(lq);
            if nx <= 0 {
                continue;
            }
            let cov = if nx == 4 {
                ny * 64
                    - if bq >= (y * 4 + 4) as i32 && tq <= (y * 4 + 3) as i32 {
                        1
                    } else {
                        0
                    }
            } else {
                (nx * ny * 16).min(255)
            };
            let coverage = cov as f32 * norm;
            let (xo, yo) = if rotated {
                (y * 4, x * 4)
            } else {
                (x * 4, y * 4)
            };
            #[cfg(target_arch = "wasm32")]
            unsafe {
                if xs[xo + 3] == xs[xo] + 3 {
                    let first = i32x4_splat(i32::from_le_bytes(
                        image.data()[(ys[yo] * sw + xs[xo]) * 4..][..4]
                            .try_into()
                            .unwrap(),
                    ));
                    let mut different = i32x4_splat(0);
                    let mut bits = i32x4_splat(0);
                    for j in 0..4 {
                        let row = v128_load(
                            image
                                .data()
                                .as_ptr()
                                .add((ys[yo + j] * sw + xs[xo]) * 4)
                                .cast(),
                        );
                        bits = v128_or(bits, row);
                        if UNIFORM {
                            different = v128_or(different, v128_xor(row, first));
                        }
                    }
                    if UNIFORM
                        && cov == 255
                        && !v128_any_true(different)
                        && (i32x4_extract_lane::<0>(first) as u32 >> 24) == 255
                    {
                        v128_store32_lane::<0>(
                            first,
                            target.data_mut().as_mut_ptr().add((y * w + x) * 4).cast(),
                        );
                        continue;
                    }
                    if !v128_any_true(v128_and(bits, i32x4_splat(0xff000000u32 as i32))) {
                        continue;
                    }
                }
            }
            #[cfg(not(target_arch = "wasm32"))]
            let mut color = [0f32; 4];
            #[cfg(target_arch = "wasm32")]
            let mut vector = f32x4_splat(0.);
            for j in 0..4 {
                for i in 0..4 {
                    let weight = wx[xo + i] * wy[yo + j];
                    let offset = (ys[yo + j] * sw + xs[xo + i]) * 4;
                    #[cfg(not(target_arch = "wasm32"))]
                    {
                        let p = &image.data()[offset..][..4];
                        for c in 0..4 {
                            color[c] += weight * lut[p[c] as usize];
                        }
                    }
                    #[cfg(target_arch = "wasm32")]
                    unsafe {
                        // axis clamps every index to the decoded image. Load exactly
                        // four bytes so the final pixel never reads past the buffer.
                        let bytes = v128_load32_zero(image.data().as_ptr().add(offset).cast());
                        let ints = i32x4_extend_low_i16x8(i16x8_extend_low_u8x16(bytes));
                        let value = f32x4_mul(f32x4_convert_i32x4(ints), f32x4_splat(norm));
                        vector = f32x4_add(vector, f32x4_mul(f32x4_splat(weight), value));
                    }
                }
            }
            let dst = &mut target.data_mut()[(y * w + x) * 4..][..4];
            #[cfg(not(target_arch = "wasm32"))]
            {
                for c in 0..4 {
                    color[c] = color[c].clamp(0., 1.) * coverage;
                }
                let inverse_alpha = 1. - color[3];
                for c in 0..4 {
                    let value = lut[dst[c] as usize] * inverse_alpha + color[c];
                    dst[c] = (value.clamp(0., 1.) * 255.).round_ties_even() as u8;
                }
            }
            #[cfg(target_arch = "wasm32")]
            unsafe {
                let zero = f32x4_splat(0.);
                let one = f32x4_splat(1.);
                vector = f32x4_mul(
                    f32x4_min(f32x4_max(vector, zero), one),
                    f32x4_splat(coverage),
                );
                let bytes = v128_load32_zero(dst.as_ptr().cast());
                let ints = i32x4_extend_low_i16x8(i16x8_extend_low_u8x16(bytes));
                let destination = f32x4_mul(f32x4_convert_i32x4(ints), f32x4_splat(norm));
                let result = f32x4_add(
                    f32x4_mul(
                        destination,
                        f32x4_splat(1. - f32x4_extract_lane::<3>(vector)),
                    ),
                    vector,
                );
                let rounded = f32x4_nearest(f32x4_mul(
                    f32x4_min(f32x4_max(result, zero), one),
                    f32x4_splat(255.),
                ));
                let words = i16x8_narrow_i32x4(i32x4_trunc_sat_f32x4(rounded), i32x4_splat(0));
                let packed = u8x16_narrow_i16x8(words, i16x8_splat(0));
                v128_store32_lane::<0>(packed, dst.as_mut_ptr().cast());
            }
        }
    }
    Some(())
}
