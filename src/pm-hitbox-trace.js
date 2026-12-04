// Desktop fork (section 379): a costume's automatic hitbox, its traced outline. The costume is sampled on a grid
// (one cell per costume unit, coarser for very large costumes), every separate part is walked along its outer cell
// edges (holes are filled), each loop is simplified with Douglas-Peucker (corners closer than the tolerance to the
// line between their neighbours are dropped), and each loop is cut into convex pieces (ear clipping, then
// Hertel-Mehlhorn), the only polygons touching compares. The paint editor's hitbox-shapes.js keeps its own copy of
// the convex cut for shapes drawn by hand (the editor does not depend on the renderer).
// Section 381: those pieces are now only some of the candidates. Circles (at the widest points inside), pills
// (along straight middle lines), boxes (the largest rectangles that fit) and the pieces are each checked against the
// costume, and the cheapest set that matches it within the tolerance is kept (fitShapes): no shape reaches farther
// than the tolerance outside the costume, and every point of the costume is within the tolerance of a shape.

const {convexHull, rounded} = require('./pm-hitbox');

// The automatic hitbox's tolerance, in costume units (the editor's tolerance slider starts at it)
const DEFAULT_TOLERANCE = 2;
// Larger costumes are sampled on a coarser grid (section 381: coarser than before, the fitting checks every cell)
const MAX_CELLS = 65536;
// A loop keeps at most this many corners (the tolerance grows until it does), a costume at most this many parts
const MAX_CORNERS = 128;
const MAX_LOOPS = 32;
// Section 381: how many circles, pill starting points and boxes are tried, and in how many directions pills run
const MAX_CIRCLES = 64;
const PILL_SEEDS = 24;
const PILL_DIRECTIONS = 8;
const MAX_BOXES = 64;
// Section 381: what one shape costs touching (pm-hitbox.js separation), to compare sets: this per shape plus one
// per point (a circle has one point, a pill two, a box four)
const SHAPE_COST = 3;

// Directions along cell edges (y down): right, down, left, up
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

/**
 * Which cells are inside, holes filled: 1 inside, 0 outside, with an empty border.
 * @param {function} inside - (x, y) of a cell -> whether the costume covers it
 * @param {number} width - cells across
 * @param {number} height - cells down
 * @param {number} [pad] - the border's width in cells, at least 1 (section 381: room for shapes reaching past the
 * costume by up to the tolerance)
 * @returns {Uint8Array} the mask, (width + 2 pad) x (height + 2 pad)
 */
const insideMask = (inside, width, height, pad = 1) => {
    const w = width + (2 * pad);
    const h = height + (2 * pad);
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (inside(x, y)) mask[((y + pad) * w) + x + pad] = 1;
        }
    }
    // Empty cells reached from the border (8 neighbours, the counterpart of 4-neighbour parts) are outside; every
    // other empty cell is a hole and counts as inside
    const outside = new Uint8Array(w * h);
    const stack = [0];
    outside[0] = 1;
    while (stack.length) {
        const i = stack.pop();
        const x = i % w;
        const y = (i - x) / w;
        for (let dy = -1; dy <= 1; dy++) {
            const ny = y + dy;
            if (ny < 0 || ny >= h) continue;
            for (let dx = -1; dx <= 1; dx++) {
                const nx = x + dx;
                if (nx < 0 || nx >= w) continue;
                const j = (ny * w) + nx;
                if (!outside[j] && !mask[j]) {
                    outside[j] = 1;
                    stack.push(j);
                }
            }
        }
    }
    for (let i = 0; i < mask.length; i++) mask[i] = outside[i] ? 0 : 1;
    return mask;
};

/**
 * The outer loop of every 4-connected part, as the cell corners where the walk turns.
 * @param {Uint8Array} mask - from insideMask
 * @param {number} w - mask width
 * @param {number} h - mask height
 * @returns {Array<Array<number>>} loops, flat [x0, y0, ...] in mask cells, clockwise on screen (y down)
 */
const traceLoops = (mask, w, h) => {
    const seen = new Uint8Array(w * h);
    const isInside = (x, y) => x >= 0 && y >= 0 && x < w && y < h && mask[(y * w) + x] === 1;
    const loops = [];
    const fill = [];
    for (let start = 0; start < mask.length; start++) {
        if (!mask[start] || seen[start]) continue;
        // Mark this part (4 neighbours) so it is walked once
        seen[start] = 1;
        fill.push(start);
        while (fill.length) {
            const i = fill.pop();
            const x = i % w;
            if (i >= w && mask[i - w] && !seen[i - w]) { seen[i - w] = 1; fill.push(i - w); }
            if (i + w < mask.length && mask[i + w] && !seen[i + w]) { seen[i + w] = 1; fill.push(i + w); }
            if (x > 0 && mask[i - 1] && !seen[i - 1]) { seen[i - 1] = 1; fill.push(i - 1); }
            if (x < w - 1 && mask[i + 1] && !seen[i + 1]) { seen[i + 1] = 1; fill.push(i + 1); }
        }
        // Its first cell's top edge lies on the outline: walk it with the inside on the right hand
        const sx = start % w;
        const sy = (start - sx) / w;
        let x = sx;
        let y = sy;
        let d = 0;
        const loop = [];
        const limit = 4 * w * h;
        for (let step = 0; step < limit; step++) {
            x += DX[d];
            y += DY[d];
            // The two cells ahead, on the right hand (normal -DY, DX) and on the left hand
            const ax = x + Math.min(0, DX[d]);
            const ay = y + Math.min(0, DY[d]);
            const rx = ax + Math.min(0, -DY[d]);
            const ry = ay + Math.min(0, DX[d]);
            const lx = ax + Math.min(0, DY[d]);
            const ly = ay + Math.min(0, -DX[d]);
            let next = d;
            if (!isInside(rx, ry)) next = (d + 1) % 4;
            else if (isInside(lx, ly)) next = (d + 3) % 4;
            if (next !== d) loop.push(x, y);
            d = next;
            if (x === sx && y === sy && d === 0) break;
        }
        if (loop.length >= 6) loops.push(loop);
    }
    return loops;
};

/** Distance from point p to the segment a-b, squared. */
const segmentDistance2 = (px, py, ax, ay, bx, by) => {
    const vx = bx - ax;
    const vy = by - ay;
    const length2 = (vx * vx) + (vy * vy);
    let t = length2 ? (((px - ax) * vx) + ((py - ay) * vy)) / length2 : 0;
    t = Math.max(0, Math.min(1, t));
    const dx = ax + (t * vx) - px;
    const dy = ay + (t * vy) - py;
    return (dx * dx) + (dy * dy);
};

/**
 * A closed loop simplified with Douglas-Peucker, split at its first point and the point farthest from it.
 * @param {Array<number>} loop - flat points
 * @param {number} tolerance - largest distance a dropped corner may have from the simplified outline
 * @returns {Array<number>} the kept corners
 */
const simplifyLoop = (loop, tolerance) => {
    const n = loop.length / 2;
    let far = 0;
    let farDistance = -1;
    for (let i = 1; i < n; i++) {
        const dx = loop[i * 2] - loop[0];
        const dy = loop[(i * 2) + 1] - loop[1];
        if ((dx * dx) + (dy * dy) > farDistance) {
            far = i;
            farDistance = (dx * dx) + (dy * dy);
        }
    }
    const flat = loop.concat(loop[0], loop[1]);
    const keep = new Uint8Array(n + 1);
    keep[0] = keep[far] = keep[n] = 1;
    const tolerance2 = tolerance * tolerance;
    const stack = [0, far, far, n];
    while (stack.length) {
        const b = stack.pop();
        const a = stack.pop();
        let worst = -1;
        let worstDistance = tolerance2;
        for (let i = a + 1; i < b; i++) {
            const distance = segmentDistance2(flat[i * 2], flat[(i * 2) + 1],
                flat[a * 2], flat[(a * 2) + 1], flat[b * 2], flat[(b * 2) + 1]);
            if (distance > worstDistance) {
                worst = i;
                worstDistance = distance;
            }
        }
        if (worst >= 0) {
            keep[worst] = 1;
            stack.push(a, worst, worst, b);
        }
    }
    const out = [];
    for (let i = 0; i < n; i++) if (keep[i]) out.push(loop[i * 2], loop[(i * 2) + 1]);
    return out;
};

const cross = (ax, ay, bx, by, cx, cy) => ((bx - ax) * (cy - ay)) - ((by - ay) * (cx - ax));

/** True when two edges of a closed loop cross or touch, other than neighbours at their shared corner. */
const selfIntersects = loop => {
    const n = loop.length / 2;
    const onSegment = (px, py, ax, ay, bx, by) =>
        px >= Math.min(ax, bx) && px <= Math.max(ax, bx) && py >= Math.min(ay, by) && py <= Math.max(ay, by);
    for (let i = 0; i < n; i++) {
        const i2 = (i + 1) % n;
        const ax = loop[i * 2]; const ay = loop[(i * 2) + 1];
        const bx = loop[i2 * 2]; const by = loop[(i2 * 2) + 1];
        for (let j = i + 2; j < n; j++) {
            if (i === 0 && j === n - 1) continue;
            const j2 = (j + 1) % n;
            const cx = loop[j * 2]; const cy = loop[(j * 2) + 1];
            const dx = loop[j2 * 2]; const dy = loop[(j2 * 2) + 1];
            const d1 = cross(ax, ay, bx, by, cx, cy);
            const d2 = cross(ax, ay, bx, by, dx, dy);
            const d3 = cross(cx, cy, dx, dy, ax, ay);
            const d4 = cross(cx, cy, dx, dy, bx, by);
            if (((d1 > 0 && d2 < 0) || (d1 < 0 && d2 > 0)) && ((d3 > 0 && d4 < 0) || (d3 < 0 && d4 > 0))) return true;
            if ((d1 === 0 && onSegment(cx, cy, ax, ay, bx, by)) || (d2 === 0 && onSegment(dx, dy, ax, ay, bx, by)) ||
                (d3 === 0 && onSegment(ax, ay, cx, cy, dx, dy)) || (d4 === 0 && onSegment(bx, by, cx, cy, dx, dy))) {
                return true;
            }
        }
    }
    return false;
};

/** Twice the signed area of a flat loop (positive: counter-clockwise with y up). */
const signedArea2 = loop => {
    let sum = 0;
    const n = loop.length / 2;
    for (let i = 0; i < n; i++) {
        const j = (i + 1) % n;
        sum += (loop[i * 2] * loop[(j * 2) + 1]) - (loop[j * 2] * loop[(i * 2) + 1]);
    }
    return sum;
};

/** True when a counter-clockwise loop (as point indices into flat) turns left at every corner. */
const isConvexLoop = (flat, indices) => {
    const n = indices.length;
    for (let i = 0; i < n; i++) {
        const a = indices[i];
        const b = indices[(i + 1) % n];
        const c = indices[(i + 2) % n];
        if (cross(flat[a * 2], flat[(a * 2) + 1], flat[b * 2], flat[(b * 2) + 1],
            flat[c * 2], flat[(c * 2) + 1]) < -1e-9) return false;
    }
    return true;
};

const insideTriangle = (px, py, ax, ay, bx, by, cx, cy) =>
    cross(ax, ay, bx, by, px, py) >= 0 && cross(bx, by, cx, cy, px, py) >= 0 && cross(cx, cy, ax, ay, px, py) >= 0;

/**
 * Convex pieces of a simple counter-clockwise loop: triangles by ear clipping, then neighbours joined while the result
 * stays convex (Hertel-Mehlhorn). The same steps as the paint editor's hitbox-shapes.js convexPieces.
 * @param {Array<number>} clean - counter-clockwise flat points
 * @returns {?Array<Array<number>>} pieces as flat point lists; null when no ear is left (a loop crossing itself)
 */
const convexPieces = clean => {
    const n = clean.length / 2;
    const indices = [];
    for (let i = 0; i < n; i++) indices.push(i);
    if (isConvexLoop(clean, indices)) return [clean.slice()];
    const left = indices.slice();
    const triangles = [];
    let guard = n * n;
    while (left.length > 3 && guard-- > 0) {
        let clipped = false;
        for (let i = 0; i < left.length; i++) {
            const a = left[(i + left.length - 1) % left.length];
            const b = left[i];
            const c = left[(i + 1) % left.length];
            const ax = clean[a * 2]; const ay = clean[(a * 2) + 1];
            const bx = clean[b * 2]; const by = clean[(b * 2) + 1];
            const cx = clean[c * 2]; const cy = clean[(c * 2) + 1];
            if (cross(ax, ay, bx, by, cx, cy) <= 1e-9) continue; // a dent or a straight corner: not an ear
            let blocked = false;
            for (const p of left) {
                if (p === a || p === b || p === c) continue;
                if (insideTriangle(clean[p * 2], clean[(p * 2) + 1], ax, ay, bx, by, cx, cy)) {
                    blocked = true;
                    break;
                }
            }
            if (blocked) continue;
            triangles.push([a, b, c]);
            left.splice(i, 1);
            clipped = true;
            break;
        }
        if (!clipped) return null;
    }
    if (left.length === 3) triangles.push(left.slice());
    const pieces = triangles;
    let joined = true;
    while (joined) {
        joined = false;
        for (let i = 0; i < pieces.length && !joined; i++) {
            for (let j = i + 1; j < pieces.length && !joined; j++) {
                const p = pieces[i];
                const q = pieces[j];
                for (let e = 0; e < p.length && !joined; e++) {
                    const u = p[e];
                    const v = p[(e + 1) % p.length];
                    const f = q.findIndex((w, k) => w === v && q[(k + 1) % q.length] === u);
                    if (f < 0) continue;
                    const merged = [];
                    for (let k = 0; k < p.length; k++) merged.push(p[(e + 1 + k) % p.length]);
                    for (let k = 2; k < q.length; k++) merged.push(q[(f + k) % q.length]);
                    if (isConvexLoop(clean, merged)) {
                        pieces[i] = merged;
                        pieces.splice(j, 1);
                        joined = true;
                    }
                }
            }
        }
    }
    return pieces.map(piece => {
        const flat = [];
        for (const index of piece) flat.push(clean[index * 2], clean[(index * 2) + 1]);
        return flat;
    });
};

/**
 * Section 380: a part that is a circle or a pill within the tolerance, as that exact shape: its main direction (from
 * its corners' spread), its half width as the radius, and every corner and edge middle of the outline no farther from
 * the shape's edge than the tolerance.
 * @param {Array<number>} loop - the part's outline, unsimplified
 * @param {number} tolerance - in costume units
 * @returns {?Array<number>} the core (one point: a circle, two: a pill) with its radius, or null
 */
const fitRound = (loop, tolerance) => {
    const n = loop.length / 2;
    if (n < 4) return null;
    let mx = 0;
    let my = 0;
    for (let i = 0; i < loop.length; i += 2) {
        mx += loop[i];
        my += loop[i + 1];
    }
    mx /= n;
    my /= n;
    let xx = 0;
    let xy = 0;
    let yy = 0;
    for (let i = 0; i < loop.length; i += 2) {
        const dx = loop[i] - mx;
        const dy = loop[i + 1] - my;
        xx += dx * dx;
        xy += dx * dy;
        yy += dy * dy;
    }
    const angle = Math.atan2(2 * xy, xx - yy) / 2;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    let minS = Infinity;
    let maxS = -Infinity;
    let minT = Infinity;
    let maxT = -Infinity;
    for (let i = 0; i < loop.length; i += 2) {
        const dx = loop[i] - mx;
        const dy = loop[i + 1] - my;
        const s = (dx * ux) + (dy * uy);
        const t = (dy * ux) - (dx * uy);
        if (s < minS) minS = s;
        if (s > maxS) maxS = s;
        if (t < minT) minT = t;
        if (t > maxT) maxT = t;
    }
    const r = (maxT - minT) / 2;
    if (!(r > tolerance)) return null;
    const t0 = (maxT + minT) / 2;
    let s1 = minS + r;
    let s2 = maxS - r;
    if (s2 - s1 < tolerance) s1 = s2 = (minS + maxS) / 2;
    const x0 = mx - (t0 * uy);
    const y0 = my + (t0 * ux);
    const core = s1 === s2 ? [x0 + (s1 * ux), y0 + (s1 * uy)] :
        [x0 + (s1 * ux), y0 + (s1 * uy), x0 + (s2 * ux), y0 + (s2 * uy)];
    const ax = core[0];
    const ay = core[1];
    const bx = core.length === 4 ? core[2] : ax;
    const by = core.length === 4 ? core[3] : ay;
    const off = (px, py) => Math.abs(Math.sqrt(segmentDistance2(px, py, ax, ay, bx, by)) - r);
    for (let i = 0; i < loop.length; i += 2) {
        const j = (i + 2) % loop.length;
        if (off(loop[i], loop[i + 1]) > tolerance ||
            off((loop[i] + loop[j]) / 2, (loop[i + 1] + loop[j + 1]) / 2) > tolerance) return null;
    }
    return rounded(core, r);
};

/**
 * Section 381: only the largest parts are kept: at most MAX_LOOPS, none smaller than minCells except the largest (a
 * small costume keeps a hitbox at any tolerance); the others are cleared from the mask.
 * @param {Uint8Array} mask - from insideMask, changed in place
 * @param {number} w - mask width
 * @param {number} minCells - the smallest part kept, in cells
 */
const keepLargestParts = (mask, w, minCells) => {
    const label = new Int32Array(mask.length);
    const parts = [];
    const fill = [];
    for (let start = 0; start < mask.length; start++) {
        if (!mask[start] || label[start]) continue;
        const id = parts.length + 1;
        const cells = [start];
        label[start] = id;
        fill.push(start);
        while (fill.length) {
            const i = fill.pop();
            const x = i % w;
            const next = [i - w, i + w, x > 0 ? i - 1 : -1, x < w - 1 ? i + 1 : -1];
            for (const j of next) {
                if (j >= 0 && j < mask.length && mask[j] && !label[j]) {
                    label[j] = id;
                    cells.push(j);
                    fill.push(j);
                }
            }
        }
        parts.push(cells);
    }
    parts.sort((a, b) => b.length - a.length);
    parts.forEach((cells, index) => {
        if (index >= MAX_LOOPS || (index > 0 && cells.length < minCells)) for (const i of cells) mask[i] = 0;
    });
};

/**
 * Section 381: squared distance (in cells) from every cell to the nearest cell where `target` is set (Felzenszwalb
 * and Huttenlocher's exact distance transform, one pass down the columns, one along the rows).
 * @param {Uint8Array} target - 1 where the distance is 0
 * @param {number} w - width
 * @param {number} h - height
 * @returns {Float64Array} squared distances
 */
const distanceTransform = (target, w, h) => {
    const FAR = 1e20;
    const out = new Float64Array(w * h);
    for (let i = 0; i < out.length; i++) out[i] = target[i] ? 0 : FAR;
    const n = Math.max(w, h);
    const f = new Float64Array(n);
    const d = new Float64Array(n);
    const v = new Int32Array(n);
    const z = new Float64Array(n + 1);
    const pass = (start, stride, length) => {
        for (let q = 0; q < length; q++) f[q] = out[start + (q * stride)];
        let k = 0;
        v[0] = 0;
        z[0] = -FAR;
        z[1] = FAR;
        for (let q = 1; q < length; q++) {
            let s = ((f[q] + (q * q)) - (f[v[k]] + (v[k] * v[k]))) / ((2 * q) - (2 * v[k]));
            while (s <= z[k]) {
                k--;
                s = ((f[q] + (q * q)) - (f[v[k]] + (v[k] * v[k]))) / ((2 * q) - (2 * v[k]));
            }
            k++;
            v[k] = q;
            z[k] = s;
            z[k + 1] = FAR;
        }
        k = 0;
        for (let q = 0; q < length; q++) {
            while (z[k + 1] < q) k++;
            const dq = q - v[k];
            d[q] = (dq * dq) + f[v[k]];
        }
        for (let q = 0; q < length; q++) out[start + (q * stride)] = d[q];
    };
    for (let x = 0; x < w; x++) pass(x, w, h);
    for (let y = 0; y < h; y++) pass(y * w, 1, w);
    return out;
};

const popcount = value => {
    let v = value - ((value >>> 1) & 0x55555555);
    v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
    return (((v + (v >>> 4)) & 0x0F0F0F0F) * 0x01010101) >>> 24;
};

/**
 * Section 381: how far a point is from a candidate shape (0 inside it). Shapes are in mask cells (y down):
 * {kind: 'circle', x, y, r}, {kind: 'pill', x1, y1, x2, y2, r}, {kind: 'box', x0, y0, x1, y1} (its edges),
 * {kind: 'polygon', points} (convex, its inside on the left of every side).
 * @param {object} s - the shape
 * @param {number} px - x
 * @param {number} py - y
 * @returns {number} the distance
 */
const shapeDistance = (s, px, py) => {
    if (s.kind === 'circle') return Math.sqrt(((px - s.x) * (px - s.x)) + ((py - s.y) * (py - s.y))) - s.r;
    if (s.kind === 'pill') return Math.sqrt(segmentDistance2(px, py, s.x1, s.y1, s.x2, s.y2)) - s.r;
    if (s.kind === 'box') {
        const dx = Math.max(s.x0 - px, 0, px - s.x1);
        const dy = Math.max(s.y0 - py, 0, py - s.y1);
        return Math.sqrt((dx * dx) + (dy * dy));
    }
    const p = s.points;
    const n = p.length;
    let inside = true;
    let best = Infinity;
    for (let i = 0; i < n; i += 2) {
        const j = (i + 2) % n;
        if (cross(p[i], p[i + 1], p[j], p[j + 1], px, py) < 0) inside = false;
        const distance = segmentDistance2(px, py, p[i], p[i + 1], p[j], p[j + 1]);
        if (distance < best) best = distance;
    }
    return inside ? 0 : Math.sqrt(best);
};

/** A candidate shape's bounds in mask cells: [left, top, right, bottom]. */
const shapeBounds = s => {
    if (s.kind === 'circle') return [s.x - s.r, s.y - s.r, s.x + s.r, s.y + s.r];
    if (s.kind === 'pill') {
        return [Math.min(s.x1, s.x2) - s.r, Math.min(s.y1, s.y2) - s.r,
            Math.max(s.x1, s.x2) + s.r, Math.max(s.y1, s.y2) + s.r];
    }
    if (s.kind === 'box') return [s.x0, s.y0, s.x1, s.y1];
    const b = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < s.points.length; i += 2) {
        b[0] = Math.min(b[0], s.points[i]);
        b[1] = Math.min(b[1], s.points[i + 1]);
        b[2] = Math.max(b[2], s.points[i]);
        b[3] = Math.max(b[3], s.points[i + 1]);
    }
    return b;
};

/** What a shape costs touching (SHAPE_COST). */
const shapeCost = s => SHAPE_COST + (s.kind === 'circle' ? 1 : s.kind === 'pill' ? 2 : s.kind === 'box' ? 4 :
    s.points.length / 2);

/**
 * Section 381: a circle moved and resized to match the outline near it best (least squares, Kasa's method), from
 * the middles of the costume's cell edges within `band` of it; twice, each time with the edges near the last fit.
 * Kept as it was when too few edges are near or the fit wanders off (a short arc fits badly).
 * @param {object} circle - {x, y, r} in mask cells
 * @param {Float64Array} edges - the edge middles, flat [x0, y0, ...]
 * @param {number} band - how far from the circle edges count, in cells
 * @returns {object} the circle
 */
const refineCircle = (circle, edges, band) => {
    let {x, y, r} = circle;
    for (let pass = 0; pass < 2; pass++) {
        let n = 0;
        let sx = 0; let sy = 0; let sxx = 0; let syy = 0; let sxy = 0; let sz = 0; let sxz = 0; let syz = 0;
        for (let i = 0; i < edges.length; i += 2) {
            const px = edges[i] - x;
            const py = edges[i + 1] - y;
            if (Math.abs(Math.sqrt((px * px) + (py * py)) - r) > band) continue;
            const z = (px * px) + (py * py);
            n++;
            sx += px; sy += py; sxx += px * px; syy += py * py; sxy += px * py; sz += z; sxz += px * z; syz += py * z;
        }
        if (n < 8) return circle;
        // Solve [sxx sxy sx; sxy syy sy; sx sy n] [D E F] = -[sxz syz sz] (Cramer's rule)
        const det3 = (a, b, c, d, e, f, g, h, k) => (a * ((e * k) - (f * h))) - (b * ((d * k) - (f * g))) +
            (c * ((d * h) - (e * g)));
        const det = det3(sxx, sxy, sx, sxy, syy, sy, sx, sy, n);
        if (!(Math.abs(det) > 1e-9)) return circle;
        const D = det3(-sxz, sxy, sx, -syz, syy, sy, -sz, sy, n) / det;
        const E = det3(sxx, -sxz, sx, sxy, -syz, sy, sx, -sz, n) / det;
        const F = det3(sxx, sxy, -sxz, sxy, syy, -syz, sx, sy, -sz) / det;
        const cx = -D / 2;
        const cy = -E / 2;
        const r2 = (cx * cx) + (cy * cy) - F;
        if (!(r2 > 0)) return circle;
        x += cx;
        y += cy;
        r = Math.sqrt(r2);
    }
    const moved = Math.sqrt(((x - circle.x) * (x - circle.x)) + ((y - circle.y) * (y - circle.y)));
    return moved <= band && Math.abs(r - circle.r) <= band ? {x, y, r} : circle;
};

/**
 * Section 381: the cheapest set of shapes that matches the costume within the tolerance. Candidates follow the
 * outline (circles and pills as wide as the costume there, boxes of its cells, the outline's pieces): the tolerance
 * only lets them leave out detail, it does not make them larger. Each candidate is checked
 * cell by cell: a cell whose middle it covers must be allowed (inside, or outside by at most the tolerance), and the
 * cells of the costume it brings within the tolerance are its reach. Shapes are then picked greedily by reach per
 * cost until every cell of the costume is reached, and those the others make unneeded are dropped again.
 * @param {Uint8Array} mask - the costume's cells (parts kept), with a border of at least the tolerance
 * @param {number} w - mask width
 * @param {number} h - mask height
 * @param {number} tolerance - in cells
 * @param {Array<object>} given - shapes always tried (the convex pieces, whole-part circles and pills), in mask cells;
 * `checked: false` skips the "allowed" check (the pieces follow the outline within the tolerance already)
 * @returns {Array<object>} the shapes picked, in mask cells
 */
const fitShapes = (mask, w, h, tolerance, given) => {
    const size = w * h;
    const outside = new Uint8Array(size);
    for (let i = 0; i < size; i++) outside[i] = mask[i] ? 0 : 1;
    const inside2 = distanceTransform(outside, w, h);
    const outside2 = distanceTransform(mask, w, h);
    const allowed = new Uint8Array(size);
    for (let i = 0; i < size; i++) allowed[i] = mask[i] || Math.sqrt(outside2[i]) - 0.5 <= tolerance ? 1 : 0;
    // A cell's middle within this of a shape brings the whole cell within the tolerance
    const reach = tolerance + 0.5;
    const words = (size + 31) >>> 5;
    const candidates = [];
    const add = (s, checked) => {
        const b = shapeBounds(s);
        if (checked && (b[0] < 0 || b[1] < 0 || b[2] > w || b[3] > h)) return false;
        const x0 = Math.max(0, Math.floor(b[0] - reach));
        const y0 = Math.max(0, Math.floor(b[1] - reach));
        const x1 = Math.min(w - 1, Math.ceil(b[2] + reach));
        const y1 = Math.min(h - 1, Math.ceil(b[3] + reach));
        if (x1 < x0 || y1 < y0) return false;
        const first = ((y0 * w) + x0) >>> 5;
        const bits = new Uint32Array((((y1 * w) + x1) >>> 5) - first + 1);
        let count = 0;
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const distance = shapeDistance(s, x + 0.5, y + 0.5);
                if (distance > reach) continue;
                const i = (y * w) + x;
                if (distance <= 0 && checked && !allowed[i]) return false;
                if (mask[i]) {
                    bits[(i >>> 5) - first] |= 1 << (i & 31);
                    count++;
                }
            }
        }
        if (!count) return false;
        candidates.push({s, bits, first, cost: shapeCost(s)});
        return true;
    };
    // Circles: at the widest points inside (no wider neighbour), widest first, not too close to one already tried
    const peaks = [];
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const i = (y * w) + x;
            const d = inside2[i];
            if (!mask[i] || d < inside2[i - 1] || d < inside2[i + 1] || d < inside2[i - w] || d < inside2[i + w] ||
                d < inside2[i - w - 1] || d < inside2[i - w + 1] || d < inside2[i + w - 1] ||
                d < inside2[i + w + 1]) continue;
            peaks.push(i);
        }
    }
    peaks.sort((a, b) => inside2[b] - inside2[a]);
    // The middles of the edges between costume cells and outside cells (y down, mask cells), for refineCircle
    const edgeList = [];
    for (let y = 1; y < h - 1; y++) {
        for (let x = 1; x < w - 1; x++) {
            const i = (y * w) + x;
            if (!mask[i]) continue;
            if (!mask[i - 1]) edgeList.push(x, y + 0.5);
            if (!mask[i + 1]) edgeList.push(x + 1, y + 0.5);
            if (!mask[i - w]) edgeList.push(x + 0.5, y);
            if (!mask[i + w]) edgeList.push(x + 0.5, y + 1);
        }
    }
    const edges = Float64Array.from(edgeList);
    // Only edges near the circle: a wider band would pull in neighbouring straight edges
    const band = Math.max(2, Math.min(tolerance, 3));
    const seeds = [];
    for (const i of peaks) {
        if (seeds.length >= MAX_CIRCLES) break;
        const x = (i % w) + 0.5;
        const y = Math.floor(i / w) + 0.5;
        const r = Math.sqrt(inside2[i]) - 0.5;
        if (seeds.some(seed => ((seed.x - x) * (seed.x - x)) + ((seed.y - y) * (seed.y - y)) <
            Math.max(1, seed.r * seed.r / 4))) continue;
        const seed = {x, y, r};
        seeds.push(seed);
        // r: the distance to the nearest outside cell's middle less half a cell, about the costume's own width here
        if (r > 0) {
            const fit = refineCircle(seed, edges, band);
            if (fit === seed || !add({kind: 'circle', x: fit.x, y: fit.y, r: fit.r}, true)) {
                add({kind: 'circle', x, y, r}, true);
            }
        }
    }
    // Pills: from the widest circles, along each direction while the costume stays about as wide
    const tried = new Set();
    const widthAt = (px, py) => {
        const x = Math.floor(px);
        const y = Math.floor(py);
        if (x < 0 || y < 0 || x >= w || y >= h || !mask[(y * w) + x]) return -1;
        return Math.sqrt(inside2[(y * w) + x]) - 0.5;
    };
    for (const seed of seeds.slice(0, PILL_SEEDS)) {
        for (let k = 0; k < PILL_DIRECTIONS; k++) {
            const ux = Math.cos(k * Math.PI / PILL_DIRECTIONS);
            const uy = Math.sin(k * Math.PI / PILL_DIRECTIONS);
            const walk = sign => {
                let t = 0;
                while (widthAt(seed.x + (sign * (t + 0.5) * ux), seed.y + (sign * (t + 0.5) * uy)) >= seed.r - 0.5) {
                    t += 0.5;
                }
                return t;
            };
            const ahead = walk(1);
            const behind = walk(-1);
            if (ahead + behind < Math.max(1, seed.r)) continue;
            const ends = [seed.x + (ahead * ux), seed.y + (ahead * uy), seed.x - (behind * ux), seed.y - (behind * uy)];
            const key = ends.map(Math.round).join();
            if (tried.has(key)) continue;
            tried.add(key);
            if (seed.r > 0) add({kind: 'pill', x1: ends[0], y1: ends[1], x2: ends[2], y2: ends[3], r: seed.r}, true);
        }
    }
    // Boxes: the largest rectangles of the costume's cells (each row's histogram of cells above it), largest first,
    // none inside one already kept
    const sums = new Int32Array((w + 1) * (h + 1));
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            sums[((y + 1) * (w + 1)) + x + 1] = mask[(y * w) + x] + sums[(y * (w + 1)) + x + 1] +
                sums[((y + 1) * (w + 1)) + x] - sums[(y * (w + 1)) + x];
        }
    }
    const insideCount = (x0, y0, x1, y1) => sums[(y1 * (w + 1)) + x1] - sums[(y0 * (w + 1)) + x1] -
        sums[(y1 * (w + 1)) + x0] + sums[(y0 * (w + 1)) + x0];
    const boxes = new Map();
    const heights = new Int32Array(w + 1);
    const stackX = new Int32Array(w + 1);
    const stackH = new Int32Array(w + 1);
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) heights[x] = mask[(y * w) + x] ? heights[x] + 1 : 0;
        let top = 0;
        for (let x = 0; x <= w; x++) {
            const height = heights[x];
            let start = x;
            while (top > 0 && stackH[top - 1] >= height) {
                top--;
                const sx = stackX[top];
                const sh = stackH[top];
                if (sh >= 2 && x - sx >= 2) {
                    const box = [sx, y + 1 - sh, x, y + 1];
                    const count = insideCount(box[0], box[1], box[2], box[3]);
                    if (count > 0) boxes.set(box.join(), {box, count});
                }
                start = sx;
            }
            if (height > 0) {
                stackX[top] = start;
                stackH[top] = height;
                top++;
            }
        }
    }
    const kept = [];
    for (const {box} of Array.from(boxes.values()).sort((a, b) => b.count - a.count)) {
        if (kept.length >= MAX_BOXES) break;
        if (kept.some(k => k[0] <= box[0] && k[1] <= box[1] && k[2] >= box[2] && k[3] >= box[3])) continue;
        kept.push(box);
        add({kind: 'box', x0: box[0], y0: box[1], x1: box[2], y1: box[3]}, false);
    }
    // Last, so that a box, circle or pill wins over a piece that does as well for the same cost
    for (const s of given) add(s, s.checked !== false);
    // Greedy: the most newly reached cells per cost, until every cell of the costume is reached
    const open = new Uint32Array(words);
    let left = 0;
    for (let i = 0; i < size; i++) {
        if (mask[i]) {
            open[i >>> 5] |= 1 << (i & 31);
            left++;
        }
    }
    const gainOf = c => {
        let gain = 0;
        for (let k = 0; k < c.bits.length; k++) gain += popcount(c.bits[k] & open[c.first + k]);
        return gain;
    };
    const picked = [];
    const used = new Uint8Array(candidates.length);
    while (left > 0) {
        let best = -1;
        let bestScore = 0;
        let bestGain = 0;
        for (let j = 0; j < candidates.length; j++) {
            if (used[j]) continue;
            const gain = gainOf(candidates[j]);
            const score = gain / candidates[j].cost;
            if (score > bestScore) {
                best = j;
                bestScore = score;
                bestGain = gain;
            }
        }
        if (best < 0) break;
        used[best] = 1;
        const c = candidates[best];
        for (let k = 0; k < c.bits.length; k++) open[c.first + k] &= ~c.bits[k];
        picked.push(c);
        left -= bestGain;
    }
    // A shape whose every reached cell another shape reaches too is not needed (the last picked, smallest, first)
    const reached = new Uint16Array(size);
    const eachCell = (c, action) => {
        for (let k = 0; k < c.bits.length; k++) {
            let v = c.bits[k];
            while (v) {
                const bit = 31 - Math.clz32(v & -v);
                action(((c.first + k) << 5) + bit);
                v &= v - 1;
            }
        }
    };
    for (const c of picked) eachCell(c, i => reached[i]++);
    for (let j = picked.length - 1; j >= 0; j--) {
        let needed = false;
        eachCell(picked[j], i => {
            if (reached[i] < 2) needed = true;
        });
        if (needed) continue;
        eachCell(picked[j], i => reached[i]--);
        picked.splice(j, 1);
    }
    return picked.map(c => c.s);
};

/**
 * A costume's automatic hitbox (section 381: fitted shapes, formerly its traced outline).
 * @param {function} covers - (u, v) in 0..1 across the costume (v down) -> whether the costume covers that point
 * @param {Array<number>} size - the costume's size in costume units
 * @param {Array<number>} center - its rotation center in costume units (from the top left)
 * @param {number} tolerance - in costume units
 * @returns {{polygons: Array<Array<number>>, shapes: Array<object>}} the hitbox as touching compares it (convex
 * polygons, circles and pills: pm-hitbox.js), flat, counter-clockwise, in costume units around the rotation center,
 * y up; and the same as the shapes a project keeps (box, circle, pill, polygon), for the paint editor
 */
const traceCostume = (covers, size, center, tolerance) => {
    const out = {polygons: [], shapes: []};
    if (!(size[0] > 0 && size[1] > 0)) return out;
    const cell = Math.max(1, Math.sqrt(size[0] * size[1] / MAX_CELLS));
    const width = Math.max(1, Math.ceil(size[0] / cell));
    const height = Math.max(1, Math.ceil(size[1] / cell));
    const cellU = cell / size[0];
    const cellV = cell / size[1];
    tolerance = Math.max(tolerance, cell / 2);
    const pad = Math.ceil(tolerance / cell) + 2;
    const w = width + (2 * pad);
    const h = height + (2 * pad);
    const mask = insideMask((x, y) => covers((x + 0.5) * cellU, (y + 0.5) * cellV), width, height, pad);
    keepLargestParts(mask, w, tolerance * tolerance / (cell * cell));
    // Mask cells <-> costume units around the rotation center, y up
    const toX = x => ((x - pad) * cell) - center[0];
    const toY = y => center[1] - ((y - pad) * cell);
    const fromX = x => ((x + center[0]) / cell) + pad;
    const fromY = y => ((center[1] - y) / cell) + pad;
    const given = [];
    const plain = [];
    for (const loop of traceLoops(mask, w, h)) {
        const points = new Array(loop.length);
        for (let i = 0; i < loop.length; i += 2) {
            points[i] = toX(loop[i]);
            points[i + 1] = toY(loop[i + 1]);
        }
        // A thin part can make the simplified loop cross itself: simplify less; too many corners: simplify more
        let simple = null;
        let t = tolerance;
        for (let tries = 0; tries < 12 && !simple; tries++) {
            const candidate = simplifyLoop(points, t);
            if (candidate.length < 6 || selfIntersects(candidate)) {
                if (t <= cell / 2) simple = points;
                t /= 2;
            } else if (candidate.length > MAX_CORNERS * 2) {
                t *= 2;
            } else {
                simple = candidate;
            }
        }
        if (!simple) simple = points;
        if (signedArea2(simple) < 0) simple = reverse(simple);
        // Section 380: a whole part that is a circle or a pill
        const round = fitRound(points, Math.max(tolerance, cell));
        if (round) {
            const s = round.length === 2 ?
                {kind: 'circle', x: fromX(round[0]), y: fromY(round[1]), r: round.r / cell} :
                {kind: 'pill', x1: fromX(round[0]), y1: fromY(round[1]), x2: fromX(round[2]), y2: fromY(round[3]),
                    r: round.r / cell};
            given.push(s);
            plain.push(s);
        }
        const pieces = convexPieces(simple) || [convexHull(simple)];
        const pieceShapes = [];
        for (const piece of pieces) {
            if (piece.length < 6) continue;
            // y down in mask cells: reversed to keep the inside on the left
            const cells = [];
            for (let i = piece.length - 2; i >= 0; i -= 2) cells.push(fromX(piece[i]), fromY(piece[i + 1]));
            const s = {kind: 'polygon', points: cells, piece, checked: false};
            given.push(s);
            pieceShapes.push(s);
        }
        if (!round) plain.push(...pieceShapes);
    }
    // The fitted shapes, unless the plain outline (a circle or pill per part, else its convex pieces) costs less
    const cost = list => list.reduce((sum, s) => sum + shapeCost(s), 0);
    let shapes = fitShapes(mask, w, h, tolerance / cell, given);
    if (cost(plain) < cost(shapes)) shapes = plain;
    const round2 = value => Math.round(value * 100) / 100;
    for (const s of shapes) {
        if (s.kind === 'circle') {
            const core = rounded([toX(s.x), toY(s.y)], s.r * cell);
            out.polygons.push(core);
            out.shapes.push({type: 'circle', x: round2(core[0]), y: round2(core[1]), r: round2(core.r)});
        } else if (s.kind === 'pill') {
            const core = rounded([toX(s.x1), toY(s.y1), toX(s.x2), toY(s.y2)], s.r * cell);
            out.polygons.push(core);
            out.shapes.push({type: 'pill', x1: round2(core[0]), y1: round2(core[1]), x2: round2(core[2]),
                y2: round2(core[3]), r: round2(core.r)});
        } else if (s.kind === 'box') {
            const left = toX(s.x0);
            const right = toX(s.x1);
            const top = toY(s.y0);
            const bottom = toY(s.y1);
            out.polygons.push([left, bottom, right, bottom, right, top, left, top]);
            out.shapes.push({type: 'box', x: round2((left + right) / 2), y: round2((top + bottom) / 2),
                w: round2(right - left), h: round2(top - bottom)});
        } else {
            out.polygons.push(s.piece);
            out.shapes.push({type: 'polygon', points: s.piece.map(round2)});
        }
    }
    return out;
};

const reverse = flat => {
    const out = [];
    for (let i = flat.length - 2; i >= 0; i -= 2) out.push(flat[i], flat[i + 1]);
    return out;
};

module.exports = {
    DEFAULT_TOLERANCE,
    traceCostume,
    // for tests
    fitRound,
    fitShapes,
    distanceTransform,
    traceLoops,
    insideMask,
    simplifyLoop,
    selfIntersects,
    convexPieces
};
