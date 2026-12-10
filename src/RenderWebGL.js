const EventEmitter = require('events');

const hull = require('hull.js');
const twgl = require('twgl.js');

const SVGRenderer = require('scratch-svg-renderer');
const Skin = require('./Skin');
const BitmapSkin = require('./BitmapSkin');
const Drawable = require('./Drawable');
const Rectangle = require('./Rectangle');
const PenSkin = require('./PenSkin');
const RenderConstants = require('./RenderConstants');
const Silhouette = require('./Silhouette');
const ShaderManager = require('./ShaderManager');
const SVGSkin = require('./SVGSkin');
const TextBubbleSkin = require('./TextBubbleSkin');
const TextCostumeSkin = require('./TextCostumeSkin');
const TilemapSkin = require('./pm-tilemap');
const EffectTransform = require('./EffectTransform');
const CanvasMeasurementProvider = require('./util/canvas-measurement-provider');
const log = require('./util/log');
const DrawModes = require('./DrawModes');
const TouchingGrid = require('./TouchingGrid');
const {makeKtx2Texture} = require('./pm-ktx2');
const pmFitScale = require('./pm-backdrop-fit');
const Hitbox = require('./pm-hitbox');
const HitboxTrace = require('./pm-hitbox-trace');

// Desktop fork (section 190): a touching grid is used for lists of at least this many candidates, once this many
// questions were asked about the list in a frame; fewer are quicker to compare one by one.
const GRID_MIN_CANDIDATES = 64;
const GRID_MIN_QUERIES = 32;
// For touching grids: 0 = a skin left out of touching, 1 = usable, 2 = prepared at every question, so not usable.
const touchingGridSkinKind = skin => {
    if (!skin || skin instanceof TextBubbleSkin) return 0;
    return skin.constructor === SVGSkin || skin.constructor === BitmapSkin ? 1 : 2;
};

// Desktop fork (section 163): shorter runs are drawn one by one, since an instanced call has its own setup
const BATCH_MIN = 4;

const __isTouchingDrawablesPoint = twgl.v3.create();

// Desktop fork (section 420): rays. [t, nx, ny, column, row, tile] of the shape or tile being tested.
const __rayHit = [0, 0, 0, 0, 0, 0];
/**
 * Whether a ray (direction of length 1) reaches a rectangle within a length, its edge included.
 * @param {number} x - start x
 * @param {number} y - start y
 * @param {number} dx - direction x
 * @param {number} dy - direction y
 * @param {number} length - how far it reaches
 * @param {Rectangle} rect - the rectangle
 * @returns {boolean} it does
 */
const rayMeetsRect = (x, y, dx, dy, length, rect) => {
    let near = 0;
    let far = length;
    if (dx === 0) {
        if (x < rect.left || x > rect.right) return false;
    } else {
        const a = (rect.left - x) / dx;
        const b = (rect.right - x) / dx;
        near = Math.max(near, Math.min(a, b));
        far = Math.min(far, Math.max(a, b));
    }
    if (dy === 0) {
        if (y < rect.bottom || y > rect.top) return false;
    } else {
        const a = (rect.bottom - y) / dy;
        const b = (rect.top - y) / dy;
        near = Math.max(near, Math.min(a, b));
        far = Math.min(far, Math.max(a, b));
    }
    return near <= far;
};

// Desktop fork (section 373): costumes (SVG and bitmap skins) touch by their hitboxes (pm-hitbox.js); pen layers,
// videos, text and other skins keep touching by their pixels.
const usesHitbox = drawable => {
    const skin = drawable.skin;
    return !!skin && (skin.constructor === SVGSkin || skin.constructor === BitmapSkin);
};
// The effects that change a costume's outline (its hull is then not the costume's own)
const SHAPE_EFFECTS = ShaderManager.EFFECTS.reduce((mask, name) => {
    const info = ShaderManager.EFFECT_INFO[name];
    return info.shapeChanges ? mask | info.mask : mask;
}, 0);
// A point test for the pixel loops: a costume by its hitbox, any other drawable by its pixels
const touchTest = drawable => {
    if (!usesHitbox(drawable)) return point => drawable.isTouching(point);
    const polygons = drawable.pmHitPolygons();
    return point => Hitbox.pointInPolygons(polygons, point[0], point[1]);
};

const __candidatesBounds = new Rectangle();
// Section 427: pmIsWellInside's matrix through the camera
const __screenMatrix = new Float64Array(16);
const __noTransform = [0, 0];

/**
 * @callback RenderWebGL#idFilterFunc
 * @param {int} drawableID The ID to filter.
 * @return {bool} True if the ID passes the filter, otherwise false.
 */

/**
 * Maximum touch size for a picking check.
 * @todo Figure out a reasonable max size. Maybe this should be configurable?
 * @type {Array<int>}
 * @memberof RenderWebGL
 */
const MAX_TOUCH_SIZE = [3, 3];

/**
 * Maximum number of pixels in either dimension of "extracted drawable" data
 * @type {int}
 */
const MAX_EXTRACTED_DRAWABLE_DIMENSION = 2048;

/**
 * Sprite Fencing - The number of pixels a sprite is required to leave remaining
 * onscreen around the edge of the staging area.
 * @type {number}
 */

// Loading text wrapper takes a while because of some of its dependencies, so only do so when needed.
let _TextWrapper;
const lazilyLoadTextWrapper = () => {
    if (!_TextWrapper) {
        // eslint-disable-next-line global-require
        _TextWrapper = require('./util/text-wrapper');
    }
    return _TextWrapper;
};

let _stylesheet;
const loadStyles = () => {
    if (!_stylesheet) {
        _stylesheet = document.createElement('style');
        // eslint-disable-next-line global-require
        _stylesheet.textContent = require('!raw-loader!./renderer.css');
        _stylesheet.className = 'scratch-render-styles';
        document.head.appendChild(_stylesheet);
    }
};

// Desktop fork (section 345): a texture with mipmaps (a bitmap backdrop shown much smaller) shrinks through them
const pmFilterParams = (gl, texture, nearest) => {
    if (nearest) return {minMag: gl.NEAREST};
    if (texture.pmMip) return {min: gl.LINEAR_MIPMAP_LINEAR, mag: gl.LINEAR};
    return {minMag: gl.LINEAR};
};

class RenderWebGL extends EventEmitter {
    /**
     * Check if this environment appears to support this renderer before attempting to create an instance.
     * Catching an exception from the constructor is also a valid way to test for (lack of) support.
     * @param {canvas} [optCanvas] - An optional canvas to use for the test. Otherwise a temporary canvas will be used.
     * @returns {boolean} - True if this environment appears to support this renderer, false otherwise.
     */
    static isSupported (optCanvas) {
        try {
            optCanvas = optCanvas || document.createElement('canvas');
            const options = {
                alpha: true,
                stencil: true,
                antialias: false,
                xrCompatible: true
            };
            return !!(
                optCanvas.getContext('webgl2', options) ||
                optCanvas.getContext('experimental-webgl', options) ||
                optCanvas.getContext('webgl', options)
            );
        } catch (e) {
            return false;
        }
    }

    /**
     * Ask TWGL to create a rendering context with the attributes used by this renderer.
     * @param {canvas} canvas - attach the context to this canvas.
     * @returns {WebGLRenderingContext} - a TWGL rendering context (backed by either WebGL 1.0 or 2.0).
     * @private
     */
    static _getContext (canvas) {
        const contextAttribs = {
            alpha: true,
            stencil: true,
            antialias: false,
            xrCompatible: true,
            powerPreference: RenderWebGL.powerPreference
        };
        // getWebGLContext = try WebGL 1.0 only
        // getContext = try WebGL 2.0 and if that doesn't work, try WebGL 1.0
        // getWebGLContext || getContext = try WebGL 1.0 and if that doesn't work, try WebGL 2.0
        return (
            twgl.getContext(canvas, contextAttribs) ||
            twgl.getWebGLContext(canvas, contextAttribs)
        );
    }

    /**
     * Create a renderer for drawing Scratch sprites to a canvas using WebGL.
     * Coordinates will default to Scratch 2.0 values if unspecified.
     * The stage's "native" size will be calculated from the these coordinates.
     * For example, the defaults result in a native size of 480x360.
     * Queries such as "touching color?" will always execute at the native size.
     * @see RenderWebGL#setStageSize
     * @see RenderWebGL#resize
     * @param {canvas} canvas The canvas to draw onto.
     * @param {int} [xLeft=-240] The x-coordinate of the left edge.
     * @param {int} [xRight=240] The x-coordinate of the right edge.
     * @param {int} [yBottom=-180] The y-coordinate of the bottom edge.
     * @param {int} [yTop=180] The y-coordinate of the top edge.
     * @constructor
     * @listens RenderWebGL#event:NativeSizeChanged
     */
    constructor (canvas, xLeft, xRight, yBottom, yTop) {
        super();

        /** @type {WebGLRenderingContext} */
        const gl = (this._gl = RenderWebGL._getContext(canvas));
        if (!gl) {
            throw new Error(
                'Could not get WebGL context: this browser or environment may not support WebGL.'
            );
        }

        /** @type {Drawable[]} */
        this._allDrawables = [];

        /** @type {Skin[]} */
        this._allSkins = [];

        /** @type {Array<int>} */
        this._drawList = [];

        // A list of layer group names in the order they should appear
        // from furthest back to furthest in front.
        /** @type {Array<String>} */
        this._groupOrdering = [];

        /**
         * @typedef LayerGroup
         * @property {int} groupIndex The relative position of this layer group in the group ordering
         * @property {int} drawListOffset The absolute position of this layer group in the draw list
         * This number gets updated as drawables get added to or deleted from the draw list.
         */

        // Map of group name to layer group
        /** @type {Object.<string, LayerGroup>} */
        this._layerGroups = {};

        /** @type {int} */
        this._nextDrawableId = RenderConstants.ID_NONE + 1;

        /** @type {int} */
        this._nextSkinId = RenderConstants.ID_NONE + 1;

        // Desktop fork (section 120): hooks for extensions instead of replacing renderer functions. Plain arrays,
        // nothing is called when they are empty.
        /** @type {Array<Function>} called by draw() before a frame is drawn */
        this.pmBeforeDrawHooks = [];
        /** @type {Array<Function>} (penSkinID) called by penClear() before the pen layer is cleared */
        this.pmPenClearHooks = [];

        /** @type {module:twgl/m4.Mat4} */
        this._projection = twgl.m4.identity();

        // Desktop fork (section 427): the camera (pmSetCamera). Drawables keep world coordinates; the camera is one
        // matrix in front of the stage's projection, so moving it changes no drawable. All null while the camera is
        // at x 0, y 0, zoom 100 %, direction 90: then everything works as without a camera.
        /** [x, y, zoom %, direction] */
        this._pmCamera = [0, 0, 100, 90];
        /** world -> screen, [a, b, c, d, e, f]: screen x = a x + c y + e, screen y = b x + d y + f */
        this._pmView = null;
        /** screen -> world, the same form */
        this._pmViewInverse = null;
        /** the stage's projection times the view */
        this._pmViewProjection = null;
        /** [left, right, bottom, top]: the world box the stage shows */
        this._pmViewBox = null;
        /** IDs of the drawables fixed to the screen (pmSetDrawableFixed) */
        this._pmFixedDrawables = new Set();

        /** @type {ShaderManager} */
        this._shaderManager = new ShaderManager(gl);

        /** @type {any} */
        this._regionId = null;

        // Desktop fork (section 163): what the stage draw collects for an instanced call
        this._pmBatch = {data: new Float32Array(6 * 1024), drawables: [], scales: [], buffer: null};
        // Desktop fork (section 419): what changes between a tilemap's chunks
        this._pmChunkUniforms = {u_tileIndex: null, u_modelMatrix: null};

        /** @type {function} */
        this._exitRegion = null;

        /** @type {Array.<snapshotCallback>} */
        this._snapshotCallbacks = [];

        /** @type {Array<number>} */
        // Don't set this directly-- use setBackgroundColor so it stays in sync with _backgroundColor3b
        this._backgroundColor4f = [0, 0, 0, 1];

        /** @type {Uint8ClampedArray} */
        // Don't set this directly-- use setBackgroundColor so it stays in sync with _backgroundColor4f
        this._backgroundColor3b = new Uint8ClampedArray(3);

        // tw: track id of pen skin
        this._penSkinId = null;

        // pm: extra rendering settings
        this.customRenderConfig = {
            textCostumeResolution: {
                capped: false,
                fixed: false,
                value: 1
            }
        };

        this.useHighQualityRender = true;

        // Touching cache: each Drawable keeps its bounds as a touching candidate (and skips preparing its skin for
        // CPU pixel tests again) while its _touchingCacheEpoch equals this number. It goes up at every draw() call
        // (so nothing is kept longer than one frame) and when renderer-wide settings change; Drawable changes clear
        // their own entry.
        this._touchingEpoch = 0;
        // Goes up whenever a Drawable's touching data changes, a drawable is created, removed or reordered, or the
        // private skin settings change (see _cachedCandidatesTouching).
        this._touchingChanges = 0;
        // Touching tables, one per list of candidate IDs (see _cachedCandidatesTouching).
        this._touchingTables = new WeakMap();
        // Desktop fork (section 190): touching grids by the first ID of their list, the drawables that changed since
        // the last draw (null until a grid is in use; see _gridCandidatesTouching), and how many of _touchingChanges
        // came from a drawable. pmNoTouchingGrid turns the grids off.
        this._touchingGrids = new Map();
        this._touchingLog = null;
        this._touchingDrawableChanges = 0;
        this.pmNoTouchingGrid = false;
        // Section 422: box gaps for "distance to hitbox", reused; pmNoHitboxBoxes turns section 422 off (the earlier
        // path, for comparing)
        this._pmGaps = new Float64Array(0);
        this.pmNoHitboxBoxes = false;
        // Desktop fork (section 420): rays (pmRaycast): the ray being cast, its grid test, the sprite layer's list
        this._pmRay = null;
        this._pmRayGrid = null;
        this._pmRayGridTest = null;
        this._pmSprites = null;
        this._pmSpritesStructure = -1;

        this.dirty = true;

        /**
         * Element that contains all overlays.
         * @type {HTMLElement}
         */
        this.overlayContainer = document.createElement('div');
        this.overlayContainer.className = 'scratch-render-overlays';

        /**
         * @type {Array<{container: HTMLElement; userElement: HTMLElement; mode: string;}>}
         */
        this._overlays = [];

        loadStyles();

        this._createGeometry();

        this.on(RenderConstants.Events.NativeSizeChanged, this.onNativeSizeChanged);

        this.setBackgroundColor(1, 1, 1);
        this.setStageSize(
            xLeft || -240,
            xRight || 240,
            yBottom || -180,
            yTop || 180
        );
        this.resize(this._nativeSize[0], this._nativeSize[1]);

        gl.disable(gl.DEPTH_TEST);
        /** @todo disable when no partial transparency? */
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);

        /**
         * Whether or not the renderer should be drawing to an XR layer.
         * Used for the Virtual Reality extension.
         */
        this.xrEnabled = false;

        /**
         * Whether or not the renderer should be drawing the image split for VR screens.
         * Used for the Virtual Reality extension.
         */
        this.xrSplitting = false;

        /**
         * An offset where the XR splitting will shift closer to the center.
         * Used for the Virtual Reality extension.
         */
        this.xrSplitOffset = 0;

        /**
         * The layer that should be drawn to.
         * Used for the Virtual Reality extension.
         */
        this.xrLayer = null;

        /**
         * set to true by default as this is still expieremental
         */
        this.renderOffscreen = true;

        /**
         * Whether projects should be able to access the contents of private skins such as webcams.
         * If set to false, routines such as extractColor will ignore private skins.
         * Private skins will still be rendered on the canvas regardless of this setting.
         * This is set to true by default for compatibility with vanilla Scratch.
         * @type {boolean}
         */
        this.allowPrivateSkinAccess = true;

        /**
         * Suggested maximum texture size in texels. This is not a hard limit.
         * Defualt value is same as Scratch's SVGSkin max.
         * @type {number}
         */
        this.maxTextureDimension = 2048;

        /**
         * Custom fonts, used by SVGs. Maps font families to their @font-face statement.
         * Do not modify directly -- use {@link setCustomFonts}.
         * @type {Record<string, string>}
         */
        this.customFonts = {};

        /**
         * <style> element used for custom fonts.
         * @type {HTMLStyleElement|null}
         */
        this._customFontStyles = null;

        /**
         * Export internals for third-party extensions.
         */
        this.exports = {
            twgl,
            SVGRenderer,
            Drawable,
            Skin,
            BitmapSkin,
            TextBubbleSkin,
            PenSkin,
            SVGSkin,
            CanvasMeasurementProvider,
            Rectangle
        };
    }

    setRenderOffscreen (bool) {
        this.renderOffscreen = bool;
        this.dirty = true;
        this.draw();
    }

    // tw: implement high quality pen option
    setUseHighQualityRender (enabled) {
        enabled = true; // PMDESKTOP_STAGE_PATCH: high quality pen is always on (section 21)
        this.dirty = true;
        this.useHighQualityRender = enabled;
        this.emit(RenderConstants.Events.UseHighQualityRenderChanged, enabled);
        this._updateRenderQuality();
    }
    _updateRenderQuality () {
        this._touchingEpoch++;
        if (this._penSkinId !== null) {
            const skin = this._allSkins[this._penSkinId];
            if (skin) {
                if (this.useHighQualityRender) {
                    skin.setRenderQuality(this.canvas.width / this._nativeSize[0]);
                } else {
                    skin.setRenderQuality(1);
                }
            }
        }
        for (const drawable of this._allDrawables) {
            if (drawable) {
                drawable.setHighQuality(this.useHighQualityRender);
            }
        }
        this.emit(RenderConstants.Events.RenderQualityUpdated);
    }

    /**
     * Configure whether the renderer should let projects access private skins.
     * @param {boolean} allowPrivateSkinAccess Whether projects can access private skins or not.
     */
    setPrivateSkinAccess (allowPrivateSkinAccess) {
        this.allowPrivateSkinAccess = allowPrivateSkinAccess;
        this._touchingChanges++;
        this.emit(
            RenderConstants.Events.AllowPrivateSkinAccessChanged,
            allowPrivateSkinAccess
        );
    }

    /**
     * Modify the suggested maximum texture dimension. This should be set before any skins are created.
     * @param {number} newMax The new maximum in texels
     */
    setMaxTextureDimension (newMax) {
        const hardwareLimit = this._gl.getParameter(this._gl.MAX_TEXTURE_SIZE);
        this.maxTextureDimension = Math.min(newMax, hardwareLimit);
        this._touchingEpoch++;
    }

    /**
     * @returns {WebGLRenderingContext} the WebGL rendering context associated with this renderer.
     */
    get gl () {
        return this._gl;
    }

    /**
     * @returns {HTMLCanvasElement} the canvas of the WebGL rendering context associated with this renderer.
     */
    get canvas () {
        return this._gl && this._gl.canvas;
    }

    /**
     * Set the physical size of the stage in device-independent pixels.
     * This will be multiplied by the device's pixel ratio on high-DPI displays.
     * @param {int} pixelsWide The desired width in device-independent pixels.
     * @param {int} pixelsTall The desired height in device-independent pixels.
     * @param {int} [devicePixelsWide] Exact width in screen pixels, when the caller knows it (section 412).
     * @param {int} [devicePixelsTall] Exact height in screen pixels, when the caller knows it.
     */
    resize (pixelsWide, pixelsTall, devicePixelsWide, devicePixelsTall) {
        const {canvas} = this._gl;
        const pixelRatio = window.devicePixelRatio || 1;
        // section 412: whole pixels (a fraction was cut off by the canvas and never equalled its size)
        const newWidth = devicePixelsWide || Math.round(pixelsWide * pixelRatio);
        const newHeight = devicePixelsTall || Math.round(pixelsTall * pixelRatio);

        // Certain operations, such as moving the color picker, call `resize` once per frame, even though the canvas
        // size doesn't change. To avoid unnecessary canvas updates, check that we *really* need to resize the canvas.
        if (canvas.width !== newWidth || canvas.height !== newHeight) {
            canvas.width = newWidth;
            canvas.height = newHeight;

            this._updateRenderQuality();
            this._updateOverlays();

            // Resizing the canvas causes it to be cleared, so redraw it.
            this.dirty = true;
            this.draw();
        }
    }

    /**
     * Set the background color for the stage. The stage will be cleared with this
     * color each frame.
     * @param {number} red The red component for the background.
     * @param {number} green The green component for the background.
     * @param {number} blue The blue component for the background.
     * @param {number} alpha The alpha component for the background.
     */
    setBackgroundColor (red, green, blue, alpha = 1) {
        this.dirty = true;

        // WebGL will want the color to be pre-multiplied.

        this._backgroundColor4f[0] = red * alpha;
        this._backgroundColor4f[1] = green * alpha;
        this._backgroundColor4f[2] = blue * alpha;
        this._backgroundColor4f[3] = alpha;

        this._backgroundColor3b[0] = red * alpha * 255;
        this._backgroundColor3b[1] = green * alpha * 255;
        this._backgroundColor3b[2] = blue * alpha * 255;

    }

    /**
     * Tell the renderer to draw various debug information to the provided canvas
     * during certain operations.
     * @param {canvas} canvas The canvas to use for debug output.
     */
    setDebugCanvas (canvas) {
        this._debugCanvas = canvas;
    }

    /**
     * Set logical size of the stage in Scratch units.
     * @param {int} xLeft The left edge's x-coordinate. Scratch 2 uses -240.
     * @param {int} xRight The right edge's x-coordinate. Scratch 2 uses 240.
     * @param {int} yBottom The bottom edge's y-coordinate. Scratch 2 uses -180.
     * @param {int} yTop The top edge's y-coordinate. Scratch 2 uses 180.
     */
    setStageSize (xLeft, xRight, yBottom, yTop) {
        this._xLeft = xLeft;
        this._xRight = xRight;
        this._yBottom = yBottom;
        this._yTop = yTop;

        // swap yBottom & yTop to fit Scratch convention of +y=up
        this._projection = twgl.m4.ortho(xLeft, xRight, yBottom, yTop, -1, 1);
        this._pmUpdateView(); // section 427

        this._setNativeSize(Math.abs(xRight - xLeft), Math.abs(yBottom - yTop));
    }

    /**
     * @return {Array<int>} the "native" size of the stage, which is used for pen, query renders, etc.
     */
    getNativeSize () {
        return [this._nativeSize[0], this._nativeSize[1]];
    }

    /**
     * Set the "native" size of the stage, which is used for pen, query renders, etc.
     * @param {int} width - the new width to set.
     * @param {int} height - the new height to set.
     * @private
     * @fires RenderWebGL#event:NativeSizeChanged
     */
    _setNativeSize (width, height) {
        this._nativeSize = [width, height];
        this._updateOverlays();
        this.emit(RenderConstants.Events.NativeSizeChanged, {
            newSize: this._nativeSize
        });
    }

    /**
     * @param {HTMLElement} element HTML element
     * @param {string} mode Resize mode
     * @returns {*} Internal overlay object
     */
    addOverlay (element, mode = 'scale') {
        const container = document.createElement('div');
        container.appendChild(element);
        this.overlayContainer.appendChild(container);
        const overlay = {
            container,
            userElement: element,
            mode
        };
        this._overlays.push(overlay);
        this._updateOverlays();
        return overlay;
    }

    /**
     * @param {HTMLElement} element HTML element
     */
    removeOverlay (element) {
        const overlayIndex = this._overlays.findIndex(
            i => i.userElement === element
        );
        if (overlayIndex !== -1) {
            this._overlays[overlayIndex].container.remove();
            this._overlays.splice(overlayIndex, 1);
        }
    }

    _updateOverlays () {
        const [nativeWidth, nativeHeight] = this._nativeSize;
        const dpiIndependentWidth = this.canvas.width / window.devicePixelRatio;
        const dpiIndependentHeight = this.canvas.height / window.devicePixelRatio;

        this.overlayContainer.style.width = `${dpiIndependentWidth}px`;
        this.overlayContainer.style.height = `${dpiIndependentHeight}px`;

        for (const overlay of this._overlays) {
            const container = overlay.container;
            if (overlay.mode === 'scale' || overlay.mode === 'scale-centered') {
                const xScale = dpiIndependentWidth / nativeWidth;
                const yScale = dpiIndependentHeight / nativeHeight;
                container.style.width = `${nativeWidth}px`;
                container.style.height = `${nativeHeight}px`;

                const scale = `scale(${xScale}, ${yScale})`;
                container.style.transformOrigin = 'top left';
                if (overlay.mode === 'scale') {
                    container.style.transform = scale;
                } else {
                    const shiftToCenter = `translate(${nativeWidth / 2}px, ${nativeHeight / 2}px)`;
                    container.style.transform = `${scale} ${shiftToCenter}`;
                }
            } else {
                container.style.transform = '';
                container.style.width = '100%';
                container.style.height = '100%';
            }
        }
    }

    /**
     * Create a new bitmap skin from a snapshot of the provided bitmap data.
     * @param {ImageData|HTMLImageElement|HTMLCanvasElement|HTMLVideoElement} bitmapData - new contents for this skin.
     * @param {!int} [costumeResolution=1] - The resolution to use for this bitmap.
     * @param {?Array<number>} [rotationCenter] Optional: rotation center of the skin. If not supplied, the center of
     * the skin will be used.
     * @returns {!int} the ID for the new skin.
     */
    createBitmapSkin (bitmapData, costumeResolution, rotationCenter) {
        const skinId = this._nextSkinId++;
        const newSkin = new BitmapSkin(skinId, this);
        newSkin.setBitmap(bitmapData, costumeResolution, rotationCenter);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Create a new SVG skin.
     * @param {!string} svgData - new SVG to use.
     * @param {?Array<number>} rotationCenter Optional: rotation center of the skin. If not supplied, the center of the
     * skin will be used
     * @returns {!int} the ID for the new skin.
     */
    createSVGSkin (svgData, rotationCenter) {
        const skinId = this._nextSkinId++;
        const newSkin = new SVGSkin(skinId, this);
        newSkin.setSVG(svgData, rotationCenter);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Desktop fork (section 164): create a bitmap skin that is decoded when first needed.
     * @param {int} width - the image's width
     * @param {int} height - the image's height
     * @param {!int} costumeResolution - The resolution to use for this bitmap.
     * @param {!Array<number>} rotationCenter - rotation center of the skin
     * @param {Function} decode - returns the image, at once
     * @param {*} source - what it is decoded from, see pmDeferredSource
     * @returns {!int} the ID for the new skin.
     */
    createDeferredBitmapSkin (width, height, costumeResolution, rotationCenter, decode, source) {
        const skinId = this._nextSkinId++;
        const newSkin = new BitmapSkin(skinId, this);
        newSkin.deferBitmap(width, height, costumeResolution, rotationCenter, decode, source);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Desktop fork (section 164): create an SVG skin that is parsed when first needed.
     * @param {Function} getSvg - returns the SVG
     * @param {!Array<number>} rotationCenter - rotation center of the skin
     * @param {*} source - what the SVG comes from, see pmDeferredSource
     * @returns {!int} the ID for the new skin.
     */
    createDeferredSVGSkin (getSvg, rotationCenter, source) {
        const skinId = this._nextSkinId++;
        const newSkin = new SVGSkin(skinId, this, true);
        newSkin.deferSVG(getSvg, rotationCenter, source);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Desktop fork (section 164).
     * @param {!int} skinId - a skin
     * @returns {*} what it will be made from; null when it is made already
     */
    pmDeferredSource (skinId) {
        const skin = this._allSkins[skinId];
        return (skin && skin._pmSource) || null;
    }

    /**
     * Desktop fork (section 164): make a skin now if that was put off.
     * @param {!int} skinId - a skin
     */
    pmPrepareSkin (skinId) {
        const skin = this._allSkins[skinId];
        if (skin && skin.pmReady) skin.pmReady();
    }

    /**
     * Desktop fork (section 164): the image of a bitmap skin that was put off, decoded in the background.
     * @param {!int} skinId - a skin
     * @param {ImageBitmap} image - its image
     */
    /**
     * Desktop fork (section 345): mark a skin as a backdrop (a bitmap backdrop then picks its own scaling filter)
     * and give its size and rotation center, in stage units.
     * @param {int} skinId - a skin
     * @returns {?Array<number>} [width, height, rotationCenterX, rotationCenterY], or null without that skin
     */
    pmUseAsBackdrop (skinId) {
        const skin = this._allSkins[skinId];
        if (!skin) return null;
        skin.pmBackdrop = true;
        const size = skin.size;
        const center = skin.rotationCenter;
        return [size[0], size[1], center[0], center[1]];
    }

    /**
     * Desktop fork (section 356): how much a backdrop is scaled to fit the stage (pm-backdrop-fit.js, shared with the
     * packager).
     * @param {?string} mode - 'stretch', 'cover' or none
     * @param {boolean} whole - scale by whole numbers
     * @param {number} width - the backdrop's width in stage units
     * @param {number} height - its height
     * @param {number} stageWidth - the stage's width
     * @param {number} stageHeight - its height
     * @returns {Array<number>} [scaleX, scaleY]
     */
    pmFitScale (mode, whole, width, height, stageWidth, stageHeight) {
        return pmFitScale(mode, whole, width, height, stageWidth, stageHeight);
    }

    /**
     * Desktop fork (section 355): create a bitmap skin from a KTX2 file made by the packager (pm-ktx2.js).
     * @param {Uint8Array} bytes - the KTX2 file
     * @param {!int} costumeResolution - The resolution to use for this bitmap.
     * @param {?Array<number>} rotationCenter - rotation center of the skin, or the middle
     * @param {?Array<string>} allowed - graphics card formats it may use, see pm-ktx2.js
     * @returns {Promise<int>} the ID for the new skin
     */
    pmCreateKtx2Skin (bytes, costumeResolution, rotationCenter, allowed) {
        return makeKtx2Texture(this.gl, bytes, allowed).then(made => {
            const skinId = this._nextSkinId++;
            const newSkin = new BitmapSkin(skinId, this);
            newSkin.pmSetKtx2(made, costumeResolution, rotationCenter);
            this._allSkins[skinId] = newSkin;
            return skinId;
        });
    }

    pmSetDeferredBitmap (skinId, image) {
        const skin = this._allSkins[skinId];
        if (skin instanceof BitmapSkin) skin.setDeferredBitmap(image);
    }

    /**
     * Desktop fork (section 165): the skins that could be freed. Skins that drawables show count as used just now.
     * @param {number} now - the time, as later given in pmLastUsed
     * @returns {Array.<{skinId: int, bytes: number, lastUsed: number}>} those skins
     */
    pmFreeableSkins (now) {
        this.pmClock = now;
        for (const drawable of this._allDrawables) {
            if (drawable && drawable.skin) drawable.skin.pmLastUsed = now;
            if (drawable && drawable.pmHeldSkin) drawable.pmHeldSkin.pmLastUsed = now;
            // section 419: a tilemap shows its tileset's costume skin
            const tileset = drawable && drawable.skin && drawable.skin.pmTilemap ? drawable.skin.pmTilesetSkin() : null;
            if (tileset) tileset.pmLastUsed = now;
        }
        const skins = [];
        for (const skin of this._allSkins) {
            const bytes = skin ? skin.pmMemoryBytes() : 0;
            if (bytes) skins.push({skinId: skin.id, bytes, lastUsed: skin.pmLastUsed || 0});
        }
        return skins;
    }

    /**
     * Desktop fork (section 165).
     * @returns {number} about how many bytes the skins that could be freed use
     */
    pmSkinBytes () {
        let bytes = 0;
        for (const skin of this._allSkins) {
            if (skin) bytes += skin.pmMemoryBytes();
        }
        return bytes;
    }

    /**
     * Desktop fork (section 165): free a skin; its id stays valid and it is made again when it is next read.
     * @param {!int} skinId - a skin from pmFreeableSkins
     */
    pmFreeSkin (skinId) {
        const skin = this._allSkins[skinId];
        if (skin && skin.pmMemoryBytes()) skin.pmFree();
    }

    /**
     * Create a new PenSkin - a skin which implements a Scratch pen layer.
     * @returns {!int} the ID for the new skin.
     */
    createPenSkin () {
        const skinId = this._nextSkinId++;
        const newSkin = new PenSkin(skinId, this);
        this._allSkins[skinId] = newSkin;
        // tw: track id of pen skin
        this._penSkinId = skinId;
        // tw: high quality pen may have been enabled before the pen skin was created
        this._updateRenderQuality();
        return skinId;
    }

    /**
     * Create a new SVG skin using the text skin creator. The rotation center
     * is always placed at the top left.
     * @param {!string} type - either "say" or "think".
     * @param {!string} text - the text for the bubble.
     * @param {!boolean} pointsLeft - which side the bubble is pointing.
     * @param {!object} props - text props.
     * @returns {!int} the ID for the new skin.
     */
    createTextSkin (type, text, pointsLeft, props) {
        const skinId = this._nextSkinId++;
        const newSkin = new TextBubbleSkin(skinId, this);
        newSkin.setTextBubble(type, text, pointsLeft, props);
        this._allSkins[skinId] = newSkin;
        return skinId;
    }

    /**
     * Update an existing SVG skin, or create an SVG skin if the previous skin was not SVG.
     * @param {!int} skinId the ID for the skin to change.
     * @param {!string} svgData - new SVG to use.
     * @param {?Array<number>} rotationCenter Optional: rotation center of the skin. If not supplied, the center of the
     * skin will be used
     */
    updateSVGSkin (skinId, svgData, rotationCenter) {
        if (this._allSkins[skinId] instanceof SVGSkin) {
            this._allSkins[skinId].pmAutoFit = null; // section 383: fitted to the old picture
            this._allSkins[skinId].setSVG(svgData, rotationCenter);
            return;
        }

        const newSkin = new SVGSkin(skinId, this);
        newSkin.setSVG(svgData, rotationCenter);
        this._reskin(skinId, newSkin);
    }

    /**
     * Update an existing bitmap skin, or create a bitmap skin if the previous skin was not bitmap.
     * @param {!int} skinId the ID for the skin to change.
     * @param {!ImageData|HTMLImageElement|HTMLCanvasElement|HTMLVideoElement} imgData - new contents for this skin.
     * @param {!number} bitmapResolution - the resolution scale for a bitmap costume.
     * @param {?Array<number>} rotationCenter Optional: rotation center of the skin. If not supplied, the center of the
     * skin will be used
     */
    updateBitmapSkin (skinId, imgData, bitmapResolution, rotationCenter) {
        if (this._allSkins[skinId] instanceof BitmapSkin) {
            this._allSkins[skinId].pmAutoFit = null; // section 383: fitted to the old picture
            this._allSkins[skinId].setBitmap(
                imgData,
                bitmapResolution,
                rotationCenter
            );
            return;
        }

        const newSkin = new BitmapSkin(skinId, this);
        newSkin.setBitmap(imgData, bitmapResolution, rotationCenter);
        this._reskin(skinId, newSkin);
    }

    _reskin (skinId, newSkin) {
        const oldSkin = this._allSkins[skinId];
        this._allSkins[skinId] = newSkin;
        // Desktop fork (sections 373, 383): the costume's hitbox settings stay (a costume turned from vector into
        // bitmap or back keeps them); its saved fit was for the old picture
        newSkin.pmHitPolys = oldSkin.pmHitPolys;
        newSkin.pmAutoLevel = oldSkin.pmAutoLevel;

        // Tell drawables to update
        for (const drawable of this._allDrawables) {
            if (drawable && drawable.skin === oldSkin) {
                drawable.skin = newSkin;
            }
        }
        oldSkin.dispose();
    }

    /**
     * Update a skin using the text skin creator.
     * @param {!int} skinId the ID for the skin to change.
     * @param {!string} type - either "say" or "think".
     * @param {!string} text - the text for the bubble.
     * @param {!boolean} pointsLeft - which side the bubble is pointing.
     * @param {!object} props - the text props.
     */
    updateTextSkin (skinId, type, text, pointsLeft, props) {
        if (this._allSkins[skinId] instanceof TextBubbleSkin) {
            this._allSkins[skinId].setTextBubble(type, text, pointsLeft, props);
            return;
        }

        const newSkin = new TextBubbleSkin(skinId, this);
        newSkin.setTextBubble(type, text, pointsLeft, props);
        this._reskin(skinId, newSkin);
    }

    /**
     * Update a skin using the text costume svg creator.
     * @param {!object} textState the state to apply.
     * @param {!boolean} pointsLeft - which side the bubble is pointing.
     * @returns {number} the the skin id
     */
    updateTextCostumeSkin (textState) {
        // update existing skin
        if (
            textState.skinId &&
            this._allSkins[textState.skinId] instanceof TextCostumeSkin
        ) {
            this._allSkins[textState.skinId].setTextAndStyle(textState);

            return textState.skinId;
        } // create and update a new skin

        const skinId = this._nextSkinId++;
        const newSkin = new TextCostumeSkin(skinId, this);
        this._allSkins[skinId] = newSkin;
        newSkin.setTextAndStyle(textState); // this._reskin(skinId, newSkin); // this is erroring- might be necessary?

        return skinId;
    }

    /**
     * Destroy an existing skin. Do not use the skin or its ID after calling this.
     * @param {!int} skinId - The ID of the skin to destroy.
     */
    destroySkin (skinId) {
        const oldSkin = this._allSkins[skinId];
        oldSkin.dispose();
        delete this._allSkins[skinId];
    }

    /**
     * Desktop fork (section 120): create an extension's own skin and register it.
     * @param {Function} SkinClass - a Skin class; it is called as new SkinClass(id, ...args).
     * @param {...*} args - the constructor's other arguments.
     * @returns {Skin} the new skin; its ID is skin.id.
     */
    createCustomSkin (SkinClass, ...args) {
        const skinId = this._nextSkinId++;
        const skin = new SkinClass(skinId, ...args);
        this._allSkins[skinId] = skin;
        return skin;
    }

    /**
     * Desktop fork (section 419): make a skin that draws a tile layer of the Tilemaps extension (pm-tilemap.js).
     * @param {object} layer - the layer
     * @returns {int} the skin's ID
     */
    pmCreateTilemapSkin (layer) {
        return this.createCustomSkin(TilemapSkin, this, layer).id;
    }

    /**
     * Desktop fork (section 419): where a tilemap's tiles come from.
     * @param {int} skinId - the tilemap's skin
     * @param {?int} tilesetSkinId - the costume skin of the tileset (null: none)
     * @param {number} width - a tile's width, in costume units
     * @param {number} height - a tile's height
     * @param {number} spacing - the gap between tiles
     * @param {number} margin - the border around them
     */
    pmSetTilemapTileset (skinId, tilesetSkinId, width, height, spacing, margin) {
        const skin = this._allSkins[skinId];
        if (!skin || !skin.pmTilemap) return;
        skin.setTileset(tilesetSkinId, width, height, spacing, margin);
        this.dirty = true;
    }

    /**
     * Desktop fork (section 419).
     * @param {int} skinId - a tilemap's skin
     * @param {boolean} smooth - draw its tiles smoothed instead of pixelated
     */
    pmSetTilemapSmooth (skinId, smooth) {
        const skin = this._allSkins[skinId];
        if (!skin || !skin.pmTilemap) return;
        skin.setSmooth(smooth);
        this.dirty = true;
    }

    /**
     * Desktop fork (section 419): a tilemap's tiles changed; touching answers about it are made again.
     * @param {int} drawableID - the tilemap's drawable
     */
    pmTilemapChanged (drawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable || !drawable.skin || !drawable.skin.pmTilemap) return;
        drawable.skin.pmLayerChanged();
        drawable._clearTouchingCache();
        this.dirty = true;
    }

    /**
     * Desktop fork (section 424): animated tiles changed frame; touching answers about the map are made again.
     * @param {int} drawableID - the tilemap's drawable
     * @param {Array<int>} changes - tile number, frame (0..65535: that many tile numbers on), tile number, frame, ...
     */
    pmSetTileFrames (drawableID, changes) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable || !drawable.skin || !drawable.skin.pmTilemap) return;
        for (let i = 0; i + 1 < changes.length; i += 2) drawable.skin.setTileFrame(changes[i], changes[i + 1]);
        drawable._clearTouchingCache();
        this.dirty = true;
    }

    /**
     * Desktop fork (section 419): move a drawable to the front of another layer group.
     * @param {int} drawableID - the drawable
     * @param {string} fromGroup - the group it is in
     * @param {string} toGroup - the group it goes to
     */
    pmMoveDrawableToGroup (drawableID, fromGroup, toGroup) {
        const from = this._layerGroups[fromGroup];
        if (!from || !Object.prototype.hasOwnProperty.call(this._layerGroups, toGroup)) return;
        if (fromGroup === toGroup) {
            this.setDrawableOrder(drawableID, Infinity, toGroup);
            return;
        }
        const endIndex = this._endIndexForKnownLayerGroup(from);
        const index = this._pmFindInDrawList(drawableID, from.drawListOffset, endIndex);
        if (index >= endIndex) return;
        this._touchingChanges++;
        this.dirty = true;
        this._drawList.splice(index, 1);
        this._updateOffsets('delete', from.groupIndex);
        this._addToDrawList(drawableID, toGroup);
    }

    /**
     * Desktop fork (section 419): the tile numbers of a tilemap whose pixels a drawable touches.
     * @param {int} drawableID - the drawable (a sprite: by its hitbox)
     * @param {int} mapDrawableID - the tilemap's drawable
     * @returns {Array<int>} the tile numbers, each once
     */
    pmTilesTouched (drawableID, mapDrawableID) {
        const drawable = this._allDrawables[drawableID];
        const map = this._allDrawables[mapDrawableID];
        if (!drawable || !map || !map.skin || !map.skin.pmTilemap || !drawable._visible || !map._visible) return [];
        if (usesHitbox(drawable) && drawable.pmHitboxOff) return [];
        const candidates = this._candidatesTouching(drawableID, [mapDrawableID]);
        if (candidates.length === 0) return [];
        const bounds = this._candidatesBounds(candidates);
        drawable.updateCPURenderAttributes();
        map.updateCPURenderAttributes();
        const touching = touchTest(drawable);
        const skin = map.skin;
        const found = new Set();
        const point = __isTouchingDrawablesPoint;
        // section 425: every tile counts here, solid or not
        skin.pmSolidOnly = false;
        try {
            for (let x = bounds.left; x <= bounds.right; x++) {
                point[0] = x;
                for (let y = bounds.bottom; y <= bounds.top; y++) {
                    point[1] = y;
                    if (!touching(point) || !map.isTouching(point)) continue;
                    const id = skin.pmTileAt(Drawable.pmLocalPosition(map, point)) & 0xffff;
                    if (id !== 0) found.add(id);
                }
            }
        } finally {
            skin.pmSolidOnly = true;
        }
        return [...found];
    }

    /**
     * Desktop fork (section 425): "move out of tilemap" and "side of tilemap": the shortest moves that take a
     * drawable's hitbox out of a tilemap's solid tiles (pm-tilemap.js pmPush).
     * @param {int} drawableID - the asker (a costume with its hitbox on)
     * @param {int} mapDrawableID - the tilemap's drawable
     * @returns {?object} null when not in a solid tile, else as pmHitboxPush
     */
    pmTilemapPush (drawableID, mapDrawableID) {
        const map = this._allDrawables[mapDrawableID];
        if (!map || !map._visible || !map.skin || !map.skin.pmTilemap) return null;
        const mine = this._pmLiveHitbox(drawableID);
        if (mine === null) return null;
        map.updateCPURenderAttributes();
        return map.skin.pmPush(map, mine);
    }

    /**
     * Desktop fork (section 120): set a Drawable's clip box (stage coordinates; null: none). Used when the stage is
     * drawn and when it is stamped.
     * @param {int} drawableID - the Drawable's ID.
     * @param {?{x_min: number, y_min: number, x_max: number, y_max: number}} clipbox - the clip box.
     */
    updateDrawableClipBox (drawableID, clipbox) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateClipBox(clipbox);
    }

    /**
     * Desktop fork (section 120): set a Drawable's blend mode (a name in DrawModes; null or "default": normal).
     * @param {int} drawableID - the Drawable's ID.
     * @param {?string} blendMode - the blend mode.
     */
    updateDrawableBlendMode (drawableID, blendMode) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        drawable.updateBlendMode(blendMode);
    }

    /**
     * Desktop fork (section 120): the clip box and blend mode for the next pen lines and dots.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     * @param {?object} clipbox - as in updateDrawableClipBox.
     * @param {?string} blendMode - as in updateDrawableBlendMode.
     */
    penDrawModes (penSkinID, clipbox, blendMode) {
        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];
        if (skin) skin.setDrawModes(clipbox, blendMode);
    }

    /**
     * Create a new Drawable and add it to the scene.
     * @param {string} group Layer group to add the drawable to
     * @returns {int} The ID of the new Drawable.
     */
    createDrawable (group) {
        if (
            !group ||
            !Object.prototype.hasOwnProperty.call(this._layerGroups, group)
        ) {
            log.warn('Cannot create a drawable without a known layer group');
            return;
        }
        const drawableID = this._nextDrawableId++;
        const drawable = new Drawable(drawableID, this);
        this._allDrawables[drawableID] = drawable;
        this._touchingChanges++;
        this._addToDrawList(drawableID, group);
        // tw: implement high quality render
        drawable.setHighQuality(this.useHighQualityRender);

        drawable.skin = null;

        return drawableID;
    }

    /**
     * @param {CanvasMeasurementProvider} measurementProvider helper for measuring text
     * @returns {TextWrapper} an instance of TextWrapper
     */
    createTextWrapper (measurementProvider) {
        return new (lazilyLoadTextWrapper())(measurementProvider);
    }

    /**
     * Mark a skin as containing private information.
     * @param {number} skinID The skin's ID
     */
    markSkinAsPrivate (skinID) {
        const skin = this._allSkins[skinID];
        if (!skin) {
            return;
        }
        skin.private = true;
        this._touchingChanges++;
    }

    /**
     * Mark a drawable as being non-interactive by default.
     * @param {number} drawableID The drawable's ID
     */
    markDrawableAsNoninteractive (drawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            return;
        }
        drawable.interactive = false;
    }

    /**
     * Set the layer group ordering for the renderer.
     * @param {Array<string>} groupOrdering The ordered array of layer group
     * names
     */
    setLayerGroupOrdering (groupOrdering) {
        this._touchingChanges++;
        const oldGroups = {};
        for (let i = 0; i < this._groupOrdering.length; i++) {
            const groupID = this._groupOrdering[i];
            const layerGroup = this._layerGroups[groupID];
            const startIndex = layerGroup.drawListOffset;
            const endIndex = this._endIndexForKnownLayerGroup(layerGroup);
            oldGroups[groupID] = this._drawList.slice(startIndex, endIndex);
        }
        this._drawList = [];
        this._groupOrdering = groupOrdering;
        for (let i = 0; i < this._groupOrdering.length; i++) {
            const groupID = this._groupOrdering[i];
            const oldLayerGroup = oldGroups[groupID];
            if (oldLayerGroup) {
                this._drawList = this._drawList.concat(oldLayerGroup);
            }
            this._layerGroups[groupID] = {
                groupIndex: i,
                drawListOffset: this._drawList.length
            };
        }
    }

    _addToDrawList (drawableID, group) {
        const currentLayerGroup = this._layerGroups[group];
        const currentGroupOrderingIndex = currentLayerGroup.groupIndex;

        const drawListOffset = this._endIndexForKnownLayerGroup(currentLayerGroup);
        this._drawList.splice(drawListOffset, 0, drawableID);

        this._updateOffsets('add', currentGroupOrderingIndex);
    }

    _updateOffsets (updateType, currentGroupOrderingIndex) {
        for (
            let i = currentGroupOrderingIndex + 1;
            i < this._groupOrdering.length;
            i++
        ) {
            const laterGroupName = this._groupOrdering[i];
            if (updateType === 'add') {
                this._layerGroups[laterGroupName].drawListOffset++;
            } else if (updateType === 'delete') {
                this._layerGroups[laterGroupName].drawListOffset--;
            }
        }
    }

    get _visibleDrawList () {
        return this._drawList.filter(id => this._allDrawables[id]._visible);
    }

    // Given a layer group, return the index where it ends (non-inclusive),
    // e.g. the returned index does not have a drawable from this layer group in it)
    _endIndexForKnownLayerGroup (layerGroup) {
        const groupIndex = layerGroup.groupIndex;
        if (groupIndex === this._groupOrdering.length - 1) {
            return this._drawList.length;
        }
        return this._layerGroups[this._groupOrdering[groupIndex + 1]]
            .drawListOffset;
    }

    /**
     * Desktop fork (section 171): find a drawable in part of the draw list, looking from both ends at once, as clones
     * are mostly near one end of a long list.
     * @param {int} drawableID The drawable to find.
     * @param {int} startIndex First index to look at.
     * @param {int} endIndex End of the part (non-inclusive).
     * @return {int} Its index, or endIndex if it is not there.
     */
    _pmFindInDrawList (drawableID, startIndex, endIndex) {
        const list = this._drawList;
        let low = startIndex;
        let high = endIndex - 1;
        while (low <= high) {
            if (list[low] === drawableID) return low;
            if (list[high] === drawableID) return high;
            low++;
            high--;
        }
        return endIndex;
    }

    /**
     * Destroy a Drawable, removing it from the scene.
     * @param {int} drawableID The ID of the Drawable to remove.
     * @param {string} group Group name that the drawable belongs to
     */
    destroyDrawable (drawableID, group) {
        this._touchingChanges++;
        if (
            !group ||
            !Object.prototype.hasOwnProperty.call(this._layerGroups, group)
        ) {
            log.warn('Cannot destroy drawable without known layer group.');
            return;
        }
        this.dirty = true;
        const drawable = this._allDrawables[drawableID];
        drawable.dispose();
        delete this._allDrawables[drawableID];
        this._pmFixedDrawables.delete(drawableID); // section 427

        const currentLayerGroup = this._layerGroups[group];
        const endIndex = this._endIndexForKnownLayerGroup(currentLayerGroup);

        const index = this._pmFindInDrawList(drawableID, currentLayerGroup.drawListOffset, endIndex);
        if (index < endIndex) {
            // Desktop fork (section 171): move only the shorter side of the list; shift() copies nothing on long lists
            const list = this._drawList;
            if (index < list.length / 2) {
                for (let i = index; i > 0; i--) list[i] = list[i - 1];
                list.shift();
            } else {
                list.splice(index, 1);
            }
            this._updateOffsets('delete', currentLayerGroup.groupIndex);
        } else {
            log.warn(
                'Could not destroy drawable that could not be found in layer group.'
            );
            return;
        }
    }

    /**
     * Returns the position of the given drawableID in the draw list. This is
     * the absolute position irrespective of layer group.
     * @param {number} drawableID The drawable ID to find.
     * @return {number} The postion of the given drawable ID.
     */
    getDrawableOrder (drawableID) {
        return this._drawList.indexOf(drawableID);
    }

    /**
     * Set a drawable's order in the drawable list (effectively, z/layer).
     * Can be used to move drawables to absolute positions in the list,
     * or relative to their current positions.
     * "go back N layers": setDrawableOrder(id, -N, true, 1); (assuming stage at 0).
     * "go to back": setDrawableOrder(id, 1); (assuming stage at 0).
     * "go to front": setDrawableOrder(id, Infinity);
     * @param {int} drawableID ID of Drawable to reorder.
     * @param {number} order New absolute order or relative order adjusment.
     * @param {string=} group Name of layer group drawable belongs to.
     * Reordering will not take place if drawable cannot be found within the bounds
     * of the layer group.
     * @param {boolean=} optIsRelative If set, `order` refers to a relative change.
     * @param {number=} optMin If set, order constrained to be at least `optMin`.
     * @return {?number} New order if changed, or null.
     */
    setDrawableOrder (drawableID, order, group, optIsRelative, optMin) {
        this._touchingChanges++;
        if (
            !group ||
            !Object.prototype.hasOwnProperty.call(this._layerGroups, group)
        ) {
            log.warn(
                'Cannot set the order of a drawable without a known layer group.'
            );
            return;
        }

        this.dirty = true;
        const currentLayerGroup = this._layerGroups[group];
        const startIndex = currentLayerGroup.drawListOffset;
        const endIndex = this._endIndexForKnownLayerGroup(currentLayerGroup);

        const oldIndex = this._pmFindInDrawList(drawableID, startIndex, endIndex);

        if (oldIndex < endIndex) {
            // Remove drawable from the list.
            if (order === 0) {
                return oldIndex;
            }

            const _ = this._drawList.splice(oldIndex, 1)[0];
            // Determine new index.
            let newIndex = order;
            if (optIsRelative) {
                newIndex += oldIndex;
            }

            const possibleMin = (optMin || 0) + startIndex;
            const min =
                possibleMin >= startIndex && possibleMin < endIndex
                    ? possibleMin
                    : startIndex;
            newIndex = Math.max(newIndex, min);

            newIndex = Math.min(newIndex, endIndex);

            // Insert at new index.
            this._drawList.splice(newIndex, 0, drawableID);
            return newIndex;
        }

        return null;
    }

    skinWasAltered (skin) {
        // This is very hot function.
        for (let i = 0; i < this._drawList.length; i++) {
            const drawableId = this._drawList[i];
            const drawable = this._allDrawables[drawableId];
            if (drawable._skin === skin) {
                drawable._skinWasAltered();
            }
        }
    }

    /**
     * Draw all current drawables and present the frame on the canvas.
     */
    draw () {
        // A new frame: forget all cached touching data.
        this._touchingEpoch++;
        if (this._touchingLog !== null) this._touchingLog.length = 0;
        // practically doesnt matter with XR enabled
        if (!this.dirty) {
            return;
        }
        const beforeDrawHooks = this.pmBeforeDrawHooks;
        for (let i = 0; i < beforeDrawHooks.length; i++) beforeDrawHooks[i]();

        if (this.xrEnabled) {
            // dont crash, just dont draw if we dont have a layer
            // can happen when exiting
            if (!this.xrLayer) return;
        }

        this.dirty = false;

        this._doExitDrawRegion();

        const gl = this._gl;

        const xrLayer = this.xrLayer;
        if (this.xrEnabled) {
            // todo: mayb this single line is better idk
            // twgl.bindFramebufferInfo(gl, xrLayer.framebuffer);
            gl.bindFramebuffer(gl.FRAMEBUFFER, xrLayer.framebuffer);
            gl.viewport(0, 0, xrLayer.framebufferWidth, xrLayer.framebufferHeight);
            // black full transparency apparently
            gl.clearColor(0, 0, 0, 0);
        } else {
            twgl.bindFramebufferInfo(gl, null);
            gl.viewport(0, 0, gl.canvas.width, gl.canvas.height);
            gl.clearColor(...this._backgroundColor4f);
        }
        gl.clear(gl.COLOR_BUFFER_BIT);

        const snapshotRequested = this._snapshotCallbacks.length > 0;
        // eslint-disable-next-line no-negated-condition
        if (!this.xrSplitting) {
            // draw normally (section 351: the stage's own draw, where backdrops ask for a resampled copy)
            this._pmMainDraw = true;
            this._drawThese(
                this._drawList,
                ShaderManager.DRAW_MODE.default,
                this._pmViewProjection || this._projection, // section 427: through the camera
                {
                    framebufferWidth: gl.canvas.width,
                    framebufferHeight: gl.canvas.height,
                    skipPrivateSkins: snapshotRequested,
                    pmCullBox: this._pmViewBox,
                    pmZoom: this._pmCamera[2] / 100,
                    drawModes: this.xrEnabled ? null : {
                        toCanvas: true, width: gl.canvas.width, height: gl.canvas.height, flipY: false
                    }
                }
            );
            this._pmMainDraw = false;
        } else {
            // draw split
            const width = this.xrEnabled ? xrLayer.framebufferWidth : gl.canvas.width;
            const height = this.xrEnabled
                ? xrLayer.framebufferHeight
                : gl.canvas.height;
            const stageWidth = this._xRight - this._xLeft;

            // create projections
            // #1 is used for the left eye
            // #2 is used for the right eye
            const projection1 = twgl.m4.ortho(
                this._xLeft + this.xrSplitOffset,
                this._xRight + stageWidth + this.xrSplitOffset,
                this._yBottom,
                this._yTop,
                -1,
                1
            );
            const projection2 = twgl.m4.ortho(
                this._xLeft - stageWidth - this.xrSplitOffset,
                this._xRight + stageWidth - stageWidth - this.xrSplitOffset,
                this._yBottom,
                this._yTop,
                -1,
                1
            );

            gl.enable(gl.SCISSOR_TEST);
            // draw left eye
            gl.scissor(0, 0, width / 2, height);
            this._drawThese(
                this._drawList,
                ShaderManager.DRAW_MODE.default,
                this._pmViewed(projection1),
                {
                    framebufferWidth: width,
                    framebufferHeight: height,
                    skipPrivateSkins: snapshotRequested,
                    pmCullBox: this._pmViewBox,
                    pmZoom: this._pmCamera[2] / 100
                }
            );
            // draw right eye
            gl.scissor(width / 2, 0, width / 2, height);
            this._drawThese(
                this._drawList,
                ShaderManager.DRAW_MODE.default,
                this._pmViewed(projection2),
                {
                    framebufferWidth: width,
                    framebufferHeight: height,
                    skipPrivateSkins: snapshotRequested,
                    pmCullBox: this._pmViewBox,
                    pmZoom: this._pmCamera[2] / 100
                }
            );
            gl.disable(gl.SCISSOR_TEST);
        }

        if (snapshotRequested) {
            const snapshot = gl.canvas.toDataURL();
            this._snapshotCallbacks.forEach(cb => cb(snapshot));
            this._snapshotCallbacks = [];
            // We need to make sure to always render next frame so that private skins
            // that were skipped this frame will become visible again shortly.
            this.dirty = true;
        }
    }

    /**
     * Get the precise bounds for a Drawable.
     * @param {int} drawableID ID of Drawable to get bounds for.
     * @return {object} Bounds for a tight box around the Drawable.
     */
    getBounds (drawableID) {
        const drawable = this._allDrawables[drawableID];
        // Tell the Drawable about its updated convex hull, if necessary.
        if (drawable.needsConvexHullPoints()) {
            const points = this._getConvexHullPointsForDrawable(drawableID);
            drawable.setConvexHullPoints(points);
        }
        const bounds = drawable.getFastBounds();
        // In debug mode, draw the bounds.
        if (this._debugCanvas) {
            const gl = this._gl;
            this._debugCanvas.width = gl.canvas.width;
            this._debugCanvas.height = gl.canvas.height;
            const context = this._debugCanvas.getContext('2d', {
                willReadFrequently: true
            });
            context.drawImage(gl.canvas, 0, 0);
            context.strokeStyle = '#FF0000';
            const pr = window.devicePixelRatio;
            context.strokeRect(
                pr * (bounds.left + this._nativeSize[0] / 2),
                pr * (-bounds.top + this._nativeSize[1] / 2),
                pr * (bounds.right - bounds.left),
                pr * (-bounds.bottom + bounds.top)
            );
        }
        return bounds;
    }

    /**
     * Desktop fork (section 172): quick check for "if on edge, bounce". The outline always lies inside the box of the
     * costume's whole picture, so when that box is more than 1 pixel (for rounding) inside the given area, the outline
     * is too and need not be worked out. Only with a known outline: working it out has effects of its own (later
     * getFastBounds answers use it). NaN answers false.
     * @param {int} drawableID ID of the Drawable to check.
     * @param {number} halfWidth Half the width of the area, centred on 0, 0.
     * @param {number} halfHeight Half the height of the area.
     * @return {boolean} True when the Drawable surely does not reach the area's edges; false means "ask getBounds".
     */
    pmIsWellInside (drawableID, halfWidth, halfHeight) {
        const drawable = this._allDrawables[drawableID];
        if (this._debugCanvas || drawable.needsConvexHullPoints()) return false;
        if (drawable._transformDirty) drawable._calculateTransform();
        // The same maths as Rectangle.initFromModelMatrix, without making a Rectangle
        let m = drawable._uniforms.u_modelMatrix;
        const v = this._pmView;
        if (v !== null) { // section 427: on the screen
            m = __screenMatrix;
            const w = drawable._uniforms.u_modelMatrix;
            m[0] = (v[0] * w[0]) + (v[2] * w[1]);
            m[1] = (v[1] * w[0]) + (v[3] * w[1]);
            m[4] = (v[0] * w[4]) + (v[2] * w[5]);
            m[5] = (v[1] * w[4]) + (v[3] * w[5]);
            m[12] = (v[0] * w[12]) + (v[2] * w[13]) + v[4];
            m[13] = (v[1] * w[12]) + (v[3] * w[13]) + v[5];
        }
        const x = Math.abs(0.5 * m[0]) + Math.abs(0.5 * m[4]);
        const y = Math.abs(0.5 * m[1]) + Math.abs(0.5 * m[5]);
        return m[12] - x > 1 - halfWidth && m[12] + x < halfWidth - 1 &&
            m[13] - y > 1 - halfHeight && m[13] + y < halfHeight - 1;
    }

    /**
     * Get the precise bounds for a Drawable around the top slice.
     * Used for positioning speech bubbles more closely to the sprite.
     * @param {int} drawableID ID of Drawable to get bubble bounds for.
     * @return {object} Bounds for a tight box around the Drawable top slice.
     */
    getBoundsForBubble (drawableID) {
        const drawable = this._allDrawables[drawableID];
        // Tell the Drawable about its updated convex hull, if necessary.
        if (drawable.needsConvexHullPoints()) {
            const points = this._getConvexHullPointsForDrawable(drawableID);
            drawable.setConvexHullPoints(points);
        }
        const bounds = drawable.getBoundsForBubble();
        // In debug mode, draw the bounds.
        if (this._debugCanvas) {
            const gl = this._gl;
            this._debugCanvas.width = gl.canvas.width;
            this._debugCanvas.height = gl.canvas.height;
            const context = this._debugCanvas.getContext('2d', {
                willReadFrequently: true
            });
            context.drawImage(gl.canvas, 0, 0);
            context.strokeStyle = '#FF0000';
            const pr = window.devicePixelRatio;
            context.strokeRect(
                pr * (bounds.left + this._nativeSize[0] / 2),
                pr * (-bounds.top + this._nativeSize[1] / 2),
                pr * (bounds.right - bounds.left),
                pr * (-bounds.bottom + bounds.top)
            );
        }
        return bounds;
    }

    /**
     * Get the current skin (costume) size of a Drawable.
     * @param {int} drawableID The ID of the Drawable to measure.
     * @return {Array<number>} Skin size, width and height.
     */
    getCurrentSkinSize (drawableID) {
        const drawable = this._allDrawables[drawableID];
        return this.getSkinSize(drawable.skin.id);
    }

    /**
     * Get the size of a skin by ID.
     * @param {int} skinID The ID of the Skin to measure.
     * @return {Array<number>} Skin size, width and height.
     */
    getSkinSize (skinID) {
        const skin = this._allSkins[skinID];
        return skin.size;
    }

    /**
     * Get the rotation center of a skin by ID.
     * @param {int} skinID The ID of the Skin
     * @return {Array<number>} The rotationCenterX and rotationCenterY
     */
    getSkinRotationCenter (skinID) {
        const skin = this._allSkins[skinID];
        return skin.calculateRotationCenter();
    }

    /**
     * Check if a particular Drawable is touching any in a set of Drawables.
     * @param {int} drawableID The ID of the Drawable to check.
     * @param {?Array<int>} candidateIDs The Drawable IDs to check, otherwise all visible drawables in the renderer
     * @returns {boolean} True if the Drawable is touching one of candidateIDs.
     */
    isTouchingDrawables (drawableID, candidateIDs = this._drawList) {
        // Section 422: an asker touching by its hitbox, with a list large enough for a touching grid
        const useGrid = candidateIDs.length >= GRID_MIN_CANDIDATES && !this.pmNoTouchingGrid &&
            !this.pmNoHitboxBoxes && usesHitbox(this._allDrawables[drawableID]);
        if (useGrid) {
            const answer = this._gridHitboxTouching(drawableID, candidateIDs);
            if (answer !== null) return answer;
        }
        let candidates = this._cachedCandidatesTouching(drawableID, candidateIDs, useGrid) || this._candidatesTouching(
            drawableID,
            // even if passed an invisible drawable, we will NEVER touch it!
            candidateIDs.filter(id => this._allDrawables[id]._visible)
        );
        // if we are invisble we don't touch anything.
        if (candidates.length === 0 || !this._allDrawables[drawableID]._visible) {
            return false;
        }

        const drawable = this._allDrawables[drawableID];
        // Desktop fork (section 373): hitboxes against hitboxes; the pixel loop only for the other pairs
        const pixelCandidates = this._pmHitboxCandidates(drawable, candidates);
        if (pixelCandidates === true) return true;
        if (pixelCandidates.length === 0) return false;
        candidates = pixelCandidates;

        // Get the union of all the candidates intersections.
        const bounds = this._candidatesBounds(candidates);

        const point = __isTouchingDrawablesPoint;

        drawable.updateCPURenderAttributes();
        const touching = touchTest(drawable);
        const tests = candidates.map(candidate => touchTest(candidate.drawable));

        // This is an EXTREMELY brute force collision detector, but it is
        // still faster than asking the GPU to give us the pixels.
        for (let x = bounds.left; x <= bounds.right; x++) {
            // Scratch Space - +y is top
            point[0] = x;
            for (let y = bounds.bottom; y <= bounds.top; y++) {
                point[1] = y;
                if (touching(point)) {
                    for (let index = 0; index < tests.length; index++) {
                        if (tests[index](point)) {
                            return true;
                        }
                    }
                }
            }
        }

        return false;
    }

    /**
     * Desktop fork (section 373): the hitbox part of a touching question. A drawable with its hitbox off touches
     * nothing and is touched by nothing.
     * @param {Drawable} drawable - the asker
     * @param {Array<object>} candidates - from _candidatesTouching
     * @returns {true|Array<object>} true when a hitbox pair overlaps, else the candidates left for the pixel loop
     * @private
     */
    _pmHitboxCandidates (drawable, candidates) {
        const mine = usesHitbox(drawable);
        if (mine && drawable.pmHitboxOff) return [];
        const polygons = mine ? drawable.pmHitPolygons() : null;
        const rest = [];
        for (let index = 0; index < candidates.length; index++) {
            const other = candidates[index].drawable;
            if (!usesHitbox(other)) {
                rest.push(candidates[index]);
            } else if (!other.pmHitboxOff) {
                if (!mine) rest.push(candidates[index]);
                else if (Hitbox.polygonsOverlap(polygons, other.pmHitPolygons())) return true;
            }
        }
        return rest;
    }

    /**
     * Get the point where a particular Drawable is touching any in a set of Drawables.
     * @param {int} drawableID The ID of the Drawable to check.
     * @param {?Array<int>} candidateIDs The Drawable IDs to check, otherwise all visible drawables in the renderer
     * @returns {?Array<number>} [x, y] if found, null if not
     */
    getTouchingDrawablesPoint (drawableID, candidateIDs = this._drawList) {
        let candidates = this._candidatesTouching(
            drawableID,
            // even if passed an invisible drawable, we will NEVER touch it!
            candidateIDs.filter(id => this._allDrawables[id]._visible)
        );
        // if we are invisble we don't touch anything.
        if (candidates.length === 0 || !this._allDrawables[drawableID]._visible) {
            return null;
        }

        const drawable = this._allDrawables[drawableID];
        // Desktop fork (section 373): a point inside the overlap of the first hitbox pair that overlaps
        const mine = usesHitbox(drawable);
        if (mine && drawable.pmHitboxOff) return null;
        const pixelCandidates = [];
        for (let index = 0; index < candidates.length; index++) {
            const other = candidates[index].drawable;
            if (!usesHitbox(other) || !mine) {
                if (!(usesHitbox(other) && other.pmHitboxOff)) pixelCandidates.push(candidates[index]);
                continue;
            }
            if (other.pmHitboxOff) continue;
            const as = drawable.pmHitPolygons();
            const bs = other.pmHitPolygons();
            for (let i = 0; i < as.length; i++) {
                for (let j = 0; j < bs.length; j++) {
                    if (Hitbox.shapesTouch(as[i], bs[j])) return Hitbox.overlapPoint(as[i], bs[j]);
                }
            }
        }
        if (pixelCandidates.length === 0) return null;
        candidates = pixelCandidates;

        // Get the union of all the candidates intersections.
        const bounds = this._candidatesBounds(candidates);

        const point = __isTouchingDrawablesPoint;

        drawable.updateCPURenderAttributes();
        const touching = touchTest(drawable);
        const tests = candidates.map(candidate => touchTest(candidate.drawable));

        // This is an EXTREMELY brute force collision detector, but it is
        // still faster than asking the GPU to give us the pixels.
        for (let x = bounds.left; x <= bounds.right; x++) {
            // Scratch Space - +y is top
            point[0] = x;
            for (let y = bounds.bottom; y <= bounds.top; y++) {
                point[1] = y;
                if (touching(point)) {
                    for (let index = 0; index < tests.length; index++) {
                        if (tests[index](point)) {
                            return point;
                        }
                    }
                }
            }
        }

        return null;
    }

    /**
     * Convert a client based x/y position on the canvas to a Scratch 3 world space
     * Rectangle.    This creates recangles with a radius to cover selecting multiple
     * scratch pixels with touch / small render areas.
     *
     * @param {int} centerX The client x coordinate of the picking location.
     * @param {int} centerY The client y coordinate of the picking location.
     * @param {int} [width] The client width of the touch event (optional).
     * @param {int} [height] The client width of the touch event (optional).
     * @returns {Rectangle} Scratch world space rectangle, iterate bottom <= top,
     *                                            left <= right.
     */
    clientSpaceToScratchBounds (centerX, centerY, width = 1, height = 1) {
        const gl = this._gl;

        const clientToScratchX = this._nativeSize[0] / gl.canvas.clientWidth;
        const clientToScratchY = this._nativeSize[1] / gl.canvas.clientHeight;

        width *= clientToScratchX;
        height *= clientToScratchY;

        width = Math.max(1, Math.min(Math.round(width), MAX_TOUCH_SIZE[0]));
        height = Math.max(1, Math.min(Math.round(height), MAX_TOUCH_SIZE[1]));
        const x = centerX * clientToScratchX - (width - 1) / 2;
        // + because scratch y is inverted
        const y = centerY * clientToScratchY + (height - 1) / 2;

        const xOfs = width % 2 ? 0 : -0.5;
        // y is offset +0.5
        const yOfs = height % 2 ? 0 : -0.5;

        const bounds = new Rectangle();
        // Section 427: through the camera, the point under the pointer in the world, exactly (the pixel loops then
        // test that point itself), the area scaled by the zoom
        const v = this._pmViewInverse;
        if (v !== null) {
            const sx = this._xLeft + (centerX * clientToScratchX);
            const sy = this._yTop - (centerY * clientToScratchY);
            const wx = (v[0] * sx) + (v[2] * sy) + v[4];
            const wy = (v[1] * sx) + (v[3] * sy) + v[5];
            const zoom = this._pmCamera[2] / 100;
            const halfWidth = (width - 1) / 2 / zoom;
            const halfHeight = (height - 1) / 2 / zoom;
            bounds.initFromBounds(wx - halfWidth, wx + halfWidth, wy - halfHeight, wy + halfHeight);
            return bounds;
        }
        bounds.initFromBounds(
            Math.floor(this._xLeft + x + xOfs),
            Math.floor(this._xLeft + x + xOfs + width - 1),
            Math.ceil(this._yTop - y + yOfs),
            Math.ceil(this._yTop - y + yOfs + height - 1)
        );
        return bounds;
    }

    /**
     * Determine if the drawable is touching a client based x/y.    Helper method for sensing
     * touching mouse-pointer.    Ignores visibility.
     *
     * @param {int} drawableID The ID of the drawable to check.
     * @param {int} centerX The client x coordinate of the picking location.
     * @param {int} centerY The client y coordinate of the picking location.
     * @param {int} [touchWidth] The client width of the touch event (optional).
     * @param {int} [touchHeight] The client height of the touch event (optional).
     * @returns {boolean} If the drawable has any pixels that would draw in the touch area
     */
    drawableTouching (drawableID, centerX, centerY, touchWidth, touchHeight) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            return false;
        }
        const bounds = this.clientSpaceToScratchBounds(
            centerX,
            centerY,
            touchWidth,
            touchHeight
        );

        // Desktop fork (section 373): a costume by its hitbox
        if (usesHitbox(drawable)) {
            if (drawable.pmHitboxOff) return false;
            return Hitbox.polygonsTouchRect(drawable.pmHitPolygons(), bounds.left, bounds.right, bounds.bottom, bounds.top);
        }

        const drawableBounds = drawable.getFastBounds();
        drawableBounds.snapToInt();
        if (!drawableBounds.intersects(bounds)) {
            return false;
        }

        drawable.updateCPURenderAttributes();

        const worldPos = twgl.v3.create();
        for (
            worldPos[1] = bounds.bottom;
            worldPos[1] <= bounds.top;
            worldPos[1]++
        ) {
            for (
                worldPos[0] = bounds.left;
                worldPos[0] <= bounds.right;
                worldPos[0]++
            ) {
                if (drawable.isTouching(worldPos)) {
                    return true;
                }
            }
        }
        return false;
    }

    /**
     * Detect which sprite, if any, is at the given location.
     * This function will pick all drawables that are visible, unless specific
     * candidate drawable IDs are provided.    Used for determining what is clicked
     * or dragged.    Will not select hidden / ghosted sprites.
     *
     * @param {int} centerX The client x coordinate of the picking location.
     * @param {int} centerY The client y coordinate of the picking location.
     * @param {int} [touchWidth] The client width of the touch event (optional).
     * @param {int} [touchHeight] The client height of the touch event (optional).
     * @param {Array<int>} [candidateIDs] The Drawable IDs to pick from, otherwise all visible drawables.
     * @returns {int} The ID of the topmost Drawable under the picking location, or
     * RenderConstants.ID_NONE if there is no Drawable at that location.
     */
    pick (centerX, centerY, touchWidth, touchHeight, candidateIDs) {
        const bounds = this.clientSpaceToScratchBounds(
            centerX,
            centerY,
            touchWidth,
            touchHeight
        );
        if (bounds.left === -Infinity || bounds.bottom === -Infinity) {
            return false;
        }

        candidateIDs = (candidateIDs || this._drawList).filter(id => {
            const drawable = this._allDrawables[id];
            if (!candidateIDs && !drawable.interactive) {
                return false;
            }
            // default pick list ignores visible and ghosted sprites.
            if (drawable.getVisible() && drawable.getUniforms().u_ghost !== 0) {
                const drawableBounds = drawable.getFastBounds();
                const inRange = bounds.intersects(drawableBounds);
                if (!inRange) return false;

                drawable.updateCPURenderAttributes();
                return true;
            }
            return false;
        });
        if (candidateIDs.length === 0) {
            return false;
        }

        const hits = [];
        const worldPos = twgl.v3.create(0, 0, 0);
        // Iterate over the scratch pixels and check if any candidate can be
        // touched at that point.
        for (
            worldPos[1] = bounds.bottom;
            worldPos[1] <= bounds.top;
            worldPos[1]++
        ) {
            for (
                worldPos[0] = bounds.left;
                worldPos[0] <= bounds.right;
                worldPos[0]++
            ) {
                // Check candidates in the reverse order they would have been
                // drawn. This will determine what candiate's silhouette pixel
                // would have been drawn at the point.
                for (let d = candidateIDs.length - 1; d >= 0; d--) {
                    const id = candidateIDs[d];
                    const drawable = this._allDrawables[id];
                    if (drawable.isTouching(worldPos)) {
                        hits[id] = (hits[id] || 0) + 1;
                        break;
                    }
                }
            }
        }

        // Bias toward selecting anything over nothing
        hits[RenderConstants.ID_NONE] = 0;

        let hit = RenderConstants.ID_NONE;
        for (const hitID in hits) {
            if (
                Object.prototype.hasOwnProperty.call(hits, hitID) &&
                hits[hitID] > hits[hit]
            ) {
                hit = hitID;
            }
        }

        return Number(hit);
    }

    /**
     * @typedef DrawableExtraction
     * @property {ImageData} data Raw pixel data for the drawable
     * @property {number} x The x coordinate of the drawable's bounding box's top-left corner, in 'CSS pixels'
     * @property {number} y The y coordinate of the drawable's bounding box's top-left corner, in 'CSS pixels'
     * @property {number} width The drawable's bounding box width, in 'CSS pixels'
     * @property {number} height The drawable's bounding box height, in 'CSS pixels'
     */

    /**
     * Return a drawable's pixel data and bounds in screen space.
     * @param {int} drawableID The ID of the drawable to get pixel data for
     * @return {DrawableExtraction} Data about the picked drawable
     */
    extractDrawableScreenSpace (drawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            throw new Error(
                `Could not extract drawable with ID ${drawableID}; it does not exist`
            );
        }

        this._doExitDrawRegion();

        const nativeCenterX = this._nativeSize[0] * 0.5;
        const nativeCenterY = this._nativeSize[1] * 0.5;

        // section 427: on the screen, through the camera
        const scratchBounds = this._pmScreenFastBounds(drawable);

        const canvas = this.canvas;
        // Ratio of the screen-space scale of the stage's canvas to the "native size" of the stage
        const scaleFactor = canvas.width / this._nativeSize[0];

        // Bounds of the extracted drawable, in "canvas pixel space"
        // (origin is 0, 0, destination is the canvas width, height).
        const canvasSpaceBounds = new Rectangle();
        canvasSpaceBounds.initFromBounds(
            (scratchBounds.left + nativeCenterX) * scaleFactor,
            (scratchBounds.right + nativeCenterX) * scaleFactor,
            // in "canvas space", +y is down, but Rectangle methods assume bottom < top, so swap them
            (nativeCenterY - scratchBounds.top) * scaleFactor,
            (nativeCenterY - scratchBounds.bottom) * scaleFactor
        );
        canvasSpaceBounds.snapToInt();

        // undo the transformation to transform the bounds, snapped to "canvas-pixel space", back to "Scratch space"
        // We have to transform -> snap -> invert transform so that the "Scratch-space" bounds are snapped in
        // "canvas-pixel space".
        scratchBounds.initFromBounds(
            canvasSpaceBounds.left / scaleFactor - nativeCenterX,
            canvasSpaceBounds.right / scaleFactor - nativeCenterX,
            nativeCenterY - canvasSpaceBounds.top / scaleFactor,
            nativeCenterY - canvasSpaceBounds.bottom / scaleFactor
        );

        const gl = this._gl;

        // Set a reasonable max limit width and height for the bufferInfo bounds
        const maxTextureSize = gl.getParameter(gl.MAX_TEXTURE_SIZE);
        const clampedWidth = Math.min(
            MAX_EXTRACTED_DRAWABLE_DIMENSION,
            canvasSpaceBounds.width,
            maxTextureSize
        );
        const clampedHeight = Math.min(
            MAX_EXTRACTED_DRAWABLE_DIMENSION,
            canvasSpaceBounds.height,
            maxTextureSize
        );

        // Make a new bufferInfo since this._queryBufferInfo is limited to 480x360
        const bufferInfo = twgl.createFramebufferInfo(
            gl, [{format: gl.RGBA}],
            clampedWidth, clampedHeight
        );

        try {
            twgl.bindFramebufferInfo(gl, bufferInfo);

            // Limit size of viewport to the bounds around the target Drawable,
            // and create the projection matrix for the draw.
            gl.viewport(0, 0, clampedWidth, clampedHeight);
            const projection = this._pmViewed(twgl.m4.ortho(
                scratchBounds.left, scratchBounds.right,
                scratchBounds.top, scratchBounds.bottom,
                -1, 1
            ));

            gl.clearColor(0, 0, 0, 0);
            gl.clear(gl.COLOR_BUFFER_BIT);
            this._drawThese(
                [drawableID],
                ShaderManager.DRAW_MODE.straightAlpha,
                projection,
                {
                    // Don't apply the ghost effect. TODO: is this an intentional design decision?
                    // gsa: i wonder how deathly it would be to remove this
                    // effectMask: ~ShaderManager.EFFECT_INFO.ghost.mask,
                    // We're doing this in screen-space, so the framebuffer dimensions should be those of the canvas in
                    // screen-space. This is used to ensure SVG skins are rendered at the proper resolution.
                    framebufferWidth: canvas.width,
                    framebufferHeight: canvas.height,
                    pmCullBox: this._pmViewBox,
                    pmZoom: this._pmCamera[2] / 100
                }
            );

            const data = new Uint8Array(Math.floor(clampedWidth * clampedHeight * 4));
            gl.readPixels(
                0, 0, clampedWidth, clampedHeight,
                gl.RGBA, gl.UNSIGNED_BYTE, data
            );
            // readPixels can only read into a Uint8Array, but ImageData has to take a Uint8ClampedArray.
            // We can share the same underlying buffer between them to avoid having to copy any data.
            const imageData = new ImageData(
                new Uint8ClampedArray(data.buffer), clampedWidth, clampedHeight
            );

            // On high-DPI devices, the canvas' width (in canvas pixels) will be larger than its width in CSS pixels.
            // We want to return the CSS-space bounds,
            // so take into account the ratio between the canvas' pixel dimensions and its layout dimensions.
            // This is usually the same as 1 / window.devicePixelRatio, but if e.g. you zoom your browser window without
            // the canvas resizing, then it'll differ.
            const ratio = canvas.getBoundingClientRect().width / canvas.width;

            return {
                imageData,
                x: canvasSpaceBounds.left * ratio, y: canvasSpaceBounds.bottom * ratio,
                width: canvasSpaceBounds.width * ratio, height: canvasSpaceBounds.height * ratio
            };
        } finally {
            gl.deleteFramebuffer(bufferInfo.framebuffer);
        }
    }

    /**
     * @typedef ColorExtraction
     * @property {Uint8Array} data Raw pixel data for the drawable
     * @property {int} width Drawable bounding box width
     * @property {int} height Drawable bounding box height
     * @property {object} color Color object with RGBA properties at picked location
     */

    /**
     * Return drawable pixel data and color at a given position
     * @param {int} x The client x coordinate of the picking location.
     * @param {int} y The client y coordinate of the picking location.
     * @param {int} radius The client radius to extract pixels with.
     * @return {?ColorExtraction} Data about the picked color
     */
    extractColor (x, y, radius) {
        this._doExitDrawRegion();

        const scratchX = Math.round(
            this._nativeSize[0] * (x / this._gl.canvas.clientWidth - 0.5)
        );
        const scratchY = Math.round(
            -this._nativeSize[1] * (y / this._gl.canvas.clientHeight - 0.5)
        );

        const gl = this._gl;
        twgl.bindFramebufferInfo(gl, this._queryBufferInfo);

        const bounds = new Rectangle();
        bounds.initFromBounds(
            scratchX - radius, scratchX + radius,
            scratchY - radius, scratchY + radius
        );

        const pickX = scratchX - bounds.left;
        const pickY = bounds.top - scratchY;

        gl.viewport(0, 0, bounds.width, bounds.height);
        // section 427: what the stage shows there, through the camera
        const projection = this._pmViewed(twgl.m4.ortho(
            bounds.left, bounds.right,
            bounds.top, bounds.bottom,
            -1, 1
        ));

        gl.clearColor(...this._backgroundColor4f);
        gl.clear(gl.COLOR_BUFFER_BIT);
        this._drawThese(
            this._drawList, ShaderManager.DRAW_MODE.default, projection,
            {pmCullBox: this._pmViewBox, pmZoom: this._pmCamera[2] / 100}
        );

        const data = new Uint8Array(Math.floor(bounds.width * bounds.height * 4));
        gl.readPixels(
            0, 0, bounds.width, bounds.height,
            gl.RGBA, gl.UNSIGNED_BYTE, data
        );

        const pixelBase = Math.floor(4 * (pickY * bounds.width + pickX));
        const color = {
            r: data[pixelBase], g: data[pixelBase + 1],
            b: data[pixelBase + 2], a: data[pixelBase + 3]
        };

        if (this._debugCanvas) {
            this._debugCanvas.width = bounds.width;
            this._debugCanvas.height = bounds.height;
            const ctx = this._debugCanvas.getContext('2d', { willReadFrequently: true });
            const imageData = ctx.createImageData(bounds.width, bounds.height);
            imageData.data.set(data);
            ctx.putImageData(imageData, 0, 0);
            ctx.strokeStyle = 'black';
            ctx.fillStyle = `rgba(${color.r}, ${color.g}, ${color.b}, ${color.a})`;
            ctx.rect(pickX - 4, pickY - 4, 8, 8);
            ctx.fill();
            ctx.stroke();
        }

        return {
            data: data, width: bounds.width, height: bounds.height, color: color
        };
    }

    /**
     * Get the candidate bounding box for a touching query.
     * @param {int} drawableID ID for drawable of query.
     * @return {?Rectangle} Rectangle bounds for touching query, or null.
     */
    _touchingBounds (drawableID) {
        const drawable = this._allDrawables[drawableID];

        /** @todo remove this once URL-based skin setting is removed. */
        if (!drawable.skin || !drawable.skin.getTexture([100, 100])) return null;

        const bounds = this._pmTouchingBoundsOf(drawable);

        // Use integer coordinates for queries - weird things happen
        // when you provide float width/heights to gl.viewport and projection.
        bounds.snapToInt();

        if (bounds.width === 0 || bounds.height === 0) {
            // No space to query.
            return null;
        }
        return bounds;
    }

    /**
     * Desktop fork (section 373): the box a touching question uses: a costume's hitbox (its outline when it has no
     * shapes of its own), any other drawable's bounds. A costume whose hitbox has no shapes gives its bounds (it then
     * touches nothing anyway).
     * @param {Drawable} drawable - the drawable
     * @param {?Rectangle} result - where to put it
     * @returns {Rectangle} the box
     * @private
     */
    _pmTouchingBoundsOf (drawable, result) {
        if (!usesHitbox(drawable)) return drawable.getFastBounds(result);
        const polygons = drawable.pmHitPolygons();
        if (polygons.length === 0) return drawable.getFastBounds(result);
        // Section 380: a rounded shape reaches its radius past its core (polygonsBox counts it)
        const box = Hitbox.polygonsBox(polygons);
        result = result || new Rectangle();
        result.initFromBounds(box[0], box[2], box[1], box[3]);
        return result;
    }

    /**
     * Desktop fork (section 373): set a costume's own hitbox shapes (see pm-hitbox.js shapesToPolygons), or null for
     * its outline. Every drawable showing it is updated.
     * @param {int} skinId - the costume's skin
     * @param {?Array<object>} shapes - the shapes, in costume units around the rotation center, y up
     */
    pmSetSkinHitboxes (skinId, shapes) {
        const skin = this._allSkins[skinId];
        if (!skin) return;
        // Section 383: [{type: 'auto', level, fit}] is the automatic hitbox at its own level, with the shapes the
        // editor fitted for it (the VM passes a fit only while it still matches the costume's picture)
        const auto = !Array.isArray(shapes) || (shapes.length === 1 && shapes[0] && shapes[0].type === 'auto');
        skin.pmHitPolys = auto ? null : Hitbox.shapesToPolygons(shapes);
        const entry = auto && shapes ? shapes[0] : null;
        const level = entry ? Number(entry.level) : NaN;
        skin.pmAutoLevel = level >= 1 && level <= 20 ? level : HitboxTrace.DEFAULT_LEVEL;
        skin.pmAutoFit = entry && Array.isArray(entry.fit) ?
            {polygons: Hitbox.shapesToPolygons(entry.fit), shapes: entry.fit} : null;
        skin.emitWasAltered();
    }

    /**
     * Desktop fork (sections 379, 381, 383): a costume's automatic hitbox (pm-hitbox-trace.js), for a costume without
     * shapes of its own. Without a level: the automatic hitbox itself: the editor's saved fit, else the quick fit at
     * the costume's level, with the drawable's shape-changing effects (which always take the quick fit). With one:
     * the costume alone at that level (quick fit), for the paint editor until its thorough fit is done. The quick fit
     * is kept on the skin while no effect changes the shape (like the hull, section 373), for the last level asked.
     * @param {int} drawableID - the drawable showing the costume
     * @param {number} [level] - 1 (tight) .. 20 (cheap)
     * @returns {{polygons: Array<Array<number>>, shapes: Array<object>}} in costume units around the rotation center,
     * y up (see traceCostume)
     */
    _pmTraceDrawable (drawableID, level) {
        const drawable = this._allDrawables[drawableID];
        const skin = drawable && drawable.skin;
        if (!skin || !(skin.size[0] > 0 && skin.size[1] > 0)) return {polygons: [], shapes: []};
        drawable.updateCPURenderAttributes();
        const automatic = typeof level !== 'number';
        if (automatic) level = skin.pmAutoLevel || HitboxTrace.DEFAULT_LEVEL;
        const effects = automatic && (drawable.enabledEffects & SHAPE_EFFECTS) !== 0;
        if (automatic && !effects && skin.pmAutoFit) return skin.pmAutoFit;
        const silhouette = skin._silhouette;
        const [width, height] = skin.size;
        const cacheable = !effects && !!silhouette;
        if (cacheable) {
            const kept = skin._pmTrace;
            if (kept && kept.silhouette === silhouette && kept.count === silhouette._updateCount &&
                kept.width === width && kept.height === height && kept.level === level) return kept.trace;
        }
        const sharp = this._pmCostumeCovers(skin);
        const pixel = twgl.v3.create();
        const moved = twgl.v3.create();
        const covers = effects ? (u, v) => {
            pixel[0] = u;
            pixel[1] = v;
            EffectTransform.transformPoint(drawable, pixel, moved);
            return sharp(moved[0], moved[1]);
        } : sharp;
        const trace = HitboxTrace.traceCostume(covers, skin.size, skin.rotationCenter, level, effects);
        if (cacheable) skin._pmTrace = {silhouette, count: silhouette._updateCount, width, height, level, trace};
        return trace;
    }

    /**
     * Desktop fork (sections 379, 381, 383): a costume's quick automatic hitbox for the paint editor, as the shapes a
     * project keeps (box, circle, pill, polygon), costume units around the rotation center, y up.
     * @param {int} drawableID - the drawable showing the costume
     * @param {number} [level] - 1 (tight) .. 20 (cheap); nothing: the default
     * @returns {Array<object>} the shapes
     */
    pmTrace (drawableID, level) {
        return this._pmTraceDrawable(drawableID,
            level >= 1 && level <= 20 ? level : HitboxTrace.DEFAULT_LEVEL).shapes;
    }

    /**
     * Desktop fork (section 383): the job of a costume's thorough automatic hitbox fit (the paint editor runs it in
     * workers: pm-hitbox-fit.js), sampled from the costume's picture at 100 % (a vector costume's silhouette is drawn
     * at least that large first).
     * @param {int} skinId - the costume's skin
     * @returns {?object} the job (pm-hitbox-trace.js fitJob) and the rotation center; null without a picture
     */
    pmHitboxFitJob (skinId) {
        const skin = this._allSkins[skinId];
        if (!skin || !(skin.size[0] > 0 && skin.size[1] > 0) || !skin.isTouchingLinear) return null;
        const job = HitboxTrace.fitJob(this._pmCostumeCovers(skin), skin.size, HitboxTrace.THOROUGH_CELLS);
        return job && {job, center: skin.rotationCenter.slice()};
    }

    /**
     * Desktop fork (section 384): whether a costume covers a point, as every automatic hitbox fit reads it. The same
     * for a costume wherever it is fitted (editor or game, whatever the stage drew before): a vector costume is drawn
     * at a fixed resolution of its own (about 16 pixels per cell of the thorough fit, at most 8 per costume unit),
     * read at the nearest pixel with half its alpha as the edge; a bitmap costume's own pixels the same way. (The
     * silhouette's resolution depends on how large the costume was last drawn, and its 4-pixel test reaches a pixel
     * past the right and bottom edge: at 1x that made the costume a cell fatter.)
     * @param {Skin} skin - the costume's skin
     * @returns {function} (u, v) in 0..1 across the costume (v down) -> whether the costume covers that point
     */
    _pmCostumeCovers (skin) {
        skin.updateSilhouette([100, 100]);
        if (!(skin instanceof SVGSkin) || !skin._svgImageLoaded) {
            const silhouette = skin._silhouette;
            if (silhouette.unlazy) silhouette.unlazy();
            const sw = silhouette._width;
            const sh = silhouette._height;
            const data = silhouette._colorData;
            if (!data) return () => false;
            return (u, v) => {
                const x = Math.floor(u * sw);
                const y = Math.floor(v * sh);
                return x >= 0 && y >= 0 && x < sw && y < sh && data[(((y * sw) + x) * 4) + 3] >= 128;
            };
        }
        const image = skin._svgImage;
        let raster = skin._pmRaster;
        if (!raster) {
            const [width, height] = skin.size;
            const PIXELS_PER_CELL = 16;
            // fewer than one pixel per costume unit for a large costume: the drawing stays ~57,600 pixels
            const perUnit = Math.min(8, Math.sqrt(HitboxTrace.THOROUGH_CELLS * PIXELS_PER_CELL / (width * height)));
            const w = Math.max(1, Math.ceil(width * perUnit));
            const h = Math.max(1, Math.ceil(height * perUnit));
            const canvas = document.createElement('canvas');
            canvas.width = w;
            canvas.height = h;
            const context = canvas.getContext('2d', {willReadFrequently: true});
            context.setTransform(w / width, 0, 0, h / height, 0, 0);
            context.drawImage(image, 0, 0);
            const rgba = context.getImageData(0, 0, w, h).data;
            const alpha = new Uint8Array(w * h);
            for (let i = 0; i < alpha.length; i++) alpha[i] = rgba[(i * 4) + 3] >= 128 ? 1 : 0;
            raster = skin._pmRaster = {w, h, alpha};
        }
        const {w, h, alpha} = raster;
        return (u, v) => {
            const x = Math.floor(u * w);
            const y = Math.floor(v * h);
            return x >= 0 && y >= 0 && x < w && y < h && alpha[(y * w) + x] === 1;
        };
    }

    /**
     * Desktop fork (section 383): shapes found by a fit (in its job's cells) as the shapes a project keeps.
     * @param {object} fit - from pmHitboxFitJob
     * @param {Array<object>} found - {kind, p} in cells
     * @returns {Array<object>} the shapes, costume units around the rotation center, y up
     */
    pmHitboxFitShapes (fit, found) {
        return HitboxTrace.fitShapes(fit.job, found, fit.center).shapes;
    }

    /**
     * Desktop fork (section 373): the "hitbox on / off" block.
     * @param {int} drawableID - the drawable
     * @param {boolean} off - true: touches nothing
     */
    /**
     * Desktop fork (section 427): move the camera. One matrix in front of the stage's projection: no drawable
     * changes, except those fixed to the screen (a few: interface sprites, the backdrop, bubbles), which get the
     * camera's inverse in front of their own matrix. A zoom of 0 or less is taken as 1 %.
     * @param {number} x - the world x at the middle of the stage
     * @param {number} y - the world y at the middle of the stage
     * @param {number} zoom - in %, 100 = world units are stage units
     * @param {number} direction - like a sprite's: 90 = upright, 180 = turned a quarter to the right
     */
    pmSetCamera (x, y, zoom, direction) {
        if (!(zoom > 0)) zoom = 1;
        const cam = this._pmCamera;
        if (cam[0] === x && cam[1] === y && cam[2] === zoom && cam[3] === direction) return;
        cam[0] = x;
        cam[1] = y;
        cam[2] = zoom;
        cam[3] = direction;
        this._pmUpdateView();
        for (const id of this._pmFixedDrawables) this._allDrawables[id].setTransformDirty();
        this.dirty = true;
    }

    /**
     * Section 427: make the view matrices again from the camera and the stage size.
     */
    _pmUpdateView () {
        const [x, y, zoom, direction] = this._pmCamera;
        if (x === 0 && y === 0 && zoom === 100 && direction === 90) {
            this._pmView = this._pmViewInverse = this._pmViewProjection = this._pmViewBox = null;
            return;
        }
        const s = zoom / 100;
        // turned like a sprite: a camera turned right shows the world turned left; exact at multiples of 90
        const turn = (((direction - 90) % 360) + 360) % 360;
        const radians = turn * Math.PI / 180;
        const cos = turn === 0 ? 1 : turn === 90 ? 0 : turn === 180 ? -1 : turn === 270 ? 0 : Math.cos(radians);
        const sin = turn === 0 ? 0 : turn === 90 ? 1 : turn === 180 ? 0 : turn === 270 ? -1 : Math.sin(radians);
        const a = s * cos;
        const b = s * sin;
        const view = this._pmView || (this._pmView = new Float64Array(6));
        view[0] = a;
        view[1] = b;
        view[2] = -b;
        view[3] = a;
        view[4] = -((a * x) - (b * y));
        view[5] = -((b * x) + (a * y));
        const inverse = this._pmViewInverse || (this._pmViewInverse = new Float64Array(6));
        inverse[0] = cos / s;
        inverse[1] = -sin / s;
        inverse[2] = sin / s;
        inverse[3] = cos / s;
        inverse[4] = x;
        inverse[5] = y;
        if (this._pmViewProjection === null) this._pmViewProjection = twgl.m4.identity();
        twgl.m4.multiply(this._projection, this._pmView4(), this._pmViewProjection);
        // the world box behind the stage's four corners
        let left = Infinity;
        let right = -Infinity;
        let bottom = Infinity;
        let top = -Infinity;
        for (let i = 0; i < 4; i++) {
            const sx = i & 1 ? this._xRight : this._xLeft;
            const sy = i & 2 ? this._yTop : this._yBottom;
            const wx = (inverse[0] * sx) + (inverse[2] * sy) + x;
            const wy = (inverse[1] * sx) + (inverse[3] * sy) + y;
            if (wx < left) left = wx;
            if (wx > right) right = wx;
            if (wy < bottom) bottom = wy;
            if (wy > top) top = wy;
        }
        this._pmViewBox = [left, right, bottom, top];
    }

    /**
     * @returns {module:twgl/m4.Mat4} the view as a 4 x 4 matrix (only while the camera is moved)
     */
    _pmView4 () {
        const v = this._pmView;
        return [v[0], v[1], 0, 0, v[2], v[3], 0, 0, 0, 0, 1, 0, v[4], v[5], 0, 1];
    }

    /**
     * Section 427: a projection of screen coordinates made to take world coordinates.
     * @param {module:twgl/m4.Mat4} projection - for screen coordinates
     * @returns {module:twgl/m4.Mat4} the same with the camera in front; itself while the camera is not moved
     */
    _pmViewed (projection) {
        return this._pmView === null ? projection : twgl.m4.multiply(projection, this._pmView4());
    }

    /**
     * Section 427: fix a drawable to the screen (interface sprites, the backdrop, bubbles, the video): its
     * position, size and direction are then screen coordinates, and the camera does not move it.
     * @param {int} drawableID - the drawable
     * @param {boolean} fixed - fixed to the screen
     */
    pmSetDrawableFixed (drawableID, fixed) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return;
        fixed = !!fixed;
        if (drawable._pmFixed === fixed) return;
        drawable._pmFixed = fixed;
        if (fixed) this._pmFixedDrawables.add(drawableID);
        else this._pmFixedDrawables.delete(drawableID);
        if (this._pmView !== null) {
            drawable.setTransformDirty();
            this.dirty = true;
        }
    }

    /**
     * Section 427: the screen box (after the camera) of points or hitbox shapes in world coordinates.
     * @param {Array} shapes - flat polygons [x0, y0, x1, y1, ...] with an optional radius r, or [[x, y], ...]
     * @param {boolean} flat - shapes are flat polygons
     * @returns {Rectangle} the box
     */
    _pmScreenBox (shapes, flat) {
        const v = this._pmView;
        const zoom = this._pmCamera[2] / 100;
        let left = Infinity;
        let right = -Infinity;
        let bottom = Infinity;
        let top = -Infinity;
        const add = (x, y, r) => {
            const sx = (v[0] * x) + (v[2] * y) + v[4];
            const sy = (v[1] * x) + (v[3] * y) + v[5];
            if (sx - r < left) left = sx - r;
            if (sx + r > right) right = sx + r;
            if (sy - r < bottom) bottom = sy - r;
            if (sy + r > top) top = sy + r;
        };
        for (let i = 0; i < shapes.length; i++) {
            const p = shapes[i];
            if (flat) {
                const r = (p.r || 0) * zoom;
                for (let j = 0; j < p.length; j += 2) add(p[j], p[j + 1], r);
            } else {
                add(p[0], p[1], 0);
            }
        }
        const result = new Rectangle();
        result.initFromBounds(left, right, bottom, top);
        return result;
    }

    /**
     * Section 427: a drawable's box on the screen, after the camera, for "touching edge", "if on edge, bounce" and
     * screen space work. Without a moved camera the same as getBounds / pmHitboxBounds.
     * @param {int} drawableID - the drawable
     * @param {boolean} hitbox - the hitbox's box (pmHitboxBounds) instead of the outline's (getBounds)
     * @returns {?Rectangle} the box; null as pmHitboxBounds gives it
     */
    pmScreenBounds (drawableID, hitbox) {
        const bounds = hitbox ? this.pmHitboxBounds(drawableID) : this.getBounds(drawableID);
        if (bounds === null || this._pmView === null) return bounds;
        const drawable = this._allDrawables[drawableID];
        if (hitbox && usesHitbox(drawable)) {
            const polygons = drawable.pmHitPolygons();
            if (polygons.length > 0) return this._pmScreenBox(polygons, true);
        }
        return this._pmScreenBox(drawable._getTransformedHullPoints(), false);
    }

    /**
     * Section 427: getBoundsForBubble on the screen (bubbles are fixed to the screen).
     * @param {int} drawableID - the drawable
     * @returns {Rectangle} the box around the top 8 screen units of the outline
     */
    pmScreenBoundsForBubble (drawableID) {
        if (this._pmView === null) return this.getBoundsForBubble(drawableID);
        this.getBounds(drawableID); // the outline, made when needed
        const v = this._pmView;
        const points = this._allDrawables[drawableID]._getTransformedHullPoints().map(p => [
            (v[0] * p[0]) + (v[2] * p[1]) + v[4],
            (v[1] * p[0]) + (v[3] * p[1]) + v[5]
        ]);
        let maxY = -Infinity;
        for (const p of points) if (p[1] > maxY) maxY = p[1];
        const result = new Rectangle();
        result.initFromPointsAABB(points.filter(p => p[1] > maxY - 8));
        return result;
    }

    /**
     * Section 427: getFastBounds on the screen.
     * @param {Drawable} drawable - the drawable
     * @returns {Rectangle} the box
     */
    _pmScreenFastBounds (drawable) {
        if (this._pmView === null) return drawable.getFastBounds();
        if (!drawable.needsConvexHullPoints()) {
            if (drawable._transformDirty) drawable._calculateTransform();
            return this._pmScreenBox(drawable._getTransformedHullPoints(), false);
        }
        if (drawable._transformDirty) drawable._calculateTransform();
        const m = drawable._uniforms.u_modelMatrix;
        const corners = [];
        for (let i = 0; i < 4; i++) {
            const u = i & 1 ? 0.5 : -0.5;
            const w = i & 2 ? 0.5 : -0.5;
            corners.push([m[12] + (u * m[0]) + (w * m[4]), m[13] + (u * m[1]) + (w * m[5])]);
        }
        return this._pmScreenBox(corners, false);
    }

    pmSetHitboxOff (drawableID, off) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable || drawable.pmHitboxOff === !!off) return;
        drawable.pmHitboxOff = !!off;
        drawable._clearTouchingCache();
    }

    /**
     * Desktop fork (section 373): a visible costume's hitbox polygons, or null (hidden, hitbox off, not a costume).
     * @param {int} drawableID - the drawable
     * @returns {?Array<Array<number>>} the polygons
     * @private
     */
    _pmLiveHitbox (drawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable || !drawable._visible || drawable.pmHitboxOff || !usesHitbox(drawable)) return null;
        const polygons = drawable.pmHitPolygons();
        return polygons.length === 0 ? null : polygons;
    }

    /**
     * Desktop fork (section 373): the hitbox's box, for "touching edge"; null when it touches nothing.
     * @param {int} drawableID - the drawable
     * @returns {?Rectangle} the box; for a drawable that is not a costume, its bounds (getBounds)
     */
    pmHitboxBounds (drawableID) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) return null;
        if (!usesHitbox(drawable)) return this.getBounds(drawableID);
        if (drawable.pmHitboxOff) return null;
        const polygons = drawable.pmHitPolygons();
        if (polygons.length === 0) return this.getBounds(drawableID);
        return this._pmTouchingBoundsOf(drawable);
    }

    /**
     * Desktop fork (section 373): "touching x y" and "touching rectangle": whether the hitbox touches a rectangle
     * (a point when it has no size), its edge included.
     * @param {int} drawableID - the drawable
     * @param {number} left - left
     * @param {number} right - right
     * @param {number} bottom - bottom
     * @param {number} top - top
     * @returns {boolean} touching
     */
    pmHitboxTouchingRect (drawableID, left, right, bottom, top) {
        const polygons = this._pmLiveHitbox(drawableID);
        if (polygons === null) return false;
        return Hitbox.polygonsTouchRect(polygons, left, right, bottom, top);
    }

    /**
     * Desktop fork (section 373): the shapes "distance to", "side of" and "move out of" compare with: the visible
     * costumes of the list with their hitbox on (not the asker), or a point.
     * @param {int} drawableID - the asker
     * @param {?Array<int>} candidateIDs - the drawables, or null for the point
     * @param {?Array<number>} point - [x, y]
     * @returns {Array<Array<Array<number>>>} one list of polygons per drawable
     * @private
     */
    _pmOtherHitboxes (drawableID, candidateIDs, point) {
        if (!candidateIDs) return [[point.slice(0, 2)]];
        const others = [];
        for (let i = 0; i < candidateIDs.length; i++) {
            if (candidateIDs[i] === drawableID) continue;
            const polygons = this._pmLiveHitbox(candidateIDs[i]);
            if (polygons !== null) others.push(polygons);
        }
        return others;
    }

    /**
     * Desktop fork (section 373): "distance to [sprite]'s hitbox": the shortest distance between the hitboxes (0 when
     * they overlap), to the nearest of the drawables, or to a point.
     * @param {int} drawableID - the asker
     * @param {?Array<int>} candidateIDs - the drawables, or null for the point
     * @param {?Array<number>} point - [x, y]
     * @returns {number} the distance; Infinity when there is nothing to measure
     */
    pmHitboxDistance (drawableID, candidateIDs, point) {
        const mine = this._pmLiveHitbox(drawableID);
        if (mine === null) return Infinity;
        const others = this._pmOtherHitboxes(drawableID, candidateIDs, point);
        const count = others.length;
        if (count === 0) return Infinity;
        // Section 422: shapes are never nearer than their boxes, so the nearest box is measured first and then only
        // the hitboxes whose box is nearer than the best so far (EPSILON covers the rounding of both)
        const mineBox = Hitbox.polygonsBox(mine);
        let gaps = this._pmGaps;
        if (gaps.length < count) gaps = this._pmGaps = new Float64Array(count * 2);
        let first = 0;
        for (let i = 0; i < count; i++) {
            gaps[i] = Hitbox.boxesGap(mineBox, Hitbox.polygonsBox(others[i]));
            if (gaps[i] < gaps[first]) first = i;
        }
        let best = Hitbox.polygonsDistance(mine, others[first]);
        for (let i = 0; i < count && best > 0; i++) {
            if (i !== first && (gaps[i] < best + Hitbox.EPSILON || this.pmNoHitboxBoxes)) {
                best = Math.min(best, Hitbox.polygonsDistance(mine, others[i]));
            }
        }
        return best;
    }

    /**
     * Desktop fork (section 373): "side of" and "move out of": the shortest moves that part the asker's hitbox from
     * the others' (or a point), repeated (at most 8 times) while it still overlaps one.
     * @param {int} drawableID - the asker
     * @param {?Array<int>} candidateIDs - the drawables, or null for the point
     * @param {?Array<number>} point - [x, y]
     * @returns {?object} null when not touching, else {x, y} the whole move and {firstX, firstY} the deepest overlap's
     */
    pmHitboxPush (drawableID, candidateIDs, point) {
        const mine = this._pmLiveHitbox(drawableID);
        if (mine === null) return null;
        const others = this._pmOtherHitboxes(drawableID, candidateIDs, point);
        let x = 0;
        let y = 0;
        let first = null;
        // Section 422: a hitbox whose box is apart from the asker's (moved so far) can't overlap it; EPSILON covers
        // the rounding of the move
        const mineBox = Hitbox.polygonsBox(mine);
        const margin = Hitbox.EPSILON;
        for (let pass = 0; pass < 8; pass++) {
            let moved = false;
            for (let i = 0; i < others.length; i++) {
                const box = Hitbox.polygonsBox(others[i]);
                if (!this.pmNoHitboxBoxes && (
                    mineBox[2] + x + margin <= box[0] || box[2] + margin <= mineBox[0] + x ||
                    mineBox[3] + y + margin <= box[1] || box[3] + margin <= mineBox[1] + y
                )) continue;
                const s = Hitbox.deepestSeparation(mine, others[i], x, y);
                if (s === null) continue;
                if (first === null || (pass === 0 && s[2] > first[2])) first = s;
                x += s[0];
                y += s[1];
                moved = true;
            }
            if (!moved) break;
        }
        if (first === null) return null;
        return {x, y, firstX: first[0], firstY: first[1]};
    }

    /**
     * Desktop fork (section 420): the drawables of the sprite layer group, for rays at any sprite. Kept until a
     * drawable is created, removed or moved between layers.
     * @returns {Array<int>} their IDs, bottom first like the draw list; [] without a sprite group
     * @private
     */
    _pmSpriteList () {
        const structure = this._touchingChanges - this._touchingDrawableChanges;
        if (this._pmSprites === null || this._pmSpritesStructure !== structure) {
            const group = this._layerGroups.sprite;
            // tile maps placed among the sprites are left out: their skin would keep the list out of a grid
            this._pmSprites = group ?
                this._drawList.slice(group.drawListOffset, this._endIndexForKnownLayerGroup(group)).filter(id => {
                    const drawable = this._allDrawables[id];
                    return !(drawable && drawable.skin && drawable.skin.pmTilemap);
                }) :
                [];
            this._pmSpritesStructure = structure;
        }
        return this._pmSprites;
    }

    /**
     * Desktop fork (section 420): test one candidate of a ray (this._pmRay) and keep it when it is the nearest so far
     * (on a tie, the one higher in the list: smaller index). Same rules as touching: visible costumes with their
     * hitbox on, not the asker, no private skins.
     * @param {Drawable} drawable - the candidate
     * @param {int} id - its ID
     * @param {int} index - its place, top first
     * @private
     */
    _pmRayCandidate (drawable, id, index) {
        const ray = this._pmRay;
        if (id === ray.exclude || !drawable._visible || !usesHitbox(drawable) || drawable.pmHitboxOff) return;
        if (!this.allowPrivateSkinAccess && drawable.skin.private) return;
        if (!rayMeetsRect(ray.x, ray.y, ray.dx, ray.dy, ray.best, this._getTouchingCandidateBounds(drawable))) return;
        const hit = __rayHit;
        hit[0] = ray.length;
        hit[1] = NaN; // stays NaN when nothing is met
        Hitbox.rayPolygons(drawable.pmHitPolygons(), ray.x, ray.y, ray.dx, ray.dy, hit);
        if (Number.isNaN(hit[1])) return;
        if (hit[0] < ray.best || (hit[0] === ray.best && index < ray.index)) {
            ray.best = hit[0];
            ray.index = index;
            ray.id = id;
            ray.nx = hit[1];
            ray.ny = hit[2];
        }
    }

    /**
     * Desktop fork (section 420): a ray. Where it first meets the hitbox of a visible costume of a list (or of any
     * sprite), or a tile of a visible tile map. A large list asked about often in a frame is looked up in its
     * touching grid (section 190), cell by cell along the ray.
     * @param {number} x - start x (stage)
     * @param {number} y - start y
     * @param {number} dx - direction x (length 1)
     * @param {number} dy - direction y
     * @param {number} length - how far it reaches (0 or more; Infinity allowed)
     * @param {?Array<int>} candidateIDs - the drawables it can meet; null for every drawable of the sprite layer
     * @param {int} excludeID - a drawable it never meets (the asker), or -1
     * @param {?Array<int>} mapIDs - tile maps' drawables it can meet
     * @returns {?object} null when it meets nothing, else {distance, x, y, nx, ny (the surface's normal, facing the
     *     ray), drawableID (-1 for a tile), mapID (-1 for a costume), column, row, tile}
     */
    pmRaycast (x, y, dx, dy, length, candidateIDs, excludeID, mapIDs) {
        if (!(length >= 0) || !Number.isFinite(x) || !Number.isFinite(y) ||
            !Number.isFinite(dx) || !Number.isFinite(dy)) return null;
        if (this._pmRay === null) {
            this._pmRay = {x: 0, y: 0, dx: 0, dy: 0, length: 0, exclude: -1, best: 0, index: 0, id: -1, nx: 0, ny: 0};
            this._pmRayGridTest = i => {
                const grid = this._pmRayGrid;
                this._pmRayCandidate(grid.drawables[i], grid.ids[i], i);
                return this._pmRay.best;
            };
        }
        const ray = this._pmRay;
        ray.x = x;
        ray.y = y;
        ray.dx = dx;
        ray.dy = dy;
        ray.length = length;
        ray.exclude = excludeID;
        ray.best = length;
        ray.index = Infinity;
        ray.id = -1;
        const ids = candidateIDs === null ? this._pmSpriteList() : candidateIDs;
        let grid = null;
        if (ids.length >= GRID_MIN_CANDIDATES && !this.pmNoTouchingGrid) {
            grid = candidateIDs === null ? this._askTouchingGrid(ids, 'pmSprites') : this._askTouchingGrid(ids);
            if (grid !== null && !this._readyTouchingGrid(grid, ids)) grid = null;
        }
        if (grid === null) {
            for (let k = ids.length - 1, index = 0; k >= 0; k--, index++) {
                const drawable = this._allDrawables[ids[k]];
                if (drawable) this._pmRayCandidate(drawable, ids[k], index);
            }
        } else {
            this._pmRayGrid = grid;
            grid.queryRay(x, y, dx, dy, length, this._pmRayGridTest);
            this._pmRayGrid = null;
        }
        const result = {
            distance: ray.best,
            x: 0,
            y: 0,
            nx: ray.nx,
            ny: ray.ny,
            drawableID: ray.id,
            mapID: -1,
            column: 0,
            row: 0,
            tile: 0
        };
        if (mapIDs) {
            const hit = __rayHit;
            for (let i = 0; i < mapIDs.length; i++) {
                const map = this._allDrawables[mapIDs[i]];
                if (!map || !map._visible || !map.skin || !map.skin.pmTilemap) continue;
                map.updateMatrix();
                hit[0] = result.distance;
                if (map.skin.pmRay(map, x, y, dx, dy, hit)) {
                    result.distance = hit[0];
                    result.nx = hit[1];
                    result.ny = hit[2];
                    result.column = hit[3];
                    result.row = hit[4];
                    result.tile = hit[5];
                    result.mapID = mapIDs[i];
                    result.drawableID = -1;
                }
            }
        }
        if (result.drawableID === -1 && result.mapID === -1) return null;
        result.x = x + (dx * result.distance);
        result.y = y + (dy * result.distance);
        return result;
    }

    _unsnappedTouchingBounds (drawableID) {
        // _touchingBounds with the snapToint call removed.
        const drawable = this._allDrawables[drawableID];
        if (!drawable.skin || !drawable.skin.getTexture([100, 100])) return null;
        const bounds = drawable.getFastBounds();
        if (bounds.width === 0 || bounds.height === 0) return null;
        return bounds;
    }

    /**
     * Filter a list of candidates for a touching query into only those that
     * could possibly intersect the given bounds.
     * @param {int} drawableID - ID for drawable of query.
     * @param {Array<int>} candidateIDs - Candidates for touching query.
     * @return {?Array< {id, drawable, intersection} >} Filtered candidates with useful data.
     */
    _candidatesTouching (drawableID, candidateIDs) {
        const bounds = this._touchingBounds(drawableID);
        const result = [];
        if (bounds === null) return result;
        // iterate through the drawables list BACKWARDS - we want the top most item to be the first we check
        for (let index = candidateIDs.length - 1; index >= 0; index--) {
            const id = candidateIDs[index];
            if (id !== drawableID) {
                const drawable = this._allDrawables[id];
                // Text bubbles aren't considered in "touching" queries
                if (drawable.skin instanceof TextBubbleSkin) continue;
                if (drawable.skin && drawable._visible) {
                    // If private skin access is disabled, do not allow projects to use touching blocks to guess the
                    // contents of a private skin.
                    if (!this.allowPrivateSkinAccess && drawable.skin.private) continue;

                    // Update the CPU position data and get the bounds, pushed out to integers (cached: see below).
                    const candidateBounds = this._getTouchingCandidateBounds(drawable);

                    if (bounds.intersects(candidateBounds)) {
                        result.push({
                            id, drawable,
                            intersection: Rectangle.intersect(bounds, candidateBounds)
                        });
                    }
                }
            }
        }
        return result;
    }

    /**
     * Touching table: when the same list of candidates (same array, same contents, 8 or more) is asked about again
     * and nothing that could change the answer happened in between (no Drawable changed, no drawable created,
     * removed or reordered, no silhouette updated, same frame), the drawables of the list and their cached bounds
     * are reused, so each query only compares bounds. The first query after a change does the full check.
     * @param {int} drawableID - ID for drawable of query.
     * @param {Array<int>} candidateIDs - Candidates for touching query, visible or not.
     * @return {?Array< {id, drawable, intersection} >} the same as _candidatesTouching(drawableID, the visible
     * candidateIDs), or null when no table can be used.
     * @private
     */
    _cachedCandidatesTouching (drawableID, candidateIDs, gridAsked) {
        if (candidateIDs.length < 8) return null;
        if (!gridAsked && candidateIDs.length >= GRID_MIN_CANDIDATES && !this.pmNoTouchingGrid) {
            const result = this._gridCandidatesTouching(drawableID, candidateIDs);
            if (result !== null) return result;
        }
        let table = this._touchingTables.get(candidateIDs);
        if (!table) {
            table = {epoch: -1, changes: -1, silhouettes: -1, source: null, ids: null, drawables: null, rects: null};
            this._touchingTables.set(candidateIDs, table);
        }
        const bounds = this._touchingBounds(drawableID);
        if (
            table.epoch !== this._touchingEpoch ||
            table.changes !== this._touchingChanges ||
            table.silhouettes !== Silhouette.updateCount
        ) {
            // Something changed since this list was last asked about: do the full check this time.
            table.epoch = this._touchingEpoch;
            table.changes = this._touchingChanges;
            table.silhouettes = Silhouette.updateCount;
            table.source = null;
            return null;
        }
        const source = table.source;
        let same = source !== null && source.length === candidateIDs.length;
        for (let i = 0; same && i < source.length; i++) same = source[i] === candidateIDs[i];
        if (!same) {
            // Same order as _candidatesTouching. Drawables without a skin and text bubbles are left out; visibility
            // and private skins are checked at every query, as before. Bounds are filled in when first needed.
            const ids = [];
            const drawables = [];
            const skins = [];
            for (let index = candidateIDs.length - 1; index >= 0; index--) {
                const id = candidateIDs[index];
                const drawable = this._allDrawables[id];
                // A missing drawable makes the full check throw, as before.
                if (!drawable) return null;
                if (!drawable.skin || drawable.skin instanceof TextBubbleSkin) continue;
                // Other skins are prepared at every query (see _getTouchingCandidateBounds).
                if (drawable.skin.constructor !== SVGSkin && drawable.skin.constructor !== BitmapSkin) return null;
                ids.push(id);
                drawables.push(drawable);
                skins.push(drawable.skin);
            }
            table.source = candidateIDs.slice();
            table.ids = ids;
            table.drawables = drawables;
            table.skins = skins;
            table.rects = new Array(ids.length).fill(null);
        }
        const result = [];
        // Like _candidatesTouching: nothing to do (and nothing prepared) when the asker has no bounds.
        if (bounds === null) return result;
        const {ids, drawables, skins, rects} = table;
        for (let i = 0; i < ids.length; i++) {
            const id = ids[i];
            const drawable = drawables[i];
            if (drawable._skin !== skins[i]) {
                // The skin was swapped without the skin setter (some extensions do): do the full check.
                table.source = null;
                table.epoch = -1;
                return null;
            }
            if (id === drawableID || !drawable._visible) continue;
            if (!this.allowPrivateSkinAccess && drawable.skin.private) continue;
            let candidateBounds = rects[i];
            if (candidateBounds === null) {
                // Not prepared since the last change: prepare it now, as the full check would.
                candidateBounds = rects[i] = this._getTouchingCandidateBounds(drawable);
                if (
                    table.epoch !== this._touchingEpoch ||
                    table.changes !== this._touchingChanges ||
                    table.silhouettes !== Silhouette.updateCount
                ) {
                    // Preparing changed something: the table can't be trusted any more.
                    table.source = null;
                    table.epoch = -1;
                    return null;
                }
            }
            if (bounds.intersects(candidateBounds)) {
                result.push({id, drawable, intersection: Rectangle.intersect(bounds, candidateBounds)});
            }
        }
        return result;
    }

    /**
     * Desktop fork (section 190): touching grid. A large list asked about many times in a frame keeps its candidates
     * in a grid (TouchingGrid), so a question compares only the candidates near the asker. Only drawables that changed
     * since the last question are prepared and moved in the grid (_touchingLog); each frame, and after a drawable is
     * created, removed or reordered or a silhouette updated, all are prepared again, as one full check would.
     * @param {int} drawableID - ID for drawable of query.
     * @param {Array<int>} candidateIDs - Candidates for touching query, visible or not.
     * @return {?Array< {id, drawable, intersection} >} the same as _candidatesTouching(drawableID, the visible
     * candidateIDs), or null when the grid can't be used.
     * @private
     */
    _gridCandidatesTouching (drawableID, candidateIDs) {
        const grid = this._askTouchingGrid(candidateIDs);
        if (grid === null) return null;

        // Like _candidatesTouching: nothing to do (and nothing prepared) when the asker has no bounds.
        const bounds = this._touchingBounds(drawableID);
        if (bounds === null) return [];
        if (!this._readyTouchingGrid(grid, candidateIDs)) return null;

        const hits = grid.query(bounds);
        const result = [];
        for (let h = 0; h < hits.length; h++) {
            const i = hits[h];
            const id = grid.ids[i];
            const drawable = grid.drawables[i];
            if (id === drawableID || !drawable._visible) continue;
            if (!this.allowPrivateSkinAccess && drawable.skin.private) continue;
            result.push({id, drawable, intersection: Rectangle.intersect(bounds, grid.rects[i])});
        }
        return result;
    }

    /**
     * Section 422: "touching?" for an asker touching by its hitbox, in a touching grid: hitboxes are compared while the
     * grid is walked, and the walk stops at the first overlap, with no list, order or overlap boxes made. A grid holds
     * only costumes, which touch by their hitboxes, so no pixel loop is left (a candidate that doesn't gives null).
     * @param {int} drawableID - the asker, a costume.
     * @param {Array<int>} candidateIDs - Candidates for touching query, visible or not.
     * @return {?boolean} the answer, or null when the grid can't be used (the grid was asked: don't ask it again).
     * @private
     */
    _gridHitboxTouching (drawableID, candidateIDs) {
        const grid = this._askTouchingGrid(candidateIDs);
        if (grid === null) return null;
        const drawable = this._allDrawables[drawableID];
        // As isTouchingDrawables: an invisible asker or one with its hitbox off touches nothing
        if (!drawable._visible || drawable.pmHitboxOff) return false;
        const bounds = this._touchingBounds(drawableID);
        if (bounds === null) return false;
        if (!this._readyTouchingGrid(grid, candidateIDs)) return null;
        const polygons = drawable.pmHitPolygons();
        if (polygons.length === 0) return false;
        const allowPrivate = this.allowPrivateSkinAccess;
        let other = false;
        const touching = grid.some(bounds, i => {
            const candidate = grid.drawables[i];
            if (grid.ids[i] === drawableID || !candidate._visible) return false;
            if (!allowPrivate && candidate.skin.private) return false;
            if (!usesHitbox(candidate)) {
                other = true;
                return false;
            }
            return !candidate.pmHitboxOff && Hitbox.polygonsOverlap(polygons, candidate.pmHitPolygons());
        });
        return touching || !other ? touching : null;
    }

    /**
     * Desktop fork (sections 190, 420): count a question about a list of candidates and give its touching grid when
     * the list is asked about often enough in this frame to use one.
     * @param {Array<int>} candidateIDs - the list (at least GRID_MIN_CANDIDATES).
     * @param {*} key - what the grid is kept under: the list's first ID, or a name for a list of the renderer's own
     * @return {?TouchingGrid} the grid, not yet brought up to date (_readyTouchingGrid); null: not used now.
     * @private
     */
    _askTouchingGrid (candidateIDs, key = candidateIDs[0]) {
        let grid = this._touchingGrids.get(key);
        if (!grid) {
            // Sprites that are gone leave their grid here; lists are few, so start over now and then.
            if (this._touchingGrids.size >= 64) this._touchingGrids.clear();
            grid = new TouchingGrid();
            this._touchingGrids.set(key, grid);
        }
        if (grid.epoch !== this._touchingEpoch) {
            grid.active = grid.queries >= GRID_MIN_QUERIES;
            grid.queries = 0;
            grid.epoch = this._touchingEpoch;
            grid.unusable = false;
        }
        grid.queries++;
        if (grid.queries >= GRID_MIN_QUERIES) grid.active = true;
        if (!grid.active || grid.unusable) return null;
        if (this._touchingLog === null) this._touchingLog = [];
        return grid;
    }

    /**
     * Desktop fork (sections 190, 420): bring a grid from _askTouchingGrid up to date.
     * @param {TouchingGrid} grid - the grid.
     * @param {Array<int>} candidateIDs - its list.
     * @return {boolean} false if it can't be used (then not for the rest of this frame).
     * @private
     */
    _readyTouchingGrid (grid, candidateIDs) {
        if (!this._syncTouchingGrid(grid, candidateIDs, grid.syncedEpoch === this._touchingEpoch)) {
            grid.unusable = true;
            grid.syncedEpoch = -1;
            return false;
        }
        grid.syncedEpoch = this._touchingEpoch;
        return true;
    }

    /**
     * Bring a touching grid up to date.
     * @param {TouchingGrid} grid - the grid.
     * @param {Array<int>} candidateIDs - its list of candidates.
     * @param {boolean} sameFrame - false if all candidates need preparing again.
     * @return {boolean} false if the grid can't be used.
     * @private
     */
    _syncTouchingGrid (grid, candidateIDs, sameFrame) {
        const log = this._touchingLog;
        // Preparing can change skins, so this goes on until a round changes nothing. Three rounds are plenty.
        for (let round = 0; round < 3; round++) {
            const structure = this._touchingChanges - this._touchingDrawableChanges;
            if (
                sameFrame && round === 0 &&
                grid.source === candidateIDs && grid.length === candidateIDs.length &&
                grid.structure === structure && grid.silhouettes === Silhouette.updateCount &&
                grid.logPosition === log.length
            ) {
                return true;
            }
            const everything = !sameFrame || round > 0 ||
                grid.source !== candidateIDs || grid.length !== candidateIDs.length ||
                grid.structure !== structure || grid.silhouettes !== Silhouette.updateCount;
            if (everything) {
                if (!this._touchingGridListSame(grid, candidateIDs) && !grid.setList(
                    candidateIDs, this._allDrawables, touchingGridSkinKind
                )) {
                    return false;
                }
                grid.source = candidateIDs;
                grid.structure = structure;
                grid.silhouettes = Silhouette.updateCount;
                grid.logPosition = log.length;
                for (let i = 0; i < grid.length; i++) {
                    if (!this._placeInTouchingGrid(grid, i)) return false;
                }
                grid.fitCellSize((this._xRight - this._xLeft) * (this._yTop - this._yBottom));
            } else {
                const end = log.length;
                for (let l = grid.logPosition; l < end; l++) {
                    const drawable = log[l];
                    const i = drawable._id < grid.indexById.length ? grid.indexById[drawable._id] : -1;
                    if (i >= 0 && i < grid.length && grid.drawables[i] === drawable) {
                        if (!this._placeInTouchingGrid(grid, i)) return false;
                    }
                }
                grid.logPosition = end;
            }
            if (
                grid.logPosition === log.length && grid.silhouettes === Silhouette.updateCount &&
                grid.structure === this._touchingChanges - this._touchingDrawableChanges
            ) {
                return true;
            }
        }
        return false;
    }

    /**
     * @param {TouchingGrid} grid - a touching grid.
     * @param {Array<int>} candidateIDs - a list of candidates.
     * @return {boolean} true if the grid already holds this list.
     * @private
     */
    _touchingGridListSame (grid, candidateIDs) {
        const count = candidateIDs.length;
        if (grid.length !== count) return false;
        for (let i = 0; i < count; i++) {
            const id = candidateIDs[count - 1 - i];
            if (grid.ids[i] !== id || grid.drawables[i] !== this._allDrawables[id]) return false;
        }
        return true;
    }

    /**
     * Prepare one candidate and put it in its place in a touching grid.
     * @param {TouchingGrid} grid - the grid.
     * @param {int} i - the candidate's index.
     * @return {boolean} false if the grid can't be used any more.
     * @private
     */
    _placeInTouchingGrid (grid, i) {
        const drawable = grid.drawables[i];
        const skin = drawable.skin;
        if (skin !== grid.skins[i]) {
            if (touchingGridSkinKind(skin) === 2) return false;
            grid.skins[i] = skin;
        }
        if (!skin || skin instanceof TextBubbleSkin || !drawable._visible) {
            grid.remove(i);
            return true;
        }
        grid.place(i, this._getTouchingCandidateBounds(drawable));
        return true;
    }

    /**
     * Update a touching candidate's CPU render attributes and return its bounds, pushed out to integers. If a
     * drawable extends out into half a pixel, that half-pixel still needs to be tested. Plus, in some areas we
     * construct another rectangle from the union of these, and iterate over its pixels (width * height). Turns out
     * that doesn't work so well when the width/height aren't integers.
     * Cached: when many sprites ask a touching question in the same frame, each candidate is prepared once and its
     * bounds are reused, until the candidate changes (see Drawable._touchingCacheEpoch) or the next frame. Preparing
     * again is only skipped for SVG and bitmap skins whose silhouette has not changed since, because then it would
     * change nothing; other skins (pen, text, ...) are prepared every time, as before.
     * Do not modify the returned Rectangle.
     * @param {Drawable} drawable - a candidate with a skin.
     * @return {Rectangle} the candidate's bounds.
     * @private
     */
    _getTouchingCandidateBounds (drawable) {
        const skin = drawable.skin;
        // Section 422: a costume touches by its hitbox (touchTest reads its shapes, also in the pixel loop), so its
        // box comes from its shapes alone: no silhouette is made or updated for it, and its box stays valid while
        // its shapes are the same array
        if ((skin.constructor === SVGSkin || skin.constructor === BitmapSkin) && !this.pmNoHitboxBoxes) {
            const polygons = drawable.pmHitPolygons();
            if (polygons.length > 0) {
                if (
                    drawable._touchingCacheEpoch !== this._touchingEpoch ||
                    drawable._touchingCachePolygons !== polygons
                ) {
                    const box = Hitbox.polygonsBox(polygons);
                    drawable._touchingCacheBounds.initFromBounds(box[0], box[2], box[1], box[3]);
                    drawable._touchingCacheBounds.snapToInt();
                    drawable._touchingCacheEpoch = this._touchingEpoch;
                    drawable._touchingCachePolygons = polygons;
                }
                return drawable._touchingCacheBounds;
            }
        }
        if (drawable._touchingCachePolygons !== null) {
            // Its box came from shapes it no longer has: work it out again below
            drawable._touchingCachePolygons = null;
            drawable._touchingCacheEpoch = -1;
        }
        if (
            drawable._touchingCacheEpoch !== this._touchingEpoch ||
            (skin.constructor !== SVGSkin && skin.constructor !== BitmapSkin) ||
            drawable._touchingCacheSilhouette !== skin._silhouette ||
            !skin._silhouette ||
            drawable._touchingCacheSilhouetteCount !== skin._silhouette._updateCount
        ) {
            drawable.updateCPURenderAttributes();
            // Preparing can alter the skin (and clear this cache entry), so the bounds are read afterwards.
            if (drawable._touchingCacheEpoch !== this._touchingEpoch) {
                this._pmTouchingBoundsOf(drawable, drawable._touchingCacheBounds).snapToInt();
                drawable._touchingCacheEpoch = this._touchingEpoch;
            }
            drawable._touchingCacheSilhouette = skin._silhouette;
            drawable._touchingCacheSilhouetteCount = skin._silhouette ? skin._silhouette._updateCount : -1;
        }
        return drawable._touchingCacheBounds;
    }

    /**
     * Helper to get the union bounds from a set of candidates returned from the above method
     * @private
     * @param {Array<object>} candidates info from _candidatesTouching
     * @return {Rectangle} the outer bounding box union
     */
    _candidatesBounds (candidates) {
        return candidates.reduce((memo, {intersection}) => {
            if (!memo) return intersection;
            // store the union of the two rectangles in our static rectangle instance
            return Rectangle.union(memo, intersection, __candidatesBounds);
        }, null);
    }

    /**
     * Update a drawable's skin.
     * @param {number} drawableID The drawable's id.
     * @param {number} skinId The skin to update to.
     */
    updateDrawableSkinId (drawableID, skinId) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        const skin = this._allSkins[skinId];
        // Desktop fork (section 164): a skin that was put off is made now. An SVG's image always loads a moment later:
        // until then the drawable keeps showing what it shows, not nothing.
        if (skin && skin.pmReady) skin.pmReady();
        // Desktop fork (section 165): for the memory budget
        if (skin) skin.pmLastUsed = this.pmClock;
        drawable.pmHeldSkin = null;
        if (skin && skin.pmLoading && drawable.skin) {
            drawable.pmHeldSkin = skin;
            skin.pmWhenLoaded(() => {
                if (drawable.pmHeldSkin !== skin) return;
                drawable.pmHeldSkin = null;
                drawable.skin = skin;
                this.dirty = true;
            });
            return;
        }
        drawable.skin = skin;
    }

    /**
     * Update a drawable's position.
     * @param {number} drawableID The drawable's id.
     * @param {Array.<number>} position The new position.
     */
    updateDrawablePosition (drawableID, position) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updatePosition(position);
    }

    /**
     * Update a drawable's direction.
     * @param {number} drawableID The drawable's id.
     * @param {number} direction A new direction.
     */
    updateDrawableDirection (drawableID, direction) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateDirection(direction);
    }

    /**
     * Update a drawable's scale.
     * @param {number} drawableID The drawable's id.
     * @param {Array.<number>} scale A new scale.
     */
    updateDrawableScale (drawableID, scale) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateScale(scale);
    }

    /**
     * Update a drawable's direction and scale together.
     * @param {number} drawableID The drawable's id.
     * @param {number} direction A new direction.
     * @param {Array.<number>} scale A new scale.
     * @param {Array.<number>} translate A new translation.
     */
    updateDrawableDirectionScale (drawableID, direction, scale, translate) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateDirection(direction);
        drawable.updateScale(scale);
        if (translate) drawable.updateTransform(translate);
    }

    /**
     * Update a drawable's visibility.
     * @param {number} drawableID The drawable's id.
     * @param {boolean} visible Will the drawable be visible?
     */
    updateDrawableVisible (drawableID, visible) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateVisible(visible);
    }

    /**
     * Update a drawable's visual effect.
     * @param {number} drawableID The drawable's id.
     * @param {string} effectName The effect to change.
     * @param {number} value A new effect value.
     */
    updateDrawableEffect (drawableID, effectName, value) {
        const drawable = this._allDrawables[drawableID];
        // TODO: https://github.com/LLK/scratch-vm/issues/2288
        if (!drawable) return;
        drawable.updateEffect(effectName, value);
    }

    /**
     * Update the position, direction, scale, or effect properties of this Drawable.
     * @deprecated Use specific updateDrawable* methods instead.
     * @param {int} drawableID The ID of the Drawable to update.
     * @param {object.<string,*>} properties The new property values to set.
     */
    updateDrawableProperties (drawableID, properties) {
        const drawable = this._allDrawables[drawableID];
        if (!drawable) {
            /**
             * @todo(https://github.com/LLK/scratch-vm/issues/2288) fix whatever's wrong in the VM which causes this, then add a warning or throw here.
             * Right now this happens so much on some projects that a warning or exception here can hang the browser.
             */
            return;
        }
        if ('skinId' in properties) this.updateDrawableSkinId(drawableID, properties.skinId);
        drawable.updateProperties(properties);
    }

    /**
     * Clear a pen layer.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     */
    penClear (penSkinID) {
        const penClearHooks = this.pmPenClearHooks;
        for (let i = 0; i < penClearHooks.length; i++) penClearHooks[i](penSkinID);
        this.dirty = true;
        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];
        skin.clear();
    }

    /**
     * Draw a point on a pen layer.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     * @param {PenAttributes} penAttributes - how the point should be drawn.
     * @param {number} x - the X coordinate of the point to draw.
     * @param {number} y - the Y coordinate of the point to draw.
     */
    penPoint (penSkinID, penAttributes, x, y) {
        this.dirty = true;
        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];
        skin.drawPoint(penAttributes, x, y);
    }

    /**
     * Draw a line on a pen layer.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     * @param {PenAttributes} penAttributes - how the line should be drawn.
     * @param {number} x0 - the X coordinate of the beginning of the line.
     * @param {number} y0 - the Y coordinate of the beginning of the line.
     * @param {number} x1 - the X coordinate of the end of the line.
     * @param {number} y1 - the Y coordinate of the end of the line.
     */
    penLine (penSkinID, penAttributes, x0, y0, x1, y1) {
        this.dirty = true;
        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];
        skin.drawLine(penAttributes, x0, y0, x1, y1);
    }

    /**
     * Stamp a Drawable onto a pen layer.
     * @param {int} penSkinID - the unique ID of a Pen Skin.
     * @param {int} stampID - the unique ID of the Drawable to use as the stamp.
     */
    penStamp (penSkinID, stampID) {
        this.dirty = true;
        const stampDrawable = this._allDrawables[stampID];
        if (!stampDrawable) return;

        // TW: The bounds will be snapped later
        const bounds = this._unsnappedTouchingBounds(stampID);
        if (!bounds) return;

        this._doExitDrawRegion();

        const skin = /** @type {PenSkin} */ this._allSkins[penSkinID];

        const gl = this._gl;
        twgl.bindFramebufferInfo(gl, skin._framebuffer);

        // Limit size of viewport to the bounds around the stamp Drawable and create the projection matrix for the draw.
        // TW: We upscale the "stage space" to "screen space" and then snap the coordinates so that tiled projects
        // don't have seems between sprites.
        const quality = skin.renderQuality;
        bounds.left *= quality;
        bounds.right *= quality;
        bounds.top *= quality;
        bounds.bottom *= quality;
        bounds.snapToInt();
        gl.viewport(
            this._nativeSize[0] * 0.5 * quality + bounds.left,
            this._nativeSize[1] * 0.5 * quality - bounds.top,
            bounds.width, bounds.height
        );
        const projection = twgl.m4.ortho(
            // TW: We have to convert the snapped "screen-space" back to "stage-space" for rendering.
            bounds.left / quality, bounds.right / quality,
            bounds.top / quality, bounds.bottom / quality,
            -1, 1
        );

        // Draw the stamped sprite onto the PenSkin's framebuffer.
        this._drawThese([stampID], ShaderManager.DRAW_MODE.default, projection, {
            ignoreVisibility: true,
            framebufferWidth: this._nativeSize[0] * quality,
            framebufferHeight: this._nativeSize[1] * quality,
            drawModes: {
                toCanvas: false, width: skin._framebuffer.width, height: skin._framebuffer.height, flipY: true
            }
        });
        skin._silhouetteDirty = true;
    }

    /* ******
     * Truly internal functions: these support the functions above.
     ********/

    /**
     * Build geometry (vertex and index) buffers.
     * @private
     */
    _createGeometry () {
        const quad = {
            a_position: {
                numComponents: 2,
                data: [
                    -0.5, -0.5, 0.5, -0.5, -0.5, 0.5, -0.5, 0.5, 0.5, -0.5, 0.5, 0.5
                ]
            },
            a_texCoord: {
                numComponents: 2,
                data: [1, 0, 0, 0, 1, 1, 1, 1, 0, 0, 0, 1]
            }
        };
        this._bufferInfo = twgl.createBufferInfoFromArrays(this._gl, quad);
    }

    /**
     * Respond to a change in the "native" rendering size. The native size is used by buffers which are fixed in size
     * regardless of the size of the main render target. This includes the buffers used for queries such as picking and
     * color-touching. The fixed size allows (more) consistent behavior across devices and presentation modes.
     * @param {object} event - The change event.
     * @private
     */
    onNativeSizeChanged (event) {
        this.dirty = true;
        const [width, height] = event.newSize;

        const gl = this._gl;
        const attachments = [{format: gl.RGBA}, {format: gl.DEPTH_STENCIL}];

        if (!this._pickBufferInfo) {
            this._pickBufferInfo = twgl.createFramebufferInfo(
                gl, attachments, MAX_TOUCH_SIZE[0], MAX_TOUCH_SIZE[1]
            );
        }

        /** @todo should we create this on demand to save memory? */
        // A 480x360 32-bpp buffer is 675 KiB.
        if (this._queryBufferInfo) {
            twgl.resizeFramebufferInfo(
                gl, this._queryBufferInfo,
                attachments, width, height
            );
        } else {
            this._queryBufferInfo = twgl.createFramebufferInfo(
                gl, attachments, width, height
            );
        }
    }

    /**
     * Enter a draw region.
     *
     * A draw region is where multiple draw operations are performed with the
     * same GL state. WebGL performs poorly when it changes state like blend
     * mode. Marking a collection of state values as a "region" the renderer
     * can skip superfluous extra state calls when it is already in that
     * region. Since one region may be entered from within another a exit
     * handle can also be registered that is called when a new region is about
     * to be entered to restore a common inbetween state.
     *
     * @param {any} regionId - id of the region to enter
     * @param {function} enter - handle to call when first entering a region
     * @param {function} exit - handle to call when leaving a region
     */
    enterDrawRegion (regionId, enter = regionId.enter, exit = regionId.exit) {
        if (this._regionId !== regionId) {
            this._doExitDrawRegion();
            this._regionId = regionId;
            enter();
            this._exitRegion = exit;
        }
    }

    /**
     * Forcefully exit the current region returning to a common inbetween GL
     * state.
     */
    _doExitDrawRegion () {
        if (this._exitRegion !== null) this._exitRegion();
        this._exitRegion = null;
        this._regionId = null;
    }

    /**
     * Draw a set of Drawables, by drawable ID
     * @param {Array<int>} drawables The Drawable IDs to draw, possibly this._drawList.
     * @param {ShaderManager.DRAW_MODE} drawMode Draw normally, silhouette, etc.
     * @param {module:twgl/m4.Mat4} projection The projection matrix to use.
     * @param {object} [opts] Options for drawing
     * @param {idFilterFunc} opts.filter An optional filter function.
     * @param {object.<string,*>} opts.extraUniforms Extra uniforms for the shaders.
     * @param {int} opts.effectMask Bitmask for effects to allow
     * @param {boolean} opts.ignoreVisibility Draw all, despite visibility (e.g. stamping, touching color)
     * @param {int} opts.framebufferWidth The width of the framebuffer being drawn onto. Defaults to "native" width
     * @param {int} opts.framebufferHeight The height of the framebuffer being drawn onto. Defaults to "native" height
     * @param {boolean} opts.skipPrivateSkins Do not draw private skins.
     * @private
     */
    _drawThese (drawables, drawMode, projection, opts = {}) {
        const gl = this._gl;
        let currentShader = null;

        const halfNativeSizeX = this._nativeSize[0] / 2;
        const halfNativeSizeY = this._nativeSize[1] / 2;

        const framebufferSpaceScaleDiffers =
            'framebufferWidth' in opts &&
            'framebufferHeight' in opts &&
            opts.framebufferWidth !== this._nativeSize[0] &&
            opts.framebufferHeight !== this._nativeSize[1];
        const framebufferScale = [0, 0];
        // Section 427: drawing through the camera: what is seen (world box) and the zoom (skins drawn finer)
        const cullBox = opts.pmCullBox || null;
        const zoom = opts.pmZoom || 1;
        const zoomScale = [0, 0];
        const viewMoved = this._pmView !== null;

        // Desktop fork (section 120): clip boxes and blend modes, only when drawing the stage or stamping
        const drawModes = opts.drawModes || null;
        let drawModesSet = false;

        // Desktop fork (section 163): runs of neighbouring drawables with the same texture and no effects are drawn
        // with one instanced call, only when drawing the stage. The order stays the same, so the picture does too.
        const batching = drawMode === ShaderManager.DRAW_MODE.default && drawModes !== null && drawModes.toCanvas === true &&
            !opts.extraUniforms && !this.pmNoBatchedDraw && typeof gl.drawArraysInstanced === 'function';
        const batch = this._pmBatch;
        let batchCount = 0;
        let batchTexture = null;
        let batchNearest = false;

        const drawOne = (drawable, drawableScale, effectBits) => {
            const uniforms = {};
            const newShader = this._shaderManager.getShader(drawMode, effectBits);

            // Manually perform region check. Do not create functions inside a
            // loop.
            if (this._regionId !== newShader) {
                this._doExitDrawRegion();
                this._regionId = newShader;

                currentShader = newShader;
                gl.useProgram(currentShader.program);
                twgl.setBuffersAndAttributes(gl, currentShader, this._bufferInfo);
                Object.assign(uniforms, {
                    u_projectionMatrix: projection
                });
            }

            drawable.uniformApplied = true;
            Object.assign(
                uniforms, drawable.skin.getUniforms(drawableScale), drawable.getUniforms()
            );

            // Apply extra uniforms after the Drawable's, to allow overwriting.
            if (opts.extraUniforms) Object.assign(uniforms, opts.extraUniforms);

            if (uniforms.u_skin) {
                twgl.setTextureParameters(gl, uniforms.u_skin,
                    pmFilterParams(gl, uniforms.u_skin, drawable.skin.useNearest(drawableScale, drawable)));
            }

            if (drawModes !== null && (drawModesSet || drawable.clipbox !== null || drawable.blendMode !== null)) {
                drawModesSet = DrawModes.apply(gl, drawable.clipbox, drawable.blendMode, drawModes, this._nativeSize);
            }

            twgl.setUniforms(currentShader, uniforms);
            twgl.drawBufferInfo(gl, this._bufferInfo, gl.TRIANGLES);
        };

        // Desktop fork (section 419): a tilemap, one draw per chunk on screen (pm-tilemap.js)
        const drawTilemap = (drawable, drawableScale, effectBits) => {
            const skin = drawable.skin;
            drawable.uniformApplied = true;
            const uniforms = Object.assign({u_projectionMatrix: projection},
                skin.getUniforms(drawableScale), drawable.getUniforms());
            if (opts.extraUniforms) Object.assign(uniforms, opts.extraUniforms);
            const count = skin.pmVisibleChunks(gl, uniforms.u_modelMatrix, projection);
            if (count === 0) return;
            const shader = this._shaderManager.getShader(drawMode, effectBits, true);
            this._doExitDrawRegion();
            this._regionId = shader;
            currentShader = shader;
            gl.useProgram(shader.program);
            twgl.setBuffersAndAttributes(gl, shader, this._bufferInfo);
            twgl.setTextureParameters(gl, uniforms.u_skin, skin.pmTilesetFilter(gl));
            if (drawModes !== null && (drawModesSet || drawable.clipbox !== null || drawable.blendMode !== null)) {
                drawModesSet = DrawModes.apply(gl, drawable.clipbox, drawable.blendMode, drawModes, this._nativeSize);
            }
            twgl.setUniforms(shader, uniforms);
            const chunk = this._pmChunkUniforms;
            for (let i = 0; i < count; i++) {
                chunk.u_tileIndex = skin.pmChunkTextures[i];
                chunk.u_modelMatrix = skin.pmChunkMatrices[i];
                twgl.setUniforms(shader, chunk);
                twgl.drawBufferInfo(gl, this._bufferInfo, gl.TRIANGLES);
            }
        };

        const flushBatch = () => {
            const count = batchCount;
            batchCount = 0;
            if (count < BATCH_MIN) {
                for (let i = 0; i < count; i++) drawOne(batch.drawables[i], batch.scales[i], 0);
                return;
            }
            currentShader = this._drawBatch(count, batchTexture, batchNearest, projection);
        };

        const numDrawables = drawables.length;
        for (let drawableIndex = 0; drawableIndex < numDrawables; ++drawableIndex) {
            const drawableID = drawables[drawableIndex];

            // If we have a filter, check whether the ID fails
            if (opts.filter && !opts.filter(drawableID)) continue;

            const drawable = this._allDrawables[drawableID];
            if (!drawable) continue;

            if (!this.renderOffscreen && drawable.uniformApplied) {
                if (drawMode === ShaderManager.DRAW_MODE.default && drawable.skin) {
                    // If rotationCenterDirty or skinScaleDirty is dirty, then set _calculateTransform first
                    // because _rotationAdjusted and _skinScale    needs to call _calculateTransform before using
                    let uniformHasBeenSet = false;
                    if (drawable.transformBeforeCheckViewport()) {
                        drawable.getUniforms();
                        uniformHasBeenSet = true;
                    }

                    // section 427: a world drawable against the box the camera sees; fixed ones against the
                    // stage (their position is a screen one), not at all in a draw that does not go through the
                    // camera (stamps): there they are not where their position says
                    if (cullBox !== null && !drawable._pmFixed) {
                        if (!drawable.inViewport(cullBox[0], cullBox[1], cullBox[2], cullBox[3])) continue;
                    } else if (!(viewMoved && drawable._pmFixed && cullBox === null) &&
                        !drawable.inViewport(-halfNativeSizeX, halfNativeSizeX, -halfNativeSizeY, halfNativeSizeY)) {
                        continue;
                    }
                    // If unconfirm was not set before
                    if (!uniformHasBeenSet) drawable.getUniforms();
                } else {
                    drawable.getUniforms();
                }
            }

            // Hidden drawables (e.g., by a "hide" block) are not drawn unless
            // the ignoreVisibility flag is used (e.g. for stamping).
            if (!drawable.getVisible() && !opts.ignoreVisibility) continue;

            // drawableScale is the "framebuffer-pixel-space" scale of the drawable, as percentages of the drawable's
            // "native size" (so 100 = same as skin's "native size", 200 = twice "native size").
            // If the framebuffer dimensions are the same as the stage's "native" size, there's no need to calculate it.
            // Desktop fork (sections 169, 173): the getter and a new array here made 3 arrays per sprite per frame; skins only read this during the call.
            let drawableScale = drawable._scale;
            if (framebufferSpaceScaleDiffers) {
                framebufferScale[0] = (drawableScale[0] * opts.framebufferWidth) / this._nativeSize[0];
                framebufferScale[1] = (drawableScale[1] * opts.framebufferHeight) / this._nativeSize[1];
                drawableScale = framebufferScale;
            }
            if (zoom !== 1 && !drawable._pmFixed) { // section 427
                zoomScale[0] = drawableScale[0] * zoom;
                zoomScale[1] = drawableScale[1] * zoom;
                drawableScale = zoomScale;
            }
            const drawableTransform = drawable.transform || __noTransform;

            // If the skin or texture isn't ready yet, skip it.
            if (
                !drawable.skin ||
                !drawable.skin.getTexture(drawableScale, drawableTransform)
            ) {
                continue;
            }

            // Skip private skins, if requested.
            if (opts.skipPrivateSkins && drawable.skin.private) continue;

            let effectBits = drawable.enabledEffects;
            effectBits &= Object.prototype.hasOwnProperty.call(opts, 'effectMask')
                ? opts.effectMask : effectBits;
            if (drawable.skin.pmTilemap === true) {
                if (batchCount > 0) flushBatch();
                drawTilemap(drawable, drawableScale, effectBits);
                continue;
            }
            if (batching && effectBits === 0 && !drawModesSet && drawable.clipbox === null && drawable.blendMode === null &&
                drawable.skin.getUniforms === Skin.prototype.getUniforms) {
                const texture = drawable.skin.getTexture(drawableScale);
                const nearest = drawable.skin.useNearest(drawableScale, drawable);
                if (batchCount > 0 && (texture !== batchTexture || nearest !== batchNearest)) flushBatch();
                batchTexture = texture;
                batchNearest = nearest;
                drawable.uniformApplied = true;
                const matrix = drawable.getUniforms().u_modelMatrix;
                if ((batchCount + 1) * 6 > batch.data.length) {
                    const grown = new Float32Array(batch.data.length * 2);
                    grown.set(batch.data);
                    batch.data = grown;
                }
                const data = batch.data;
                const offset = batchCount * 6;
                data[offset] = matrix[0];
                data[offset + 1] = matrix[1];
                data[offset + 2] = matrix[4];
                data[offset + 3] = matrix[5];
                data[offset + 4] = matrix[12];
                data[offset + 5] = matrix[13];
                // Desktop fork (section 173): read only for a run too short to batch, so not grown to every sprite each frame.
                // A copy, since drawableScale is reused for the next sprite.
                if (batchCount < BATCH_MIN) {
                    batch.drawables[batchCount] = drawable;
                    batch.scales[batchCount] = [drawableScale[0], drawableScale[1]];
                }
                batchCount++;
                continue;
            }

            if (batchCount > 0) flushBatch();
            drawOne(drawable, drawableScale, effectBits);
        }
        if (batchCount > 0) flushBatch();
        if (drawModesSet) DrawModes.reset(gl);

        this._regionId = null;
        batch.drawables.length = 0;
        batch.scales.length = 0;
    }

    /**
     * Desktop fork (section 163): draw the first `count` collected drawables with one instanced call.
     * @param {int} count How many.
     * @param {WebGLTexture} texture Their texture.
     * @param {boolean} nearest Whether it is sampled with nearest-neighbour.
     * @param {module:twgl/m4.Mat4} projection The projection matrix to use.
     * @return {ProgramInfo} The shader now in use.
     * @private
     */
    _drawBatch (count, texture, nearest, projection) {
        const gl = this._gl;
        const batch = this._pmBatch;
        const shader = this._shaderManager.getShader(ShaderManager.DRAW_MODE.batched, 0);
        this._doExitDrawRegion();
        this._regionId = shader;
        // always, since a skin's getTexture may have used the shared context since the last draw
        gl.useProgram(shader.program);
        twgl.setBuffersAndAttributes(gl, shader, this._bufferInfo);
        twgl.setTextureParameters(gl, texture, pmFilterParams(gl, texture, nearest));
        twgl.setUniforms(shader, {u_projectionMatrix: projection, u_skin: texture});

        if (!batch.buffer) batch.buffer = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, batch.buffer);
        gl.bufferData(gl.ARRAY_BUFFER, batch.data, gl.STREAM_DRAW, 0, count * 6);
        for (let i = 0; i < 3; i++) {
            const location = gl.getAttribLocation(shader.program, `a_m${i}`);
            gl.enableVertexAttribArray(location);
            gl.vertexAttribPointer(location, 2, gl.FLOAT, false, 24, i * 8);
            gl.vertexAttribDivisor(location, 1);
        }
        gl.drawArraysInstanced(gl.TRIANGLES, 0, this._bufferInfo.numElements, count);
        // the context is shared with the other shaders and with extensions
        for (let i = 0; i < 3; i++) {
            const location = gl.getAttribLocation(shader.program, `a_m${i}`);
            gl.vertexAttribDivisor(location, 0);
            gl.disableVertexAttribArray(location);
        }
        return shader;
    }

    /**
     * Get the convex hull points for a particular Drawable.
     * To do this, calculate it based on the drawable's Silhouette.
     * @param {int} drawableID The Drawable IDs calculate convex hull for.
     * @return {Array<Array<number>>} points Convex hull points, as [[x, y], ...]
     */
    _getConvexHullPointsForDrawable (drawableID) {
        const drawable = this._allDrawables[drawableID];

        const [width, height] = drawable.skin.size;
        // No points in the hull if invisible or size is 0.
        if (!drawable.getVisible() || width === 0 || height === 0) return [];

        drawable.updateCPURenderAttributes();

        // Desktop fork (section 373): a costume's outline is kept on its skin and shared by every drawable showing it
        // without an effect that changes its shape (touching works it out for each costume that touches).
        const skin = drawable.skin;
        const silhouette = skin._silhouette;
        const cacheable = (drawable.enabledEffects & SHAPE_EFFECTS) === 0 && !!silhouette &&
            (skin.constructor === SVGSkin || skin.constructor === BitmapSkin);
        if (cacheable) {
            const kept = skin._pmHull;
            if (kept && kept.silhouette === silhouette && kept.count === silhouette._updateCount &&
                kept.width === width && kept.height === height) return kept.points;
        }

        /**
         * Return the determinant of two vectors, the vector from A to B and the vector from A to C.
         *
         * The determinant is useful in this case to know if AC is counter-clockwise from AB.
         * A positive value means that AC is counter-clockwise from AB. A negative value means AC is clockwise from AB.
         *
         * @param {Float32Array} A A 2d vector in space.
         * @param {Float32Array} B A 2d vector in space.
         * @param {Float32Array} C A 2d vector in space.
         * @return {number} Greater than 0 if counter clockwise, less than if clockwise, 0 if all points are on a line.
         */
        const determinant = function (A, B, C) {
            // AB = B - A
            // AC = C - A
            // det (AB BC) = AB0 * AC1 - AB1 * AC0
            return (B[0] - A[0]) * (C[1] - A[1]) - (B[1] - A[1]) * (C[0] - A[0]);
        };

        // This algorithm for calculating the convex hull somewhat resembles the monotone chain algorithm.
        // The main difference is that instead of sorting the points by x-coordinate, and y-coordinate in case of ties,
        // it goes through them by y-coordinate in the outer loop and x-coordinate in the inner loop.
        // This gives us "left" and "right" hulls, whereas the monotone chain algorithm gives "top" and "bottom" hulls.
        // Adapted from https://github.com/LLK/scratch-flash/blob/dcbeeb59d44c3be911545dfe54d46a32404f8e69/src/scratch/ScratchCostume.as#L369-L413

        const leftHull = [];
        const rightHull = [];

        // While convex hull algorithms usually push and pop values from the list of hull points,
        // here, we keep indices for the "last" point in each array. Any points past these indices are ignored.
        // This is functionally equivalent to pushing and popping from a "stack" of hull points.
        let leftEndPointIndex = -1;
        let rightEndPointIndex = -1;

        const _pixelPos = twgl.v3.create();
        const _effectPos = twgl.v3.create();

        let currentPoint;

        // *Not* Scratch Space-- +y is bottom
        // Loop over all rows of pixels, starting at the top
        for (let y = 0; y < height; y++) {
            _pixelPos[1] = y / height;

            // We start at the leftmost point, then go rightwards until we hit an opaque pixel
            let x = 0;
            for (; x < width; x++) {
                _pixelPos[0] = x / width;
                EffectTransform.transformPoint(drawable, _pixelPos, _effectPos);
                if (drawable.skin.isTouchingLinear(_effectPos)) {
                    currentPoint = [x, y];
                    break;
                }
            }

            // If we managed to loop all the way through, there are no opaque pixels on this row. Go to the next one
            if (x >= width) continue;

            // Because leftEndPointIndex is initialized to -1, this is skipped for the first two rows.
            // It runs only when there are enough points in the left hull to make at least one line.
            // If appending the current point to the left hull makes a counter-clockwise turn,
            // we want to append the current point. Otherwise, we decrement the index of the "last" hull point until the
            // current point makes a counter-clockwise turn.
            // This decrementing has the same effect as popping from the point list, but is hopefully faster.
            while (leftEndPointIndex > 0) {
                if (
                    determinant(
                        leftHull[leftEndPointIndex],
                        leftHull[leftEndPointIndex - 1],
                        currentPoint
                    ) > 0
                ) {
                    break;
                } else {
                    // leftHull.pop();
                    --leftEndPointIndex;
                }
            }

            // This has the same effect as pushing to the point list.
            // This "list head pointer" coding style leaves excess points dangling at the end of the list,
            // but that doesn't matter; we simply won't copy them over to the final hull.

            // leftHull.push(currentPoint);
            leftHull[++leftEndPointIndex] = currentPoint;

            // Now we repeat the process for the right side, looking leftwards for a pixel.
            for (x = width - 1; x >= 0; x--) {
                _pixelPos[0] = x / width;
                EffectTransform.transformPoint(drawable, _pixelPos, _effectPos);
                if (drawable.skin.isTouchingLinear(_effectPos)) {
                    currentPoint = [x, y];
                    break;
                }
            }

            // Because we're coming at this from the right, it goes clockwise this time.
            while (rightEndPointIndex > 0) {
                if (
                    determinant(
                        rightHull[rightEndPointIndex],
                        rightHull[rightEndPointIndex - 1],
                        currentPoint
                    ) < 0
                ) {
                    break;
                } else {
                    --rightEndPointIndex;
                }
            }

            rightHull[++rightEndPointIndex] = currentPoint;
        }

        // Start off "hullPoints" with the left hull points.
        const hullPoints = leftHull;
        // This is where we get rid of those dangling extra points.
        hullPoints.length = leftEndPointIndex + 1;
        // Add points from the right side in reverse order so all points are ordered clockwise.
        for (let j = rightEndPointIndex; j >= 0; --j) {
            hullPoints.push(rightHull[j]);
        }

        // Simplify boundary points using hull.js.
        // TODO: Remove this; this algorithm already generates convex hulls.
        const points = hull(hullPoints, Infinity);
        if (cacheable) skin._pmHull = {silhouette, count: silhouette._updateCount, width, height, points};
        return points;
    }

    /**
     * @callback RenderWebGL#snapshotCallback
     * @param {string} dataURI Data URI of the snapshot of the renderer
     */

    /**
     * @param {snapshotCallback} callback Function called in the next frame with the snapshot data
     */
    requestSnapshot (callback) {
        this.dirty = true;
        this._snapshotCallbacks.push(callback);
    }

    getBubbleDefaults () {
        const bubble = new TextBubbleSkin();
        const props = bubble.getAllProps();
        bubble.dispose();
        return props;
    }

    getPenDrawableId () {
        return this._allDrawables.findIndex(
            drawable => drawable._skin._id === this._penSkinId
        );
    }

    /**
     * Update the list of custom fonts. These fonts will be added to the DOM.
     * SEURITY CONSIDERATIONS: It is the caller's responsibility to ensure that the @font-face
     * statements do not contain malicious styles.
     * @param {Record<string, string>} customFonts Maps full font families (with fallbacks) to @font-face statements.
     */
    setCustomFonts (customFonts) {
        this.customFonts = customFonts;
        const css = Object.values(customFonts).join('\n');

        if (css.length) {
            if (!this._customFontStyles) {
                this._customFontStyles = document.createElement('style');
                this._customFontStyles.className = 'renderer-custom-fonts';
                document.head.appendChild(this._customFontStyles);
            }
            this._customFontStyles.textContent = css;
        } else if (this._customFontStyles) {
            this._customFontStyles.remove();
            this._customFontStyles = null;
        }
    }
}

// i want to know who added this XD

// :3
RenderWebGL.prototype.canHazPixels =
    RenderWebGL.prototype.extractDrawableScreenSpace;

/**
 * WebGL powerPreference used for future RenderWebGL instances.
 * The power preference of a renderer cannot be changed after instantiation.
 * @type {'default'|'high-performance'|'low-power'}
 */
RenderWebGL.powerPreference = 'default';

module.exports = RenderWebGL;
