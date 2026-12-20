export type MapView = { x: number; y: number; size: number };
type Point = { x: number; y: number };
type Bounds = { left: number; top: number; width: number; height: number };

export function fitCommunityView(points: Point[]): MapView {
  if (points.length === 0) return { x: -70, y: -70, size: 1140 };
  const xs = points.map((point) => point.x), ys = points.map((point) => point.y);
  const left = Math.min(...xs), right = Math.max(...xs), top = Math.min(...ys), bottom = Math.max(...ys);
  const size = Math.max(1140, right - left + 90, bottom - top + 90);
  return { x: (left + right - size) / 2, y: (top + bottom - size) / 2, size };
}

export function mapPoint(view: MapView, bounds: Bounds, point: Point): Point {
  const side = Math.max(1, Math.min(bounds.width, bounds.height));
  return {
    x: view.x + (point.x - bounds.left - (bounds.width - side) / 2) / side * view.size,
    y: view.y + (point.y - bounds.top - (bounds.height - side) / 2) / side * view.size
  };
}

// Keep the world point beneath the gesture's origin beneath its new screen position.
export function transformCamera(view: MapView, bounds: Bounds, from: Point, to: Point, factor = 1, maxSize = 2200): MapView {
  const anchor = mapPoint(view, bounds, from);
  const next = { ...view, size: Math.min(maxSize, Math.max(100, view.size * factor)) };
  const destination = mapPoint(next, bounds, to);
  return { x: next.x + anchor.x - destination.x, y: next.y + anchor.y - destination.y, size: next.size };
}

export function locateChannel(node: Point, size: number, bounds: { width: number; height: number }): MapView {
  const view = { size, x: node.x - size / 2, y: node.y - size / 2 };
  const center = { x: bounds.width / 2, y: bounds.height / 2 };
  // Leave room for the bottom sheet on phones and the sidebar on narrow desktops.
  const target = bounds.width <= 760 && !(bounds.height <= 480 && bounds.width > bounds.height)
    ? { x: center.x, y: Math.max(bounds.height * 0.38, 158) }
    : { x: Math.max(bounds.width * 0.35, Math.min(center.x, bounds.width - 404)), y: center.y };
  return transformCamera(view, { ...bounds, left: 0, top: 0 }, center, target, 1, size);
}

export function channelView(view: MapView, node: Point, bounds: { width: number; height: number }, source: "map" | "search" | "connection") {
  if (source === "map") return view;
  if (source === "connection") {
    const rect = { ...bounds, left: 0, top: 0 };
    const mobile = bounds.width <= 760;
    const start = mapPoint(view, rect, { x: 32, y: mobile ? 210 : 76 });
    const end = mapPoint(view, rect, { x: bounds.width - (mobile ? 32 : 400), y: mobile ? bounds.height * 0.46 : bounds.height - 100 });
    const underSearch = !mobile && node.x < mapPoint(view, rect, { x: 368, y: 0 }).x
      && node.y < mapPoint(view, rect, { x: 0, y: 240 }).y;
    if (!underSearch && node.x >= start.x && node.x <= end.x && node.y >= start.y && node.y <= end.y) return view;
  }
  return locateChannel(node, source === "search" ? Math.min(view.size, 650) : view.size, bounds);
}
