/**
 * Desktop fork (section 351): high-quality resampling of bitmap backdrops, done once per size (not every frame).
 * Not loaded by the renderer itself: the editor hands it to the renderer (pmResample) and the packager bakes
 * backdrops with it, so packaged games carry no resampling code.
 *
 * Method per axis (each axis separately, so stretch gets the right filter on each side), premultiplied alpha:
 *   pixel art (any factor) ............ area coverage: sharp edges, a one-pixel blend where texels split unevenly
 *   photo shrunk to 1/2 .. 1 ........... Lanczos-3
 *   photo shrunk below 1/2 ............. area average down to 2× the target, then Lanczos-3
 *   photo grown (any factor) ........... Lanczos-3, not clamped: measured against Mitchell, Catmull-Rom, bilinear and
 *                                        Lanczos clamped to the nearest texels, it kept the most fine detail and edges
 * Exactly the same size: nothing to do (the renderer draws it 1:1).
 */

/**
 * Resample RGBA pixels. Self-contained (no outside names) so it also runs as a worker.
 * @param {object} job - {data, sw, sh, dw, dh, pixelArt, crop: [x, y, w, h] in texels (optional)}
 * @returns {{data: Uint8ClampedArray, width: int, height: int}} the new pixels
 */
const pmResamplePixels = job => {
    const {sw, dw, dh, pixelArt} = job;
    const crop = job.crop || [0, 0, sw, job.sh];
    const lanczos = x => {
        if (x === 0) return 1;
        if (x <= -3 || x >= 3) return 0;
        const p = Math.PI * x;
        return 3 * Math.sin(p) * Math.sin(p / 3) / (p * p);
    };
    // one pass of weights: for each output index, the first input index and its weights
    const areaTable = (from, offset, len) => {
        const s = from / len;
        const table = [];
        for (let i = 0; i < len; i++) {
            const a = offset + (i * s);
            const b = offset + ((i + 1) * s);
            const first = Math.floor(a);
            const weights = [];
            for (let j = first; j < b; j++) weights.push(Math.min(b, j + 1) - Math.max(a, j));
            table.push({first, weights});
        }
        return table;
    };
    const kernelTable = (from, offset, len) => {
        const s = from / len;
        const widen = Math.max(1, s);
        const support = 3 * widen;
        const table = [];
        for (let i = 0; i < len; i++) {
            const center = offset + ((i + 0.5) * s) - 0.5;
            const first = Math.ceil(center - support);
            const last = Math.floor(center + support);
            const weights = [];
            for (let j = first; j <= last; j++) weights.push(lanczos((j - center) / widen));
            table.push({first, weights});
        }
        return table;
    };
    // the passes for one axis: from `from` texels (starting at `offset`) to `len` pixels
    const axisPasses = (from, offset, len) => {
        if (pixelArt) return [[areaTable(from, offset, len), len]];
        const f = len / from;
        if (f < 0.5) {
            const mid = Math.min(Math.ceil(from), len * 2);
            return [[areaTable(from, offset, mid), mid], [kernelTable(mid, 0, len), len]];
        }
        return [[kernelTable(from, offset, len), len]];
    };
    // apply one pass along x (stride 4) or y (stride 4 * width); edges repeat the border texel
    const run = (src, w, h, horizontal, table, len) => {
        const ow = horizontal ? len : w;
        const oh = horizontal ? h : len;
        const out = new Float32Array(ow * oh * 4);
        const srcLen = horizontal ? w : h;
        const lines = horizontal ? h : w;
        const step = horizontal ? 4 : w * 4;
        const lineStep = horizontal ? w * 4 : 4;
        const outStep = horizontal ? 4 : ow * 4;
        const outLineStep = horizontal ? ow * 4 : 4;
        for (let i = 0; i < len; i++) {
            const {first, weights} = table[i];
            let total = 0;
            for (let k = 0; k < weights.length; k++) total += weights[k];
            const n = weights.length;
            for (let line = 0; line < lines; line++) {
                const base = line * lineStep;
                let r = 0;
                let g = 0;
                let b = 0;
                let a = 0;
                for (let k = 0; k < n; k++) {
                    const j = Math.max(0, Math.min(srcLen - 1, first + k));
                    const p = base + (j * step);
                    const wgt = weights[k];
                    r += src[p] * wgt;
                    g += src[p + 1] * wgt;
                    b += src[p + 2] * wgt;
                    a += src[p + 3] * wgt;
                }
                const o = (line * outLineStep) + (i * outStep);
                out[o] = r / total;
                out[o + 1] = g / total;
                out[o + 2] = b / total;
                out[o + 3] = a / total;
            }
        }
        return out;
    };
    // premultiplied copy of the cropped area
    const [cx, cy, cw, ch] = crop;
    const x0 = Math.floor(cx);
    const y0 = Math.floor(cy);
    const x1 = Math.min(sw, Math.ceil(cx + cw));
    const y1 = Math.min(job.sh, Math.ceil(cy + ch));
    let w = x1 - x0;
    let h = y1 - y0;
    let buf = new Float32Array(w * h * 4);
    const data = job.data;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const p = (((y + y0) * sw) + x + x0) * 4;
            const o = ((y * w) + x) * 4;
            const al = data[p + 3] / 255;
            buf[o] = data[p] * al;
            buf[o + 1] = data[p + 1] * al;
            buf[o + 2] = data[p + 2] * al;
            buf[o + 3] = data[p + 3];
        }
    }
    let offset = cx - x0;
    for (const [table, len] of axisPasses(cw, offset, dw)) {
        buf = run(buf, w, h, true, table, len);
        w = len;
        offset = 0;
    }
    offset = cy - y0;
    for (const [table, len] of axisPasses(ch, offset, dh)) {
        buf = run(buf, w, h, false, table, len);
        h = len;
        offset = 0;
    }
    const out = new Uint8ClampedArray(dw * dh * 4);
    for (let i = 0; i < out.length; i += 4) {
        const a = buf[i + 3];
        if (a <= 0) continue;
        const k = 255 / a;
        out[i] = Math.round(buf[i] * k);
        out[i + 1] = Math.round(buf[i + 1] * k);
        out[i + 2] = Math.round(buf[i + 2] * k);
        out[i + 3] = Math.round(a);
    }
    return {data: out, width: dw, height: dh};
};

let worker = null;
let nextId = 0;
const waiting = new Map();

/**
 * Resample in a background worker (falls back to here when workers can't start). Copies the pixels.
 * @param {object} job - see pmResamplePixels
 * @returns {Promise<{data: Uint8ClampedArray, width: int, height: int}>} the new pixels
 */
const pmResample = job => {
    if (!worker && typeof Worker !== 'undefined') {
        try {
            const code = `const r = (${pmResamplePixels});
onmessage = e => { const o = r(e.data.job); postMessage({id: e.data.id, o}, [o.data.buffer]); };`;
            worker = new Worker(URL.createObjectURL(new Blob([code], {type: 'text/javascript'})));
            worker.onmessage = e => {
                const resolve = waiting.get(e.data.id);
                waiting.delete(e.data.id);
                if (resolve) resolve(e.data.o);
            };
        } catch (e) {
            worker = false;
        }
    }
    if (!worker) return Promise.resolve().then(() => pmResamplePixels(job));
    const id = nextId++;
    return new Promise(resolve => {
        waiting.set(id, resolve);
        worker.postMessage({id, job});
    });
};

module.exports = {pmResample, pmResamplePixels};
