// Desktop fork (section 419): native tilemaps for the VM's Tilemaps extension (pmTilemap).
// A TilemapSkin draws a tile layer the extension keeps (its `TileLayer`, read here, never written): one draw call per
// chunk of chunkSize x chunkSize tiles on screen, with the sprite shader built with TILEMAP: each pixel looks its tile up
// in the chunk's index texture (R, G: tile number, 0 = empty; B: turn bits) and samples that tile of the tileset, a
// costume's own skin (shared with the sprites that wear it, so nothing is copied and edits to the costume show at once).
// The layer, as the renderer reads it:
//   chunkSize, chunks (Map key -> chunk {key, cx, cy, data: Uint8Array RGBA per tile, count of tiles set, version}),
//   bounds (null or the chunk rectangle {x0, y0, x1, y1} of every chunk with tiles), serial (changes when chunks are
//   added or removed), tileAt(column, row) (tile number | turn << 16).
// Turn bits, applied in this order: 4 swaps the tile's x and y, 2 flips it upside down, 1 flips it left-right.
// Section 424: animated tiles. A frame table (FRAMES_SIZE x FRAMES_SIZE texels, one per tile number, R, G = frame)
// gives each tile number the frame it shows, added to it before the tileset is read: set by the VM only when a frame
// changes (setTileFrame), sent to the graphics card one texel each, read by the shader only while a frame is not 0.
// Touching reads the same frames; reported tile numbers (pmTileAt, rays) stay the ones placed.
// Section 425: solid tiles. The layer's isSolid(number) says which placed tile numbers are solid (all until the project
// says otherwise): touching the map, rays and "move out of" (pmPush) see only solid tiles; touching a tile number
// (RenderWebGL.pmTilesTouched) and colors see every tile.
// Section 431: tile hitboxes. A tile touches, pushes and stops rays by its own shapes: the parts of the tileset
// costume's own hitbox shapes (hitbox mode in the costume editor) inside the tile's cell, turned with the tile; a tile
// with no shape in its cell (or a tileset with an automatic hitbox) is a whole square. No pixels are read.
// Section 433: joined tiles. Touching the map and "move out of" use the solid tiles' shapes joined per chunk (_chunkPieces):
// two shapes that share one whole side become one when the joined shape has no inward corner (a row of squares a
// long box, equal rows one rectangle, a half-square triangle lying on a square one slope), so fewer shapes are tested
// and nothing catches on the seams inside a piece. Kept per chunk until its tiles, the solid tile numbers
// (layer.solidVersion), the shown frames or the tileset's shapes change; the layer gives chunks by chunkAt(cx, cy).
const twgl = require('twgl.js');

const Skin = require('./Skin');
const Hitbox = require('./pm-hitbox');

const __tilesetPoint = twgl.v3.create();
const __pushSquare = [0, 0, 0, 0, 0, 0, 0, 0];
const __tileRayHit = [0, 0, 0];
// Section 431: a sliver left by clipping a shape to a tile cell (tile units squared) is dropped
const MIN_TILE_AREA = 1e-6;

/**
 * Section 431: clip a convex polygon (flat [x0, y0, ...]) to the square 0..1 x 0..1 (Sutherland-Hodgman).
 * @param {Array<number>} p - the polygon
 * @returns {Array<number>} the part inside (fewer than 3 points: nothing)
 */
const clipToCell = p => {
    let points = p;
    for (let edge = 0; edge < 4; edge++) {
        const axis = edge & 1;
        const low = edge < 2;
        const inside = k => (low ? points[k + axis] >= 0 : points[k + axis] <= 1);
        const out = [];
        const n = points.length;
        for (let i = 0; i < n; i += 2) {
            const j = (i + 2) % n;
            const a = inside(i);
            const b = inside(j);
            if (a) out.push(points[i], points[i + 1]);
            if (a !== b) {
                const edgeValue = low ? 0 : 1;
                const t = (edgeValue - points[i + axis]) / (points[j + axis] - points[i + axis]);
                out.push(points[i] + ((points[j] - points[i]) * t), points[i + 1] + ((points[j + 1] - points[i + 1]) * t));
            }
        }
        points = out;
        if (points.length < 6) return [];
    }
    return points;
};

/**
 * @param {Array<number>} p - a polygon
 * @returns {number} its signed area (positive: counter-clockwise with y up)
 */
const signedArea = p => {
    let area = 0;
    for (let i = 0; i < p.length; i += 2) {
        const j = (i + 2) % p.length;
        area += (p[i] * p[j + 1]) - (p[j] * p[i + 1]);
    }
    return area / 2;
};
// Section 433: shape points this close to a whole number are taken as that number, so the sides of neighbouring tiles
// meet exactly; side keys are rounded to this step
const SNAP = 1e-6;
const snap = value => {
    const whole = Math.round(value);
    return Math.abs(value - whole) < SNAP ? whole : value;
};
const pointKey = (x, y) => `${Math.round(x / SNAP)},${Math.round(y / SNAP)}`;

/**
 * Section 433: a polygon without its corners that lie on a straight line (or repeat), or null when one of its corners
 * points inwards. Counter-clockwise in the coordinates given (positive signedArea).
 * @param {Array<number>} p - the polygon
 * @returns {?Array<number>} the cleaned convex polygon
 */
const convexOrNull = p => {
    let points = p;
    for (let changed = true; changed && points.length >= 6;) {
        changed = false;
        const n = points.length;
        for (let i = 0; i < n; i += 2) {
            const a = (i + n - 2) % n;
            const b = (i + 2) % n;
            const ex = points[i] - points[a];
            const ey = points[i + 1] - points[a + 1];
            const fx = points[b] - points[i];
            const fy = points[b + 1] - points[i + 1];
            const cross = (ex * fy) - (ey * fx);
            const scale = Math.hypot(ex, ey) * Math.hypot(fx, fy);
            if (scale === 0 || Math.abs(cross) <= 1e-9 * scale) {
                // a repeated corner or one on a straight side: drop it
                points = points.slice(0, i).concat(points.slice(i + 2));
                changed = true;
                break;
            }
            if (cross < 0) return null;
        }
    }
    return points.length >= 6 ? points : null;
};

/**
 * Section 433: join convex polygons (counter-clockwise) that share one whole side, while the joined shape is still
 * convex, until no pair is left to join.
 * @param {Array<{points: Array<number>, cells: Array<int>, own: boolean}>} pieces - the shapes and the cells they cover
 * @returns {Array<object>} the joined pieces (same form)
 */
const joinPieces = pieces => {
    const sides = new Map();
    const sideKey = (p, i) => {
        const j = (i + 2) % p.length;
        return `${pointKey(p[i], p[i + 1])}>${pointKey(p[j], p[j + 1])}`;
    };
    const add = piece => {
        const p = piece.points;
        for (let i = 0; i < p.length; i += 2) sides.set(sideKey(p, i), piece);
    };
    const remove = piece => {
        const p = piece.points;
        for (let i = 0; i < p.length; i += 2) {
            const key = sideKey(p, i);
            if (sides.get(key) === piece) sides.delete(key);
        }
    };
    for (const piece of pieces) add(piece);
    const stack = pieces.slice().reverse();
    while (stack.length > 0) {
        const piece = stack.pop();
        if (piece.gone) continue;
        const a = piece.points;
        for (let i = 0; i < a.length; i += 2) {
            const j = (i + 2) % a.length;
            const other = sides.get(`${pointKey(a[j], a[j + 1])}>${pointKey(a[i], a[i + 1])}`);
            if (!other || other === piece || other.gone) continue;
            // a's side i -> j is other's side j -> i: a from its corner j round to i, then other's corners between
            const b = other.points;
            let k = 0;
            const keyJ = pointKey(a[j], a[j + 1]);
            while (k < b.length && pointKey(b[k], b[k + 1]) !== keyJ) k += 2;
            if (k >= b.length) continue;
            const joined = [];
            for (let s = 0; s < a.length; s += 2) {
                const at = (j + s) % a.length;
                joined.push(a[at], a[at + 1]);
            }
            for (let s = 4; s < b.length; s += 2) {
                const at = (k + s) % b.length;
                joined.push(b[at], b[at + 1]);
            }
            const points = convexOrNull(joined);
            if (points === null) continue;
            remove(piece);
            remove(other);
            piece.gone = true;
            other.gone = true;
            const merged = {points, cells: piece.cells.concat(other.cells), own: piece.own || other.own};
            add(merged);
            stack.push(merged);
            break;
        }
    }
    const out = [];
    for (const piece of sides.values()) {
        if (!piece.seen) {
            piece.seen = true;
            out.push(piece);
        }
    }
    return out;
};

const NEAREST_INSET = 1e-3;
const FRAMES_SIZE = 256;

class TilemapSkin extends Skin {
    /**
     * @param {int} id - the skin's ID
     * @param {RenderWebGL} renderer - the renderer
     * @param {object} layer - the tile layer it draws (see the top of this file)
     */
    constructor (id, renderer, layer) {
        super(id, renderer);
        /** The renderer draws it in chunks (_drawThese). */
        this.pmTilemap = true;
        this._layer = layer;
        this._size = [0, 0];
        this._bounds = null;
        this._serial = layer.serial;
        // {skinId, width, height, spacing, margin}: tile size, gap between tiles and border, in costume units
        this._tileset = null;
        this._smooth = false;
        // chunk -> {texture, version}
        this._gpu = new Map();
        // the frame table: null until a tile is animated; how many tile numbers show a frame other than 0; tile
        // numbers whose frame the graphics card does not have yet
        this._frames = null;
        this._framesShown = 0;
        this._framesPending = [];
        // Section 433: changes with every shown frame change; chunk -> its joined solid shapes (_chunkPieces); the stage
        // shapes of the pieces are kept for the map's last place (_pieceFrameKey)
        this._framesVersion = 0;
        this._pieces = new Map();
        this._pieceFrameKey = null;
        this._pieceFrameSerial = 0;
        this._pieceStamp = 0;
        this._framesTexture = null;
        /** Filled by pmVisibleChunks: each chunk on screen's index texture and model matrix. */
        this.pmChunkTextures = [];
        this.pmChunkMatrices = [];
        // (u_tileIndex, the chunk's tiles, is set per chunk by the renderer)
        Object.assign(this._uniforms, {
            // tileset coordinates of the first tile's top left corner and the step to the next column and row
            u_tileGrid: [0, 0, 0, 0],
            // tileset coordinates of a tile's width and height; the tileset's columns and rows
            u_tileSize: [0, 0, 0, 0],
            // how far inside a tile it is sampled, as a part of the tile
            u_tileInset: [0, 0],
            u_chunkTiles: layer.chunkSize,
            // the frame table (any texture while no tile shows a frame other than 0) and whether one does
            u_tileFrames: null,
            u_tileAnimated: 0
        });
        // the outline hull reads tile pixels through the silhouette; touching tiles goes through their shapes (section 431)
        this._silhouette = {
            isTouchingLinear: vec => this.isTouchingLinear(vec),
            unlazy () {},
            update () {}
        };
    }

    dispose () {
        const gl = this._renderer.gl;
        for (const entry of this._gpu.values()) gl.deleteTexture(entry.texture);
        this._gpu.clear();
        this._pieces.clear();
        if (this._framesTexture) gl.deleteTexture(this._framesTexture);
        this._framesTexture = null;
        super.dispose();
    }

    get size () {
        return this._size;
    }

    useNearest () {
        return !this._smooth;
    }

    /**
     * @returns {?Skin} the tileset's skin, when it has one
     */
    pmTilesetSkin () {
        if (this._tileset === null) return null;
        const skin = this._renderer._allSkins[this._tileset.skinId];
        return skin && !skin.pmTilemap ? skin : null;
    }

    /**
     * @param {?int} skinId - the costume skin the tiles come from (null: none)
     * @param {number} width - a tile's width in costume units
     * @param {number} height - a tile's height
     * @param {number} spacing - the gap between tiles
     * @param {number} margin - the border around them
     */
    setTileset (skinId, width, height, spacing, margin) {
        this._tileset = skinId === null ? null : {skinId, width, height, spacing, margin};
        const skin = this.pmTilesetSkin();
        if (skin) skin.pmReady();
        this._updateSize();
    }

    /**
     * @param {boolean} smooth - draw the tiles smoothed instead of pixelated
     */
    setSmooth (smooth) {
        this._smooth = smooth;
    }

    /**
     * @param {int} number - a tile number (1..65535)
     * @param {int} frame - the frame it shows (0..65535): that many tile numbers on
     */
    setTileFrame (number, frame) {
        if (this._frames === null) {
            if (frame === 0) return;
            this._frames = new Uint8Array(FRAMES_SIZE * FRAMES_SIZE * 4);
        }
        const frames = this._frames;
        const i = number * 4;
        const old = frames[i] | (frames[i + 1] << 8);
        if (old === frame) return;
        if ((old === 0) !== (frame === 0)) this._framesShown += frame === 0 ? -1 : 1;
        frames[i] = frame & 0xff;
        frames[i + 1] = frame >> 8;
        this._framesPending.push(number);
        this._framesVersion++;
    }

    /**
     * @param {int} number - a tile number
     * @returns {int} the tile number it shows now (more than the tileset has: nothing)
     */
    pmShownTile (number) {
        const frames = this._frames;
        return frames === null ? number : number + (frames[number * 4] | (frames[(number * 4) + 1] << 8));
    }

    /**
     * @param {WebGLRenderingContext} gl - the context
     * @returns {WebGLTexture} the frame table, the frames that changed sent
     */
    _framesTable (gl) {
        if (this._framesTexture === null) {
            this._framesTexture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, this._framesTexture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, FRAMES_SIZE, FRAMES_SIZE, 0, gl.RGBA, gl.UNSIGNED_BYTE,
                this._frames);
            this._framesPending.length = 0;
        } else if (this._framesPending.length) {
            gl.bindTexture(gl.TEXTURE_2D, this._framesTexture);
            const frames = this._frames;
            const pending = this._framesPending;
            let first = FRAMES_SIZE;
            let last = 0;
            for (let i = 0; i < pending.length; i++) {
                const row = pending[i] >> 8;
                if (row < first) first = row;
                if (row > last) last = row;
            }
            if (pending.length > 4 * (last - first + 1)) {
                // many in few rows: those rows at once
                gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, first, FRAMES_SIZE, last - first + 1, gl.RGBA, gl.UNSIGNED_BYTE,
                    frames.subarray(first * FRAMES_SIZE * 4, (last + 1) * FRAMES_SIZE * 4));
            } else {
                for (let i = 0; i < pending.length; i++) {
                    const number = pending[i];
                    gl.texSubImage2D(gl.TEXTURE_2D, 0, number & 0xff, number >> 8, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE,
                        frames.subarray(number * 4, (number * 4) + 4));
                }
            }
            pending.length = 0;
        }
        return this._framesTexture;
    }

    /**
     * The layer's tiles changed and maybe its chunks: free what removed chunks had and take the new size.
     */
    pmLayerChanged () {
        const layer = this._layer;
        if (this._serial !== layer.serial) {
            this._serial = layer.serial;
            const gl = this._renderer.gl;
            for (const [chunk, entry] of this._gpu) {
                if (layer.chunks.get(chunk.key) !== chunk) {
                    gl.deleteTexture(entry.texture);
                    this._gpu.delete(chunk);
                }
            }
            for (const chunk of this._pieces.keys()) {
                if (layer.chunks.get(chunk.key) !== chunk) this._pieces.delete(chunk);
            }
        }
        this._updateSize();
    }

    _updateSize () {
        const bounds = this._layer.bounds;
        const tileset = this._tileset;
        const chunkSize = this._layer.chunkSize;
        let width = 0;
        let height = 0;
        let centerX = 0;
        let centerY = 0;
        this._bounds = bounds ? {x0: bounds.x0, y0: bounds.y0, x1: bounds.x1, y1: bounds.y1} : null;
        if (bounds && tileset) {
            width = (bounds.x1 - bounds.x0 + 1) * chunkSize * tileset.width;
            height = (bounds.y1 - bounds.y0 + 1) * chunkSize * tileset.height;
            centerX = -bounds.x0 * chunkSize * tileset.width;
            centerY = -bounds.y0 * chunkSize * tileset.height;
        }
        if (width === this._size[0] && height === this._size[1] &&
            centerX === this._rotationCenter[0] && centerY === this._rotationCenter[1]) return;
        this._size = [width, height];
        this._rotationCenter[0] = centerX;
        this._rotationCenter[1] = centerY;
        this.emitWasAltered();
    }

    /**
     * @param {Array<number>} scale - the scale it is drawn at
     * @returns {?WebGLTexture} the tileset's texture; null when there is nothing to draw
     */
    getTexture (scale) {
        if (this._size[0] === 0) return null;
        const skin = this.pmTilesetSkin();
        if (!skin) return null;
        skin.pmReady();
        return skin.getTexture(scale);
    }

    getUniforms (scale) {
        const uniforms = this._uniforms;
        uniforms.u_skin = this.getTexture(scale);
        uniforms.u_skinSize = this._size;
        const skin = this.pmTilesetSkin();
        const tileset = this._tileset;
        if (skin && tileset) {
            const [width, height] = skin.size;
            const grid = this._grid(skin.size);
            uniforms.u_tileGrid[0] = tileset.margin / width;
            uniforms.u_tileGrid[1] = tileset.margin / height;
            uniforms.u_tileGrid[2] = (tileset.width + tileset.spacing) / width;
            uniforms.u_tileGrid[3] = (tileset.height + tileset.spacing) / height;
            uniforms.u_tileSize[0] = tileset.width / width;
            uniforms.u_tileSize[1] = tileset.height / height;
            uniforms.u_tileSize[2] = grid[0];
            uniforms.u_tileSize[3] = grid[1];
            // smoothed: half a texel in (a bitmap's texels per costume unit; SVGs taken as 2), so no neighbour shows
            const texels = skin._textureSize && width ? skin._textureSize[0] / width : 2;
            uniforms.u_tileInset[0] = this._smooth ? 0.5 / Math.max(1, tileset.width * texels) : NEAREST_INSET;
            uniforms.u_tileInset[1] = this._smooth ? 0.5 / Math.max(1, tileset.height * texels) : NEAREST_INSET;
        }
        uniforms.u_tileAnimated = this._framesShown > 0 ? 1 : 0;
        uniforms.u_tileFrames = this._frames === null ? uniforms.u_skin : this._framesTable(this._renderer.gl);
        return uniforms;
    }

    /**
     * @param {Array<number>} size - the tileset's size
     * @returns {Array<int>} how many columns and rows of tiles it has
     */
    _grid (size) {
        const tileset = this._tileset;
        const columns = Math.floor((size[0] - (2 * tileset.margin) + tileset.spacing) / (tileset.width + tileset.spacing));
        const rows = Math.floor((size[1] - (2 * tileset.margin) + tileset.spacing) / (tileset.height + tileset.spacing));
        return [Math.max(0, columns), Math.max(0, rows)];
    }

    /**
     * @param {WebGLRenderingContext} gl - the context
     * @param {WebGLTexture} texture - the tileset's texture
     * @returns {object} its filter parameters for the tiles: no mipmaps, which would blur the tiles' edges
     */
    pmTilesetFilter (gl) {
        return {minMag: this._smooth ? gl.LINEAR : gl.NEAREST};
    }

    /**
     * Find the chunks with tiles that are on screen, upload the ones that changed, and fill pmChunkTextures and
     * pmChunkMatrices.
     * @param {WebGLRenderingContext} gl - the context
     * @param {Float32Array} model - the drawable's model matrix (the whole map's rectangle)
     * @param {Float32Array} projection - the projection it is drawn with
     * @returns {int} how many to draw
     */
    pmVisibleChunks (gl, model, projection) {
        const bounds = this._bounds;
        if (bounds === null) return 0;
        const du = 1 / (bounds.x1 - bounds.x0 + 1);
        const dv = 1 / (bounds.y1 - bounds.y0 + 1);
        const p0 = projection[0];
        const p1 = projection[1];
        const p4 = projection[4];
        const p5 = projection[5];
        const p12 = projection[12];
        const p13 = projection[13];
        let count = 0;
        for (const chunk of this._layer.chunks.values()) {
            if (chunk.count === 0) continue;
            // the chunk's part of the map's quad: the quad's x runs against the texture's (see _createGeometry)
            const tx = 0.5 - ((chunk.cx - bounds.x0) * du) - (du / 2);
            const ty = ((chunk.cy - bounds.y0) * dv) + (dv / 2) - 0.5;
            const m0 = model[0] * du;
            const m1 = model[1] * du;
            const m4 = model[4] * dv;
            const m5 = model[5] * dv;
            const m12 = (model[0] * tx) + (model[4] * ty) + model[12];
            const m13 = (model[1] * tx) + (model[5] * ty) + model[13];
            // its corners in clip space: skipped when all are past one edge
            let left = Infinity;
            let right = -Infinity;
            let bottom = Infinity;
            let top = -Infinity;
            for (let corner = 0; corner < 4; corner++) {
                const sx = (corner & 1) ? 0.5 : -0.5;
                const sy = (corner & 2) ? 0.5 : -0.5;
                const x = (m0 * sx) + (m4 * sy) + m12;
                const y = (m1 * sx) + (m5 * sy) + m13;
                const cx = (p0 * x) + (p4 * y) + p12;
                const cy = (p1 * x) + (p5 * y) + p13;
                if (cx < left) left = cx;
                if (cx > right) right = cx;
                if (cy < bottom) bottom = cy;
                if (cy > top) top = cy;
            }
            if (right < -1 || left > 1 || top < -1 || bottom > 1) continue;
            let matrix = this.pmChunkMatrices[count];
            if (!matrix) matrix = this.pmChunkMatrices[count] = new Float32Array(16);
            matrix.set(model);
            matrix[0] = m0;
            matrix[1] = m1;
            matrix[4] = m4;
            matrix[5] = m5;
            matrix[12] = m12;
            matrix[13] = m13;
            this.pmChunkTextures[count] = this._chunkTexture(gl, chunk);
            count++;
        }
        this.pmChunkTextures.length = count;
        return count;
    }

    /**
     * @param {WebGLRenderingContext} gl - the context
     * @param {object} chunk - a chunk of the layer
     * @returns {WebGLTexture} its index texture, uploaded again if its tiles changed
     */
    _chunkTexture (gl, chunk) {
        const size = this._layer.chunkSize;
        let entry = this._gpu.get(chunk);
        if (!entry) {
            const texture = gl.createTexture();
            gl.bindTexture(gl.TEXTURE_2D, texture);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
            gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
            gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, size, size, 0, gl.RGBA, gl.UNSIGNED_BYTE, chunk.data);
            entry = {texture, version: chunk.version};
            this._gpu.set(chunk, entry);
        } else if (entry.version !== chunk.version) {
            gl.bindTexture(gl.TEXTURE_2D, entry.texture);
            gl.texSubImage2D(gl.TEXTURE_2D, 0, 0, 0, size, size, gl.RGBA, gl.UNSIGNED_BYTE, chunk.data);
            entry.version = chunk.version;
        }
        return entry.texture;
    }

    updateSilhouette (scale) {
        const skin = this.pmTilesetSkin();
        if (skin) skin.updateSilhouette(scale);
    }

    /**
     * @param {twgl.v3} vec - a point in this skin's texture coordinates
     * @returns {int} the tile there (tile number | turn << 16), 0 for none
     */
    pmTileAt (vec) {
        const bounds = this._bounds;
        const tileset = this._tileset;
        if (bounds === null || tileset === null || this._size[0] === 0 ||
            !(vec[0] >= 0 && vec[0] < 1 && vec[1] >= 0 && vec[1] < 1)) return 0;
        const chunkSize = this._layer.chunkSize;
        const column = Math.floor(vec[0] * this._size[0] / tileset.width);
        const row = Math.floor(vec[1] * this._size[1] / tileset.height);
        return this._layer.tileAt(column + (bounds.x0 * chunkSize), row + (bounds.y0 * chunkSize));
    }

    /**
     * Desktop fork (section 420): where a ray first reaches a tile of this map (a whole tile square, any tile the
     * tileset has), stepping from tile to tile. Into `hit` when nearer than hit[0].
     * @param {Drawable} drawable - the map's drawable, its CPU attributes up to date
     * @param {number} x - ray start x (stage)
     * @param {number} y - ray start y
     * @param {number} dx - ray direction x (length 1)
     * @param {number} dy - ray direction y
     * @param {Array<number>} hit - [t, nx, ny, column, row, tile number]
     * @returns {boolean} whether hit changed
     */
    pmRay (drawable, x, y, dx, dy, hit) {
        const bounds = this._bounds;
        const tileset = this._tileset;
        const skin = this.pmTilesetSkin();
        if (bounds === null || tileset === null || skin === null || this._size[0] === 0) return false;
        const [columns, rows] = this._grid(skin.size);
        const count = columns * rows;
        if (count === 0) return false;
        const across = this._size[0] / tileset.width;
        const down = this._size[1] / tileset.height;
        // tile coordinates as a drawable's texture coordinates are worked out (a 2D transform: no perspective)
        const m = drawable._inverseMatrix;
        const u0 = (0.5 - ((x * m[0]) + (y * m[4]) + m[12])) * across;
        const v0 = (((x * m[1]) + (y * m[5]) + m[13]) + 0.5) * down;
        const du = -((dx * m[0]) + (dy * m[4])) * across;
        const dv = ((dx * m[1]) + (dy * m[5])) * down;
        // the part of the ray over the map's area
        let enter = 0;
        let leave = hit[0];
        let enterAxis = -1;
        if (du === 0) {
            if (!(u0 >= 0 && u0 <= across)) return false;
        } else {
            const a = (0 - u0) / du;
            const b = (across - u0) / du;
            const near = Math.min(a, b);
            if (near > enter) {
                enter = near;
                enterAxis = 0;
            }
            leave = Math.min(leave, Math.max(a, b));
        }
        if (dv === 0) {
            if (!(v0 >= 0 && v0 <= down)) return false;
        } else {
            const a = (0 - v0) / dv;
            const b = (down - v0) / dv;
            const near = Math.min(a, b);
            if (near > enter) {
                enter = near;
                enterAxis = 1;
            }
            leave = Math.min(leave, Math.max(a, b));
        }
        if (!(enter <= leave) || !Number.isFinite(enter)) return false;
        const lastColumn = Math.round(across) - 1;
        const lastRow = Math.round(down) - 1;
        let column = Math.min(lastColumn, Math.max(0, Math.floor(u0 + (enter * du))));
        let row = Math.min(lastRow, Math.max(0, Math.floor(v0 + (enter * dv))));
        const stepColumn = du > 0 ? 1 : -1;
        const stepRow = dv > 0 ? 1 : -1;
        const deltaU = du === 0 ? Infinity : Math.abs(1 / du);
        const deltaV = dv === 0 ? Infinity : Math.abs(1 / dv);
        let nextU = du === 0 ? Infinity : ((du > 0 ? column + 1 : column) - u0) / du;
        let nextV = dv === 0 ? Infinity : ((dv > 0 ? row + 1 : row) - v0) / dv;
        const firstColumn = bounds.x0 * this._layer.chunkSize;
        const firstRow = bounds.y0 * this._layer.chunkSize;
        let t = enter;
        let axis = enterAxis;
        let frame;
        const steps = lastColumn + lastRow + 3;
        for (let step = 0; step < steps && t <= leave; step++) {
            const value = this._layer.tileAt(column + firstColumn, row + firstRow);
            const id = value & 0xffff;
            // a whole square wherever a solid tile shows (section 424: its frame); the number placed is reported;
            // section 431: a tile with its own shapes stops the ray only where they are
            if (this._solidTile(value, count)) {
                if (!(t < hit[0])) return false;
                if (this._cellShapes(this.pmShownTile(id)) !== null) {
                    if (frame === undefined) frame = this._frame(drawable);
                    const shapeHit = __tileRayHit;
                    shapeHit[0] = hit[0];
                    if (frame !== null) {
                        Hitbox.rayPolygons(this._tilePolygons(frame, column, row, value).polygons, x, y, dx, dy,
                            shapeHit);
                    }
                    if (shapeHit[0] < hit[0]) {
                        hit[0] = shapeHit[0];
                        hit[1] = shapeHit[1];
                        hit[2] = shapeHit[2];
                        hit[3] = column + firstColumn;
                        hit[4] = row + firstRow;
                        hit[5] = id;
                        return true;
                    }
                    // missed its shapes: on to the next tile
                } else {
                    return this._squareHit(hit, t, axis, dx, dy, m, across, down, column + firstColumn,
                        row + firstRow, id);
                }
            }
            if (nextU < nextV) {
                t = nextU;
                nextU += deltaU;
                column += stepColumn;
                axis = 0;
                if (column < 0 || column > lastColumn) break;
            } else {
                t = nextV;
                nextV += deltaV;
                row += stepRow;
                axis = 1;
                if (row < 0 || row > lastRow) break;
            }
        }
        return false;
    }

    /**
     * A ray reaching a whole tile square: into hit, with the normal of the tile edge it crossed.
     * @returns {boolean} true
     */
    _squareHit (hit, t, axis, dx, dy, m, across, down, column, row, id) {
        let nx = -dx;
        let ny = -dy;
        if (axis !== -1) {
            // the tile edge it crossed: a line of constant column (axis 0) or row, its normal in stage space
            nx = axis === 0 ? -m[0] * across : m[1] * down;
            ny = axis === 0 ? -m[4] * across : m[5] * down;
            const length = Math.sqrt((nx * nx) + (ny * ny));
            nx /= length;
            ny /= length;
            if ((nx * dx) + (ny * dy) > 0) {
                nx = -nx;
                ny = -ny;
            }
        }
        hit[0] = t;
        hit[1] = nx;
        hit[2] = ny;
        hit[3] = column;
        hit[4] = row;
        hit[5] = id;
        return true;
    }

    /**
     * Section 425: whether a tile is a solid square for rays and "move out of": a solid tile number whose shown frame
     * the tileset has.
     * @param {int} value - the tile (number | turn << 16)
     * @param {int} count - how many tiles the tileset has
     * @returns {boolean} solid
     */
    _solidTile (value, count) {
        const id = value & 0xffff;
        return id !== 0 && this._layer.isSolid(id) && this.pmShownTile(id) <= count;
    }

    /**
     * Section 425: the shortest moves that take polygons (a sprite's hitbox, stage coordinates) out of this map's solid
     * tiles, each tile's square in turn, repeated (at most 8 times) while one still overlaps. A tile only pushes out
     * through a side with no solid tile next to it (so a sprite slides along a floor or wall made of many tiles instead
     * of catching on the seams between them), or any side when all four have one.
     * @param {Drawable} drawable - the map's drawable, its CPU attributes up to date
     * @param {Array<Array<number>>} mine - the polygons
     * @returns {?object} null when no solid tile overlaps, else {x, y} the whole move and {firstX, firstY} the deepest
     *     first one (as RenderWebGL.pmHitboxPush)
     */
    /**
     * Section 431: how this map lies on the stage, for the tile-by-tile work (touching, pmPush): tile coordinates (u, v:
     * columns and rows from the map's first chunk) of a stage point are u0 + ux x + uy y, v0 + vx x + vy y.
     * @param {Drawable} drawable - the map's drawable, its matrix up to date
     * @returns {?object} null when the map has no tiles to touch
     */
    _frame (drawable) {
        const bounds = this._bounds;
        const tileset = this._tileset;
        const skin = this.pmTilesetSkin();
        if (bounds === null || tileset === null || skin === null || this._size[0] === 0) return null;
        const [columns, rows] = this._grid(skin.size);
        const count = columns * rows;
        if (count === 0) return null;
        const across = this._size[0] / tileset.width;
        const down = this._size[1] / tileset.height;
        // as pmRay
        const m = drawable._inverseMatrix;
        const ux = -m[0] * across;
        const uy = -m[4] * across;
        const u0 = (0.5 - m[12]) * across;
        const vx = m[1] * down;
        const vy = m[5] * down;
        const v0 = (m[13] + 0.5) * down;
        const det = (ux * vy) - (uy * vx);
        if (!(det !== 0 && Number.isFinite(det))) return null;
        return {
            count, ux, uy, u0, vx, vy, v0, det,
            lastColumn: Math.round(across) - 1,
            lastRow: Math.round(down) - 1,
            firstColumn: bounds.x0 * this._layer.chunkSize,
            firstRow: bounds.y0 * this._layer.chunkSize
        };
    }

    /**
     * Section 431: the tiles (columns, rows from the map's first chunk) under a stage box.
     * @param {object} f - from _frame
     * @param {Array<number>} box - [left, bottom, right, top]
     * @returns {Array<number>} [c0, c1, r0, r1], empty when c0 > c1 or r0 > r1
     */
    _tilesUnder (f, box) {
        let c0 = Infinity;
        let c1 = -Infinity;
        let r0 = Infinity;
        let r1 = -Infinity;
        for (let k = 0; k < 4; k++) {
            const px = k & 1 ? box[2] : box[0];
            const py = k & 2 ? box[3] : box[1];
            const u = f.u0 + (f.ux * px) + (f.uy * py);
            const v = f.v0 + (f.vx * px) + (f.vy * py);
            c0 = Math.min(c0, u);
            c1 = Math.max(c1, u);
            r0 = Math.min(r0, v);
            r1 = Math.max(r1, v);
        }
        return [Math.max(0, Math.floor(c0)), Math.min(f.lastColumn, Math.floor(c1)),
            Math.max(0, Math.floor(r0)), Math.min(f.lastRow, Math.floor(r1))];
    }

    /**
     * Section 431: a tile number's own shapes in its cell (x, y from 0 to 1, y down, as the tileset is read), from the
     * tileset costume's own hitbox shapes; null when it is a whole square. Kept until the tileset or its shapes change.
     * @param {int} id - the tile number shown (1..count)
     * @returns {?Array<Array<number>>} the shapes
     */
    _cellShapes (id) {
        const skin = this.pmTilesetSkin();
        const shapes = skin && skin.pmHitPolys;
        if (!shapes || shapes.length === 0) return null;
        let cache = this._pmCellShapes;
        if (!cache || cache.shapes !== shapes || cache.tileset !== this._tileset || cache.skin !== skin ||
            cache.width !== skin.size[0] || cache.height !== skin.size[1]) {
            cache = this._pmCellShapes = {shapes, tileset: this._tileset, skin, width: skin.size[0],
                height: skin.size[1], cells: new Map()};
        }
        if (cache.cells.has(id)) return cache.cells.get(id);
        const tileset = this._tileset;
        const [columns] = this._grid(skin.size);
        const n = id - 1;
        const column = n % columns;
        const row = (n - column) / columns;
        const ox = tileset.margin + (column * (tileset.width + tileset.spacing));
        const oy = tileset.margin + (row * (tileset.height + tileset.spacing));
        const [cx, cy] = skin.rotationCenter;
        const cell = [];
        for (let i = 0; i < shapes.length; i++) {
            const shape = shapes[i].r ? Hitbox.roundedToPolygon(shapes[i]) : shapes[i];
            if (shape.length < 6) continue;
            const local = new Array(shape.length);
            for (let k = 0; k < shape.length; k += 2) {
                local[k] = (shape[k] + cx - ox) / tileset.width;
                local[k + 1] = (cy - shape[k + 1] - oy) / tileset.height;
            }
            const part = clipToCell(local);
            if (part.length >= 6 && Math.abs(signedArea(part)) > MIN_TILE_AREA) cell.push(part);
        }
        const result = cell.length === 0 ? null : cell;
        cache.cells.set(id, result);
        return result;
    }

    /**
     * Section 431: a placed tile's shapes on the stage: its own (turned as placed) or its whole square.
     * @param {object} f - from _frame
     * @param {int} column - the tile's column (from the map's first chunk)
     * @param {int} row - its row
     * @param {int} value - the tile (number | turn << 16)
     * @returns {{own: boolean, polygons: Array<Array<number>>}} own: not a whole square
     */
    _tilePolygons (f, column, row, value) {
        const cell = this._cellShapes(this.pmShownTile(value & 0xffff));
        const turn = value >>> 16;
        const toStage = (gx, gy, out, k) => {
            const u = column + gx - f.u0;
            const v = row + gy - f.v0;
            out[k] = ((f.vy * u) - (f.uy * v)) / f.det;
            out[k + 1] = ((f.ux * v) - (f.vx * u)) / f.det;
        };
        const sources = cell === null ? [[0, 0, 1, 0, 1, 1, 0, 1]] : cell;
        const polygons = [];
        for (let i = 0; i < sources.length; i++) {
            const source = sources[i];
            const out = new Array(source.length);
            for (let k = 0; k < source.length; k += 2) {
                // the cell point back into the placed tile (the reverse of _tilesetPoint's turn)
                let sx = source[k];
                let sy = source[k + 1];
                if (turn & 1) sx = 1 - sx;
                if (turn & 2) sy = 1 - sy;
                if (turn & 4) [sx, sy] = [sy, sx];
                toStage(sx, sy, out, k);
            }
            // one winding for every shape (counter-clockwise, y up), as the costume shapes have
            if (signedArea(out) < 0) {
                for (let a = 0, b = out.length - 2; a < b; a += 2, b -= 2) {
                    [out[a], out[b]] = [out[b], out[a]];
                    [out[a + 1], out[b + 1]] = [out[b + 1], out[a + 1]];
                }
            }
            polygons.push(out);
        }
        return {own: cell !== null, polygons};
    }

    /**
     * Section 431: visit the tiles whose shapes touch polygons (a sprite's hitbox, stage coordinates).
     * @param {Drawable} drawable - the map's drawable, its matrix up to date
     * @param {Array<Array<number>>} mine - the polygons
     * @param {boolean} solidOnly - only solid tiles (touching the map), else every tile the tileset has
     * @param {function} visit - (tile value, my polygon, the tile's polygon): true stops
     * @returns {boolean} whether a visit stopped it
     */
    _touchTiles (drawable, mine, solidOnly, visit) {
        if (mine.length === 0) return false;
        const f = this._frame(drawable);
        if (f === null) return false;
        const [c0, c1, r0, r1] = this._tilesUnder(f, Hitbox.polygonsBox(mine));
        const layer = this._layer;
        for (let row = r0; row <= r1; row++) {
            for (let column = c0; column <= c1; column++) {
                const value = layer.tileAt(column + f.firstColumn, row + f.firstRow);
                const id = value & 0xffff;
                if (id === 0 || this.pmShownTile(id) > f.count || (solidOnly && !layer.isSolid(id))) continue;
                const {polygons} = this._tilePolygons(f, column, row, value);
                for (let i = 0; i < mine.length; i++) {
                    for (let j = 0; j < polygons.length; j++) {
                        if (Hitbox.shapesTouch(mine[i], polygons[j]) && visit(value, mine[i], polygons[j])) return true;
                    }
                }
            }
        }
        return false;
    }

    /**
     * Section 431: whether polygons touch a solid tile.
     * @param {Drawable} drawable - the map's drawable, its matrix up to date
     * @param {Array<Array<number>>} mine - the polygons (stage)
     * @returns {boolean} touching
     */
    pmTouches (drawable, mine) {
        return this._touchPieces(drawable, mine, () => true);
    }

    /**
     * Section 433: a chunk's solid tiles as joined shapes, in tile coordinates inside the chunk (0..chunkSize, y down);
     * made again when the chunk, the solid tile numbers, the shown frames or the tileset's shapes changed.
     * @param {object} chunk - the layer's chunk
     * @param {int} count - how many tiles the tileset has
     * @returns {object} {pieces: [{points, cells, own}], cellPieces: per cell its pieces or undefined}
     */
    _chunkPieces (chunk, count) {
        const layer = this._layer;
        const skin = this.pmTilesetSkin();
        const shapes = skin ? skin.pmHitPolys : null;
        const width = skin ? skin.size[0] : 0;
        const height = skin ? skin.size[1] : 0;
        let entry = this._pieces.get(chunk);
        if (entry && entry.version === chunk.version && entry.solid === layer.solidVersion &&
            entry.frames === this._framesVersion && entry.tileset === this._tileset && entry.skin === skin &&
            entry.shapes === shapes && entry.width === width && entry.height === height && entry.count === count) {
            return entry;
        }
        const size = layer.chunkSize;
        const data = chunk.data;
        // each cell: 0 empty or not solid, 1 a square, 2 own shapes, 3 a square next to own shapes (joined with them)
        const kinds = new Uint8Array(size * size);
        const owns = new Array(size * size);
        for (let cell = 0; cell < size * size; cell++) {
            const i = cell * 4;
            const value = data[i] | (data[i + 1] << 8) | (data[i + 2] << 16);
            if (!this._solidTile(value, count)) continue;
            const own = this._cellShapes(this.pmShownTile(value & 0xffff));
            kinds[cell] = own === null ? 1 : 2;
            owns[cell] = own;
        }
        for (let cell = 0; cell < size * size; cell++) {
            if (kinds[cell] !== 2) continue;
            const column = cell % size;
            if (column > 0 && kinds[cell - 1] === 1) kinds[cell - 1] = 3;
            if (column < size - 1 && kinds[cell + 1] === 1) kinds[cell + 1] = 3;
            if (cell >= size && kinds[cell - size] === 1) kinds[cell - size] = 3;
            if (cell + size < size * size && kinds[cell + size] === 1) kinds[cell + size] = 3;
        }
        // the plain squares: rows of squares as boxes, a box grown downwards while the next row has the same one
        const pieces = [];
        let open = new Map();
        for (let row = 0; row < size; row++) {
            const next = new Map();
            for (let column = 0; column < size; column++) {
                if (kinds[(row * size) + column] !== 1) continue;
                const first = column;
                while (column + 1 < size && kinds[(row * size) + column + 1] === 1) column++;
                const key = (first * size) + column;
                let box = open.get(key);
                if (box) {
                    box.points[5] = row + 1;
                    box.points[7] = row + 1;
                } else {
                    box = {points: [first, row, column + 1, row, column + 1, row + 1, first, row + 1], cells: [], own: false};
                    pieces.push(box);
                }
                for (let c = first; c <= column; c++) box.cells.push((row * size) + c);
                next.set(key, box);
            }
            open = next;
        }
        // own shapes and the squares beside them: joined side by side
        const start = [];
        const square = [0, 0, 1, 0, 1, 1, 0, 1];
        for (let row = 0; row < size; row++) {
            for (let column = 0; column < size; column++) {
                const cell = (row * size) + column;
                const kind = kinds[cell];
                if (kind < 2) continue;
                const own = kind === 2 ? owns[cell] : null;
                const i = cell * 4;
                const turn = data[i + 2];
                const sources = own === null ? [square] : own;
                for (let s = 0; s < sources.length; s++) {
                    const source = sources[s];
                    const points = new Array(source.length);
                    for (let k = 0; k < source.length; k += 2) {
                        // as _tilePolygons: the cell point back into the placed tile
                        let sx = source[k];
                        let sy = source[k + 1];
                        if (turn & 1) sx = 1 - sx;
                        if (turn & 2) sy = 1 - sy;
                        if (turn & 4) [sx, sy] = [sy, sx];
                        points[k] = snap(column + sx);
                        points[k + 1] = snap(row + sy);
                    }
                    if (signedArea(points) < 0) {
                        for (let a = 0, b = points.length - 2; a < b; a += 2, b -= 2) {
                            [points[a], points[b]] = [points[b], points[a]];
                            [points[a + 1], points[b + 1]] = [points[b + 1], points[a + 1]];
                        }
                    }
                    const clean = convexOrNull(points);
                    if (clean !== null) start.push({points: clean, cells: [cell], own: own !== null});
                }
            }
        }
        for (const piece of joinPieces(start)) pieces.push(piece);
        const cellPieces = new Array(size * size);
        for (const piece of pieces) {
            piece.stage = null;
            piece.stamp = 0;
            piece.stageSerial = -1;
            for (const cell of piece.cells) {
                if (cellPieces[cell] === undefined) cellPieces[cell] = [piece];
                else if (!cellPieces[cell].includes(piece)) cellPieces[cell].push(piece);
            }
        }
        entry = {version: chunk.version, solid: layer.solidVersion, frames: this._framesVersion,
            tileset: this._tileset, skin, shapes, width, height, count, pieces, cellPieces};
        this._pieces.set(chunk, entry);
        return entry;
    }

    /**
     * Section 433: start using the map's place f: the pieces' stage shapes made for another place are made again.
     * @param {object} f - from _frame
     */
    _usePieceFrame (f) {
        const k = this._pieceFrameKey;
        if (k !== null && k[0] === f.u0 && k[1] === f.ux && k[2] === f.uy && k[3] === f.v0 && k[4] === f.vx &&
            k[5] === f.vy && k[6] === f.firstColumn && k[7] === f.firstRow) return;
        this._pieceFrameKey = [f.u0, f.ux, f.uy, f.v0, f.vx, f.vy, f.firstColumn, f.firstRow];
        this._pieceFrameSerial++;
    }

    /**
     * Section 433: a piece's shape on the stage, kept while the map stays where it is (_usePieceFrame first).
     * @param {object} f - from _frame
     * @param {object} chunk - the piece's chunk
     * @param {object} piece - from _chunkPieces
     * @returns {Array<number>} the polygon (counter-clockwise, y up)
     */
    _pieceOnStage (f, chunk, piece) {
        if (piece.stageSerial === this._pieceFrameSerial) return piece.stage;
        const size = this._layer.chunkSize;
        const baseU = (chunk.cx * size) - f.firstColumn - f.u0;
        const baseV = (chunk.cy * size) - f.firstRow - f.v0;
        const p = piece.points;
        const out = new Array(p.length);
        for (let k = 0; k < p.length; k += 2) {
            const u = baseU + p[k];
            const v = baseV + p[k + 1];
            out[k] = ((f.vy * u) - (f.uy * v)) / f.det;
            out[k + 1] = ((f.ux * v) - (f.vx * u)) / f.det;
        }
        if (signedArea(out) < 0) {
            for (let a = 0, b = out.length - 2; a < b; a += 2, b -= 2) {
                [out[a], out[b]] = [out[b], out[a]];
                [out[a + 1], out[b + 1]] = [out[b + 1], out[a + 1]];
            }
        }
        piece.stage = out;
        piece.stageSerial = this._pieceFrameSerial;
        return out;
    }

    /**
     * Section 433: visit the joined solid shapes that polygons (a sprite's hitbox, stage coordinates) touch.
     * @param {Drawable} drawable - the map's drawable, its matrix up to date
     * @param {Array<Array<number>>} mine - the polygons
     * @param {function} visit - (my polygon, the piece's polygon): true stops
     * @returns {boolean} whether a visit stopped it
     */
    _touchPieces (drawable, mine, visit) {
        if (mine.length === 0) return false;
        const f = this._frame(drawable);
        if (f === null) return false;
        const [c0, c1, r0, r1] = this._tilesUnder(f, Hitbox.polygonsBox(mine));
        if (c0 > c1 || r0 > r1) return false;
        this._usePieceFrame(f);
        // each piece once per question: the pieces of the cells under the polygons (a piece lies inside its cells)
        const stamp = ++this._pieceStamp;
        const layer = this._layer;
        const size = layer.chunkSize;
        const left = c0 + f.firstColumn;
        const right = c1 + f.firstColumn;
        const top = r0 + f.firstRow;
        const bottom = r1 + f.firstRow;
        for (let cy = Math.floor(top / size); cy <= Math.floor(bottom / size); cy++) {
            for (let cx = Math.floor(left / size); cx <= Math.floor(right / size); cx++) {
                const chunk = layer.chunkAt(cx, cy);
                if (!chunk || chunk.count === 0) continue;
                const ox = cx * size;
                const oy = cy * size;
                const {cellPieces} = this._chunkPieces(chunk, f.count);
                const rowEnd = Math.min(bottom - oy, size - 1);
                const columnEnd = Math.min(right - ox, size - 1);
                for (let row = Math.max(top - oy, 0); row <= rowEnd; row++) {
                    for (let column = Math.max(left - ox, 0); column <= columnEnd; column++) {
                        const list = cellPieces[(row * size) + column];
                        if (list === undefined) continue;
                        for (let p = 0; p < list.length; p++) {
                            const piece = list[p];
                            if (piece.stamp === stamp) continue;
                            piece.stamp = stamp;
                            const polygon = this._pieceOnStage(f, chunk, piece);
                            for (let i = 0; i < mine.length; i++) {
                                if (Hitbox.shapesTouch(mine[i], polygon) && visit(mine[i], polygon)) return true;
                            }
                        }
                    }
                }
            }
        }
        return false;
    }

    /**
     * Section 431: a point inside the overlap of polygons with the first solid tile they touch.
     * @param {Drawable} drawable - the map's drawable, its matrix up to date
     * @param {Array<Array<number>>} mine - the polygons (stage)
     * @returns {?Array<number>} [x, y], or null
     */
    pmTouchPoint (drawable, mine) {
        let point = null;
        this._touchPieces(drawable, mine, (a, b) => {
            point = Hitbox.overlapPoint(a, b);
            return true;
        });
        return point;
    }

    /**
     * Section 431: the tile numbers (as placed) of every tile, solid or not, whose shapes polygons touch.
     * @param {Drawable} drawable - the map's drawable, its matrix up to date
     * @param {Array<Array<number>>} mine - the polygons (stage)
     * @returns {Array<int>} each once
     */
    pmTilesTouched (drawable, mine) {
        const found = new Set();
        this._touchTiles(drawable, mine, false, value => {
            found.add(value & 0xffff);
            return false;
        });
        return [...found];
    }

    pmPush (drawable, mine) {
        const f = this._frame(drawable);
        if (f === null) return null;
        const {count, ux, uy, u0, vx, vy, v0, det} = f;
        const lu = Math.sqrt((ux * ux) + (uy * uy));
        const lv = Math.sqrt((vx * vx) + (vy * vy));
        // the stage directions in which columns and rows grow (a turn and a scale: at right angles)
        const aux = ux / lu;
        const auy = uy / lu;
        const avx = vx / lv;
        const avy = vy / lv;
        // the polygons' extent along both directions, unmoved, radius included
        let minU = Infinity;
        let maxU = -Infinity;
        let minV = Infinity;
        let maxV = -Infinity;
        for (let i = 0; i < mine.length; i++) {
            const p = mine[i];
            const r = p.r || 0;
            for (let k = 0; k < p.length; k += 2) {
                const pu = (p[k] * aux) + (p[k + 1] * auy);
                const pv = (p[k] * avx) + (p[k + 1] * avy);
                if (pu - r < minU) minU = pu - r;
                if (pu + r > maxU) maxU = pu + r;
                if (pv - r < minV) minV = pv - r;
                if (pv + r > maxV) maxV = pv + r;
            }
        }
        const box = Hitbox.polygonsBox(mine);
        const {firstColumn, firstRow} = f;
        const layer = this._layer;
        const solid = (column, row) => this._solidTile(layer.tileAt(column + firstColumn, row + firstRow), count);
        // a tile's square in stage coordinates, moved by -x, -y (the polygons stay where they are)
        const square = __pushSquare;
        const corner = (k, u, v, x, y) => {
            square[k] = ((vy * (u - u0)) - (uy * (v - v0))) / det - x;
            square[k + 1] = ((ux * (v - v0)) - (vx * (u - u0))) / det - y;
        };
        let x = 0;
        let y = 0;
        let first = null;
        let firstDepth = 0;
        // Section 433: the joined pieces a solid tile belongs to (null: a lone square, pushed through its open sides)
        const size = layer.chunkSize;
        this._usePieceFrame(f);
        const piecesOf = (column, row) => {
            const c = column + firstColumn;
            const r = row + firstRow;
            const chunk = layer.chunkAt(Math.floor(c / size), Math.floor(r / size));
            if (!chunk) return null;
            const cell = ((r - (chunk.cy * size)) * size) + (c - (chunk.cx * size));
            const list = this._chunkPieces(chunk, count).cellPieces[cell];
            if (!list || !list.some(piece => piece.own)) return null;
            return {chunk, list};
        };
        for (let pass = 0; pass < 8; pass++) {
            const done = new Set();
            // the tiles under the moved polygons' box
            const [c0, c1, r0, r1] = this._tilesUnder(f, [box[0] + x, box[1] + y, box[2] + x, box[3] + y]);
            let moved = false;
            for (let row = r0; row <= r1; row++) {
                for (let column = c0; column <= c1; column++) {
                    if (!solid(column, row)) continue;
                    // Section 431: a tile with its own shapes pushes out the shortest way from its deepest overlap;
                    // section 433: by the joined pieces it belongs to (a square joined with one too), each once a pass
                    const owner = piecesOf(column, row);
                    if (owner !== null) {
                        const polygons = [];
                        for (const piece of owner.list) {
                            if (done.has(piece)) continue;
                            done.add(piece);
                            polygons.push(this._pieceOnStage(f, owner.chunk, piece));
                        }
                        if (polygons.length === 0) continue;
                        const s = Hitbox.deepestSeparation(mine, polygons, x, y);
                        if (s === null) continue;
                        x += s[0];
                        y += s[1];
                        moved = true;
                        if (first === null || (pass === 0 && s[2] > firstDepth)) {
                            first = [s[0], s[1]];
                            firstDepth = s[2];
                        }
                        continue;
                    }
                    corner(0, column, row, x, y);
                    corner(2, column + 1, row, x, y);
                    corner(4, column + 1, row + 1, x, y);
                    corner(6, column, row + 1, x, y);
                    let overlaps = false;
                    for (let i = 0; i < mine.length && !overlaps; i++) {
                        overlaps = Hitbox.separation(mine[i], square) !== null;
                    }
                    if (!overlaps) continue;
                    // how far to move along each direction to clear the square, through sides without a solid neighbour
                    const su = (aux * x) + (auy * y);
                    const sv = (avx * x) + (avy * y);
                    const right = ((column + 1 - u0) / lu) - (minU + su);
                    const left = (maxU + su) - ((column - u0) / lu);
                    const below = ((row + 1 - v0) / lv) - (minV + sv);
                    const above = (maxV + sv) - ((row - v0) / lv);
                    const open = [!solid(column + 1, row), !solid(column - 1, row), !solid(column, row + 1),
                        !solid(column, row - 1)];
                    const all = !(open[0] || open[1] || open[2] || open[3]);
                    let depth = Infinity;
                    let dx = 0;
                    let dy = 0;
                    if ((all || open[0]) && right < depth) [depth, dx, dy] = [right, aux, auy];
                    if ((all || open[1]) && left < depth) [depth, dx, dy] = [left, -aux, -auy];
                    if ((all || open[2]) && below < depth) [depth, dx, dy] = [below, avx, avy];
                    if ((all || open[3]) && above < depth) [depth, dx, dy] = [above, -avx, -avy];
                    if (!(depth > 0 && depth < Infinity)) continue;
                    x += dx * depth;
                    y += dy * depth;
                    moved = true;
                    if (first === null || (pass === 0 && depth > firstDepth)) {
                        first = [dx * depth, dy * depth];
                        firstDepth = depth;
                    }
                }
            }
            if (!moved) break;
        }
        if (first === null) return null;
        return {x, y, firstX: first[0], firstY: first[1]};
    }

    /**
     * @param {twgl.v3} vec - a point in this skin's texture coordinates
     * @param {twgl.v3} dst - gets the same point in the tileset's texture coordinates
     * @param {boolean} solidOnly - section 425: only a solid tile counts
     * @returns {?Skin} the tileset's skin; null when no tile pixel is there
     */
    _tilesetPoint (vec, dst, solidOnly) {
        const value = this.pmTileAt(vec);
        const placed = value & 0xffff;
        if (placed === 0 || (solidOnly && !this._layer.isSolid(placed))) return null;
        const id = this.pmShownTile(placed);
        const skin = this.pmTilesetSkin();
        if (!skin) return null;
        const tileset = this._tileset;
        const size = skin.size;
        const [columns, rows] = this._grid(size);
        const n = id - 1;
        const column = n % columns;
        const row = (n - column) / columns;
        if (!(row < rows)) return null;
        const x = vec[0] * this._size[0] / tileset.width;
        const y = vec[1] * this._size[1] / tileset.height;
        let fx = x - Math.floor(x);
        let fy = y - Math.floor(y);
        const turn = value >>> 16;
        if (turn & 4) {
            const swap = fx;
            fx = fy;
            fy = swap;
        }
        if (turn & 2) fy = 1 - fy;
        if (turn & 1) fx = 1 - fx;
        dst[0] = (tileset.margin + (column * (tileset.width + tileset.spacing)) + (fx * tileset.width)) / size[0];
        dst[1] = (tileset.margin + (row * (tileset.height + tileset.spacing)) + (fy * tileset.height)) / size[1];
        return skin;
    }

    isTouchingLinear (vec) {
        const skin = this._tilesetPoint(vec, __tilesetPoint, true);
        return skin ? !!skin.isTouchingLinear(__tilesetPoint) : false;
    }

}

module.exports = TilemapSkin;
