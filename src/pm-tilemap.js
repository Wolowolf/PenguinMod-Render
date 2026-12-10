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
const twgl = require('twgl.js');

const Skin = require('./Skin');

const __tilesetPoint = twgl.v3.create();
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
        // touching color reads colors through the silhouette; touching itself goes through isTouchingNearest/Linear
        this._silhouette = {
            colorAtNearest: (vec, dst) => this._colorAt(vec, dst, false),
            colorAtLinear: (vec, dst) => this._colorAt(vec, dst, true),
            isTouchingNearest: vec => this.isTouchingNearest(vec),
            isTouchingLinear: vec => this.isTouchingLinear(vec),
            unlazy () {},
            update () {}
        };
    }

    dispose () {
        const gl = this._renderer.gl;
        for (const entry of this._gpu.values()) gl.deleteTexture(entry.texture);
        this._gpu.clear();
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
        // tile coordinates as getLocalPosition works out texture coordinates (a 2D transform: no perspective)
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
        const steps = lastColumn + lastRow + 3;
        for (let step = 0; step < steps && t <= leave; step++) {
            const value = this._layer.tileAt(column + firstColumn, row + firstRow);
            const id = value & 0xffff;
            // a whole square wherever a tile shows (section 424: its frame); the number placed is reported
            if (id !== 0 && this.pmShownTile(id) <= count) {
                if (!(t < hit[0])) return false;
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
                hit[3] = column + firstColumn;
                hit[4] = row + firstRow;
                hit[5] = id;
                return true;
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
     * @param {twgl.v3} vec - a point in this skin's texture coordinates
     * @param {twgl.v3} dst - gets the same point in the tileset's texture coordinates
     * @returns {?Skin} the tileset's skin; null when no tile pixel is there
     */
    _tilesetPoint (vec, dst) {
        const value = this.pmTileAt(vec);
        const placed = value & 0xffff;
        if (placed === 0) return null;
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

    isTouchingNearest (vec) {
        const skin = this._tilesetPoint(vec, __tilesetPoint);
        return skin ? !!skin.isTouchingNearest(__tilesetPoint) : false;
    }

    isTouchingLinear (vec) {
        const skin = this._tilesetPoint(vec, __tilesetPoint);
        return skin ? !!skin.isTouchingLinear(__tilesetPoint) : false;
    }

    _colorAt (vec, dst, linear) {
        const skin = this._tilesetPoint(vec, __tilesetPoint);
        if (!skin) {
            dst[0] = dst[1] = dst[2] = dst[3] = 0;
            return dst;
        }
        return linear ? skin._silhouette.colorAtLinear(__tilesetPoint, dst) :
            skin._silhouette.colorAtNearest(__tilesetPoint, dst);
    }
}

module.exports = TilemapSkin;
