/**
 * Desktop fork (sections 345, 356): how much a backdrop is scaled to fit the stage. Shared by the editor's stage
 * (VM, through renderer.pmFitScale) and the packager's backdrop baking, so both fit it the same way.
 * Modes: 'stretch' (each side to the stage), 'cover' (same scale on both sides, fills the stage, edges cut), anything
 * else = its own size. Whole (section 357): grown by the smallest whole number that still fills the stage, or, when
 * already bigger, shrunk by the largest whole divisor that still fills it (stretch: per side, cover: the same on both,
 * the smallest scale that covers both sides); the parts past the stage are cut.
 * @param {?string} mode - 'stretch', 'cover' or none
 * @param {boolean} whole - scale by whole numbers
 * @param {number} width - the backdrop's width in stage units
 * @param {number} height - its height in stage units
 * @param {number} stageWidth - the stage's width
 * @param {number} stageHeight - the stage's height
 * @returns {Array<number>} [scaleX, scaleY]
 */
/**
 * Desktop fork (section 357): the smallest scale n or 1/n (n whole) that is at least the given one.
 * The 1e-9 keeps an exact factor (rounding error) from going one step further.
 * @param {number} scale - the scale that fills exactly
 * @returns {number} the whole-number scale
 */
const pmWholeScale = scale => (scale > 1 ? Math.ceil(scale - 1e-9) : 1 / Math.floor((1 / scale) + 1e-9));

const pmFitScale = (mode, whole, width, height, stageWidth, stageHeight) => {
    if ((mode !== 'stretch' && mode !== 'cover') || !(width > 0) || !(height > 0)) return [1, 1];
    let sx = stageWidth / width;
    let sy = stageHeight / height;
    if (whole) {
        sx = pmWholeScale(sx);
        sy = pmWholeScale(sy);
    }
    if (mode === 'cover') sx = sy = Math.max(sx, sy);
    return [sx, sy];
};

module.exports = pmFitScale;
