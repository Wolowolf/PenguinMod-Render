// Desktop fork (section 373): hitboxes. Touching between costumes compares shapes (convex polygons) instead of
// pixels. A costume's shapes come from its project data (boxes, circles, polygons; RenderWebGL.pmSetSkinHitboxes)
// or, without any, from its outline (the convex hull the renderer already works out for bounds). Polygons are flat
// arrays [x0, y0, x1, y1, ...]. Two shapes touch when they overlap by more than EPSILON (shapes that only meet
// along an edge do not touch, so "move out of" leaves them apart); a point or rectangle touches a shape when it lies
// inside or on its edge.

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
            const polygon = [];
            for (let i = 0; i < CIRCLE_SIDES; i++) {
                const angle = i * 2 * Math.PI / CIRCLE_SIDES;
                polygon.push(x + (r * Math.cos(angle)), y + (r * Math.sin(angle)));
            }
            polygons.push(polygon);
        } else if (shape.type === 'polygon' && Array.isArray(shape.points)) {
            const points = shape.points.map(finite);
            if (points.some(isNaN)) continue;
            const hull = convexHull(points);
            if (hull.length >= 6) polygons.push(hull);
        }
    }
    return polygons;
};

/**
 * The overlap of two convex polygons along their edge normals (separating axis test).
 * @param {Array<number>} a - polygon
 * @param {Array<number>} b - polygon (one point or more)
 * @returns {?Array<number>} null when apart (or only meeting), else [dx, dy, depth]: moving a by (dx, dy) parts them
 */
const separation = (a, b) => {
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
 * Whether two sets of polygons overlap.
 * @param {Array<Array<number>>} as - polygons
 * @param {Array<Array<number>>} bs - polygons
 * @returns {boolean} true when any two overlap
 */
const polygonsOverlap = (as, bs) => {
    for (let i = 0; i < as.length; i++) {
        for (let j = 0; j < bs.length; j++) {
            if (separation(as[i], bs[j]) !== null) return true;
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

const pointInPolygons = (ps, x, y) => {
    for (let i = 0; i < ps.length; i++) if (pointInPolygon(ps[i], x, y)) return true;
    return false;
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
            a = a.slice();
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
    convexHull,
    shapesToPolygons,
    polygonsOverlap,
    pointInPolygons,
    polygonsTouchRect,
    polygonsDistance,
    deepestSeparation,
    overlapPoint,
    separation
};
