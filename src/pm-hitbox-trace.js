// Desktop fork (section 379): a costume's automatic hitbox, from its outline. The costume is sampled on a grid,
// every separate part is walked along its outer cell edges (holes are filled), each loop is simplified with
// Douglas-Peucker and cut into convex pieces (ear clipping, then Hertel-Mehlhorn). The paint editor's
// hitbox-shapes.js keeps its own copy of the convex cut for shapes drawn by hand (the editor does not depend on the
// renderer).
// Section 383: the grid and those pieces are the job of the hitbox search (pm-hitbox-fit.js), which picks the set of
// circles, pills, boxes and polygons with the lowest cost + price x error for the costume's level. Section 386: the
// search's cells keep the costume's holes (a shape covering one pays for it like for any outside cell); only the
// outline's walk fills them. Here: the job
// (fitJob), its result in costume units (fitShapes), and the quick fit the engine makes itself for a costume
// without a saved fit (traceCostume); the paint editor's thorough fit runs the same search in workers.

const {rounded} = require('./pm-hitbox');
const {PM_HITBOX_COSTS, pmFitHitbox, pmHitboxPrice, pmPickHitbox} = require('./pm-hitbox-fit');

// The automatic hitbox's level without one of its own: 1 (tight) .. 20 (cheap)
const DEFAULT_LEVEL = 8;
// Cells of the quick fit's grid (the engine's own, at a costume's first touch: ~15 ms for a sprite), of a sprite's
// with shape-changing effects (fitted again whenever they change: ~10 ms) and of the editor's thorough fit
const QUICK_CELLS = 400;
const EFFECT_CELLS = 200;
const THOROUGH_CELLS = 3600;
// A loop keeps at most this many corners (simplified more until it does); at most this many parts give pieces
const MAX_CORNERS = 64;
const MAX_LOOPS = 32;

// Directions along cell edges (y down): right, down, left, up
const DX = [1, 0, -1, 0];
const DY = [0, 1, 0, -1];

/**
 * Which cells are inside, holes filled (unless keepHoles): 1 inside, 0 outside, with an empty border.
 * @param {function} inside - (x, y) of a cell -> whether the costume covers it
 * @param {number} width - cells across
 * @param {number} height - cells down
 * @param {number} [pad] - the border's width in cells, at least 1 (section 381: room for shapes reaching past the
 * costume by up to the tolerance)
 * @param {boolean} [keepHoles] - section 386: holes stay outside
 * @returns {Uint8Array} the mask, (width + 2 pad) x (height + 2 pad)
 */
const insideMask = (inside, width, height, pad = 1, keepHoles = false) => {
    const w = width + (2 * pad);
    const h = height + (2 * pad);
    const mask = new Uint8Array(w * h);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            if (inside(x, y)) mask[((y + pad) * w) + x + pad] = 1;
        }
    }
    if (keepHoles) return mask;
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

/** Twice the signed area of a flat loop (positive: counter-clockwise with y up, clockwise on screen with y down). */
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
 * Section 383: the hitbox search's job for a costume: its cells, a border for shapes reaching past the costume, and
 * the convex pieces of its outline as candidates. Each cell is sampled about once per costume unit (3 x 3 to 6 x 6):
 * it is covered when half its samples are, or when any is and no neighbour is half covered (a line thinner than a
 * cell stays; the edge of a larger part does not grow).
 * @param {function} covers - (u, v) in 0..1 across the costume (v down) -> whether the costume covers that point
 * @param {Array<number>} size - the costume's size in costume units
 * @param {number} cells - about how many cells the costume gets
 * @returns {?object} {mask, w, h, pad, cell, polygons}; null for a costume of no size
 */
const fitJob = (covers, size, cells) => {
    if (!(size[0] > 0 && size[1] > 0)) return null;
    const cell = Math.sqrt(size[0] * size[1] / cells);
    const width = Math.max(1, Math.ceil(size[0] / cell));
    const height = Math.max(1, Math.ceil(size[1] / cell));
    const cellU = cell / size[0];
    const cellV = cell / size[1];
    const pad = Math.ceil(0.1 * Math.max(width, height)) + 2;
    const samples = Math.min(6, Math.max(3, Math.ceil(cell)));
    const share = new Float32Array(width * height);
    for (let y = 0; y < height; y++) {
        for (let x = 0; x < width; x++) {
            let count = 0;
            for (let a = 0; a < samples; a++) {
                for (let b = 0; b < samples; b++) {
                    if (covers((x + ((a + 0.5) / samples)) * cellU, (y + ((b + 0.5) / samples)) * cellV)) count++;
                }
            }
            share[(y * width) + x] = count / (samples * samples);
        }
    }
    const half = (x, y) => x >= 0 && y >= 0 && x < width && y < height && share[(y * width) + x] >= 0.5;
    const mask = insideMask((x, y) => {
        const part = share[(y * width) + x];
        return part >= 0.5 || (part > 0 && !half(x - 1, y) && !half(x + 1, y) && !half(x, y - 1) && !half(x, y + 1));
    }, width, height, pad, true);
    const w = width + (2 * pad);
    const h = height + (2 * pad);
    let area = 0;
    for (let i = 0; i < mask.length; i++) area += mask[i];
    const polygons = [];
    const loops = traceLoops(mask, w, h).sort((a, b) => b.length - a.length);
    for (let l = 0; l < loops.length && l < MAX_LOOPS; l++) {
        const loop = loops[l];
        // A thin part can make the simplified loop cross itself: simplify less; too many corners: simplify more
        let simple = null;
        let t = Math.max(1, Math.sqrt(area) * 0.02);
        for (let tries = 0; tries < 12 && !simple; tries++) {
            const candidate = simplifyLoop(loop, t);
            if (candidate.length < 6 || selfIntersects(candidate)) {
                if (t <= 0.5) simple = loop;
                t /= 2;
            } else if (candidate.length > MAX_CORNERS * 2) {
                t *= 2;
            } else {
                simple = candidate;
            }
        }
        if (!simple || simple.length > MAX_CORNERS * 2) continue;
        if (signedArea2(simple) < 0) {
            const turned = [];
            for (let i = simple.length - 2; i >= 0; i -= 2) turned.push(simple[i], simple[i + 1]);
            simple = turned;
        }
        const pieces = convexPieces(simple);
        if (!pieces) continue;
        for (const piece of pieces) if (piece.length >= 6) polygons.push(piece);
    }
    return {mask, w, h, pad, cell, polygons};
};

/**
 * Section 383: a set of shapes from the hitbox search (in the job's cells) in costume units around the rotation
 * center, y up: as touching compares them (convex polygons, circles and pills: pm-hitbox.js) and as the shapes a
 * project keeps (box, circle, pill, polygon).
 * @param {object} job - from fitJob
 * @param {Array<object>} found - {kind, p} in cells
 * @param {Array<number>} center - the rotation center in costume units (from the top left)
 * @returns {{polygons: Array<Array<number>>, shapes: Array<object>}} the hitbox
 */
const fitShapes = (job, found, center) => {
    const out = {polygons: [], shapes: []};
    const toX = x => ((x - job.pad) * job.cell) - center[0];
    const toY = y => center[1] - ((y - job.pad) * job.cell);
    const round2 = value => Math.round(value * 100) / 100;
    for (const s of found) {
        const p = s.p;
        if (s.kind === 0) {
            const core = rounded([toX(p[0]), toY(p[1])], p[2] * job.cell);
            out.polygons.push(core);
            out.shapes.push({type: 'circle', x: round2(core[0]), y: round2(core[1]), r: round2(core.r)});
        } else if (s.kind === 1) {
            const core = rounded([toX(p[0]), toY(p[1]), toX(p[2]), toY(p[3])], p[4] * job.cell);
            out.polygons.push(core);
            out.shapes.push({type: 'pill', x1: round2(core[0]), y1: round2(core[1]), x2: round2(core[2]),
                y2: round2(core[3]), r: round2(core.r)});
        } else if (s.kind === 2) {
            const left = toX(p[0]);
            const right = toX(p[2]);
            const top = toY(p[1]);
            const bottom = toY(p[3]);
            out.polygons.push([left, bottom, right, bottom, right, top, left, top]);
            out.shapes.push({type: 'box', x: round2((left + right) / 2), y: round2((top + bottom) / 2),
                w: round2(right - left), h: round2(top - bottom)});
        } else {
            // y turns over: the order is reversed to stay counter-clockwise
            const points = [];
            for (let i = p.length - 2; i >= 0; i -= 2) points.push(toX(p[i]), toY(p[i + 1]));
            out.polygons.push(points);
            out.shapes.push({type: 'polygon', points: points.map(round2)});
        }
    }
    return out;
};

/**
 * Section 383: the quick fit, the engine's own automatic hitbox for a costume without a saved fit: one search at
 * the level on a small grid (deterministic: the same costume gives the same shapes in the editor and a game).
 * @param {function} covers - (u, v) in 0..1 across the costume (v down) -> whether the costume covers that point
 * @param {Array<number>} size - the costume's size in costume units
 * @param {Array<number>} center - its rotation center in costume units (from the top left)
 * @param {number} level - 1 (tight) .. 20 (cheap)
 * @param {boolean} [effects] - the costume with shape-changing effects: a smaller grid
 * @returns {{polygons: Array<Array<number>>, shapes: Array<object>}} see fitShapes
 */
const traceCostume = (covers, size, center, level, effects) => {
    const job = fitJob(covers, size, effects ? EFFECT_CELLS : QUICK_CELLS);
    if (!job) return {polygons: [], shapes: []};
    const result = pmFitHitbox({mask: job.mask, w: job.w, h: job.h, prices: [pmHitboxPrice(level)],
        polygons: job.polygons, rounds: 0, seed: 1, costs: PM_HITBOX_COSTS});
    const pick = pmPickHitbox(result.solutions, level);
    return fitShapes(job, pick ? pick.shapes : [], center);
};

module.exports = {
    DEFAULT_LEVEL,
    THOROUGH_CELLS,
    fitJob,
    fitShapes,
    traceCostume,
    // for tests
    traceLoops,
    insideMask,
    simplifyLoop,
    selfIntersects,
    convexPieces
};
