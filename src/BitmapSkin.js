const twgl = require("twgl.js");

const Skin = require("./Skin");
const log = require("./util/log");
const pmIsPixelArt = require("./pm-pixel-art");

class BitmapSkin extends Skin {
  /**
   * Create a new Bitmap Skin.
   * @extends Skin
   * @param {!int} id - The ID for this Skin.
   * @param {!RenderWebGL} renderer - The renderer which will use this skin.
   */
  constructor(id, renderer) {
    super(id, renderer);

    /** @type {!int} */
    this._costumeResolution = 1;

    /** @type {Array<int>} */
    this._textureSize = [0, 0];
  }

  /**
   * Dispose of this object. Do not use it after calling this method.
   */
  dispose() {
    this._pmCancel();
    this._pmDropBake();
    if (this._texture) {
      this._renderer.gl.deleteTexture(this._texture);
      this._texture = null;
    }
    super.dispose();
  }

  /**
   * @return {Array<number>} the "native" size, in texels, of this skin.
   */
  get size() {
    return [
      this._textureSize[0] / this._costumeResolution,
      this._textureSize[1] / this._costumeResolution,
    ];
  }

  /**
   * @param {Array<number>} scale - The scaling factors to be used.
   * @return {WebGLTexture} The GL texture representation of this skin when drawing at the given scale.
   */
  // eslint-disable-next-line no-unused-vars
  getTexture(scale) {
    // section 351: a backdrop resampled for exactly this drawn size
    if (this._pmBaked && scale && this._pmBakedFor(scale)) return this._pmBaked;
    return this._texture || super.getTexture();
  }

  /**
   * Desktop fork (section 164): this skin's size and rotation center are known; decode its image when it is needed.
   * @param {int} width - the image's width
   * @param {int} height - the image's height
   * @param {int} costumeResolution - The resolution to use for this bitmap.
   * @param {Array<number>} rotationCenter - rotation center for the bitmap
   * @param {Function} decode - returns the image, at once
   * @param {*} source - what it is decoded from
   */
  deferBitmap(width, height, costumeResolution, rotationCenter, decode, source) {
    this._costumeResolution = costumeResolution;
    this._textureSize = [width, height];
    this._rotationCenter[0] = rotationCenter[0];
    this._rotationCenter[1] = rotationCenter[1];
    const make = () => {
      let image;
      try {
        image = decode();
      } catch (e) {
        log.warn("Costume could not be decoded", e);
        super.setEmptyImageData();
        return;
      }
      this.setBitmap(image, costumeResolution, rotationCenter);
    };
    this._pmDefer(["_texture", "_silhouette"], make, source);
    this._pmDeferredArgs = [costumeResolution, rotationCenter];
    // Desktop fork (section 165): kept until something else sets this skin's image, so it can be freed
    this._pmRemake = [make, source];
  }

  /**
   * Desktop fork (section 164): the image of a skin that was put off, decoded in the background.
   * @param {ImageBitmap} image - its image
   */
  setDeferredBitmap(image) {
    if (!this._pmMake) return;
    this._pmMaking(() => this.setBitmap(image, ...this._pmDeferredArgs));
  }

  /**
   * Desktop fork (section 165).
   * @returns {number} about how many bytes pmFree would give back: the texture and the silhouette's copy
   */
  pmMemoryBytes() {
    if (this._pmMake || !this._pmRemake || !this._texture) return 0;
    return this._textureSize[0] * this._textureSize[1] * 8;
  }

  /**
   * Desktop fork (section 165): back to what deferBitmap left, decoded again when it is needed.
   */
  pmFree() {
    this._pmDropBake();
    this._renderer.gl.deleteTexture(this._texture);
    this._texture = null;
    this._pmDropSilhouette();
    this._pmDefer(["_texture", "_silhouette"], ...this._pmRemake);
  }

  /**
   * Set the contents of this skin to a snapshot of the provided bitmap data.
   * @param {ImageData|HTMLImageElement|HTMLCanvasElement|HTMLVideoElement} bitmapData - new contents for this skin.
   * @param {int} [costumeResolution=1] - The resolution to use for this bitmap.
   * @param {Array<number>} [rotationCenter] - Optional rotation center for the bitmap. If not supplied, it will be
   * calculated from the bounding box
   * @fires Skin.event:WasAltered
   */
  setBitmap(bitmapData, costumeResolution, rotationCenter) {
    this._pmCancel();
    if (!this.pmIsMaking) this._pmRemake = null;
    if (!bitmapData.width || !bitmapData.height) {
      super.setEmptyImageData();
      return;
    }
    const gl = this._renderer.gl;

    // TW: We want to use <canvas> as-is because reading ImageData wastes memory.
    // However, vanilla LLK/scratch-vm will reuse any canvas that we get here for other costumes,
    // which will cause bugs when Silhouette lazily reads the canvas data.
    // Turbo Warp/scratch-vm does not reuse canvases and will set canvas.reusable = false.
    let textureData = bitmapData;
    if (
      bitmapData instanceof HTMLCanvasElement &&
      bitmapData.reusable !== false
    ) {
      const context = bitmapData.getContext("2d", { willReadFrequently: true });
      textureData = context.getImageData(
        0,
        0,
        bitmapData.width,
        bitmapData.height,
      );
    }

    if (this._texture === null) {
      const textureOptions = {
        auto: false,
        wrap: gl.CLAMP_TO_EDGE,
      };

      this._texture = twgl.createTexture(gl, textureOptions);
    }

    this._pmDropBake();
    this._setTexture(textureData);
    // section 345: new pixels: no mipmaps yet, look at them again
    this._texture.pmMip = false;
    this._pmPixelArt = undefined;

    // Do these last in case any of the above throws an exception
    this._costumeResolution = costumeResolution || 2;
    this._textureSize = BitmapSkin._getBitmapSize(bitmapData);

    if (typeof rotationCenter === "undefined")
      rotationCenter = this.calculateRotationCenter();
    this._rotationCenter[0] = rotationCenter[0];
    this._rotationCenter[1] = rotationCenter[1];

    this.emitWasAltered();
  }

  /**
   * Desktop fork (section 355): show a texture made from a compressed (KTX2) costume, see pm-ktx2.js.
   * Never pixel art (the packager leaves pixel art uncompressed); pixel checks read a small copy made from the
   * file only when one first runs.
   * @param {object} made - from makeKtx2Texture
   * @param {int} costumeResolution - The resolution to use for this bitmap.
   * @param {Array<number>} [rotationCenter] - rotation center; without one, the middle of the image
   */
  pmSetKtx2(made, costumeResolution, rotationCenter) {
    this._pmCancel();
    this._pmRemake = null;
    this._pmDropBake();
    if (this._texture) this._renderer.gl.deleteTexture(this._texture);
    this._texture = made.texture;
    this._texture.pmMip = made.mip;
    this._pmPixelArt = false;
    this.pmKtx2 = made.format;
    this.pmKtx2Bytes = made.bytes;
    this._costumeResolution = costumeResolution || 2;
    this._textureSize = [made.width, made.height];
    const level = Math.max(0, Math.round(Math.log2(this._costumeResolution)));
    this._silhouette.update({
      width: Math.max(1, made.width >> level),
      height: Math.max(1, made.height >> level),
      pmPixels: () => made.pixels(level).data,
    }, true);
    if (typeof rotationCenter === "undefined")
      rotationCenter = [made.width / 2 / this._costumeResolution, made.height / 2 / this._costumeResolution];
    this._rotationCenter[0] = rotationCenter[0];
    this._rotationCenter[1] = rotationCenter[1];
    this.emitWasAltered();
  }

  /**
   * Desktop fork (sections 345, 351): a backdrop (pmBackdrop, set by pmUseAsBackdrop) picks how it is drawn from its
   * pixels and its drawn size in screen pixels: same size, or pixel art grown by a whole factor: nearest (sharp);
   * otherwise a copy resampled once for that size (pm-resample.js, given by the editor as renderer.pmResample, made in
   * the background a quarter second after the size stops changing), drawn 1:1; until it is ready, or without
   * pmResample (packaged games, whose backdrops the packager already resampled): smooth, through mipmaps (made once,
   * WebGL 2 only) when shown under 3/4 of its size. Other bitmaps: always nearest.
   * Only the stage's own draw (renderer._pmMainDraw; not a thumbnail or another copy) asks for a resampled copy.
   * @param {Array<number>} scale - screen-space scale, in percent of the skin's native size
   * @returns {boolean} true for nearest-neighbor
   */
  useNearest(scale) {
    if (!this.pmBackdrop || !this._texture) return true;
    const target = this._pmTarget(scale);
    if (this._pmBaked && this._pmBakedFor(scale, target)) return true;
    const tx = target[0] / this._textureSize[0];
    const ty = target[1] / this._textureSize[1];
    if (tx > 0.99 && tx < 1.01 && ty > 0.99 && ty < 1.01) return true;
    const pixelArt = this._pmIsPixelArt();
    const whole = v => v >= 0.99 && Math.abs(v - Math.round(v)) < 0.01;
    if (pixelArt && whole(tx) && whole(ty)) return true;
    if (this._renderer._pmMainDraw) this._pmAskBake(target, pixelArt);
    if (pixelArt && Math.min(tx, ty) >= 0.99) return true;
    if (Math.min(tx, ty) < 0.75) this._pmMakeMips();
    return false;
  }

  /**
   * Desktop fork (section 351): the drawn size in screen pixels (whole numbers).
   * @param {Array<number>} scale - screen-space scale, in percent
   * @returns {Array<int>} width and height
   */
  _pmTarget(scale) {
    const k = 1 / 100 / this._costumeResolution;
    return [
      Math.max(1, Math.round(this._textureSize[0] * Math.abs(scale[0]) * k)),
      Math.max(1, Math.round(this._textureSize[1] * Math.abs(scale[1]) * k))
    ];
  }

  /** Desktop fork (section 351): whether the resampled copy is for this drawn size. */
  _pmBakedFor(scale, target = this._pmTarget(scale)) {
    return target[0] === this._pmBakedSize[0] && target[1] === this._pmBakedSize[1];
  }

  /**
   * Desktop fork (section 351): ask for a copy resampled to this size, a quarter second after the last new size.
   * @param {Array<int>} target - width and height in screen pixels
   * @param {boolean} pixelArt - resample as pixel art
   */
  _pmAskBake(target, pixelArt) {
    const renderer = this._renderer;
    if (!renderer.pmResample) return;
    const pending = this._pmBakePending;
    if (pending && pending[0] === target[0] && pending[1] === target[1]) return;
    const gl = renderer.gl;
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE);
    // very large sizes: not worth the memory, mipmaps are kept
    if (target[0] > max || target[1] > max || target[0] * target[1] > 3840 * 2160 * 2) return;
    this._pmBakePending = target;
    clearTimeout(this._pmBakeTimer);
    this._pmBakeTimer = setTimeout(() => this._pmBake(target, pixelArt), 250);
  }

  /** Desktop fork (section 351): make the resampled copy (in the background) and use it once it is ready. */
  _pmBake(target, pixelArt) {
    this._silhouette.unlazy();
    const data = this._silhouette._colorData;
    if (!data) {
      this._pmBakePending = null;
      return;
    }
    const generation = this._pmBakeGeneration = (this._pmBakeGeneration || 0) + 1;
    const [sw, sh] = this._textureSize;
    this._renderer.pmResample({data: data.slice(0, sw * sh * 4), sw, sh, dw: target[0], dh: target[1], pixelArt})
      .then(result => {
        if (generation !== this._pmBakeGeneration || !this._texture) return;
        const gl = this._renderer.gl;
        if (!this._pmBaked) this._pmBaked = twgl.createTexture(gl, {auto: false, wrap: gl.CLAMP_TO_EDGE});
        gl.bindTexture(gl.TEXTURE_2D, this._pmBaked);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, result.width, result.height, 0, gl.RGBA, gl.UNSIGNED_BYTE,
          new Uint8Array(result.data.buffer));
        this._pmBakedSize = target;
        this._pmBakePending = null;
        this._renderer.dirty = true;
      })
      .catch(e => log.warn("Backdrop could not be resampled", e));
  }

  /** Desktop fork (section 351): forget the resampled copy (new pixels, freed or removed skin). */
  _pmDropBake() {
    clearTimeout(this._pmBakeTimer);
    this._pmBakeGeneration = (this._pmBakeGeneration || 0) + 1;
    this._pmBakePending = null;
    if (this._pmBaked) {
      this._renderer.gl.deleteTexture(this._pmBaked);
      this._pmBaked = null;
    }
  }

  /**
   * Desktop fork (section 345): pixel art (pm-pixel-art.js), looked at once per image (the silhouette's pixels, also
   * used for touching); not yet decoded: false, asked again later.
   * @returns {boolean} whether this bitmap looks like pixel art
   */
  _pmIsPixelArt() {
    if (this._pmPixelArt !== undefined) return this._pmPixelArt;
    const [w, h] = this._textureSize;
    const res = this._costumeResolution;
    if (w * h > 1280 * 960 || w * h > 640 * 480 * res * res) {
      this._pmPixelArt = false;
      return false;
    }
    this._silhouette.unlazy();
    const data = this._silhouette._colorData;
    if (!data) return false;
    this._pmPixelArt = pmIsPixelArt(data, w, h, res);
    return this._pmPixelArt;
  }

  /** Desktop fork (section 345): give this texture mipmaps once (WebGL 2 only: WebGL 1 can't for most sizes). */
  _pmMakeMips() {
    const texture = this._texture;
    if (texture.pmMip) return;
    const gl = this._renderer.gl;
    if (typeof WebGL2RenderingContext === "undefined" || !(gl instanceof WebGL2RenderingContext)) return;
    gl.bindTexture(gl.TEXTURE_2D, texture);
    gl.generateMipmap(gl.TEXTURE_2D);
    texture.pmMip = true;
  }

  /**
   * @param {ImageData|HTMLImageElement|HTMLCanvasElement|HTMLVideoElement} bitmapData - bitmap data to inspect.
   * @returns {Array<int>} the width and height of the bitmap data, in pixels.
   * @private
   */
  static _getBitmapSize(bitmapData) {
    if (bitmapData instanceof HTMLImageElement) {
      return [
        bitmapData.naturalWidth || bitmapData.width,
        bitmapData.naturalHeight || bitmapData.height,
      ];
    }

    if (bitmapData instanceof HTMLVideoElement) {
      return [
        bitmapData.videoWidth || bitmapData.width,
        bitmapData.videoHeight || bitmapData.height,
      ];
    }

    // ImageData or HTMLCanvasElement
    return [bitmapData.width, bitmapData.height];
  }
}

module.exports = BitmapSkin;
