/**
 * @fileoverview
 * A representation of a Skin's silhouette that can test if a point on the skin
 * renders a pixel where it is drawn.
 */

/**
 * <canvas> element used to update Silhouette data from skin bitmap data.
 * @type {CanvasElement}
 */
let __SilhouetteUpdateCanvas;

/**
 * Internal helper function (in hopes that compiler can inline).  Get a pixel
 * from silhouette data, or 0 if outside it's bounds.
 * @private
 * @param {Silhouette} silhouette - has data width and height
 * @param {number} x - x
 * @param {number} y - y
 * @return {number} Alpha value for x/y position
 */
const getPoint = (
  { _width: width, _height: height, _colorData: data },
  x,
  y,
) => {
  // 0 if outside bounds, otherwise read from data.
  if (x >= width || y >= height || x < 0 || y < 0) {
    return 0;
  }
  return data[(y * width + x) * 4 + 3];
};

class Silhouette {
  constructor() {
    /**
     * The width of the data representing the current skin data.
     * @type {number}
     */
    this._width = 0;

    /**
     * The height of the data representing the current skin date.
     * @type {number}
     */
    this._height = 0;

    this._lazyData = null;

    /**
     * Counts calls to update(), so cached touching data can tell when the silhouette changed.
     * @type {number}
     */
    this._updateCount = 0;

    /**
     * The data representing a skin's silhouette shape.
     * @type {Uint8ClampedArray}
     */
    this._colorData = null;

  }

  /**
   * Update this silhouette with the bitmapData for a skin.
   * @param {ImageData|HTMLCanvasElement|HTMLImageElement} bitmapData An image, canvas or other element that the skin
   * rendering can be queried from.
   */
  update(bitmapData) {
    this._updateCount++;
    Silhouette.updateCount++;
    let imageData;
    if (bitmapData instanceof ImageData) {
      // If handed ImageData directly, use it directly.
      imageData = bitmapData;
      this._width = bitmapData.width;
      this._height = bitmapData.height;
      this._lazyData = null;
      this._colorData = imageData.data;
    } else {
      // TW: No reason to read the image data now, there's a high chance it won't be needed and will
      // just waste memory and CPU time. We'll read it lazily, only when necessary.
      this._width = bitmapData.width;
      this._height = bitmapData.height;
      if (!(this._width && this._height)) {
        // TW: It might seem really weird to return here before updating anything else, but this is what
        // LLK/scratch-render does.
        return;
      }
      this._lazyData = bitmapData;
      this._colorData = null;
    }

  }

  unlazy() {
    if (!this._lazyData) {
      return;
    }

    const width = this._lazyData.width;
    const height = this._lazyData.height;
    // Desktop fork (section 355): a compressed costume gives its pixels itself
    if (this._lazyData.pmPixels) {
      this._colorData = this._lazyData.pmPixels();
    } else if (width && height) {
      const canvas = Silhouette._updateCanvas();
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });

      ctx.clearRect(0, 0, width, height);
      ctx.drawImage(this._lazyData, 0, 0, width, height);
      const textureData = ctx.getImageData(0, 0, width, height);
      this._colorData = textureData.data;
    }

    this._lazyData = null;
  }

  /**
   * Test to see if any of the 4 pixels used in the linear interpolate touch
   * the silhouette.
   * @param {twgl.v3} vec A texture coordinate.
   * @return {boolean} Any of the pixels have some alpha.
   */
  isTouchingLinear(vec) {
    if (!this._colorData) return;
    const x = Math.floor(vec[0] * (this._width - 1));
    const y = Math.floor(vec[1] * (this._height - 1));
    return (
      getPoint(this, x, y) > 0 ||
      getPoint(this, x + 1, y) > 0 ||
      getPoint(this, x, y + 1) > 0 ||
      getPoint(this, x + 1, y + 1) > 0
    );
  }

  /**
   * Get the canvas element reused by Silhouettes to update their data with.
   * @private
   * @return {CanvasElement} A canvas to draw bitmap data to.
   */
  static _updateCanvas() {
    if (typeof __SilhouetteUpdateCanvas === "undefined") {
      __SilhouetteUpdateCanvas = document.createElement("canvas");
    }
    return __SilhouetteUpdateCanvas;
  }
}

/**
 * Counts update() calls of all silhouettes, so cached touching tables can tell when any silhouette changed.
 * @type {number}
 */
Silhouette.updateCount = 0;

module.exports = Silhouette;
