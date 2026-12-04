// Desktop fork (section 379): a costume's automatic hitbox, its traced outline. The costume is sampled on a grid
// (one cell per costume unit, coarser for very large costumes), every separate part is walked along its outer cell
// edges (holes are filled), each loop is simplified with Douglas-Peucker (corners closer than the tolerance to the
// line between their neighbours are dropped), and each loop is cut into convex pieces (ear clipping, then
// Hertel-Mehlhorn), the only polygons touching compares. The paint editor's hitbox-shapes.js keeps its own copy of
// the convex cut for shapes drawn by hand (the editor does not depend on the renderer).

const {convexHull} = require('./pm-hitbox');

// The automatic hitbox's tolerance, in costume units (the editor's tolerance input starts at it)
const DEFAULT_TOLERANCE = 2;
// Larger costumes are sampled on a coarser grid
const MAX_CELLS = 1000000;
// A loop keeps at most this many corners (the tolerance grows until it does), a costume at most this many parts
const MAX_CORNERS = 128;
const MAX_LOOPS = 32;

// Directions along cell edges (y down): right, down, left, up
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

/**
 * Which cells are inside, holes filled: 1 inside, 0 outside, with a one-cell empty border.
 * @param {function} inside - (x, y) of a cell -> whether the costume covers it
 * @param {number} width - cells across
 * @param {number} height - cells down
 * @returns {Uint8Array} the mask, (width + 2) x (height + 2)
 */
const insideMask = (inside, width, height) => {
    const w = width + 2;
    const h = height + 2;
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (inside(x, y)) mask[((y + 1) * w) + x + 1] = 1;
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
 * A costume's traced outline.
 * @param {function} covers - (u, v) in 0..1 across the costume (v down) -> whether the costume covers that point
 * @param {Array<number>} size - the costume's size in costume units
 * @param {Array<number>} center - its rotation center in costume units (from the top left)
 * @param {number} tolerance - in costume units
 * @returns {{outlines: Array<Array<number>>, polygons: Array<Array<number>>}} outlines (one simple loop per part)
 * and their convex pieces, flat, counter-clockwise, in costume units around the rotation center, y up
 */
const traceCostume = (covers, size, center, tolerance) => {
    const empty = {outlines: [], polygons: []};
    if (!(size[0] > 0 && size[1] > 0)) return empty;
    const cell = Math.max(1, Math.sqrt(size[0] * size[1] / MAX_CELLS));
    const width = Math.max(1, Math.ceil(size[0] / cell));
    const height = Math.max(1, Math.ceil(size[1] / cell));
    const cellU = cell / size[0];
    const cellV = cell / size[1];
    const mask = insideMask((x, y) => covers((x + 0.5) * cellU, (y + 0.5) * cellV), width, height);
    const minArea2 = 2 * tolerance * tolerance;
    const loops = [];
    for (const loop of traceLoops(mask, width + 2, height + 2)) {
        // Mask corners -> costume units around the rotation center, y up (counter-clockwise from here on)
        const points = new Array(loop.length);
        for (let i = 0; i < loop.length; i += 2) {
            points[i] = ((loop[i] - 1) * cell) - center[0];
            points[i + 1] = center[1] - ((loop[i + 1] - 1) * cell);
        }
        // A thin part can make the simplified loop cross itself: simplify less; too many corners: simplify more
        let simple = null;
        let t = Math.max(tolerance, cell / 2);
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
        const area2 = signedArea2(simple);
        if (Math.abs(area2) < minArea2) continue;
        loops.push({points: area2 < 0 ? reverse(simple) : simple, area: Math.abs(area2)});
    }
    loops.sort((a, b) => b.area - a.area);
    const out = {outlines: [], polygons: []};
    for (const loop of loops.slice(0, MAX_LOOPS)) {
        const pieces = convexPieces(loop.points);
        out.outlines.push(loop.points);
        if (pieces) {
            out.polygons.push(...pieces);
        } else {
            // No ear left to clip (not expected for a simple loop): this part is kept whole, as its hull
            const hull = convexHull(loop.points);
            if (hull.length >= 6) out.polygons.push(hull);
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
    traceLoops,
    insideMask,
    simplifyLoop,
    selfIntersects,
    convexPieces
};
