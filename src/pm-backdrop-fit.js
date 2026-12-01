/**
 * Desktop fork (sections 345, 356): how much a backdrop is scaled to fit the stage. Shared by the editor's stage
 * (VM, through renderer.pmFitScale) and the packager's backdrop baking, so both fit it the same way.
 * Modes: 'stretch' (each side to the stage), 'cover' (same scale on both sides, fills the stage, edges cut), anything
 * else = its own size. Whole: grown by the smallest whole number that fills the stage (stretch: per side, cover:
 * the same on both; never shrunk, so a backdrop bigger than the stage stays at 1×); the parts past the stage are cut.
 * @param {?string} mode - 'stretch', 'cover' or none
 * @param {boolean} whole - scale by whole numbers
 * @param {number} width - the backdrop's width in stage units
 * @param {number} height - its height in stage units
 * @param {number} stageWidth - the stage's width
 * @param {number} stageHeight - the stage's height
 * @returns {Array<number>} [scaleX, scaleY]
 */
const pmFitScale = (mode, whole, width, height, stageWidth, stageHeight) => {
    if ((mode !== 'stretch' && mode !== 'cover') || !(width > 0) || !(height > 0)) return [1, 1];
    let sx = stageWidth / width;
    let sy = stageHeight / height;
    if (whole) {
        // the 1e-9 keeps a size that is already a whole factor (rounding error) from going one up
        sx = Math.max(1, Math.ceil(sx - 1e-9));
        sy = Math.max(1, Math.ceil(sy - 1e-9));
    }
    if (mode === 'cover') sx = sy = Math.max(sx, sy);
    return [sx, sy];
};

module.exports = pmFitScale;
