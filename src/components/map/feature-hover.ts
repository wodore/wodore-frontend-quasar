/**
 * Feature hover — the ONE writer of the `hovered` feature-state the
 * backend styles read (`icon-halo-color`, white → category colour on
 * the accommodations overlay, the amenity overlays and transport stops;
 * huts and the basemap presence icons carry no hover styling).
 *
 * Three rules, each answering a way the hover response used to land on
 * the wrong icon (owner report 2026-12-18: "sometimes a selected icon
 * changes line width or color — this should never happen, only the
 * ring"):
 *
 *  1. ONLY A MOUSE HOVERS. A touch tap makes the browser dispatch a
 *     compatibility mouse sequence on the canvas (touchend → mouseover →
 *     mousemove → mousedown → mouseup → click) with no matching
 *     mouseleave, and MapLibre derives its hover events from DOM
 *     `mousemove` with no touch gating — so a tap left the tapped icon
 *     `hovered` until the next tap. Pointer events carry the REAL pointer
 *     type, observed on EVERY pointerdown/pointermove (the adapter
 *     listens at window level, so a touch that starts on a panel counts
 *     too), and no compatibility mouse event ever comes with a pointer
 *     event of type `mouse`: the gate holds in every browser without
 *     sniffing. A pointer that stops being able to hover RELEASES the
 *     current hover and the cursor — nothing lingers on hybrid devices.
 *  2. A SELECTED FEATURE NEVER SHOWS THE HOVER RESPONSE. The highlight
 *     and the hover are the same feature-state channel — the ring wins,
 *     on desktop too (the cursor resting on the selected icon).
 *  3. ONE HOVER PER POINTER POSITION. Hover used to be registered per
 *     interactive layer, and every layer's `mouseenter` cleared the
 *     previous one: one tap on a stacked spot fired enter/leave five
 *     times and whichever delegate ran last won (hence "sometimes"). Now
 *     one query per move over the SHOWN, zoom-gated interactive layers
 *     picks the topmost feature — a family's hidden presence no longer
 *     answers either.
 *
 * Store-free and Vue-free; the map is a structural pick, so a fake
 * covers the state machine in unit tests.
 */
import {
  derivedInteractiveLayers,
  interactiveLayerIdsNow,
  type InteractiveLayer,
  type TapQueryMap,
} from '@stores/map/utils/interactive-layers';
import { namesFeature, type PlateHandle, type PlateIdentity } from './poi-selection-plate';

/** The map surface hover reads and writes — a structural pick of MapLibre's Map. */
export interface HoverMap extends TapQueryMap {
  setFeatureState(target: PlateIdentity, state: Record<string, unknown>): void;
  getCanvas(): { style: { cursor: string } };
}

/** What hover needs of a rendered feature: its feature-state identity. */
export type HoverCandidate = PlateHandle;

/**
 * Whether the pointer that produced an event can hover. Only a real
 * mouse can; a pen tap behaves like a touch tap (same compatibility
 * sequence), so pens do not hover either.
 */
export function pointerCanHover(pointerType: string | undefined): boolean {
  return pointerType !== 'touch' && pointerType !== 'pen';
}

/** An identity fit for a feature-state write: a non-empty string or a
 *  number. An empty string is a cluster PLACEHOLDER (promoteId with an
 *  empty slug), never an identity. */
function isIdentity(value: unknown): value is string | number {
  return (typeof value === 'string' && value !== '') || typeof value === 'number';
}

/**
 * The feature to hover among the features under the pointer (topmost
 * first, as `queryRenderedFeatures` orders them): the TOPMOST one, and
 * only if it carries an identity. A cluster placeholder on top of an
 * individual icon therefore hovers nothing — the click pipeline acts on
 * the cluster first, so the icon beneath must not light up either.
 */
export function hoverTargetOf(features: readonly HoverCandidate[]): PlateIdentity | null {
  const topmost = features[0];
  if (!topmost || !isIdentity(topmost.id)) return null;
  return {
    source: String(topmost.source ?? ''),
    sourceLayer: topmost.sourceLayer ?? undefined,
    id: topmost.id,
  };
}

export interface FeatureHover {
  /**
   * A pointer moved or pressed with `pointerType` — remember what can
   * hover. When the pointer STOPS being able to hover (a mouse that last
   * rested on an icon, then a finger), the current hover and the cursor
   * are released on `map`, so nothing lingers.
   */
  observePointer(pointerType: string | undefined, map?: HoverMap): void;
  /** Whether the current pointer can hover at all (true until a touch/pen is seen). */
  readonly active: boolean;
  /**
   * The mouse moved to (x, y) in CSS pixels. Hovers the topmost
   * interactive feature there — unless one of `highlighted` (the
   * controller's selection highlights) names it — and sets the pointer
   * cursor while any interactive feature is under the pointer. A no-op
   * for a pointer that cannot hover.
   */
  move(map: HoverMap, x: number, y: number, highlighted: readonly PlateHandle[]): void;
  /** The pointer left the map (or can no longer hover): clear cursor and hover. */
  leave(map: HoverMap): void;
  /**
   * The selection highlights changed: a highlighted feature is never
   * hovered. One-way on purpose: a deselect with the cursor still
   * resting on the icon leaves it un-hovered here — the adapter's idle
   * re-evaluation (`WdMapView` onMapIdle) or the next mouse move restores
   * it; do not "fix" that by re-hovering here (the highlight watcher runs
   * on every highlight change, the idle path only once the map settles).
   */
  reconcile(map: HoverMap, highlighted: readonly PlateHandle[]): void;
  /** Forget the hover without touching a map — engine teardown (a new
   *  engine starts without any feature-state). */
  reset(): void;
  /** The hovered feature, or null. */
  readonly current: PlateIdentity | null;
}

export function createFeatureHover(layers?: readonly InteractiveLayer[]): FeatureHover {
  // No pointer seen yet: a mouse event cannot arrive without a pointer
  // event first, so the first real input decides (a mouse keeps this
  // true, a touch flips it before its compatibility events land).
  let canHover = true;
  let current: PlateIdentity | null = null;

  function clear(map: HoverMap): void {
    if (!current) return;
    const prev = current;
    current = null;
    try {
      map.setFeatureState({ ...prev }, { hovered: false });
    } catch {
      /* feature gone (tile unloaded) — nothing to clear */
    }
  }

  /** Drop hover and cursor whatever the pointer kind — a touch never
   *  needs either, and a stale `pointer` cursor would also trip the
   *  focus-mode tap guard. */
  function release(map: HoverMap): void {
    map.getCanvas().style.cursor = '';
    clear(map);
  }

  function move(map: HoverMap, x: number, y: number, highlighted: readonly PlateHandle[]): void {
    if (!canHover) return;
    let features: HoverCandidate[] = [];
    // The registry's claims, read per move (not snapshotted at setup):
    // the same "safe across catalog epoch bumps" property the click
    // handler has — and the list only ever changes through the registry.
    const ids = interactiveLayerIdsNow(map, layers ?? derivedInteractiveLayers());
    if (ids.length > 0) {
      try {
        // SAFETY: the structural map view types the query result as
        // unknown[]; MapLibre's rendered features satisfy HoverCandidate.
        features = map.queryRenderedFeatures([x, y], { layers: ids }) as HoverCandidate[];
      } catch {
        /* style not loaded / mid-basemap-switch — nothing under the pointer */
      }
    }
    const canvas = map.getCanvas();
    const cursor = features.length > 0 ? 'pointer' : '';
    if (canvas.style.cursor !== cursor) canvas.style.cursor = cursor; // hot path: write on change only
    const target = hoverTargetOf(features);
    // Rule 2: the ring wins — a selected icon keeps its plain halo.
    if (target && highlighted.some(handle => namesFeature(handle, target))) {
      clear(map);
      return;
    }
    const hovered = current;
    if (target && hovered && namesFeature(target, hovered)) return; // same feature: nothing to do
    clear(map);
    if (!target) return;
    try {
      map.setFeatureState(target, { hovered: true });
    } catch {
      return; // source not ready
    }
    current = target;
  }

  function leave(map: HoverMap): void {
    release(map);
  }

  function reconcile(map: HoverMap, highlighted: readonly PlateHandle[]): void {
    const hovered = current;
    if (hovered && highlighted.some(handle => namesFeature(handle, hovered))) clear(map);
  }

  function reset(): void {
    current = null;
  }

  return {
    observePointer(pointerType, map): void {
      if (!pointerType) return; // unknown type: keep what we know
      const next = pointerCanHover(pointerType);
      if (!next && canHover && map) release(map); // mouse → finger/pen: nothing lingers
      canHover = next;
    },
    get active(): boolean {
      return canHover;
    },
    move,
    leave,
    reconcile,
    reset,
    get current(): PlateIdentity | null {
      return current;
    },
  };
}
