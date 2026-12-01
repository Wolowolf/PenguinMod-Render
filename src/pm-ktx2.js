// Desktop fork (section 355): costumes the packager compressed for the graphics card (KTX2, Basis Universal).
// While the game loads, each file is turned into the best format this device has among those the packager
// found invisible for that image: BC7, then ASTC 4x4, else plain RGBA. The Basis transcoder is not part of this code: only games that use the
// option carry it, as globalThis.PMBasisTranscoder (a function giving the started module).

let transcoder = null;
const loadTranscoder = () => {
    if (!transcoder) {
        const start = globalThis.PMBasisTranscoder;
        transcoder = typeof start === 'function' ?
            Promise.resolve(start()).then(basis => {
                basis.initializeBasis();
                return basis;
            }) :
            Promise.reject(new Error('This game has no KTX2 transcoder'));
    }
    return transcoder;
};

// Every format's pixels are premultiplied already (the packager compressed them that way), like the
// RGBA textures the renderer uploads with UNPACK_PREMULTIPLY_ALPHA.
const formatsFor = gl => {
    if (gl.pmKtx2Formats) return gl.pmKtx2Formats;
    const list = [];
    const bptc = gl.getExtension('EXT_texture_compression_bptc');
    if (bptc) list.push({name: 'BC7', tf: 'cTFBC7_RGBA', internal: bptc.COMPRESSED_RGBA_BPTC_UNORM_EXT});
    const astc = gl.getExtension('WEBGL_compressed_texture_astc');
    if (astc) list.push({name: 'ASTC 4x4', tf: 'cTFASTC_4x4_RGBA', internal: astc.COMPRESSED_RGBA_ASTC_4x4_KHR});
    gl.pmKtx2Formats = list;
    return list;
};

/**
 * Makes a texture from a KTX2 file.
 * @param {WebGLRenderingContext} gl - the renderer's context
 * @param {Uint8Array} bytes - the KTX2 file
 * @param {?Array<string>} allowed - the formats the packager found invisible for this image (BC7, ASTC 4x4);
 *   a device without any of them gets plain RGBA. Missing: both.
 * @returns {Promise<{texture: WebGLTexture, width: number, height: number, format: string, bytes: number,
 *   mip: boolean, pixels: function(): {width: number, height: number, data: Uint8Array}}>} the texture,
 *   how much video memory it takes, and how to read a small RGBA copy for pixel checks
 */
const makeKtx2Texture = (gl, bytes, allowed) => loadTranscoder().then(basis => {
    const file = new basis.KTX2File(bytes);
    try {
        if (!file.isValid() || !file.startTranscoding()) throw new Error('Not a usable KTX2 file');
        const width = file.getWidth();
        const height = file.getHeight();
        const webgl2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
        const format = formatsFor(gl).find(f => !allowed || allowed.includes(f.name)) ||
            {name: 'RGBA', tf: 'cTFRGBA32', internal: null};
        // WebGL 1 can't have mipmaps on most sizes, and plain RGBA gets them like any bitmap (only for a
        // backdrop shown small, BitmapSkin._pmMakeMips): there, only the full-size level is used
        const levels = webgl2 && format.internal !== null ? file.getLevels() : 1;
        const tf = basis.transcoder_texture_format[format.tf].value;
        const texture = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, texture);
        let used = 0;
        let total = 0;
        for (let level = 0; level < levels; level++) {
            const w = Math.max(1, width >> level);
            const h = Math.max(1, height >> level);
            const data = new Uint8Array(file.getImageTranscodedSizeInBytes(level, 0, 0, tf));
            if (!file.transcodeImage(data, level, 0, 0, tf, 0, -1, -1)) throw new Error(`Transcoding level ${level} failed`);
            if (format.internal === null) {
                gl.texImage2D(gl.TEXTURE_2D, level, gl.RGBA, w, h, 0, gl.RGBA, gl.UNSIGNED_BYTE, data);
            } else {
                gl.compressedTexImage2D(gl.TEXTURE_2D, level, format.internal, w, h, 0, data);
            }
            total += data.length;
            used++;
        }
        const mip = used > 1;
        if (webgl2) gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, used - 1);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        // Pixel checks (touching, colour checks) read a copy at the level closest to stage pixels (1 for a
        // resolution 2 costume), made from the file only when one first runs.
        const pixels = level => {
            const copy = new basis.KTX2File(bytes);
            try {
                copy.startTranscoding();
                const at = Math.min(level, copy.getLevels() - 1);
                const rgba = basis.transcoder_texture_format.cTFRGBA32.value;
                const data = new Uint8Array(copy.getImageTranscodedSizeInBytes(at, 0, 0, rgba));
                copy.transcodeImage(data, at, 0, 0, rgba, 0, -1, -1);
                return {width: Math.max(1, width >> at), height: Math.max(1, height >> at), data};
            } finally {
                copy.close();
                copy.delete();
            }
        };
        return {texture, width, height, format: format.name, bytes: total, mip, pixels};
    } finally {
        file.close();
        file.delete();
    }
});

const isKtx2 = bytes => bytes && bytes.length > 12 && bytes[0] === 0xAB && bytes[1] === 0x4B &&
    bytes[2] === 0x54 && bytes[3] === 0x58 && bytes[4] === 0x20 && bytes[5] === 0x32;

module.exports = {makeKtx2Texture, isKtx2, formatsFor};
