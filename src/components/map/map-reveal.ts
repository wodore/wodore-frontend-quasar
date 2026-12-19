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
 *    nearest position that is revealed — only the axes that violate move,
 *    a point over the card steps out to its right.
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

/** Whether the point sits at least `margin` away from every inset edge and panel. */
export function isRevealed(point: Point, frame: RevealFrame): boolean {
  const free = freeArea(frame);
  const { margin } = frame;
  if (
    point.x < free.left + margin ||
    point.x > free.right - margin ||
    point.y < free.top + margin ||
    point.y > free.bottom - margin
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
 * the axes that violate move; a point over a panel steps out to the
 * panel's right (the card docks left). Null when the point is revealed
 * already: nothing to do.
 */
export function nudgedPoint(point: Point, frame: RevealFrame): Point | null {
  if (isRevealed(point, frame)) return null;
  const free = freeArea(frame);
  const { margin } = frame;
  let x = clampAxis(point.x, free.left + margin, free.right - margin);
  const y = clampAxis(point.y, free.top + margin, free.bottom - margin);
  for (const { rect } of frame.surfaces) {
    if (near({ x, y }, rect, margin)) {
      // out of the card's band, to its right — clamped to the free area
      x = clampAxis(rect.right + margin, free.left + margin, free.right - margin);
    }
  }
  return { x, y };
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

/** The zoom a reveal keeps: the user's, unless it is below the floor. */
export function revealZoom(current: number, minZoom: number, floorZoom: number): number {
  return current < minZoom ? floorZoom : current;
}
