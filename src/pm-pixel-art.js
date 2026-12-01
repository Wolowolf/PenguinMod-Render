/**
 * Desktop fork (section 351): pixel art = at most 640×480 stage units (and 1280×960 texels) with at most 256 colors.
 * Shared by the renderer (sharp filter when growing) and the resampler (area averaging, never smoothed).
 * @param {Uint8Array|Uint8ClampedArray} data - RGBA pixels
 * @param {int} width - in texels
 * @param {int} height - in texels
 * @param {number} resolution - texels per stage unit
 * @returns {boolean} whether the image looks like pixel art
 */
const pmIsPixelArt = (data, width, height, resolution) => {
    const texels = width * height;
    if (texels > 640 * 480 * resolution * resolution || texels > 1280 * 960) return false;
    const pixels = new Uint32Array(data.buffer, data.byteOffset, texels);
    const seen = new Set();
    for (let i = 0; i < texels; i++) {
        const pixel = pixels[i];
        if (!seen.has(pixel)) {
            seen.add(pixel);
            if (seen.size > 256) return false;
        }
    }
    return true;
};

module.exports = pmIsPixelArt;
