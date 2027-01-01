// Renderer reference from 0dc6718. Keep the original Resvg pixel pipeline as an independent oracle.
import assert from "node:assert/strict";
import { Resvg } from "@resvg/resvg-js";
import { PNG } from "pngjs";
import { isDeepStrictEqual } from "node:util";
const createAlphaSampler = () => () => undefined;
const readPng = bytes => PNG.sync.read(bytes);
import { validateStickerPix, STICKERPIX } from "../../dist/stickerpix.js";
export function rotateMask(data, width, height) {
    const rotated = new Uint8Array(data.length);
    for (let y = 0; y < height; y++)
        for (let x = 0; x < width; x++)
            rotated[x * height + height - 1 - y] = data[y * width + x];
    return { data: rotated, width: height, height: width };
}
/** Conservative square dilation, including padding beyond the source bitmap. */
export function dilateMask(source, sw, sh, radius) {
    const width = sw + radius * 2, height = sh + radius * 2;
    const padded = new Uint8Array(width * height), horizontal = new Uint8Array(width * height), data = new Uint8Array(width * height);
    for (let y = 0; y < sh; y++)
        padded.set(source.subarray(y * sw, (y + 1) * sw), (y + radius) * width + radius);
    for (let y = 0; y < height; y++) {
        let count = 0;
        for (let x = 0; x <= radius; x++)
            count += padded[y * width + x];
        for (let x = 0; x < width; x++) {
            horizontal[y * width + x] = Number(count > 0);
            if (x >= radius)
                count -= padded[y * width + x - radius];
            if (x + radius + 1 < width)
                count += padded[y * width + x + radius + 1];
        }
    }
    for (let x = 0; x < width; x++) {
        let count = 0;
        for (let y = 0; y <= radius; y++)
            count += horizontal[y * width + x];
        for (let y = 0; y < height; y++) {
            data[y * width + x] = Number(count > 0);
            if (y >= radius)
                count -= horizontal[(y - radius) * width + x];
            if (y + radius + 1 < height)
                count += horizontal[(y + radius + 1) * width + x];
        }
    }
    return { data, width, height };
}
export function stickerImageLayer(sticker) {
    const layers = [];
    const visit = (g) => {
        if (g.LayerGraphic)
            layers.push(g.LayerGraphic);
        for (const child of g.GraphicContainer?.Children || [])
            visit(child);
    };
    visit(sticker);
    assert(layers.length === 1, "Expected one sticker bitmap layer");
    return layers[0];
}
export function stickerCacheLayers(g, layer) {
    const cache = g.GraphicContainer.StickerizedGraphic.Cache;
    if (!cache?.Layers?.length)
        return undefined;
    const border = cache.Layers.find(c => c.LayerGraphic?.LayerOutputType === 32);
    const print = cache.Layers.find(c => c.LayerGraphic?.LayerOutputType === 34);
    assert(cache.Layers.length === 2 && border && print, `${g.DisplayName}: unsupported sticker cache`);
    assert(![border, print].some(g => g.LayerGraphic?.LayerStroke?.StrokeType) &&
        !print.LayerGraphic?.LayerPolarity, `${g.DisplayName}: unsupported cached stroke or polarity`);
    const t = border.Transform;
    const settings = g.GraphicContainer.StickerizedGraphic.Border;
    assert(border.LayerGraphic?.LayerFill?.FillType === 1 && border.LayerGraphic.LayerFill.FillSolidColor === settings.Color &&
        !border.LayerGraphic.LayerPolarity, `${g.DisplayName}: unsupported cached border fill`);
    assert(t?.A === 1 && t.D === 1 && !t.B && !t.C && !t.E && !t.F && border.Visible !== false && print.Visible !== false &&
        !border.MirrorHorizontal && !border.MirrorVertical && !print.MirrorHorizontal && !print.MirrorVertical, `${g.DisplayName}: unsupported cached border transform`);
    assert(isDeepStrictEqual(print.Transform, g.GraphicContainer.Children[0].Transform) &&
        isDeepStrictEqual(print.LayerGraphic.LayerFill, layer.LayerFill) &&
        isDeepStrictEqual(print.LayerGraphic.LayerNativeSize, layer.LayerNativeSize) &&
        isDeepStrictEqual(print.LayerGraphic.LayerContourDetails, layer.LayerContourDetails), `${g.DisplayName}: stale cached print artwork`);
    return { border, print };
}
function svg(width, height, viewbox, body) {
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="${viewbox}">${body}</svg>`;
}
function bitmap(href, width, height, x = 0, y = 0) {
    return `<image x="${x}" y="${y}" width="${width}" height="${height}" preserveAspectRatio="none" href="${href}"/>`;
}
function path(value, fillRule, sx = 1, sy = 1, expectedContours) {
    assert(typeof value === "string" && /^[\sMLCQHVSTAZmlcqhvstaz0-9eE.,+\-]+$/.test(value), "Invalid decoded SVG cut path");
    return `<path d="${transformPath(value, sx, sy, expectedContours)}" fill="black" fill-rule="${fillRule}"/>`;
}
function raster(source, images) {
    const parsed = new Resvg(source, { font: { loadSystemFonts: false } });
    // Resolve from owned buffers. No network access or base64 SVG copies.
    if (images)
        for (const [href, bytes] of images)
            parsed.resolveImage(href, bytes);
    return parsed.render();
}
function boundsWithin(source, x, y, width, height, tolerance) {
    const b = source.getBBox();
    return !!b && [b.x, b.y, b.width, b.height].every(Number.isFinite) && b.width > 0 && b.height > 0 &&
        b.x >= x - tolerance && b.y >= y - tolerance &&
        b.x + b.width <= x + width + tolerance && b.y + b.height <= y + height + tolerance;
}
function mask(pixels, threshold = 128) {
    const data = new Uint8Array(pixels.length / 4);
    for (let i = 0; i < data.length; i++)
        data[i] = Number(pixels[i * 4 + 3] >= threshold);
    return data;
}
function agreement(a, b) {
    let intersection = 0, union = 0;
    for (let i = 0; i < a.length; i++) {
        intersection += a[i] & b[i];
        union += a[i] | b[i];
    }
    return union ? intersection / union : 0;
}
// Flood only exterior transparent pixels. StickerPix kiss-cut mode has no interior cuts.
function fillHoles(data, width, height) {
    const seen = new Uint8Array(data.length), queue = new Uint32Array(data.length);
    let tail = 0;
    const add = (i) => { if (!data[i] && !seen[i]) {
        seen[i] = 1;
        queue[tail++] = i;
    } };
    for (let x = 0; x < width; x++) {
        add(x);
        add((height - 1) * width + x);
    }
    for (let y = 0; y < height; y++) {
        add(y * width);
        add(y * width + width - 1);
    }
    for (let head = 0; head < tail; head++) {
        const i = queue[head], x = i % width;
        if (x)
            add(i - 1);
        if (x + 1 < width)
            add(i + 1);
        if (i >= width)
            add(i - width);
        if (i + width < data.length)
            add(i + width);
    }
    for (let i = 0; i < data.length; i++)
        if (!seen[i])
            data[i] = 1;
}
function components(data, width) {
    const seen = new Uint8Array(data.length), queue = new Uint32Array(data.length);
    let count = 0;
    for (let start = 0; start < data.length; start++) {
        if (!data[start] || seen[start])
            continue;
        count++;
        let tail = 1;
        queue[0] = start;
        seen[start] = 1;
        const add = (i) => { if (data[i] && !seen[i]) {
            seen[i] = 1;
            queue[tail++] = i;
        } };
        for (let head = 0; head < tail; head++) {
            const i = queue[head], x = i % width;
            if (x)
                add(i - 1);
            if (x + 1 < width)
                add(i + 1);
            if (i >= width)
                add(i - width);
            if (i + width < data.length)
                add(i + width);
        }
    }
    return count;
}
// Keep the hot pixel loop separate from the renderer to avoid repeated V8 recompilation.
function borderImage(borderMask, pw, ph, borderColor) {
    const borderPng = new PNG({ width: pw, height: ph });
    const borderPixels = borderPng.data;
    const color = [1, 3, 5].map(i => parseInt(borderColor.slice(i, i + 2), 16));
    for (let y = 0, i = 0; y < ph; y++)
        for (let x = 0; x < pw; x++, i++) {
            // Magenta edge is a cut guide on the proof only, never printer artwork.
            const edge = borderMask[i] && (x < 3 || x >= pw - 3 || y < 3 || y >= ph - 3 ||
                !borderMask[i - 3] || !borderMask[i + 3] || !borderMask[i - pw * 3] || !borderMask[i + pw * 3]);
            borderPixels[i * 4] = edge ? 218 : color[0];
            borderPixels[i * 4 + 1] = edge ? 0 : color[1];
            borderPixels[i * 4 + 2] = edge ? 122 : color[2];
            borderPixels[i * 4 + 3] = borderMask[i] ? 255 : 0;
        }
    return borderPng;
}
/** Raster layout proof at 300 DPI, not a calibrated JPEG/PLT device job.
 * Compare current artwork to its native path and any stored border cache. */
export function renderStickerPix(canvas, artwork) {
    const geometry = validateStickerPix(canvas);
    assert(geometry.geometryOk, geometry.errors.join("; "));
    const errors = [], warnings = [...geometry.warnings];
    const checks = [];
    const groups = canvas.CanvasRootGraphic.GraphicContainer.Children;
    assert(artwork.length === groups.length && new Set(artwork.map(a => a.graphicId)).size === artwork.length, "Supply exactly one artwork entry for each sticker graphic ID");
    const body = [];
    const images = new Map();
    const footprints = [];
    const sampleAlpha = createAlphaSampler();
    for (const [index, g] of groups.entries()) {
        const p = geometry.stickers[index], name = p.name;
        const input = artwork.find(a => a.graphicId === g.GraphicId);
        assert(input, `${name}: missing artwork`);
        const layer = stickerImageLayer(g), fill = layer.LayerFill.FillBitmap;
        if (stickerCacheLayers(g, layer))
            assert(input.cachedBorderPath !== undefined && input.cachedPrintPath !== undefined, `${name}: supply both decoded cache paths to verify the stored outline`);
        const contour = layer.LayerContourDetails;
        if (contour?.ContourCount) {
            const flags = contour.ContourActiveFlags;
            assert(Array.isArray(flags), `${name}: missing contour visibility flags`);
            const active = flags.reduce((count, bits) => {
                for (let n = bits >>> 0; n; n &= n - 1)
                    count++;
                return count;
            }, 0);
            assert(!contour.ContourOpenCount && active === contour.ContourCount, `${name}: open or hidden contours are unsupported`);
        }
        const adjustment = fill.FillBitmapAdjustment;
        assert((!adjustment || (adjustment.A === 1 && adjustment.D === 1 && !adjustment.B && !adjustment.C && !adjustment.E && !adjustment.F)) &&
            !fill.FillBitmapMirrorHorizontal && !fill.FillBitmapMirrorVertical && !fill.BitmapAdjustments, `${name}: preview does not support adjusted bitmap fills`);
        const size = layer.LayerNativeSize, mapping = fill.FillBitmapToLayerNativeSize;
        assert(!mapping || (mapping.Width === size.Width && mapping.Height === size.Height), `${name}: unsupported bitmap size mapping`);
        const png = Buffer.from(input.png.buffer, input.png.byteOffset, input.png.byteLength);
        assert(png.length >= 24 && png.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])), `${name}: expected a PNG`);
        // Decode once to reject truncated/corrupt images before the renderer can omit them.
        const actualPixels = readPng(png);
        const metadata = fill.PrintMetaData?.FillSize;
        if (metadata?.Width !== actualPixels.width || metadata?.Height !== actualPixels.height)
            errors.push(`${name}: print bitmap dimensions differ from native resolution metadata`);
        const imageTransform = g.GraphicContainer.Children[0].Transform;
        const actualDpi = Math.min(actualPixels.width / (size.Width * imageTransform.A / 72), actualPixels.height / (size.Height * imageTransform.D / 72));
        if (actualDpi < STICKERPIX.minDpi && !warnings.includes(`${name}: print resolution is below 200 DPI`))
            warnings.push(`${name}: actual print resolution is below 200 DPI`);
        const rule = layer.LayerFill.FillRule === 1 ? "nonzero" : "evenodd";
        const sourcePath = path(input.cutPath, rule);
        const resolution = Math.min(1, 1600 / Math.max(size.Width, size.Height));
        const width = Math.ceil(size.Width * resolution), height = Math.ceil(size.Height * resolution);
        const viewbox = `0 0 ${size.Width} ${size.Height}`;
        // Cricut uploads can retain a 2-pixel tracing origin while NativeSize stores
        // only the contour extent. Allow that observed offset plus float rounding.
        const sourceTolerance = 2 * Math.max(1, size.Width / png.readUInt32BE(16), size.Height / png.readUInt32BE(20)) + .01;
        const source = new Resvg(svg(width, height, viewbox, sourcePath), { font: { loadSystemFonts: false } });
        if (!boundsWithin(source, 0, 0, size.Width, size.Height, sourceTolerance)) {
            errors.push(`${name}: cut path exceeds native artwork bounds`);
        }
        // Cricut traces translucent artwork too, not only pixels above 50% opacity.
        // At native 8-bit pixel dimensions the decoded alpha is already the
        // raster mask. Keep resvg for resampling and higher-bit-depth PNGs.
        const href = `https://preview.invalid/artwork-${index}.png`;
        images.set(href, png);
        let printed;
        if (actualPixels.depth === 8 && size.Width === width && size.Height === height &&
            actualPixels.width === width && actualPixels.height === height)
            printed = mask(actualPixels.data, 1);
        else
            printed = sampleAlpha(actualPixels, size.Width, size.Height, width, height) ??
                mask(raster(svg(width, height, viewbox, bitmap(href, size.Width, size.Height)), new Map([[href, png]])).pixels, 1);
        const cut = mask(source.render().pixels);
        const artworkPathOverlap = agreement(printed, cut);
        if (artworkPathOverlap < .97)
            errors.push(`${name}: artwork and native cut path overlap ${(100 * artworkPathOverlap).toFixed(2)}%, below 97%`);
        const image = g.GraphicContainer.Children[0], t = image.Transform;
        const w = size.Width * t.A, h = size.Height * t.D;
        const sticker = g.GraphicContainer.StickerizedGraphic;
        const border = sticker.Border, b = border.Width;
        assert(/^#[0-9a-f]{6}$/i.test(border.Color), `${name}: unsupported border color`);
        // Stroke in sheet coordinates so a non-square source retains a uniform border.
        const pw = Math.ceil((w + 2 * b) * 300 / 72), ph = Math.ceil((h + 2 * b) * 300 / 72);
        const box = `${-b} ${-b} ${w + 2 * b} ${h + 2 * b}`;
        const shape = path(input.cutPath, rule, t.A, t.D).replace('/>', ` stroke="black" stroke-width="${2 * b}" stroke-linejoin="round" stroke-linecap="round"/>`);
        const borderMask = mask(raster(svg(pw, ph, box, shape)).pixels);
        fillHoles(borderMask, pw, ph);
        const footprint = borderMask.slice();
        footprints.push({ graphicId: g.GraphicId, data: footprint, width: pw, height: ph, widthInches: (w + 2 * b) / 72, heightInches: (h + 2 * b) / 72 });
        const borderComponents = components(borderMask, pw);
        if (borderComponents !== 1)
            errors.push(`${name}: border forms ${borderComponents} separate pieces instead of one sticker`);
        let cachedBorderOverlap = null;
        if (input.cachedBorderPath !== undefined) {
            const cachedSvg = new Resvg(svg(pw, ph, box, path(input.cachedBorderPath, "nonzero", 1, 1, 1)), { font: { loadSystemFonts: false } });
            if (!boundsWithin(cachedSvg, -b, -b, w + 2 * b, h + 2 * b, 72 / 300))
                errors.push(`${name}: stored border exceeds declared cut bounds`);
            const cached = mask(cachedSvg.render().pixels);
            // Reserve both outlines when their accepted tracing tolerance differs.
            for (let i = 0; i < footprint.length; i++)
                footprint[i] ||= cached[i];
            if (components(cached, pw) !== 1)
                errors.push(`${name}: stored border has disconnected pieces`);
            const solid = cached.slice();
            fillHoles(solid, pw, ph);
            if (solid.some((value, i) => value !== cached[i]))
                errors.push(`${name}: stored kiss-cut border has interior holes`);
            cachedBorderOverlap = agreement(cached, borderMask);
            if (cachedBorderOverlap < .98)
                errors.push(`${name}: stored border differs from current artwork (${(100 * cachedBorderOverlap).toFixed(2)}% overlap)`);
            // Display the project's stored cut boundary when it exists, not the regenerated estimate.
            borderMask.set(cached);
        }
        if (input.cachedPrintPath !== undefined) {
            const samePath = input.cachedPrintPath === input.cutPath;
            const cachedSvg = samePath ? source : new Resvg(svg(width, height, viewbox, path(input.cachedPrintPath, rule)), { font: { loadSystemFonts: false } });
            if (!boundsWithin(cachedSvg, 0, 0, size.Width, size.Height, sourceTolerance))
                errors.push(`${name}: stored print cut path exceeds artwork bounds`);
            const cached = samePath ? cut : mask(cachedSvg.render().pixels);
            if (agreement(cached, cut) < .999)
                errors.push(`${name}: stored print cut path is stale`);
        }
        const borderPng = borderImage(borderMask, pw, ph, border.Color);
        const gt = g.Transform;
        const borderHref = `https://preview.invalid/border-${index}.png`;
        images.set(borderHref, PNG.sync.write(borderPng, { filterType: 0, deflateLevel: 1 }));
        body.push(`<g transform="matrix(${gt.A} ${gt.B || 0} ${gt.C || 0} ${gt.D} ${gt.E || 0} ${gt.F || 0})">${bitmap(borderHref, w + 2 * b, h + 2 * b, -b, -b)}${bitmap(href, w, h)}</g>`);
        checks.push({ graphicId: g.GraphicId, name, artworkPathOverlap, borderComponents, cachedBorderOverlap,
            outlineSource: input.cachedBorderPath === undefined ? "derived" : "stored" });
    }
    const clearance = Math.ceil(STICKERPIX.gap * 300 / 2) + 1;
    const expanded = new Map();
    const at = (index) => {
        if (!expanded.has(index)) {
            const p = geometry.stickers[index], f = footprints[index];
            const turned = p.rotation ? rotateMask(f.data, f.width, f.height) : f;
            expanded.set(index, { ...dilateMask(turned.data, turned.width, turned.height, clearance), x: Math.round(p.x * 300) - clearance, y: Math.round(p.y * 300) - clearance });
        }
        return expanded.get(index);
    };
    for (const { a, b } of geometry.overlappingBounds) {
        const left = at(a), right = at(b);
        let collision = false;
        for (let y = Math.max(left.y, right.y); !collision && y < Math.min(left.y + left.height, right.y + right.height); y++) {
            for (let x = Math.max(left.x, right.x); x < Math.min(left.x + left.width, right.x + right.width); x++) {
                if (left.data[(y - left.y) * left.width + x - left.x] && right.data[(y - right.y) * right.width + x - right.x]) {
                    collision = true;
                    break;
                }
            }
        }
        if (collision)
            errors.push(`${geometry.stickers[a].name} and ${geometry.stickers[b].name}: cut contours overlap or violate 0.08-inch clearance`);
    }
    const w = STICKERPIX.width * 72, h = STICKERPIX.height * 72;
    const output = raster(svg(Math.round(STICKERPIX.width * 300), Math.round(STICKERPIX.height * 300), `0 0 ${w} ${h}`, `<rect width="${w}" height="${h}" fill="white"/>${body.join("")}`), images);
    return { png: output.asPng(), footprints, report: { ...geometry, ok: errors.length === 0, errors, warnings, checks,
            previewDpi: 300, deviceJob: false, physicalCutVerified: false } };
}
// The official decoder emits absolute M/L/C/Z commands. Reject other syntax
// instead of guessing how relative coordinates or arc radii should scale.
function transformPath(value, sx, sy, expectedContours) {
    const token = /[MLCZ]|[-+]?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?/g;
    assert(!value.replace(token, "").replace(/[\s,]/g, ""), "Unsupported decoded path commands");
    const parts = value.match(token) || [], output = [];
    assert(parts[0] === "M", "Cut path must start with M");
    let open = false, drawn = false, contours = 0;
    for (let i = 0; i < parts.length;) {
        const command = parts[i++];
        assert(/^[MLCZ]$/.test(command), "Expected a decoded path command");
        if (command === "M") {
            assert(!open, "Every cut contour must be explicitly closed with Z");
            open = true;
            drawn = false;
        }
        else {
            assert(open, "Cut command outside a contour");
            if (command === "Z") {
                assert(drawn, "Empty cut contour");
                open = false;
                contours++;
            }
            else
                drawn = true;
        }
        output.push(command);
        const count = command === "C" ? 6 : command === "Z" ? 0 : 2;
        for (let c = 0; c < count; c++) {
            const number = Number(parts[i++]) * (c % 2 ? sy : sx);
            assert(Number.isFinite(number), "Malformed or nonfinite cut coordinate");
            output.push(String(number));
        }
    }
    assert(!open && contours > 0, "Every cut contour must be explicitly closed with Z");
    assert(expectedContours === undefined || contours === expectedContours, "A cached kiss-cut border must contain exactly one closed contour");
    return output.join(" ");
}
