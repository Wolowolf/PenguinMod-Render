// Desktop fork (section 373): hitboxes. Touching between costumes compares shapes (convex polygons) instead of
// pixels. A costume's shapes come from its project data (boxes, circles, polygons; RenderWebGL.pmSetSkinHitboxes)
// or, without any, from its outline (the convex hull the renderer already works out for bounds). Polygons are flat
// arrays [x0, y0, x1, y1, ...]. Two shapes touch when they overlap by more than EPSILON (shapes that only meet
// along an edge do not touch, so "move out of" leaves them apart); a point or rectangle touches a shape when it lies
// inside or on its edge.
// Section 380: a polygon may carry a radius (`polygon.r`): the shape is then everything within r of it, its
// "core". A core of one point is an exact circle, of two points a pill, of three or more a polygon with rounded
// corners. Shapes without a radius take the same paths as before.

const CIRCLE_SIDES = 24;
const EPSILON = 0.001;

/**
 * Convex hull of points (monotone chain), counter-clockwise, no repeated or collinear points.
 * @param {Array<number>} flat - [x0, y0, x1, y1, ...]
 * @returns {Array<number>} the hull, flat
 */
const convexHull = flat => {
    const points = [];
    for (let i = 0; i + 1 < flat.length; i += 2) points.push([flat[i], flat[i + 1]]);
    points.sort((a, b) => (a[0] - b[0]) || (a[1] - b[1]));
    if (points.length < 3) return [];
    const cross = (o, a, b) => ((a[0] - o[0]) * (b[1] - o[1])) - ((a[1] - o[1]) * (b[0] - o[0]));
    const lower = [];
    for (const p of points) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) lower.pop();
        lower.push(p);
    }
    const upper = [];
    for (let i = points.length - 1; i >= 0; i--) {
        const p = points[i];
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) upper.pop();
        upper.push(p);
    }
    lower.pop();
    upper.pop();
    const hull = lower.concat(upper);
    if (hull.length < 3) return [];
    const out = [];
    for (const p of hull) out.push(p[0], p[1]);
    return out;
};

const finite = value => {
    const number = Number(value);
    return isFinite(number) ? number : NaN;
};

/** A core with a radius (section 380). */
const rounded = (core, r) => {
    core.r = r;
    return core;
};

/**
 * A rounded shape as a plain convex polygon (for a stretched sprite, where a radius would not stay round).
 * @param {Array<number>} p - a core with a radius
 * @returns {Array<number>} the polygon, flat
 */
const roundedToPolygon = p => {
    const points = [];
    for (let k = 0; k < p.length; k += 2) {
        for (let i = 0; i < CIRCLE_SIDES; i++) {
            const angle = i * 2 * Math.PI / CIRCLE_SIDES;
            points.push(p[k] + (p.r * Math.cos(angle)), p[k + 1] + (p.r * Math.sin(angle)));
        }
    }
    return convexHull(points);
};

/**
 * A costume's hitbox shapes as convex polygons in costume units around the rotation center (y up). Shapes that
 * are not understood or have no area are left out; a polygon is made convex.
 * @param {Array<object>} shapes - {type: 'box', x, y, w, h} (x, y the middle), {type: 'circle', x, y, r},
 * {type: 'polygon', points: [x0, y0, x1, y1, ...]}
 * @returns {Array<Array<number>>} the polygons
 */
const shapesToPolygons = shapes => {
    const polygons = [];
    if (!Array.isArray(shapes)) return polygons;
    for (const shape of shapes) {
        if (!shape || typeof shape !== 'object') continue;
        const x = typeof shape.x === 'undefined' ? 0 : finite(shape.x);
        const y = typeof shape.y === 'undefined' ? 0 : finite(shape.y);
        if (shape.type === 'box') {
            const w = Math.abs(finite(shape.w)) / 2;
            const h = Math.abs(finite(shape.h)) / 2;
            if (!(w > 0 && h > 0) || isNaN(x) || isNaN(y)) continue;
            polygons.push([x - w, y - h, x + w, y - h, x + w, y + h, x - w, y + h]);
        } else if (shape.type === 'circle') {
            const r = Math.abs(finite(shape.r));
            if (!(r > 0) || isNaN(x) || isNaN(y)) continue;
            polygons.push(rounded([x, y], r));
        } else if (shape.type === 'pill') {
            const r = Math.abs(finite(shape.r));
            const ends = [shape.x1, shape.y1, shape.x2, shape.y2].map(finite);
            if (!(r > 0) || ends.some(isNaN)) continue;
            polygons.push(rounded(ends[0] === ends[2] && ends[1] === ends[3] ? [ends[0], ends[1]] : ends, r));
        } else if (shape.type === 'polygon' && Array.isArray(shape.points)) {
            const points = shape.points.map(finite);
            if (points.some(isNaN)) continue;
            const hull = convexHull(points);
            if (hull.length >= 6) polygons.push(hull);
        }
    }
    return polygons;
};

// Edges of a core: a point has one edge of no length, a segment one edge, a polygon one per side
const edgeCount = p => (p.length === 4 ? 2 : p.length);

/** The point of segment a-b nearest to p, and the distance: [distance, x, y]. */
const nearestOnSegment = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const length = (dx * dx) + (dy * dy);
    let t = length === 0 ? 0 : (((px - ax) * dx) + ((py - ay) * dy)) / length;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const x = ax + (t * dx);
    const y = ay + (t * dy);
    return [Math.sqrt(((x - px) * (x - px)) + ((y - py) * (y - py))), x, y];
};

/**
 * The nearest points of two cores (section 380), 0 apart when they overlap.
 * @param {Array<number>} a - core
 * @param {Array<number>} b - core
 * @returns {Array<number>} [distance, ax, ay, bx, by]
 */
const nearestPoints = (a, b) => {
    if (a.length >= 6 && pointInPolygon(a, b[0], b[1])) return [0, b[0], b[1], b[0], b[1]];
    if (b.length >= 6 && pointInPolygon(b, a[0], a[1])) return [0, a[0], a[1], a[0], a[1]];
    const best = [Infinity, 0, 0, 0, 0];
    const na = edgeCount(a);
    const nb = edgeCount(b);
    for (let i = 0; i < na; i += 2) {
        const i2 = (i + 2) % a.length;
        for (let j = 0; j < nb; j += 2) {
            const j2 = (j + 2) % b.length;
            // Crossing edges
            const rx = a[i2] - a[i];
            const ry = a[i2 + 1] - a[i + 1];
            const qx = b[j2] - b[j];
            const qy = b[j2 + 1] - b[j + 1];
            const denominator = (rx * qy) - (ry * qx);
            if (denominator !== 0) {
                const t = (((b[j] - a[i]) * qy) - ((b[j + 1] - a[i + 1]) * qx)) / denominator;
                const u = (((b[j] - a[i]) * ry) - ((b[j + 1] - a[i + 1]) * rx)) / denominator;
                if (t >= 0 && t <= 1 && u >= 0 && u <= 1) {
                    const x = a[i] + (t * rx);
                    const y = a[i + 1] + (t * ry);
                    return [0, x, y, x, y];
                }
            }
            // A corner of one to the other's edge
            let n = nearestOnSegment(a[i], a[i + 1], b[j], b[j + 1], b[j2], b[j2 + 1]);
            if (n[0] < best[0]) {
                best[0] = n[0]; best[1] = a[i]; best[2] = a[i + 1]; best[3] = n[1]; best[4] = n[2];
            }
            n = nearestOnSegment(b[j], b[j + 1], a[i], a[i + 1], a[i2], a[i2 + 1]);
            if (n[0] < best[0]) {
                best[0] = n[0]; best[1] = n[1]; best[2] = n[2]; best[3] = b[j]; best[4] = b[j + 1];
            }
        }
    }
    return best;
};

/**
 * separation() for shapes of which one or both have a radius (section 380).
 * @param {Array<number>} a - shape
 * @param {Array<number>} b - shape
 * @returns {?Array<number>} null when apart (or only meeting), else [dx, dy, depth]: moving a by (dx, dy) parts them
 */
const roundedSeparation = (a, b) => {
    const reach = (a.r || 0) + (b.r || 0);
    const near = nearestPoints(a, b);
    if (near[0] > 0) {
        const depth = reach - near[0];
        if (depth <= EPSILON) return null;
        const scale = depth / near[0];
        return [(near[1] - near[3]) * scale, (near[2] - near[4]) * scale, depth];
    }
    // The cores overlap: the least push along the cores' edge normals, the radii added
    let best = Infinity;
    let bestX = 1;
    let bestY = 0;
    for (let pass = 0; pass < 2; pass++) {
        const p = pass === 0 ? a : b;
        const n = edgeCount(p);
        for (let i = 0; i < n; i += 2) {
            const j = (i + 2) % p.length;
            let ax = p[j + 1] - p[i + 1];
            let ay = p[i] - p[j];
            const length = Math.sqrt((ax * ax) + (ay * ay));
            if (length === 0) continue;
            ax /= length;
            ay /= length;
            let minA = Infinity;
            let maxA = -Infinity;
            for (let k = 0; k < a.length; k += 2) {
                const d = (a[k] * ax) + (a[k + 1] * ay);
                if (d < minA) minA = d;
                if (d > maxA) maxA = d;
            }
            let minB = Infinity;
            let maxB = -Infinity;
            for (let k = 0; k < b.length; k += 2) {
                const d = (b[k] * ax) + (b[k + 1] * ay);
                if (d < minB) minB = d;
                if (d > maxB) maxB = d;
            }
            const pushUp = maxB - minA + reach;
            const pushDown = maxA - minB + reach;
            if (pushUp < best) {
                best = pushUp;
                bestX = ax;
                bestY = ay;
            }
            if (pushDown < best) {
                best = pushDown;
                bestX = -ax;
                bestY = -ay;
            }
        }
    }
    if (best === Infinity) best = reach; // two cores of one and the same point
    if (best <= EPSILON) return null;
    return [bestX * best, bestY * best, best];
};

/**
 * The overlap of two convex polygons along their edge normals (separating axis test).
 * @param {Array<number>} a - polygon
 * @param {Array<number>} b - polygon (one point or more)
 * @returns {?Array<number>} null when apart (or only meeting), else [dx, dy, depth]: moving a by (dx, dy) parts them
 */
const separation = (a, b) => {
    if (a.r || b.r) return roundedSeparation(a, b);
    let best = Infinity;
    let bestX = 0;
    let bestY = 0;
    for (let pass = 0; pass < 2; pass++) {
        const p = pass === 0 ? a : b;
        const n = p.length;
        if (n < 6) continue;
        for (let i = 0; i < n; i += 2) {
            const j = (i + 2) % n;
            let ax = p[j + 1] - p[i + 1];
            let ay = p[i] - p[j];
            const length = Math.sqrt((ax * ax) + (ay * ay));
            if (length === 0) continue;
            ax /= length;
            ay /= length;
            let minA = Infinity;
            let maxA = -Infinity;
            for (let k = 0; k < a.length; k += 2) {
                const d = (a[k] * ax) + (a[k + 1] * ay);
                if (d < minA) minA = d;
                if (d > maxA) maxA = d;
            }
            let minB = Infinity;
            let maxB = -Infinity;
            for (let k = 0; k < b.length; k += 2) {
                const d = (b[k] * ax) + (b[k + 1] * ay);
                if (d < minB) minB = d;
                if (d > maxB) maxB = d;
            }
            const pushUp = maxB - minA;
            const pushDown = maxA - minB;
            if (pushUp <= EPSILON || pushDown <= EPSILON) return null;
            if (pushUp < best) {
                best = pushUp;
                bestX = ax;
                bestY = ay;
            }
            if (pushDown < best) {
                best = pushDown;
                bestX = -ax;
                bestY = -ay;
            }
        }
    }
    if (best === Infinity) return null;
    return [bestX * best, bestY * best, best];
};

/**
 * Section 383: a shape's bounding box, radius included, [left, bottom, right, top]; kept on the shape (the
 * drawable's stage-space shapes are new arrays whenever it moves, so it never goes stale).
 * @param {Array<number>} p - shape
 * @returns {Array<number>} the box
 */
const shapeBox = p => {
    let box = p._pmBox;
    if (box) return box;
    let minX = Infinity;
    let minY = Infinity;
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (let k = 0; k < p.length; k += 2) {
        if (p[k] < minX) minX = p[k];
        if (p[k] > maxX) maxX = p[k];
        if (p[k + 1] < minY) minY = p[k + 1];
        if (p[k + 1] > maxY) maxY = p[k + 1];
    }
    const r = p.r || 0;
    box = [minX - r, minY - r, maxX + r, maxY + r];
    Object.defineProperty(p, '_pmBox', {value: box});
    return box;
};

/**
 * Section 422: the bounding box of a drawable's shapes, radius included, [left, bottom, right, top]; kept on the array
 * (a drawable's stage-space shapes are a new array whenever it moves, so it never goes stale).
 * @param {Array<Array<number>>} polygons - shapes, at least one
 * @returns {Array<number>} the box
 */
const polygonsBox = polygons => {
    let box = polygons._pmBox;
    if (box) return box;
    box = [Infinity, Infinity, -Infinity, -Infinity];
    for (let i = 0; i < polygons.length; i++) {
        const b = shapeBox(polygons[i]);
        if (b[0] < box[0]) box[0] = b[0];
        if (b[1] < box[1]) box[1] = b[1];
        if (b[2] > box[2]) box[2] = b[2];
        if (b[3] > box[3]) box[3] = b[3];
    }
    Object.defineProperty(polygons, '_pmBox', {value: box});
    return box;
};

/**
 * Section 422: the gap between two boxes (0 when they meet or overlap): never more than the gap between what they
 * hold.
 * @param {Array<number>} a - box [left, bottom, right, top]
 * @param {Array<number>} b - box
 * @returns {number} the distance
 */
const boxesGap = (a, b) => {
    const dx = Math.max(0, b[0] - a[2], a[0] - b[2]);
    const dy = Math.max(0, b[1] - a[3], a[1] - b[3]);
    return Math.sqrt((dx * dx) + (dy * dy));
};

/**
 * Section 383: whether two shapes are certainly apart, cheaply, with exactly the answer separation() would give
 * (null): bounding boxes that do not overlap (shapes that at most meet never overlap by more than EPSILON), or for
 * rounded shapes the cores' distance worked out as nearestPoints does it, without its arrays. False means "ask
 * separation()".
 * @param {Array<number>} a - shape
 * @param {Array<number>} b - shape
 * @returns {boolean} certainly apart
 */
const shapesApart = (a, b) => {
    const ba = shapeBox(a);
    const bb = shapeBox(b);
    if (ba[2] <= bb[0] || bb[2] <= ba[0] || ba[3] <= bb[1] || bb[3] <= ba[1]) return true;
    if (!a.r && !b.r) return false;
    const reach = (a.r || 0) + (b.r || 0);
    if (a.length >= 6 && pointInPolygon(a, b[0], b[1])) return false;
    if (b.length >= 6 && pointInPolygon(b, a[0], a[1])) return false;
    let best = Infinity;
    const na = edgeCount(a);
    const nb = edgeCount(b);
    for (let i = 0; i < na; i += 2) {
        const i2 = (i + 2) % a.length;
        for (let j = 0; j < nb; j += 2) {
            const j2 = (j + 2) % b.length;
            const rx = a[i2] - a[i];
            const ry = a[i2 + 1] - a[i + 1];
            const qx = b[j2] - b[j];
            const qy = b[j2 + 1] - b[j + 1];
            const denominator = (rx * qy) - (ry * qx);
            if (denominator !== 0) {
                const t = (((b[j] - a[i]) * qy) - ((b[j + 1] - a[i + 1]) * qx)) / denominator;
                const u = (((b[j] - a[i]) * ry) - ((b[j + 1] - a[i + 1]) * rx)) / denominator;
                if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return false;
            }
            let d = segmentNear(a[i], a[i + 1], b[j], b[j + 1], b[j2], b[j2 + 1]);
            if (d < best) best = d;
            d = segmentNear(b[j], b[j + 1], a[i], a[i + 1], a[i2], a[i2 + 1]);
            if (d < best) best = d;
            if (!(best > 0) || reach - best > EPSILON) return false;
        }
    }
    return best > 0 && reach - best <= EPSILON;
};

/** nearestOnSegment's distance alone, worked out the same way (the same number), without an array. */
const segmentNear = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const length = (dx * dx) + (dy * dy);
    let t = length === 0 ? 0 : (((px - ax) * dx) + ((py - ay) * dy)) / length;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const x = ax + (t * dx);
    const y = ay + (t * dy);
    return Math.sqrt(((x - px) * (x - px)) + ((y - py) * (y - py)));
};

/** segmentNear squared (section 385): the same number before its square root. */
const segmentNear2 = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const length = (dx * dx) + (dy * dy);
    let t = length === 0 ? 0 : (((px - ax) * dx) + ((py - ay) * dy)) / length;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const x = ax + (t * dx);
    const y = ay + (t * dy);
    return ((x - px) * (x - px)) + ((y - py) * (y - py));
};

/**
 * Section 385: the distance from a point to a core (circle centre to the other shape), as nearestPoints finds it
 * outside a polygon (its edges and corners), squared until the end. Inside a polygon is not checked here.
 * @param {number} px - x
 * @param {number} py - y
 * @param {Array<number>} q - core
 * @returns {number} the distance
 */
const pointCoreDistance = (px, py, q) => {
    let best = Infinity;
    const n = edgeCount(q);
    for (let j = 0; j < n; j += 2) {
        const j2 = (j + 2) % q.length;
        let e = segmentNear2(px, py, q[j], q[j + 1], q[j2], q[j2 + 1]);
        if (e < best) best = e;
        e = ((q[j] - px) * (q[j] - px)) + ((q[j + 1] - py) * (q[j + 1] - py));
        if (e < best) best = e;
    }
    return Math.sqrt(best);
};

/**
 * Section 385: the distance between two cores of two points or more, as shapesApart works it out; -1 as soon as
 * they are closer than `reach` - EPSILON (they touch).
 * @param {Array<number>} a - core
 * @param {Array<number>} b - core
 * @param {number} reach - the radii added
 * @returns {number} the distance, 0 when the cores meet, -1 when they touch
 */
const coreDistance = (a, b, reach) => {
    if (a.length >= 6 && pointInPolygon(a, b[0], b[1])) return 0;
    if (b.length >= 6 && pointInPolygon(b, a[0], a[1])) return 0;
    let best = Infinity;
    const na = edgeCount(a);
    const nb = edgeCount(b);
    for (let i = 0; i < na; i += 2) {
        const i2 = (i + 2) % a.length;
        const rx = a[i2] - a[i];
        const ry = a[i2 + 1] - a[i + 1];
        for (let j = 0; j < nb; j += 2) {
            const j2 = (j + 2) % b.length;
            const qx = b[j2] - b[j];
            const qy = b[j2 + 1] - b[j + 1];
            const denominator = (rx * qy) - (ry * qx);
            if (denominator !== 0) {
                const t = (((b[j] - a[i]) * qy) - ((b[j + 1] - a[i + 1]) * qx)) / denominator;
                const u = (((b[j] - a[i]) * ry) - ((b[j + 1] - a[i + 1]) * rx)) / denominator;
                if (t >= 0 && t <= 1 && u >= 0 && u <= 1) return 0;
            }
            let d = segmentNear(a[i], a[i + 1], b[j], b[j + 1], b[j2], b[j2 + 1]);
            if (d < best) best = d;
            d = segmentNear(b[j], b[j + 1], a[i], a[i + 1], a[i2], a[i2 + 1]);
            if (d < best) best = d;
            if (!(best > 0)) return best;
            if (reach - best > EPSILON) return -1;
        }
    }
    return best;
};

/**
 * Section 385: whether two shapes touch, with exactly the answer of "!shapesApart(a, b) && separation(a, b) !==
 * null" (benchhitbox-pair-cost.cjs checks it on random pairs), in one pass for rounded shapes: a circle by its
 * centre's distance to the other's core (inside a polygon only checked when it would be apart), other rounded pairs
 * by the cores' distance as shapesApart works it out, without working it out again in separation(). Cores that
 * meet touch when the radii add up to more than EPSILON (separation() then pushes at least that far); anything odd
 * (radii of no size, not a number) asks separation() as before.
 * @param {Array<number>} a - shape
 * @param {Array<number>} b - shape
 * @returns {boolean} whether they overlap by more than EPSILON
 */
const shapesTouch = (a, b) => {
    const ba = shapeBox(a);
    const bb = shapeBox(b);
    if (ba[2] <= bb[0] || bb[2] <= ba[0] || ba[3] <= bb[1] || bb[3] <= ba[1]) return false;
    if (!a.r && !b.r) return separation(a, b) !== null;
    const reach = (a.r || 0) + (b.r || 0);
    let d;
    if (a.length === 2 || b.length === 2) {
        const p = a.length === 2 ? a : b;
        const q = p === a ? b : a;
        d = pointCoreDistance(p[0], p[1], q);
        if (d > 0) {
            if (reach - d > EPSILON) return true;
            if (!(q.length >= 6 && pointInPolygon(q, p[0], p[1]))) return false;
            d = 0;
        }
    } else {
        d = coreDistance(a, b, reach);
        if (d === -1) return true;
    }
    if (d > 0) return reach - d > EPSILON;
    if (d === 0 && reach > EPSILON) return true;
    return separation(a, b) !== null;
};

/**
 * Whether two sets of polygons overlap.
 * @param {Array<Array<number>>} as - polygons
 * @param {Array<Array<number>>} bs - polygons
 * @returns {boolean} true when any two overlap
 */
const polygonsOverlap = (as, bs) => {
    for (let i = 0; i < as.length; i++) {
        for (let j = 0; j < bs.length; j++) {
            if (shapesTouch(as[i], bs[j])) return true;
        }
    }
    return false;
};

/**
 * Whether a point lies inside a convex polygon or on its edge.
 * @param {Array<number>} p - polygon
 * @param {number} x - x
 * @param {number} y - y
 * @returns {boolean} inside
 */
const pointInPolygon = (p, x, y) => {
    let sign = 0;
    const n = p.length;
    for (let i = 0; i < n; i += 2) {
        const j = (i + 2) % n;
        const cross = ((p[j] - p[i]) * (y - p[i + 1])) - ((p[j + 1] - p[i + 1]) * (x - p[i]));
        if (cross > EPSILON) {
            if (sign < 0) return false;
            sign = 1;
        } else if (cross < -EPSILON) {
            if (sign > 0) return false;
            sign = -1;
        }
    }
    return true;
};

const pointInShape = (p, x, y) => (p.r ? nearestPoints(p, [x, y])[0] <= p.r + EPSILON : pointInPolygon(p, x, y));

const pointInPolygons = (ps, x, y) => {
    for (let i = 0; i < ps.length; i++) {
        if (pointInShape(ps[i], x, y)) return true;
    }
    return false;
};

/**
 * Section 420: where a ray first crosses a segment, keeping the nearest so far in `hit` ([t, nx, ny]); the normal is
 * the segment's, turned to face the ray.
 * @param {number} x - ray start x
 * @param {number} y - ray start y
 * @param {number} dx - ray direction x (length 1)
 * @param {number} dy - ray direction y
 * @param {number} ax - segment start x
 * @param {number} ay - segment start y
 * @param {number} bx - segment end x
 * @param {number} by - segment end y
 * @param {Array<number>} hit - [t, nx, ny], changed when this crossing is nearer
 */
const raySegment = (x, y, dx, dy, ax, ay, bx, by, hit) => {
    const ex = bx - ax;
    const ey = by - ay;
    const denominator = (dx * ey) - (dy * ex);
    if (denominator === 0) return;
    const wx = ax - x;
    const wy = ay - y;
    const t = ((wx * ey) - (wy * ex)) / denominator;
    if (!(t >= 0 && t < hit[0])) return;
    const u = ((wx * dy) - (wy * dx)) / denominator;
    if (u < 0 || u > 1) return;
    const length = Math.sqrt((ex * ex) + (ey * ey));
    let nx = ey / length;
    let ny = -ex / length;
    if ((nx * dx) + (ny * dy) > 0) {
        nx = -nx;
        ny = -ny;
    }
    hit[0] = t;
    hit[1] = nx;
    hit[2] = ny;
};

/**
 * Section 420: where a ray first enters a circle (it starts outside), into `hit` when nearer.
 * @param {number} x - ray start x
 * @param {number} y - ray start y
 * @param {number} dx - ray direction x (length 1)
 * @param {number} dy - ray direction y
 * @param {number} cx - centre x
 * @param {number} cy - centre y
 * @param {number} r - radius
 * @param {Array<number>} hit - [t, nx, ny]
 */
const rayCircle = (x, y, dx, dy, cx, cy, r, hit) => {
    const ox = x - cx;
    const oy = y - cy;
    const b = (ox * dx) + (oy * dy);
    const c = (ox * ox) + (oy * oy) - (r * r);
    const discriminant = (b * b) - c;
    if (discriminant < 0) return;
    const t = -b - Math.sqrt(discriminant);
    if (!(t >= 0 && t < hit[0])) return;
    hit[0] = t;
    hit[1] = (ox + (t * dx)) / r;
    hit[2] = (oy + (t * dy)) / r;
};

/**
 * Section 420: where a ray first meets a shape (a polygon of this file, a radius included), into `hit` when nearer
 * than hit[0] (the ray's length to start with). A ray starting inside meets it at 0, facing back along the ray.
 * @param {Array<number>} p - the shape
 * @param {number} x - ray start x
 * @param {number} y - ray start y
 * @param {number} dx - ray direction x (length 1)
 * @param {number} dy - ray direction y
 * @param {Array<number>} hit - [t, nx, ny]
 */
const rayShape = (p, x, y, dx, dy, hit) => {
    const n = p.length;
    const r = p.r || 0;
    if (r === 0 && n < 6) return;
    if (pointInShape(p, x, y)) {
        hit[0] = 0;
        hit[1] = -dx;
        hit[2] = -dy;
        return;
    }
    if (r === 0) {
        for (let i = 0; i < n; i += 2) {
            const j = (i + 2) % n;
            raySegment(x, y, dx, dy, p[i], p[i + 1], p[j], p[j + 1], hit);
        }
        return;
    }
    // Everything within r of the core: its corners' circles and its edges moved out by r on both sides
    for (let i = 0; i < n; i += 2) rayCircle(x, y, dx, dy, p[i], p[i + 1], r, hit);
    // a circle (one point) has no edge, a pill (two points) one, a polygon one per corner
    const edges = n < 4 ? 0 : edgeCount(p);
    for (let i = 0; i < edges; i += 2) {
        const j = (i + 2) % n;
        const ex = p[j] - p[i];
        const ey = p[j + 1] - p[i + 1];
        const length = Math.sqrt((ex * ex) + (ey * ey));
        if (length === 0) continue;
        const ox = (ey / length) * r;
        const oy = (-ex / length) * r;
        raySegment(x, y, dx, dy, p[i] + ox, p[i + 1] + oy, p[j] + ox, p[j + 1] + oy, hit);
        raySegment(x, y, dx, dy, p[i] - ox, p[i + 1] - oy, p[j] - ox, p[j + 1] - oy, hit);
    }
};

/**
 * Section 420: where a ray first meets any of a drawable's polygons, into `hit` when nearer.
 * @param {Array<Array<number>>} ps - polygons
 * @param {number} x - ray start x
 * @param {number} y - ray start y
 * @param {number} dx - ray direction x (length 1)
 * @param {number} dy - ray direction y
 * @param {Array<number>} hit - [t, nx, ny]
 */
const rayPolygons = (ps, x, y, dx, dy, hit) => {
    for (let i = 0; i < ps.length; i++) rayShape(ps[i], x, y, dx, dy, hit);
};

/**
 * Whether polygons touch a rectangle (inside or on the edge; a rectangle of no size is a point).
 * @param {Array<Array<number>>} ps - polygons
 * @param {number} left - left
 * @param {number} right - right
 * @param {number} bottom - bottom
 * @param {number} top - top
 * @returns {boolean} touching
 */
const polygonsTouchRect = (ps, left, right, bottom, top) => {
    for (let i = 0; i < ps.length; i++) {
        const p = ps[i];
        let minX = Infinity;
        let maxX = -Infinity;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let k = 0; k < p.length; k += 2) {
            if (p[k] < minX) minX = p[k];
            if (p[k] > maxX) maxX = p[k];
            if (p[k + 1] < minY) minY = p[k + 1];
            if (p[k + 1] > maxY) maxY = p[k + 1];
        }
        if (p.r) {
            // Section 380: the rectangle (or point) against the core, within the radius
            const reach = p.r + EPSILON;
            if (maxX + reach < left || minX - reach > right || maxY + reach < bottom || minY - reach > top) continue;
            const rect = left === right && bottom === top ? [left, bottom] :
                [left, bottom, right, bottom, right, top, left, top];
            if (nearestPoints(p, rect)[0] <= p.r + EPSILON) return true;
            continue;
        }
        if (maxX < left || minX > right || maxY < bottom || minY > top) continue;
        // The rectangle's axes pass; the polygon's edge normals decide.
        let apart = false;
        const n = p.length;
        for (let e = 0; e < n && !apart; e += 2) {
            const j = (e + 2) % n;
            const ax = p[j + 1] - p[e + 1];
            const ay = p[e] - p[j];
            let minP = Infinity;
            let maxP = -Infinity;
            for (let k = 0; k < n; k += 2) {
                const d = (p[k] * ax) + (p[k + 1] * ay);
                if (d < minP) minP = d;
                if (d > maxP) maxP = d;
            }
            const c1 = (left * ax) + (bottom * ay);
            const c2 = (right * ax) + (bottom * ay);
            const c3 = (right * ax) + (top * ay);
            const c4 = (left * ax) + (top * ay);
            const minR = Math.min(c1, c2, c3, c4);
            const maxR = Math.max(c1, c2, c3, c4);
            const slack = EPSILON * Math.sqrt((ax * ax) + (ay * ay));
            if (maxR < minP - slack || minR > maxP + slack) apart = true;
        }
        if (!apart) return true;
    }
    return false;
};

const segmentDistance = (px, py, ax, ay, bx, by) => {
    const dx = bx - ax;
    const dy = by - ay;
    const length = (dx * dx) + (dy * dy);
    let t = length === 0 ? 0 : (((px - ax) * dx) + ((py - ay) * dy)) / length;
    if (t < 0) t = 0;
    else if (t > 1) t = 1;
    const ex = ax + (t * dx) - px;
    const ey = ay + (t * dy) - py;
    return Math.sqrt((ex * ex) + (ey * ey));
};

const edgesDistance = (a, b) => {
    let best = Infinity;
    const n = b.length;
    for (let k = 0; k < a.length; k += 2) {
        for (let i = 0; i < n; i += 2) {
            const j = (i + 2) % n;
            const d = segmentDistance(a[k], a[k + 1], b[i], b[i + 1], b[j], b[j + 1]);
            if (d < best) best = d;
        }
    }
    return best;
};

/**
 * The shortest distance between two sets of polygons (0 when they overlap).
 * @param {Array<Array<number>>} as - polygons
 * @param {Array<Array<number>>} bs - polygons (a single point is a polygon of one point)
 * @returns {number} the distance; Infinity when either is empty
 */
const polygonsDistance = (as, bs) => {
    let best = Infinity;
    for (let i = 0; i < as.length; i++) {
        for (let j = 0; j < bs.length; j++) {
            const a = as[i];
            const b = bs[j];
            if (a.r || b.r) {
                const d = Math.max(0, nearestPoints(a, b)[0] - (a.r || 0) - (b.r || 0));
                if (d === 0) return 0;
                if (d < best) best = d;
                continue;
            }
            if (b.length === 2 ? pointInPolygon(a, b[0], b[1]) : separation(a, b) !== null) return 0;
            const d = Math.min(edgesDistance(a, b), edgesDistance(b, a));
            if (d < best) best = d;
        }
    }
    return best;
};

/**
 * The deepest overlap of polygons as with polygons bs, as the move that parts them.
 * @param {Array<Array<number>>} as - polygons (moved by dx, dy first)
 * @param {Array<Array<number>>} bs - polygons
 * @param {number} dx - offset of as
 * @param {number} dy - offset of as
 * @returns {?Array<number>} [dx, dy, depth] or null
 */
const deepestSeparation = (as, bs, dx, dy) => {
    let best = null;
    for (let i = 0; i < as.length; i++) {
        let a = as[i];
        if (dx !== 0 || dy !== 0) {
            const r = a.r;
            a = a.slice();
            if (r) a.r = r;
            for (let k = 0; k < a.length; k += 2) {
                a[k] += dx;
                a[k + 1] += dy;
            }
        }
        for (let j = 0; j < bs.length; j++) {
            const b = bs[j];
            const s = separation(a, b);
            if (s !== null && (best === null || s[2] > best[2])) best = s;
        }
    }
    return best;
};

/**
 * A point inside the overlap of two overlapping convex polygons: the average of the corners of one inside the other
 * and of the crossings of their edges.
 * @param {Array<number>} a - polygon
 * @param {Array<number>} b - polygon
 * @returns {Array<number>} [x, y]
 */
const overlapPoint = (a, b) => {
    if (a.r || b.r) {
        // Section 380: between the nearest points of the cores, inside both shapes
        const near = nearestPoints(a, b);
        if (near[0] === 0) return [near[1], near[2]];
        const from = Math.max(0, near[0] - (a.r || 0));
        const to = Math.min(near[0], b.r || 0);
        const t = ((from + to) / 2) / near[0];
        return [near[3] + ((near[1] - near[3]) * t), near[4] + ((near[2] - near[4]) * t)];
    }
    let sx = 0;
    let sy = 0;
    let count = 0;
    const add = (x, y) => {
        sx += x;
        sy += y;
        count++;
    };
    for (let k = 0; k < a.length; k += 2) if (pointInPolygon(b, a[k], a[k + 1])) add(a[k], a[k + 1]);
    for (let k = 0; k < b.length; k += 2) if (pointInPolygon(a, b[k], b[k + 1])) add(b[k], b[k + 1]);
    for (let i = 0; i < a.length; i += 2) {
        const i2 = (i + 2) % a.length;
        for (let j = 0; j < b.length; j += 2) {
            const j2 = (j + 2) % b.length;
            const rx = a[i2] - a[i];
            const ry = a[i2 + 1] - a[i + 1];
            const qx = b[j2] - b[j];
            const qy = b[j2 + 1] - b[j + 1];
            const denominator = (rx * qy) - (ry * qx);
            if (denominator === 0) continue;
            const t = (((b[j] - a[i]) * qy) - ((b[j + 1] - a[i + 1]) * qx)) / denominator;
            const u = (((b[j] - a[i]) * ry) - ((b[j + 1] - a[i + 1]) * rx)) / denominator;
            if (t >= 0 && t <= 1 && u >= 0 && u <= 1) add(a[i] + (t * rx), a[i + 1] + (t * ry));
        }
    }
    return count === 0 ? [a[0], a[1]] : [sx / count, sy / count];
};

module.exports = {
    CIRCLE_SIDES,
    EPSILON,
    convexHull,
    rounded,
    roundedToPolygon,
    nearestPoints,
    shapesToPolygons,
    polygonsOverlap,
    polygonsBox,
    boxesGap,
    pointInPolygons,
    rayPolygons,
    polygonsTouchRect,
    polygonsDistance,
    deepestSeparation,
    overlapPoint,
    separation,
    shapesApart,
    shapesTouch
};
