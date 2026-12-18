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
 *     type, observed here on pointerdown/pointermove, and no
 *     compatibility mouse event ever comes with a pointer event of type
 *     `mouse`: the gate holds in every browser without sniffing.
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
import { namesFeature, type PlateHandle, type PlateState } from './poi-selection-plate';

/** The map surface hover reads and writes — a structural pick of MapLibre's Map. */
export interface HoverMap extends TapQueryMap {
  setFeatureState(target: PlateState, state: Record<string, unknown>): void;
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
 * first, as `queryRenderedFeatures` orders them): the first one that
 * carries an identity.
 */
export function hoverTargetOf(features: readonly HoverCandidate[]): PlateState | null {
  for (const feature of features) {
    if (!isIdentity(feature.id)) continue;
    return {
      source: String(feature.source ?? ''),
      sourceLayer: feature.sourceLayer ?? undefined,
      id: feature.id,
    };
  }
  return null;
}

export interface FeatureHover {
  /** A pointer moved or pressed with `pointerType` — remember what can hover. */
  observePointer(pointerType: string | undefined): void;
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
  /** The pointer left the map: clear cursor and hover. */
  leave(map: HoverMap): void;
  /** The selection highlights changed: a highlighted feature is never hovered. */
  reconcile(map: HoverMap, highlighted: readonly PlateHandle[]): void;
  /** Forget the hover without touching a map — engine teardown (a new
   *  engine starts without any feature-state). */
  reset(): void;
  /** The hovered feature, or null. */
  readonly current: PlateState | null;
}

export function createFeatureHover(
  layers: readonly InteractiveLayer[] = derivedInteractiveLayers()
): FeatureHover {
  // No pointer seen yet: a mouse event cannot arrive without a pointer
  // event first, so the first real input decides (a mouse keeps this
  // true, a touch flips it before its compatibility events land).
  let canHover = true;
  let current: PlateState | null = null;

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

  function move(map: HoverMap, x: number, y: number, highlighted: readonly PlateHandle[]): void {
    if (!canHover) return;
    let features: HoverCandidate[] = [];
    const ids = interactiveLayerIdsNow(map, layers);
    if (ids.length > 0) {
      try {
        // SAFETY: the structural map view types the query result as
        // unknown[]; MapLibre's rendered features satisfy HoverCandidate.
        features = map.queryRenderedFeatures([x, y], { layers: ids }) as HoverCandidate[];
      } catch {
        /* style not loaded / mid-basemap-switch — nothing under the pointer */
      }
    }
    map.getCanvas().style.cursor = features.length > 0 ? 'pointer' : '';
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
    if (!canHover) return;
    map.getCanvas().style.cursor = '';
    clear(map);
  }

  function reconcile(map: HoverMap, highlighted: readonly PlateHandle[]): void {
    const hovered = current;
    if (hovered && highlighted.some(handle => namesFeature(handle, hovered))) clear(map);
  }

  function reset(): void {
    current = null;
  }

  return {
    observePointer(pointerType): void {
      if (pointerType) canHover = pointerCanHover(pointerType);
    },
    get active(): boolean {
      return canHover;
    },
    move,
    leave,
    reconcile,
    reset,
    get current(): PlateState | null {
      return current;
    },
  };
}
