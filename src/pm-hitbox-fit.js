// Desktop fork (section 383): the automatic hitbox's search. A costume (a grid of cells, 1 = covered) is matched by
// the set of circles, pills, boxes and convex polygons with the lowest score:
//   score = what the shapes cost touching (measured per kind, bench\hitbox-pair-cost.cjs)
//         + price(level) x error
// error: every costume cell a shape misses counts its distance to the nearest shape, every outside cell a shape
// covers counts its distance to the costume (both continuous across a cell's width), divided by the costume's
// perimeter x area so that it means the same for small and large costumes. A far-off miss (a beak's tip) weighs
// more than a thin band along the edge, so small sticking-out parts still get a shape while the level allows it.
// Level 1 prices error highest (tight, more shapes), level 20 lowest (cheap, few shapes).
// Search: candidates follow the costume (circles at the widest points inside, pills from them in 8 directions,
// the largest boxes of cells, convex pieces of the outline); greedily the one that lowers the score most is added
// and then fitted freely (every coordinate and radius, any angle; shapes may stick out where that pays) by a
// pattern search against the others, all shapes fitted again in turn; circles are tried as pills, pairs as one
// pill, and shapes that no longer pay are removed. `rounds` adds an iterated local search (remove, replace or
// shake shapes, search again, keep what scores lower) for the paint editor's thorough fit.
// Section 386: a shape (but the first) covers at least 0.4 % of the costume's cells (no tiny circle on a tip); two
// polygons or boxes near each other are also tried as one (their hull); the editor's fit tidies every set a level
// can take (shapes pushed against and out of each other where that keeps the score; section 387: corners also
// slide along their edges, pill ends along their axis, far first; section 388: a corner inside another shape
// together with a neighbour). Holes count as outside
// (pm-hitbox-trace.js). Mixing kinds costs nothing extra: a circle against a polygon is as fast as two polygons
// of that size (benchhitbox-pair-cost.cjs MATRIX=1).
// Self-contained (no outside names, not even this file's: a minifier renames them; no for-of, spread or classes) so
// that it also runs as a worker's source.

/**
 * @param {object} job - {mask: Uint8Array w x h (1 = costume), w, h, prices: the prices of the levels searched in
 * turn (pmHitboxPrice), polygons: Array<Array<number>> convex candidate polygons in cells, polish: each
 * shape taken out and the rest searched again, rounds: extra search rounds per level (0 = the quick fit), seed,
 * minStep: the finest step of the pattern search, in cells, tidy: section 386, the sets a level can take tidied}
 * @param {?function} report - section 389: called now and then while searching with {fraction: 0 .. 1 of this job
 * done, solutions: the sets recorded since the last report (not tidied yet)}, at most every 100 ms
 * @returns {{solutions: Array<object>}} every set searched ({cost, error, shapes}; error without the price): shapes
 * {kind, p}, kind 0 circle [x, y, r], 1 pill [x1, y1, x2, y2, r], 2 box [x0, y0, x1, y1], 3 convex polygon [x0, y0,
 * ...]; in cells (y down). pmParetoHitbox keeps the best; a level takes one with pmPickHitbox.
 */
/**
 * Touching costs per shape (sections 383, 385): ns of one touching test against another shape whose bounding box
 * overlaps it, averaged over all kinds, / 100, + 1 for its place in every pair loop (benchhitbox-pair-cost.cjs). A
 * box is a polygon of 4 corners (the same test). The fit gets them in its job (it runs as a worker's source).
 */
const PM_HITBOX_COSTS = {circle: 1.58, pill: 1.75, polygon: 1.28, corner: 0.075};

const pmFitHitbox = (job, report) => {
    const COST_CIRCLE = job.costs.circle;
    const COST_PILL = job.costs.pill;
    const COST_POLY = job.costs.polygon;
    const COST_CORNER = job.costs.corner;
    const COST_BOX = COST_POLY + (4 * COST_CORNER);
    // The price of error at level 1 and at level 20 (geometric in between)
    const MAX_SHAPES = 32;
    const MAX_SEEDS = 48;
    const PILL_SEEDS = 16;
    const MAX_BOXES = 16;
    const w = job.w;
    const h = job.h;
    const mask = job.mask;
    const n = w * h;
    const rounds = job.rounds || 0;
    const minStep = job.minStep || 0.25;
    let seed = (job.seed >>> 0) || 0x9e3779b9;
    const random = () => {
        seed ^= seed << 13;
        seed ^= seed >>> 17;
        seed ^= seed << 5;
        return (seed >>> 0) / 4294967296;
    };

    // Squared distance to the nearest cell of `target` (Felzenszwalb and Huttenlocher, columns then rows)
    const edt = target => {
        const FAR2 = 1e20;
        const out = new Float64Array(n);
        for (let i = 0; i < n; i++) out[i] = target[i] ? 0 : FAR2;
        const len = Math.max(w, h);
        const f = new Float64Array(len);
        const d = new Float64Array(len);
        const v = new Int32Array(len);
        const z = new Float64Array(len + 1);
        const pass = (start, stride, length) => {
            for (let q = 0; q < length; q++) f[q] = out[start + (q * stride)];
            let k = 0;
            v[0] = 0;
            z[0] = -FAR2;
            z[1] = FAR2;
            for (let q = 1; q < length; q++) {
                let s = ((f[q] + (q * q)) - (f[v[k]] + (v[k] * v[k]))) / ((2 * q) - (2 * v[k]));
                while (s <= z[k]) {
                    k--;
                    s = ((f[q] + (q * q)) - (f[v[k]] + (v[k] * v[k]))) / ((2 * q) - (2 * v[k]));
                }
                k++;
                v[k] = q;
                z[k] = s;
                z[k + 1] = FAR2;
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

    let area = 0;
    let perimeter = 0;
    for (let y = 0; y < h; y++) {
        for (let x = 0; x < w; x++) {
            const i = (y * w) + x;
            if (!mask[i]) continue;
            area++;
            if (x === 0 || !mask[i - 1]) perimeter++;
            if (x === w - 1 || !mask[i + 1]) perimeter++;
            if (y === 0 || !mask[i - w]) perimeter++;
            if (y === h - 1 || !mask[i + w]) perimeter++;
        }
    }
    if (!area) return {solutions: []};
    const outsideCells = new Uint8Array(n);
    for (let i = 0; i < n; i++) outsideCells[i] = mask[i] ? 0 : 1;
    const inside2 = edt(outsideCells);
    const outside2 = edt(mask);
    // An outside cell covered: its distance to the costume
    const weight = new Float64Array(n);
    for (let i = 0; i < n; i++) if (!mask[i]) weight[i] = Math.sqrt(outside2[i]) - 0.5;
    // the error's price per unit of normalised error; set per level searched
    let scale = 0;
    const FAR = Math.sqrt((w * w) + (h * h));
    // A missed cell counts its distance to the nearest shape up to this (beyond, every miss is as bad), so that a
    // shape only changes the error of cells near it
    const CAP = Math.max(2, Math.sqrt(area) * 0.12);

    // A cell's error with the nearest shape's signed distance d (negative inside) from the cell's middle. A costume
    // cell missed by up to half a cell is free (a smooth edge drawn in cells is that far off anyway); an outside cell
    // costs as soon as its middle is covered (a cell next to the costume little: its weight is its distance), so that
    // no sliver thinner than a cell reaches out for nothing
    const cellError = (i, d) => {
        if (mask[i]) return d <= 0.5 ? 0 : d < CAP + 0.5 ? d - 0.5 : CAP;
        if (d >= 0) return 0;
        return d <= -1 ? weight[i] : -d * weight[i];
    };
    const CAP_LIMIT = CAP + 0.5;

    // A polygon's corners outside the costume count as covering their cell: a polygon can taper thinner than a cell
    // (circles, pills and boxes are at least a cell across, so the cells they reach out to count already)
    const cornerError = s => {
        if (s.kind !== 3) return 0;
        const p = s.p;
        let sum = 0;
        for (let i = 0; i < p.length; i += 2) {
            const x = Math.floor(p[i]);
            const y = Math.floor(p[i + 1]);
            if (x >= 0 && y >= 0 && x < w && y < h) sum += weight[(y * w) + x];
        }
        return sum;
    };
    const shapeCost = s => (s.kind === 0 ? COST_CIRCLE : s.kind === 1 ? COST_PILL : s.kind === 2 ? COST_BOX :
        COST_POLY + (COST_CORNER * s.p.length / 2));

    // A shape's bounds and signed distance; null when it is not a valid shape (too small, not convex, off the grid)
    const prepare = s => {
        const p = s.p;
        let box;
        let sd;
        if (s.kind === 0) {
            const x = p[0];
            const y = p[1];
            const r = p[2];
            if (!(r >= 0.5)) return null;
            box = [x - r, y - r, x + r, y + r];
            sd = (px, py) => Math.sqrt(((px - x) * (px - x)) + ((py - y) * (py - y))) - r;
        } else if (s.kind === 1) {
            const ax = p[0];
            const ay = p[1];
            const dx = p[2] - ax;
            const dy = p[3] - ay;
            const r = p[4];
            if (!(r >= 0.5)) return null;
            const len2 = (dx * dx) + (dy * dy);
            box = [Math.min(ax, p[2]) - r, Math.min(ay, p[3]) - r, Math.max(ax, p[2]) + r, Math.max(ay, p[3]) + r];
            sd = (px, py) => {
                let t = len2 > 0 ? (((px - ax) * dx) + ((py - ay) * dy)) / len2 : 0;
                if (t < 0) t = 0;
                else if (t > 1) t = 1;
                const qx = ax + (t * dx) - px;
                const qy = ay + (t * dy) - py;
                return Math.sqrt((qx * qx) + (qy * qy)) - r;
            };
        } else if (s.kind === 2) {
            const x0 = p[0];
            const y0 = p[1];
            const x1 = p[2];
            const y1 = p[3];
            if (!(x1 - x0 >= 1 && y1 - y0 >= 1)) return null;
            box = [x0, y0, x1, y1];
            sd = (px, py) => {
                const dx = Math.max(x0 - px, px - x1);
                const dy = Math.max(y0 - py, py - y1);
                if (dx <= 0 && dy <= 0) return Math.max(dx, dy);
                const ox = dx > 0 ? dx : 0;
                const oy = dy > 0 ? dy : 0;
                return Math.sqrt((ox * ox) + (oy * oy));
            };
        } else {
            const m = p.length;
            if (m < 6) return null;
            let a2 = 0;
            for (let i = 0; i < m; i += 2) {
                const j = (i + 2) % m;
                a2 += (p[i] * p[j + 1]) - (p[j] * p[i + 1]);
            }
            if (!(Math.abs(a2) >= 2)) return null;
            const sign = a2 > 0 ? 1 : -1;
            const nx = new Float64Array(m / 2);
            const ny = new Float64Array(m / 2);
            let x0 = Infinity;
            let y0 = Infinity;
            let x1 = -Infinity;
            let y1 = -Infinity;
            for (let i = 0; i < m; i += 2) {
                const j = (i + 2) % m;
                const k = (j + 2) % m;
                // convex: every turn the same way
                const turn = ((p[j] - p[i]) * (p[k + 1] - p[j + 1])) - ((p[j + 1] - p[i + 1]) * (p[k] - p[j]));
                if (turn * sign < -1e-9) return null;
                const ex = p[j] - p[i];
                const ey = p[j + 1] - p[i + 1];
                const len = Math.sqrt((ex * ex) + (ey * ey));
                if (len === 0) return null;
                nx[i / 2] = sign * ey / len;
                ny[i / 2] = -sign * ex / len;
                if (p[i] < x0) x0 = p[i];
                if (p[i] > x1) x1 = p[i];
                if (p[i + 1] < y0) y0 = p[i + 1];
                if (p[i + 1] > y1) y1 = p[i + 1];
            }
            box = [x0, y0, x1, y1];
            sd = (px, py) => {
                let most = -Infinity;
                for (let i = 0; i < m; i += 2) {
                    const d = (nx[i / 2] * (px - p[i])) + (ny[i / 2] * (py - p[i + 1]));
                    if (d > most) most = d;
                }
                if (most <= 0) return most;
                let best = Infinity;
                for (let i = 0; i < m; i += 2) {
                    const j = (i + 2) % m;
                    const dx = p[j] - p[i];
                    const dy = p[j + 1] - p[i + 1];
                    const len2 = (dx * dx) + (dy * dy);
                    let t = (((px - p[i]) * dx) + ((py - p[i + 1]) * dy)) / len2;
                    if (t < 0) t = 0;
                    else if (t > 1) t = 1;
                    const qx = p[i] + (t * dx) - px;
                    const qy = p[i + 1] + (t * dy) - py;
                    const dd = (qx * qx) + (qy * qy);
                    if (dd < best) best = dd;
                }
                return Math.sqrt(best);
            };
        }
        if (box[0] < 0 || box[1] < 0 || box[2] > w || box[3] > h) return null;
        return {box, sd};
    };

    // How much the error changes when a shape joins the nearest distances `base` (only cells it can come nearer)
    const errorChange = (prep, base) => {
        const bx0 = prep.box[0];
        const by0 = prep.box[1];
        const bx1 = prep.box[2];
        const by1 = prep.box[3];
        const sd = prep.sd;
        const need = base === nearest ? nearestNeed : othersNeed;
        let sum = 0;
        for (let y = 0; y < h; y++) {
            const py = y + 0.5;
            const oy = py < by0 ? by0 - py : py > by1 ? py - by1 : 0;
            const reachY = need[y];
            if (oy > 0 && oy >= reachY) continue;
            const oy2 = oy * oy;
            const row = y * w;
            const spread = reachY > oy ? Math.sqrt((reachY * reachY) - oy2) : 0;
            const xa = Math.max(0, Math.floor(bx0 - spread - 0.5));
            const xb = Math.min(w - 1, Math.ceil(bx1 + spread - 0.5));
            for (let x = xa; x <= xb; x++) {
                const i = row + x;
                const b = base[i];
                let limit = 0;
                if (mask[i]) {
                    if (b <= 0.5) continue;
                    limit = b < CAP_LIMIT ? b : CAP_LIMIT;
                } else if (b <= -1) {
                    continue;
                }
                const px = x + 0.5;
                const ox = px < bx0 ? bx0 - px : px > bx1 ? px - bx1 : 0;
                const lb2 = (ox * ox) + oy2;
                if (lb2 > 0 && lb2 >= limit * limit) continue;
                const d = sd(px, py);
                if (d >= b) continue;
                sum += cellError(i, d) - cellError(i, b);
            }
        }
        return sum;
    };

    const copy = s => ({kind: s.kind, p: s.p.slice()});
    const nearest = new Float64Array(n);
    const others = new Float64Array(n);
    // Per row: the farthest a new shape may be from a cell and still lower its error (errorChange skips the rest)
    const nearestNeed = new Float64Array(h);
    const othersNeed = new Float64Array(h);
    // The nearest signed distance of every shape but `skip` (-1: all) into `into`
    const fillNearest = (into, list, skip) => {
        into.fill(FAR);
        for (let k = 0; k < list.length; k++) {
            if (k === skip) continue;
            const prep = prepare(list[k]);
            if (!prep) continue;
            const sd = prep.sd;
            for (let y = 0; y < h; y++) {
                const py = y + 0.5;
                const row = y * w;
                for (let x = 0; x < w; x++) {
                    const d = sd(x + 0.5, py);
                    if (d < into[row + x]) into[row + x] = d;
                }
            }
        }
        const need = into === nearest ? nearestNeed : othersNeed;
        for (let y = 0; y < h; y++) {
            let most = 0;
            const row = y * w;
            for (let x = 0; x < w; x++) {
                const b = into[row + x];
                if (!mask[row + x] || b <= 0.5) continue;
                const limit = b < CAP_LIMIT ? b : CAP_LIMIT;
                if (limit > most) most = limit;
            }
            need[y] = most;
        }
    };
    const totalError = base => {
        let sum = 0;
        for (let i = 0; i < n; i++) sum += cellError(i, base[i]);
        return sum;
    };
    const scoreOf = list => {
        fillNearest(nearest, list, -1);
        let cost = 0;
        let error = totalError(nearest);
        for (let k = 0; k < list.length; k++) {
            cost += shapeCost(list[k]);
            error += cornerError(list[k]);
        }
        return cost + (scale * error);
    };
    // A shape's worth against the others' nearest distances: its cost plus the error change (negative pays)
    const worth = (s, base) => {
        const prep = prepare(s);
        return prep ? shapeCost(s) + (scale * (errorChange(prep, base) + cornerError(s))) : Infinity;
    };

    // Section 386: the costume cells a shape covers (within half a cell of it)
    const coveredCells = prep => {
        const x0 = Math.max(0, Math.floor(prep.box[0] - 0.5));
        const y0 = Math.max(0, Math.floor(prep.box[1] - 0.5));
        const x1 = Math.min(w - 1, Math.ceil(prep.box[2]));
        const y1 = Math.min(h - 1, Math.ceil(prep.box[3]));
        let own = 0;
        for (let y = y0; y <= y1; y++) {
            for (let x = x0; x <= x1; x++) {
                const i = (y * w) + x;
                if (mask[i] && prep.sd(x + 0.5, y + 0.5) <= 0.5) own++;
            }
        }
        return own;
    };
    // A shape (but the first) must cover at least this many costume cells (no tiny circle on a beak's tip)
    const MIN_OWN = Math.max(2, area * 0.004);

    // Pattern search on one shape's numbers (and moving, turning and sizing it whole) against `base`; `evaluate`
    // (default its worth) is what it lowers
    const optimize = (s, base, fine, evaluate) => {
        if (!evaluate) evaluate = worth;
        let best = evaluate(s, base);
        if (best === Infinity) return best;
        const p = s.p;
        const m = p.length;
        let x0 = Infinity;
        let y0 = Infinity;
        let x1 = -Infinity;
        let y1 = -Infinity;
        const bounds = prepare(s).box;
        x0 = bounds[0];
        y0 = bounds[1];
        x1 = bounds[2];
        y1 = bounds[3];
        let step = Math.max(minStep * 2, Math.min(x1 - x0, y1 - y0) / (fine ? 16 : 4));
        const trial = {kind: s.kind, p: p.slice()};
        const q = trial.p;
        const delta = new Float64Array(m);
        const tryIt = () => {
            let value = evaluate(trial, base);
            if (!(value < best - 1e-12)) {
                for (let i = 0; i < m; i++) q[i] = p[i];
                return false;
            }
            for (let i = 0; i < m; i++) delta[i] = q[i] - p[i];
            for (;;) {
                best = value;
                for (let i = 0; i < m; i++) {
                    p[i] = q[i];
                    delta[i] *= 2;
                    q[i] = p[i] + delta[i];
                }
                value = evaluate(trial, base);
                if (!(value < best - 1e-12)) break;
            }
            for (let i = 0; i < m; i++) q[i] = p[i];
            return true;
        };
        // the points of the shape (circle 1, pill 2, box 2 corners, polygon its corners): x at even, y at odd
        const points = s.kind === 0 ? 2 : s.kind === 1 ? 4 : m;
        let guard = 0;
        while (step >= minStep && guard++ < 400) {
            let improved = false;
            for (let i = 0; i < m; i++) {
                for (let sign = -1; sign <= 1; sign += 2) {
                    q[i] = p[i] + (sign * step);
                    if (tryIt()) improved = true;
                }
            }
            if (points > 2) {
                // whole: move, turn and size about the middle
                let cx = 0;
                let cy = 0;
                for (let i = 0; i < points; i += 2) {
                    cx += p[i];
                    cy += p[i + 1];
                }
                cx /= points / 2;
                cy /= points / 2;
                let size = 0;
                for (let i = 0; i < points; i += 2) {
                    size = Math.max(size, Math.abs(p[i] - cx) + Math.abs(p[i + 1] - cy));
                }
                for (let axis = 0; axis < 2; axis++) {
                    for (let sign = -1; sign <= 1; sign += 2) {
                        for (let i = axis; i < points; i += 2) q[i] = p[i] + (sign * step);
                        if (tryIt()) improved = true;
                    }
                }
                if (s.kind !== 2 && size > 0) {
                    const angle = step / size;
                    for (let sign = -1; sign <= 1; sign += 2) {
                        const c = Math.cos(sign * angle);
                        const sn = Math.sin(sign * angle);
                        for (let i = 0; i < points; i += 2) {
                            const dx = p[i] - cx;
                            const dy = p[i + 1] - cy;
                            q[i] = cx + (dx * c) - (dy * sn);
                            q[i + 1] = cy + (dx * sn) + (dy * c);
                        }
                        if (tryIt()) improved = true;
                    }
                }
                if (size > 0) {
                    for (let sign = -1; sign <= 1; sign += 2) {
                        const f = 1 + (sign * step / size);
                        for (let i = 0; i < points; i += 2) {
                            q[i] = cx + ((p[i] - cx) * f);
                            q[i + 1] = cy + ((p[i + 1] - cy) * f);
                        }
                        if (tryIt()) improved = true;
                    }
                }
            }
            if (!improved) step /= 2;
        }
        return best;
    };

    // Fit every shape again with the others fixed
    const sweep = list => {
        for (let k = 0; k < list.length; k++) {
            fillNearest(others, list, k);
            optimize(list[k], others, true);
        }
    };
    // Remove shapes that no longer pay for themselves or cover too little of their own (the least worth first)
    const prune = list => {
        let changed = true;
        while (changed && list.length > 1) {
            changed = false;
            let worst = -1;
            let worstValue = 0;
            for (let k = 0; k < list.length; k++) {
                fillNearest(others, list, k);
                let value = worth(list[k], others);
                const prep = prepare(list[k]);
                if (prep && coveredCells(prep) < MIN_OWN) value = Infinity;
                if (value >= worstValue) {
                    worst = k;
                    worstValue = value;
                }
            }
            if (worst >= 0) {
                list.splice(worst, 1);
                changed = true;
            }
        }
    };

    // Candidates from a region of cells (the costume, or what the shapes still miss): circles at its widest
    // points, pills from them in 8 directions while it stays at least 0.6 as wide, its largest boxes of cells
    const regionCandidates = (region, maxSeeds, pillSeeds, maxBoxes) => {
        const list = [];
        const notRegion = new Uint8Array(n);
        for (let i = 0; i < n; i++) notRegion[i] = region[i] ? 0 : 1;
        const d2 = region === mask ? inside2 : edt(notRegion);
        const radiusAt = i => Math.sqrt(d2[i]) - 0.5;
        const peaks = [];
        for (let y = 1; y < h - 1; y++) {
            for (let x = 1; x < w - 1; x++) {
                const i = (y * w) + x;
                const d = d2[i];
                if (!region[i] || d < d2[i - 1] || d < d2[i + 1] || d < d2[i - w] || d < d2[i + w] ||
                    d < d2[i - w - 1] || d < d2[i - w + 1] || d < d2[i + w - 1] || d < d2[i + w + 1]) continue;
                peaks.push(i);
            }
        }
        peaks.sort((a, b) => (d2[b] - d2[a]) || (a - b));
        const seeds = [];
        for (let k = 0; k < peaks.length && seeds.length < maxSeeds; k++) {
            const i = peaks[k];
            const x = (i % w) + 0.5;
            const y = Math.floor(i / w) + 0.5;
            const r = Math.max(0.5, radiusAt(i));
            let near = false;
            for (let j = 0; j < seeds.length && !near; j++) {
                const sx = seeds[j][0] - x;
                const sy = seeds[j][1] - y;
                if ((sx * sx) + (sy * sy) < Math.max(1, seeds[j][2] * seeds[j][2] / 4)) near = true;
            }
            if (near) continue;
            seeds.push([x, y, r]);
            list.push({kind: 0, p: [x, y, r]});
        }
        const widthAt = (px, py) => {
            const x = Math.floor(px);
            const y = Math.floor(py);
            if (x < 0 || y < 0 || x >= w || y >= h || !region[(y * w) + x]) return -1;
            return radiusAt((y * w) + x);
        };
        const pillKeys = {};
        for (let k = 0; k < seeds.length && k < pillSeeds; k++) {
            const sx = seeds[k][0];
            const sy = seeds[k][1];
            const r = seeds[k][2];
            for (let a = 0; a < 8; a++) {
                const ux = Math.cos(a * Math.PI / 8);
                const uy = Math.sin(a * Math.PI / 8);
                let ahead = 0;
                while (widthAt(sx + ((ahead + 0.5) * ux), sy + ((ahead + 0.5) * uy)) >= 0.6 * r) ahead += 0.5;
                let behind = 0;
                while (widthAt(sx - ((behind + 0.5) * ux), sy - ((behind + 0.5) * uy)) >= 0.6 * r) behind += 0.5;
                if (ahead + behind < Math.max(1, r)) continue;
                const p = [sx + (ahead * ux), sy + (ahead * uy), sx - (behind * ux), sy - (behind * uy),
                    Math.max(0.5, r * 0.85)];
                const key = [Math.round(p[0]), Math.round(p[1]), Math.round(p[2]), Math.round(p[3])].join();
                if (pillKeys[key]) continue;
                pillKeys[key] = true;
                list.push({kind: 1, p});
            }
        }
        // Boxes: the largest rectangles of the region's cells (each row's histogram of cells above it)
        const heights = new Int32Array(w + 1);
        const stackX = new Int32Array(w + 1);
        const stackH = new Int32Array(w + 1);
        const boxes = [];
        for (let y = 0; y < h; y++) {
            for (let x = 0; x < w; x++) heights[x] = region[(y * w) + x] ? heights[x] + 1 : 0;
            let top = 0;
            for (let x = 0; x <= w; x++) {
                const height = heights[x];
                let start = x;
                while (top > 0 && stackH[top - 1] >= height) {
                    top--;
                    const bx = stackX[top];
                    const bh = stackH[top];
                    if (bh >= 2 && x - bx >= 2) boxes.push([bx, y + 1 - bh, x, y + 1, (x - bx) * bh]);
                    start = bx;
                }
                if (height > 0) {
                    stackX[top] = start;
                    stackH[top] = height;
                    top++;
                }
            }
        }
        boxes.sort((a, b) => (b[4] - a[4]) || (a[0] - b[0]) || (a[1] - b[1]));
        const kept = [];
        for (let k = 0; k < boxes.length && kept.length < maxBoxes; k++) {
            const b = boxes[k];
            let inside = false;
            for (let j = 0; j < kept.length && !inside; j++) {
                const o = kept[j];
                if (o[0] <= b[0] && o[1] <= b[1] && o[2] >= b[2] && o[3] >= b[3]) inside = true;
            }
            if (inside) continue;
            kept.push(b);
            list.push({kind: 2, p: [b[0], b[1], b[2], b[3]]});
        }
        const usable = [];
        for (let k = 0; k < list.length; k++) if (prepare(list[k])) usable.push(list[k]);
        return usable;
    };
    const costumeCandidates = regionCandidates(mask, MAX_SEEDS, PILL_SEEDS, MAX_BOXES);
    {
        const polygons = job.polygons || [];
        for (let k = 0; k < polygons.length; k++) {
            const s = {kind: 3, p: polygons[k].slice()};
            if (prepare(s)) costumeCandidates.push(s);
        }
    }

    // Section 386: a polygon's or box's corners (null for circles and pills), and the convex hull of points
    const cornersOf = s => (s.kind === 3 ? s.p.slice() : s.kind === 2 ?
        [s.p[0], s.p[1], s.p[2], s.p[1], s.p[2], s.p[3], s.p[0], s.p[3]] : null);
    const hull = flat => {
        const pts = [];
        for (let i = 0; i < flat.length; i += 2) pts.push([flat[i], flat[i + 1]]);
        pts.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
        const turn = (o, a, b) => ((a[0] - o[0]) * (b[1] - o[1])) - ((a[1] - o[1]) * (b[0] - o[0]));
        const lower = [];
        for (let i = 0; i < pts.length; i++) {
            while (lower.length >= 2 && turn(lower[lower.length - 2], lower[lower.length - 1], pts[i]) <= 1e-9) lower.pop();
            lower.push(pts[i]);
        }
        const upper = [];
        for (let i = pts.length - 1; i >= 0; i--) {
            while (upper.length >= 2 && turn(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 1e-9) upper.pop();
            upper.push(pts[i]);
        }
        lower.pop();
        upper.pop();
        const out = [];
        const all = lower.concat(upper);
        for (let i = 0; i < all.length; i++) out.push(all[i][0], all[i][1]);
        return out;
    };
    const overlapping = (a, b, margin) => a[0] - margin < b[2] && b[0] - margin < a[2] &&
        a[1] - margin < b[3] && b[1] - margin < a[3];
    // Fit shape k and the shapes near it again, each with the others fixed
    const sweepNear = (list, k) => {
        const around = prepare(list[k]);
        if (!around) return;
        const margin = Math.max(2, Math.sqrt(area) / 10);
        for (let j = 0; j < list.length; j++) {
            const prep = prepare(list[j]);
            if (j !== k && (!prep || !overlapping(prep.box, around.box, margin))) continue;
            fillNearest(others, list, j);
            optimize(list[j], others, true);
        }
    };

    // Greedy: the candidates (the costume's, and those of what is still missed) are priced against the shapes so
    // far, the most promising few fitted, and the best added if it lowers the score; until none does
    const TRIES = 4;
    const grow = list => {
        while (list.length < MAX_SHAPES) {
            fillNearest(nearest, list, -1);
            const missed = new Uint8Array(n);
            let count = 0;
            for (let i = 0; i < n; i++) {
                if (mask[i] && nearest[i] > 0.5) {
                    missed[i] = 1;
                    count++;
                }
            }
            if (!count) return;
            const pool = list.length ? costumeCandidates.concat(regionCandidates(missed, 12, 6, 6)) :
                costumeCandidates;
            const ranked = [];
            for (let k = 0; k < pool.length; k++) {
                const value = worth(pool[k], nearest);
                if (value < Infinity) ranked.push([value, k]);
            }
            ranked.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
            let best = null;
            let bestValue = 0;
            for (let t = 0; t < ranked.length && t < TRIES; t++) {
                const s = copy(pool[ranked[t][1]]);
                const value = optimize(s, nearest, false);
                const prep = prepare(s);
                if (list.length && (!prep || coveredCells(prep) < MIN_OWN)) continue;
                if (value < bestValue) {
                    best = s;
                    bestValue = value;
                }
            }
            if (!best && !list.length && ranked.length) {
                best = copy(pool[ranked[0][1]]);
                optimize(best, nearest, false);
            }
            if (!best) return;
            list.push(best);
            sweepNear(list, list.length - 1);
        }
    };
    // Other forms: a circle as a pill, two shapes near each other as one pill
    const reshape = list => {
        let current = scoreOf(list);
        for (let k = 0; k < list.length; k++) {
            const s = list[k];
            if (s.kind !== 0) continue;
            const pill = {kind: 1, p: [s.p[0] - 0.5, s.p[1], s.p[0] + 0.5, s.p[1], s.p[2]]};
            const trial = list.slice();
            trial[k] = pill;
            if (!prepare(pill)) continue;
            fillNearest(others, trial, k);
            optimize(pill, others, false);
            const value = scoreOf(trial);
            if (value < current) {
                list[k] = pill;
                current = value;
            }
        }
        const margin = Math.max(2, Math.sqrt(area) / 10);
        for (let a = 0; a < list.length; a++) {
            for (let b = a + 1; b < list.length; b++) {
                const pa = prepare(list[a]);
                const pb = prepare(list[b]);
                if (!pa || !pb || !overlapping(pa.box, pb.box, margin)) continue;
                const ca = [(pa.box[0] + pa.box[2]) / 2, (pa.box[1] + pa.box[3]) / 2];
                const cb = [(pb.box[0] + pb.box[2]) / 2, (pb.box[1] + pb.box[3]) / 2];
                const r = Math.min(pa.box[2] - pa.box[0], pa.box[3] - pa.box[1], pb.box[2] - pb.box[0],
                    pb.box[3] - pb.box[1]) / 2;
                const pill = {kind: 1, p: [ca[0], ca[1], cb[0], cb[1], Math.max(0.5, r)]};
                if (!prepare(pill)) continue;
                const trial = [];
                for (let k = 0; k < list.length; k++) if (k !== a && k !== b) trial.push(list[k]);
                trial.push(pill);
                fillNearest(others, trial, trial.length - 1);
                optimize(pill, others, false);
                const value = scoreOf(trial);
                if (value < current) {
                    list.length = 0;
                    for (let k = 0; k < trial.length; k++) list.push(trial[k]);
                    current = value;
                    a = -1;
                    break;
                }
            }
        }
        // Section 386: two polygons (or boxes) near each other as one, the convex hull of both
        for (let a = 0; a < list.length; a++) {
            const ca = cornersOf(list[a]);
            if (!ca) continue;
            for (let b = a + 1; b < list.length; b++) {
                const cb = cornersOf(list[b]);
                if (!cb) continue;
                const pa = prepare(list[a]);
                const pb = prepare(list[b]);
                if (!pa || !pb || !overlapping(pa.box, pb.box, margin)) continue;
                const poly = {kind: 3, p: hull(ca.concat(cb))};
                if (!prepare(poly)) continue;
                const trial = [];
                for (let k = 0; k < list.length; k++) if (k !== a && k !== b) trial.push(list[k]);
                trial.push(poly);
                fillNearest(others, trial, trial.length - 1);
                optimize(poly, others, false);
                const value = scoreOf(trial);
                if (value < current) {
                    list.length = 0;
                    for (let k = 0; k < trial.length; k++) list.push(trial[k]);
                    current = value;
                    a = -1;
                    break;
                }
            }
        }
        return current;
    };

    // Section 386: tidy a set without changing its score: each shape is pushed against the others and out of them
    // (fewer points of the picture covered twice or by none, fewer outside), only by moves that keep its worth. The
    // score has room for that: a cell covered by two shapes is as good as by one, an edge half a cell off is free.
    const SUB = 2;
    const sw = w * SUB;
    const count = new Uint8Array(sw * h * SUB);
    // Each sample point of a shape's bounds inside it: f(index, cell)
    const eachInside = (prep, f) => {
        const x0 = Math.max(0, Math.floor(prep.box[0] * SUB));
        const y0 = Math.max(0, Math.floor(prep.box[1] * SUB));
        const x1 = Math.min(sw - 1, Math.ceil(prep.box[2] * SUB));
        const y1 = Math.min((h * SUB) - 1, Math.ceil(prep.box[3] * SUB));
        for (let y = y0; y <= y1; y++) {
            const py = (y + 0.5) / SUB;
            const cellRow = Math.floor(y / SUB) * w;
            for (let x = x0; x <= x1; x++) {
                if (prep.sd((x + 0.5) / SUB, py) <= 0) f((y * sw) + x, cellRow + Math.floor(x / SUB));
            }
        }
    };
    let tidySum = 0;
    const addTidy = (j, i) => {
        tidySum += mask[i] && count[j] === 0 ? -1 : 1;
    };
    const cover = (j, i) => {
        if (count[j] < 255) count[j]++;
    };
    const uncover = (j, i) => {
        if (count[j] > 0) count[j]--;
    };
    // Section 387: slide a shape's points as far as they go along the lines they already lie on (a pill's end along
    // its axis, a polygon's corner along either of its edges, a box's side across): first the whole size, then
    // halved, so that a point leaves another shape (or reaches the costume's edge) in one move
    const slideTidy = (s, base, evaluate) => {
        const p = s.p;
        const m = p.length;
        const box = prepare(s).box;
        const size = Math.max(box[2] - box[0], box[3] - box[1]);
        let best = evaluate(s, base);
        if (best === Infinity) return;
        const trial = {kind: s.kind, p: p.slice()};
        const q = trial.p;
        // a point (index i: x, i + 1: y) moved by (dx, dy); for a box's sides only one of them
        const tryMove = (i, dx, dy) => {
            for (let k = 0; k < m; k++) q[k] = p[k];
            q[i] += dx;
            if (s.kind !== 2 || dy === 0) q[i + 1] += dy;
            const value = evaluate(trial, base);
            if (!(value < best)) return false;
            best = value;
            for (let k = 0; k < m; k++) p[k] = q[k];
            return true;
        };
        for (let round = 0; round < 3; round++) {
            let moved = false;
            // the directions: [point index, unit x, unit y]
            const dirs = [];
            if (s.kind === 1) {
                const ax = p[2] - p[0];
                const ay = p[3] - p[1];
                const len = Math.sqrt((ax * ax) + (ay * ay));
                if (len > 0) dirs.push([0, ax / len, ay / len], [2, ax / len, ay / len]);
            } else if (s.kind === 2) {
                dirs.push([0, 1, 0], [2, 1, 0], [1, 0, 1], [3, 0, 1]);
            } else if (s.kind === 3) {
                const corners = m / 2;
                for (let c = 0; c < corners; c++) {
                    for (let side = -1; side <= 1; side += 2) {
                        const o = ((c + side + corners) % corners) * 2;
                        const ex = p[o] - p[c * 2];
                        const ey = p[o + 1] - p[(c * 2) + 1];
                        const len = Math.sqrt((ex * ex) + (ey * ey));
                        if (len > 0) dirs.push([c * 2, ex / len, ey / len]);
                    }
                }
            }
            for (let d = 0; d < dirs.length; d++) {
                const i = dirs[d][0];
                for (let step = size; step >= minStep; step /= 2) {
                    for (let sign = -1; sign <= 1; sign += 2) {
                        // a box's y sides: the y numbers sit at index 1 and 3
                        if (s.kind === 2 && dirs[d][1] === 0) {
                            for (let k = 0; k < m; k++) q[k] = p[k];
                            q[i] += sign * step;
                            const value = evaluate(trial, base);
                            if (value < best) {
                                best = value;
                                for (let k = 0; k < m; k++) p[k] = q[k];
                                moved = true;
                            }
                        } else if (tryMove(i, sign * step * dirs[d][1], sign * step * dirs[d][2])) {
                            moved = true;
                        }
                    }
                }
            }
            // Section 388: a polygon corner inside another shape and a neighbour slid together along their edges
            // (one alone turns the other's edge off the costume; together the edge can stay where it is needed)
            if (s.kind === 3) {
                const corners = m / 2;
                const edgeDirs = c => {
                    const out = [];
                    for (let side = -1; side <= 1; side += 2) {
                        const o = ((c + side + corners) % corners) * 2;
                        const ex = p[o] - p[c * 2];
                        const ey = p[o + 1] - p[(c * 2) + 1];
                        const len = Math.sqrt((ex * ex) + (ey * ey));
                        if (len > 0) out.push([ex / len, ey / len]);
                    }
                    return out;
                };
                const distances = [];
                // six sizes, far first: the single slides after them settle the rest
                for (let step = size / 2; step >= minStep * 2 && distances.length < 12; step /= 2) distances.push(step, -step);
                for (let c = 0; c < corners; c++) {
                    const sx = Math.floor(p[c * 2] * SUB);
                    const sy = Math.floor(p[(c * 2) + 1] * SUB);
                    if (sx < 0 || sy < 0 || sx >= sw || sy >= h * SUB || !count[(sy * sw) + sx]) continue;
                    for (let side = -1; side <= 1; side += 2) {
                        const nb = (c + side + corners) % corners;
                        const dc = edgeDirs(c);
                        const dn = edgeDirs(nb);
                        for (let a = 0; a < dc.length; a++) {
                            for (let b = 0; b < dn.length; b++) {
                                for (let i = 0; i < distances.length; i++) {
                                    for (let j = 0; j < distances.length; j++) {
                                        for (let k = 0; k < m; k++) q[k] = p[k];
                                        q[c * 2] += distances[i] * dc[a][0];
                                        q[(c * 2) + 1] += distances[i] * dc[a][1];
                                        q[nb * 2] += distances[j] * dn[b][0];
                                        q[(nb * 2) + 1] += distances[j] * dn[b][1];
                                        const value = evaluate(trial, base);
                                        if (value < best) {
                                            best = value;
                                            for (let k = 0; k < m; k++) p[k] = q[k];
                                            moved = true;
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
            }
            if (!moved) return;
        }
    };
    const tidy = list => {
        count.fill(0);
        for (let k = 0; k < list.length; k++) {
            const prep = prepare(list[k]);
            if (prep) eachInside(prep, cover);
        }
        for (let pass = 0; pass < 2; pass++) {
            for (let k = 0; k < list.length; k++) {
                const prep = prepare(list[k]);
                if (!prep) continue;
                eachInside(prep, uncover);
                fillNearest(others, list, k);
                const limit = worth(list[k], others) + 1e-9;
                const evaluate = (t, base) => {
                    const tp = prepare(t);
                    if (!tp || !(worth(t, base) <= limit)) return Infinity;
                    tidySum = 0;
                    eachInside(tp, addTidy);
                    return tidySum;
                };
                slideTidy(list[k], others, evaluate);
                optimize(list[k], others, false, evaluate);
                eachInside(prepare(list[k]), cover);
            }
        }
    };
    const search = list => {
        grow(list);
        prune(list);
        reshape(list);
        prune(list);
        grow(list);
        return scoreOf(list);
    };

    // Every set searched, by its cost and its error (without the price), so that each level can take the best
    const solutions = [];
    const record = list => {
        fillNearest(nearest, list, -1);
        let cost = 0;
        let error = totalError(nearest);
        for (let k = 0; k < list.length; k++) {
            cost += shapeCost(list[k]);
            error += cornerError(list[k]);
        }
        error /= perimeter * area;
        for (let j = 0; j < solutions.length; j++) {
            if (Math.abs(solutions[j].cost - cost) < 1e-9 && Math.abs(solutions[j].error - error) < 1e-12) return;
        }
        const kept = [];
        for (let k = 0; k < list.length; k++) kept.push({kind: list[k].kind, p: list[k].p.slice()});
        solutions.push({cost, error, shapes: kept});
    };
    // Section 389: the search so far, for the editor's progress bar and the hitbox it shows while searching
    let posted = 0;
    let postedAt = 0;
    let reached = 0;
    const progress = (fraction, force) => {
        if (!report) return;
        reached = Math.max(reached, fraction); // never back (polish starts over when it finds a better set)
        const now = Date.now();
        if (!force && now - postedAt < 100) return;
        postedAt = now;
        report({fraction: reached, solutions: solutions.slice(posted)});
        posted = solutions.length;
    };
    // The share of the job the level searches take (the rest: tidying, section 386), and of a level its first
    // search and polish (the rest: the rounds; measured on the default penguin)
    const SEARCH_SHARE = job.tidy ? 0.8 : 1;
    const POLISH_SHARE = rounds ? 0.6 : 1;
    const levelDone = (li, part) => SEARCH_SHARE * (li + part) / prices.length;
    const searchFrom = list => {
        for (let k = 0; k < list.length; k++) sweepNear(list, k);
        const value = search(list);
        record(list);
        return value;
    };
    const prices = job.prices;
    let previous = null;
    for (let li = 0; li < prices.length; li++) {
        scale = prices[li] / (perimeter * area);
        let shapes = [];
        let bestScore = search(shapes);
        record(shapes);
        progress(levelDone(li, 0), li === 0);
        // the previous level's best set as a start too
        if (previous) {
            const warm = [];
            for (let k = 0; k < previous.length; k++) warm.push(copy(previous[k]));
            const value = searchFrom(warm);
            if (value < bestScore) {
                bestScore = value;
                shapes = warm;
            }
        }
        // Each shape in turn taken out and the rest searched again (shapes picked early can block better sets)
        if (job.polish) {
            for (let k = 0; k < shapes.length; k++) {
                const trial = [];
                for (let j = 0; j < shapes.length; j++) if (j !== k) trial.push(copy(shapes[j]));
                const value = searchFrom(trial);
                if (value < bestScore - 1e-9) {
                    bestScore = value;
                    shapes = trial;
                    k = -1;
                }
                progress(levelDone(li, POLISH_SHARE * (k + 1) / shapes.length));
            }
        }
        // Iterated local search (the thorough fit): change the best set a little, search again, keep it if better
        for (let round = 0; round < rounds; round++) {
            const trial = [];
            for (let k = 0; k < shapes.length; k++) trial.push(copy(shapes[k]));
            const move = random();
            if (move < 0.4 && trial.length) {
                trial.splice(Math.floor(random() * trial.length), 1);
                if (random() < 0.5 && trial.length) trial.splice(Math.floor(random() * trial.length), 1);
            } else if (move < 0.7 && trial.length) {
                trial[Math.floor(random() * trial.length)] =
                    copy(costumeCandidates[Math.floor(random() * costumeCandidates.length)]);
            } else {
                const jiggle = Math.max(1, Math.sqrt(area) / 20);
                for (let k = 0; k < trial.length; k++) {
                    const p = trial[k].p;
                    for (let i = 0; i < p.length; i++) p[i] += (random() - 0.5) * jiggle;
                    if (!prepare(trial[k])) trial[k] = copy(shapes[k]);
                }
            }
            const value = searchFrom(trial);
            if (value < bestScore) {
                bestScore = value;
                shapes = trial;
            }
            progress(levelDone(li, POLISH_SHARE + ((1 - POLISH_SHARE) * (round + 1) / rounds)));
        }
        previous = shapes;
    }
    // Section 386: every set that a level could take (no other beats it on both cost and error) tidied; its cost
    // stays, its error does not grow (tidy compares worths at a price of 1)
    // (only the editor's fit: it only changes how the shapes look, not how they touch)
    const order = job.tidy ? solutions.slice().sort((x, y) => (x.cost - y.cost) || (x.error - y.error)) : [];
    let lowest = Infinity;
    scale = 1;
    for (let j = 0; j < order.length; j++) {
        const s = order[j];
        if (!(s.error < lowest - 1e-12)) continue;
        lowest = s.error;
        tidy(s.shapes);
        fillNearest(nearest, s.shapes, -1);
        let error = totalError(nearest);
        for (let k = 0; k < s.shapes.length; k++) error += cornerError(s.shapes[k]);
        error /= perimeter * area;
        if (error < s.error) s.error = error;
        progress(SEARCH_SHARE + ((1 - SEARCH_SHARE) * (j + 1) / order.length));
    }
    return {solutions};
};

/**
 * Section 383: only the sets no other beats on both cost and error (several workers' sets merged too).
 * @param {Array<object>} solutions - {cost, error, shapes}
 * @returns {Array<object>} those kept, cheapest first
 */
const pmParetoHitbox = solutions => {
    const sorted = solutions.slice().sort((x, y) => (x.cost - y.cost) || (x.error - y.error));
    const kept = [];
    let lowest = Infinity;
    for (let k = 0; k < sorted.length; k++) {
        if (sorted[k].error < lowest - 1e-12) {
            kept.push(sorted[k]);
            lowest = sorted[k].error;
        }
    }
    return kept;
};

/**
 * Section 383: the price of the automatic hitbox's error at a level, 1 (tight) .. 20 (cheap); geometric in between.
 * @param {number} level - the level
 * @returns {number} the price
 */
const pmHitboxPrice = level => {
    const TIGHT = 3000000;
    const CHEAP = 30;
    const l = Math.min(20, Math.max(1, Number(level) || 1));
    return TIGHT * Math.pow(CHEAP / TIGHT, (l - 1) / 19);
};

/**
 * Section 383: the set a level takes from a fit's solutions: the lowest cost + price x error.
 * @param {Array<object>} solutions - {cost, error, shapes}
 * @param {number} level - the level
 * @returns {?object} the solution
 */
const pmPickHitbox = (solutions, level) => {
    const price = pmHitboxPrice(level);
    let best = null;
    let bestScore = Infinity;
    for (let k = 0; k < solutions.length; k++) {
        const value = solutions[k].cost + (price * solutions[k].error);
        if (value < bestScore) {
            best = solutions[k];
            bestScore = value;
        }
    }
    return best;
};

/**
 * Section 383: the source of a worker that runs pmFitHitbox on the jobs it is sent ({id, job} -> {id, result};
 * section 389: {id, progress} now and then before that).
 * @returns {string} the source
 */
const pmFitHitboxWorkerSource = () => `const fit = (${pmFitHitbox});
onmessage = e => postMessage({id: e.data.id, result: fit(e.data.job, progress => postMessage({id: e.data.id, progress}))});`;

/**
 * Section 385: a hitbox's touching cost, 1 being the cheapest single shape (a triangle) and more costing more.
 * @param {Array<object>} shapes - box, circle, pill and polygon shapes as a project keeps them
 * @returns {number} the cost
 */
const pmHitboxScore = shapes => {
    const c = PM_HITBOX_COSTS;
    const cheapest = Math.min(c.circle, c.pill, c.polygon + (3 * c.corner));
    let sum = 0;
    for (const s of shapes || []) {
        if (!s) continue;
        if (s.type === 'circle') sum += c.circle;
        else if (s.type === 'pill') sum += c.pill;
        else if (s.type === 'box') sum += c.polygon + (4 * c.corner);
        else if (s.type === 'polygon' && Array.isArray(s.points)) sum += c.polygon + (c.corner * s.points.length / 2);
    }
    return sum / cheapest;
};

module.exports = {PM_HITBOX_COSTS, pmHitboxScore, pmFitHitbox, pmFitHitboxWorkerSource, pmHitboxPrice, pmParetoHitbox, pmPickHitbox};
