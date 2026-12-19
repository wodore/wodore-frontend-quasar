/**
 * Map reveal geometry — where a selected place may sit so the floating
 * surfaces (mobile bottom sheet, desktop content card, topbar) leave it
 * visible, and how the camera travels to get it there.
 *
 * Pure screen-space math — no MapLibre, no Vue: WdMapView feeds it the
 * REAL geometry (surface-store) and turns the result into one camera call.
 *
 * Two reveal styles, both "only when needed":
 *
 *  - DESKTOP nudges (owner 2026-12-18: "keep the only move a bit"): the
 *    nearest position that is revealed — only the axes that violate move.
 *    The card's column is a left INSET there (its whole height counts,
 *    whatever the card's current size: maximizing it later would cover
 *    anything placed below it), so a place in it moves right, never down.
 *  - MOBILE centres the place in the free area above the sheet (and so do
 *    deep links on both platforms): a sheet covers the lower half of a
 *    phone, so a nudge to its edge would leave the place under a thumb.
 */
export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  left: number;
  top: number;
  right: number;
  bottom: number;
}

/** Edge insets of the map viewport once the detail surface is open (px). */
export interface Insets {
  top: number;
  right: number;
  bottom: number;
  left: number;
}

/** A floating panel covering part of the viewport (the desktop card). */
export interface Surface {
  rect: Rect;
}

export interface RevealFrame {
  viewport: { width: number; height: number };
  /** Insets that will apply once the surface is open. */
  insets: Insets;
  /** Panels covering part of the viewport. */
  surfaces: readonly Surface[];
  /** Keep-at-least distance from the insets and the panels (px). */
  margin: number;
}

/** The area left by the insets (the panels are not subtracted here). */
export function freeArea(frame: RevealFrame): Rect {
  const { width, height } = frame.viewport;
  const { top, right, bottom, left } = frame.insets;
  return {
    left,
    top,
    right: Math.max(left, width - right),
    bottom: Math.max(top, height - bottom),
  };
}

function near(point: Point, rect: Rect, margin: number): boolean {
  return (
    point.x > rect.left - margin &&
    point.x < rect.right + margin &&
    point.y > rect.top - margin &&
    point.y < rect.bottom + margin
  );
}

/**
 * The margin an axis can afford: the full one, or a quarter of the band
 * when the band is narrow — the mobile sheet at 70vh leaves ~177px, and a
 * 100px margin on each side would leave nothing that counts as revealed.
 */
export function axisMargin(extent: number, margin: number): number {
  return Math.max(0, Math.min(margin, Math.floor(extent / 4)));
}

/** Whether the point sits at least the affordable margin away from every inset edge, and `margin` from every panel. */
export function isRevealed(point: Point, frame: RevealFrame): boolean {
  const free = freeArea(frame);
  const { margin } = frame;
  const mx = axisMargin(free.right - free.left, margin);
  const my = axisMargin(free.bottom - free.top, margin);
  if (
    point.x < free.left + mx ||
    point.x > free.right - mx ||
    point.y < free.top + my ||
    point.y > free.bottom - my
  ) {
    return false;
  }
  return !frame.surfaces.some(surface => near(point, surface.rect, margin));
}

function clampAxis(value: number, low: number, high: number): number {
  if (high <= low) return (low + high) / 2; // degenerate band: its middle is the best there is
  return Math.min(Math.max(value, low), high);
}

/**
 * The nearest REVEALED position for the point — the desktop nudge. Only
 * the axes that violate move; a point over (or in the margin of) a panel
 * takes the NEAREST way out — below it, above it, or to its right — so a
 * place just under a minimized card steps down instead of panning
 * hundreds of pixels sideways. Null when the point is revealed already.
 */
export function nudgedPoint(point: Point, frame: RevealFrame): Point | null {
  if (isRevealed(point, frame)) return null;
  const free = freeArea(frame);
  const { margin } = frame;
  const mx = axisMargin(free.right - free.left, margin);
  const my = axisMargin(free.bottom - free.top, margin);
  const base = {
    x: clampAxis(point.x, free.left + mx, free.right - mx),
    y: clampAxis(point.y, free.top + my, free.bottom - my),
  };
  const blocking = frame.surfaces.filter(({ rect }) => near(base, rect, margin));
  if (blocking.length === 0) return { x: base.x, y: base.y };
  const exits: Point[] = [];
  for (const { rect } of blocking) {
    exits.push(
      { x: clampAxis(rect.right + margin, free.left + mx, free.right - mx), y: base.y },
      { x: base.x, y: clampAxis(rect.bottom + margin, free.top + my, free.bottom - my) },
      { x: base.x, y: clampAxis(rect.top - margin, free.top + my, free.bottom - my) }
    );
  }
  // Prefer the exits that really are revealed (a narrow viewport may clamp
  // every candidate into a margin — then the nearest is the best there is).
  const good = exits.filter(exit => isRevealed(exit, frame));
  const pool = good.length > 0 ? good : exits;
  return pool.reduce((best, exit) =>
    Math.hypot(exit.x - point.x, exit.y - point.y) < Math.hypot(best.x - point.x, best.y - point.y)
      ? exit
      : best
  );
}

/** The centre of the free area — the mobile / deep-link landing spot. */
export function freeAreaCenter(frame: RevealFrame): Point {
  const free = freeArea(frame);
  return { x: (free.left + free.right) / 2, y: (free.top + free.bottom) / 2 };
}

/** How far the camera travels for a reveal. */
export type CameraMotion = 'ease' | 'fly';

/** A move longer than this fraction of the viewport's short side is a "long" one. */
export const LONG_MOVE_FRACTION = 0.75;

/**
 * `ease` for short moves — a straight screen-space slide, no flight arc
 * under a map the user is looking at; `fly` for long ones (search, deep
 * links), where the zoom-out/in reads as travel.
 */
export function cameraMotion(
  from: Point,
  to: Point,
  viewport: { width: number; height: number }
): CameraMotion {
  const distance = Math.hypot(to.x - from.x, to.y - from.y);
  return distance > LONG_MOVE_FRACTION * Math.min(viewport.width, viewport.height) ? 'fly' : 'ease';
}

/**
 * The SCREEN vector to add to the projected map CENTRE so that `point`
 * lands on `target`. Bringing the point onto the target moves the whole
 * map by (target − point); the centre is the location that ends up in
 * the middle, so it moves the OPPOSITE way. (Both signs have been tried
 * live — this is the one that moves the place where it should go.)
 */
export function revealShift(point: Point, target: Point): Point {
  return { x: point.x - target.x, y: point.y - target.y };
}

export type RouteReveal = 'legacy' | 'none' | 'reveal';

/**
 * What the route watcher does when the content slug changes. A detail
 * opened FROM THE MAP — its routed target carries a highlight handle and
 * matches the slug — leaves camera and highlight to the click pipeline,
 * except one reached without a click reveal (a popup expanded to the full
 * sheet), which reveals exactly once. Anything else is a deep link or a
 * history step: the legacy path (lookup, centre, highlight). The slug
 * check matters: a stale target must never pull the map to its place.
 */
export function routeRevealDecision(
  routed: { id: string; featureRef?: unknown; location?: unknown } | null | undefined,
  slug: string | undefined,
  revealedByClick: string | null
): RouteReveal {
  if (!routed?.featureRef || routed.id !== slug) return 'legacy';
  return routed.id !== revealedByClick && routed.location ? 'reveal' : 'none';
}

/** The zoom a reveal keeps: the user's, unless it is below the floor. */
export function revealZoom(current: number, minZoom: number, floorZoom: number): number {
  return current < minZoom ? floorZoom : current;
}
