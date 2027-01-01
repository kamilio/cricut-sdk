use png::{BitDepth, ColorType, Decoded, StreamingDecoder, UnfilterRegion};

type Result<T> = std::result::Result<T, String>;

fn filtered_size(info: &png::Info<'_>) -> Option<usize> {
    let (width, height) = info
        .frame_control
        .as_ref()
        .map(|f| (f.width, f.height))
        .unwrap_or((info.width, info.height));
    let passes = if info.interlaced {
        &[
            (0, 0, 8, 8),
            (4, 0, 8, 8),
            (0, 4, 4, 8),
            (2, 0, 4, 4),
            (0, 2, 2, 4),
            (1, 0, 2, 2),
            (0, 1, 1, 2),
        ][..]
    } else {
        &[(0, 0, 1, 1)][..]
    };
    let bits = info
        .color_type
        .samples()
        .checked_mul(info.bit_depth as usize)?;
    let mut size = 0usize;
    for &(x, y, dx, dy) in passes {
        if width <= x || height <= y {
            continue;
        }
        let w = (width - x).div_ceil(dx) as usize;
        let h = (height - y).div_ceil(dy) as usize;
        let row = w.checked_mul(bits)?.checked_add(7)? / 8;
        size = size.checked_add(row.checked_add(1)?.checked_mul(h)?)?;
    }
    Some(size)
}

// The high-level PNG reader discards data after the required rows. Give the
// streaming decoder one extra output byte so it must finish the zlib stream and
// verify its checksum, and reject a decoded length different from the IHDR.
// Return RGBA8 directly after unfiltering. Other formats keep PNG's normalizer.
pub fn rgba(bytes: &[u8]) -> Result<Option<(Vec<u8>, u32, u32)>> {
    let mut decoder = StreamingDecoder::new();
    decoder.set_ignore_adler32(false);
    decoder.set_ignore_crc(false);
    decoder.set_skip_ancillary_crc_failures(false);
    let mut offset = 0;
    let mut raw = Vec::new();
    let mut region = UnfilterRegion::default();
    let (mut collecting, mut finished, mut ended) = (false, false, false);
    let (mut expected, mut direct, mut dimensions) = (0, false, (0, 0));
    while offset < bytes.len() {
        let (used, event) = if collecting {
            decoder.update(&bytes[offset..], Some(&mut region.as_buf(&mut raw)))
        } else {
            decoder.update(&bytes[offset..], None)
        }
        .map_err(|e| e.to_string())?;
        offset += used;
        if collecting && region.filled > expected {
            return Err("Invalid PNG scanline length".into());
        }
        match event {
            Decoded::ChunkBegin(_, kind)
                if kind == png::chunk::IDAT && !collecting && !finished =>
            {
                let info = decoder.info().ok_or("Missing PNG header")?;
                expected = filtered_size(info).ok_or("PNG dimensions overflow")?;
                raw.resize(expected.checked_add(1).ok_or("PNG dimensions overflow")?, 0);
                dimensions = (info.width, info.height);
                direct = info.color_type == ColorType::Rgba
                    && info.bit_depth == BitDepth::Eight
                    && !info.interlaced
                    && info.animation_control.is_none();
                collecting = true;
            }
            Decoded::ImageDataFlushed if collecting => {
                if region.filled != expected {
                    return Err("Invalid PNG scanline length".into());
                }
                collecting = false;
                finished = true;
                raw.truncate(expected);
            }
            Decoded::ChunkComplete(kind) if kind == png::chunk::IEND => {
                if offset != bytes.len() {
                    return Err("Unexpected data after PNG end".into());
                }
                ended = true;
                break;
            }
            Decoded::BadAncillaryChunk(_) => return Err("Invalid PNG ancillary chunk".into()),
            Decoded::Nothing if used == 0 => return Err("Incomplete PNG stream".into()),
            _ => {}
        }
    }
    if !ended || !finished {
        return Err("Incomplete PNG stream".into());
    }
    if !direct {
        return Ok(None);
    }
    let (width, height) = dimensions;
    let stride = width as usize * 4;
    for y in 0..height as usize {
        let src = y * (stride + 1);
        let dst = y * stride;
        let filter = raw[src];
        if filter > 4 {
            return Err("Invalid PNG filter".into());
        }
        if filter == 0 {
            raw.copy_within(src + 1..src + 1 + stride, dst);
            continue;
        }
        #[cfg(target_arch = "wasm32")]
        unsafe {
            use core::arch::wasm32::*;
            let mut left = i16x8_splat(0);
            let mut upper_left = i16x8_splat(0);
            let mut x = 0;
            while x < stride {
                if x % 16 == 0 && x + 16 <= stride {
                    let above = if y > 0 {
                        v128_load(raw.as_ptr().add(dst + x - stride).cast())
                    } else {
                        i16x8_splat(0)
                    };
                    let upper_pixel = i32x4_splat(i32x4_extract_lane::<0>(u8x16_narrow_i16x8(
                        upper_left,
                        i16x8_splat(0),
                    )));
                    if filter == 1
                        || filter == 2
                        || (filter == 4 && i32x4_all_true(i32x4_eq(above, upper_pixel)))
                    {
                        let mut pixel = v128_load(raw.as_ptr().add(src + 1 + x).cast());
                        if filter == 2 {
                            pixel = i8x16_add(pixel, above);
                        } else {
                            // When each upper pixel equals its upper-left neighbor,
                            // Paeth chooses left. Four RGBA prefix sums then fit in
                            // one SIMD vector, exactly as for the Sub filter.
                            let zero = i8x16_splat(0);
                            pixel = i8x16_add(
                                pixel,
                                i8x16_shuffle::<
                                    0,
                                    1,
                                    2,
                                    3,
                                    16,
                                    17,
                                    18,
                                    19,
                                    20,
                                    21,
                                    22,
                                    23,
                                    24,
                                    25,
                                    26,
                                    27,
                                >(zero, pixel),
                            );
                            pixel = i8x16_add(
                                pixel,
                                i8x16_shuffle::<
                                    0,
                                    1,
                                    2,
                                    3,
                                    4,
                                    5,
                                    6,
                                    7,
                                    16,
                                    17,
                                    18,
                                    19,
                                    20,
                                    21,
                                    22,
                                    23,
                                >(zero, pixel),
                            );
                            let left_pixel = i32x4_splat(i32x4_extract_lane::<0>(
                                u8x16_narrow_i16x8(left, zero),
                            ));
                            pixel = i8x16_add(pixel, left_pixel);
                        }
                        v128_store(raw.as_mut_ptr().add(dst + x).cast(), pixel);
                        left = u16x8_extend_low_u8x16(i32x4_splat(i32x4_extract_lane::<3>(pixel)));
                        upper_left =
                            u16x8_extend_low_u8x16(i32x4_splat(i32x4_extract_lane::<3>(above)));
                        x += 16;
                        continue;
                    }
                }
                // Every load/store covers exactly one RGBA pixel. Compaction moves
                // output behind unread input, so this also works on the first row.
                let above = if y > 0 {
                    u16x8_extend_low_u8x16(v128_load32_zero(
                        raw.as_ptr().add(dst + x - stride).cast(),
                    ))
                } else {
                    i16x8_splat(0)
                };
                let predictor = match filter {
                    1 => left,
                    2 => above,
                    3 => u16x8_shr(i16x8_add(left, above), 1),
                    _ => {
                        // The nearest Paeth neighbor can be selected without absolute
                        // differences. Inclusive bounds preserve neighbor-before-c ties.
                        let lo = u16x8_min(left, above);
                        let hi = u16x8_max(left, above);
                        let threshold = i16x8_sub(
                            i16x8_mul(upper_left, i16x8_splat(3)),
                            i16x8_add(left, above),
                        );
                        v128_bitselect(
                            hi,
                            v128_bitselect(lo, upper_left, i16x8_ge(threshold, hi)),
                            i16x8_le(threshold, lo),
                        )
                    }
                };
                let value = v128_load32_zero(raw.as_ptr().add(src + 1 + x).cast());
                let pixel = i8x16_add(value, u8x16_narrow_i16x8(predictor, i16x8_splat(0)));
                v128_store32_lane::<0>(pixel, raw.as_mut_ptr().add(dst + x).cast());
                left = u16x8_extend_low_u8x16(pixel);
                upper_left = above;
                x += 4;
            }
        }
        #[cfg(not(target_arch = "wasm32"))]
        for x in 0..stride {
            let a = if x >= 4 { raw[dst + x - 4] } else { 0 };
            let b = if y > 0 { raw[dst + x - stride] } else { 0 };
            let c = if x >= 4 && y > 0 {
                raw[dst + x - stride - 4]
            } else {
                0
            };
            let predictor = match filter {
                1 => a,
                2 => b,
                3 => ((a as u16 + b as u16) / 2) as u8,
                _ => {
                    let p = a as i16 + b as i16 - c as i16;
                    let (pa, pb, pc) = (
                        (p - a as i16).abs(),
                        (p - b as i16).abs(),
                        (p - c as i16).abs(),
                    );
                    if pa <= pb && pa <= pc {
                        a
                    } else if pb <= pc {
                        b
                    } else {
                        c
                    }
                }
            };
            raw[dst + x] = raw[src + 1 + x].wrapping_add(predictor);
        }
    }
    raw.truncate(stride * height as usize);
    Ok(Some((raw, width, height)))
}
