import type { Guide } from "./types";

export type Point = [number, number];
export type GuideMode = "vertex" | "move" | "rotate";
type Size = { w: number; h: number };

const clamp = (n: number, low: number, high: number) => Math.min(high, Math.max(low, n));
const distance = (a: Point, b: Point) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const shift = (points: Point[], dx: number, dy: number): Point[] => points.map(([x, y]) => [x + dx, y + dy]);

/** Legacy rectangles store a diagonal. Edited rectangles store four corners in perimeter order. */
export function guidePixels(guide: Guide, { w, h }: Size): Point[] {
  const points: Point[] = guide.points.map(([x, y]) => [x * w, y * h]);
  if (guide.shape === "rect" && points.length === 2) {
    const [a, b] = points;
    return [a, [b[0], a[1]], b, [a[0], b[1]]];
  }
  return points;
}

export function guideCenter(guide: Guide, points: Point[]): Point {
  if (guide.shape === "circle") return points[0];
  const sum = points.reduce<Point>(([x, y], p) => [x + p[0], y + p[1]], [0, 0]);
  return [sum[0] / points.length, sum[1] / points.length];
}

function fitTranslation(guide: Guide, points: Point[], size: Size, dx: number, dy: number): Point[] | null {
  const xs = points.map(p => p[0]), ys = points.map(p => p[1]);
  if (guide.shape === "circle" && points.length > 1) {
    const [x, y] = points[0], r = distance(points[0], points[1]);
    xs.push(x - r, x + r);
    ys.push(y - r, y + r);
  }
  const left = -Math.min(...xs), right = size.w - Math.max(...xs);
  const top = -Math.min(...ys), bottom = size.h - Math.max(...ys);
  if (left > right + 1e-8 || top > bottom + 1e-8) return null;
  return shift(points, clamp(dx, left, right), clamp(dy, top, bottom));
}

function resizeRectangle(points: Point[], index: number, destination: Point, size: Size): Point[] {
  const anchor = points[(index + 2) % 4];
  const next = points[(index + 1) % 4];
  const other = points[(index + 3) % 4];
  let angle = Math.atan2(next[1] - anchor[1], next[0] - anchor[0]);
  if (!distance(anchor, next)) {
    angle = distance(anchor, other) ? Math.atan2(other[1] - anchor[1], other[0] - anchor[0]) + Math.PI / 2
      : (index % 2 ? Math.PI / 2 : 0);
  }
  const ux = Math.cos(angle), uy = Math.sin(angle);
  const dx = destination[0] - anchor[0], dy = destination[1] - anchor[1];
  const along = dx * ux + dy * uy;
  const result = points.slice();
  result[index] = destination;
  result[(index + 1) % 4] = [anchor[0] + along * ux, anchor[1] + along * uy];
  result[(index + 3) % 4] = [destination[0] - along * ux, destination[1] - along * uy];
  // All corners move linearly as the pointer moves. Stop the entire resize at the first edge.
  let fraction = 1;
  for (const [i, p] of result.entries()) {
    for (const axis of [0, 1] as const) {
      const delta = p[axis] - points[i][axis], limit = axis ? size.h : size.w;
      if (delta > 0) fraction = Math.min(fraction, (limit - points[i][axis]) / delta);
      if (delta < 0) fraction = Math.min(fraction, -points[i][axis] / delta);
    }
  }
  return points.map(([x, y], i) => [x + (result[i][0] - x) * fraction, y + (result[i][1] - y) * fraction]);
}

/** Pointer positions are image pixels, including letterboxed space beyond the image. */
export function editGuide(guide: Guide, size: Size, mode: GuideMode, from: Point, to: Point, vertex = -1): Guide | null {
  const points = guidePixels(guide, size);
  if (!points.length || size.w <= 0 || size.h <= 0) return null;
  const dx = to[0] - from[0], dy = to[1] - from[1];
  if (!dx && !dy) return guide;
  let result: Point[] | null = points;
  if (mode === "move" || (mode === "vertex" && guide.shape === "circle" && vertex === 0)) {
    result = fitTranslation(guide, points, size, dx, dy);
  } else if (mode === "rotate") {
    const center = guideCenter(guide, points);
    if (distance(from, center) < 1e-6 || distance(to, center) < 1e-6) return null;
    const angle = Math.atan2(to[1] - center[1], to[0] - center[0]) - Math.atan2(from[1] - center[1], from[0] - center[0]);
    const cos = Math.cos(angle), sin = Math.sin(angle);
    result = points.map(([x, y]) => [center[0] + (x - center[0]) * cos - (y - center[1]) * sin,
                                     center[1] + (x - center[0]) * sin + (y - center[1]) * cos]);
    result = fitTranslation(guide, result, size, 0, 0);
  } else {
    if (!points[vertex]) return null;
    const target: Point = [clamp(points[vertex][0] + dx, 0, size.w), clamp(points[vertex][1] + dy, 0, size.h)];
    if (guide.shape === "rect" && points.length === 4) {
      result = resizeRectangle(points, vertex, target, size);
    } else if (guide.shape === "circle" && vertex === 1) {
      const [cx, cy] = points[0];
      const maximum = Math.min(cx, size.w - cx, cy, size.h - cy);
      const ratio = Math.min(1, maximum / (distance(target, points[0]) || 1));
      result[1] = [cx + (target[0] - cx) * ratio, cy + (target[1] - cy) * ratio];
    } else result[vertex] = target;
  }
  return result && { ...guide, points: result.map(([x, y]) => [clamp(x / size.w, 0, 1), clamp(y / size.h, 0, 1)]) };
}
