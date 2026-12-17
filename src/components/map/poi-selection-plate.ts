/**
 * POI selection plate (backend `*-selected` circle + `*-selected-icon`
 * twin) — the ONE writer of the plate's two halves. The styles read
 * feature-state `{ selected, color }` for the ring, and the twin is a
 * LAYER FILTER on `<source>-selected-icon` naming the selected slug
 * (the backend ships it matching nothing — raw features always carry a
 * non-empty slug; the frontend names the selected one on click).
 *
 * Lifetime rule (owner report 2026-12-17: "after deselection I still see
 * the larger and the smaller icon"): the plate lives exactly as long as
 * a selection highlight NAMES the plated feature. The ring used to be
 * cleared through the highlight watcher while the twin's filter kept
 * naming the slug — only the empty-map tap ever reset it — so the twin
 * outlived the ring on every other deselect path (popup toggled closed
 * by a re-tap, detail sheet closed, route left). Now the highlight
 * watcher calls `reconcile` after applying the highlights and the
 * adapter never clears the plate on its own.
 *
 * Store-free, Vue-free, MapLibre-free: the map surface is a structural
 * `PlateMap`, so a plain fake covers the whole state machine in unit
 * tests (the `whats-here-gesture.ts` precedent).
 */

/** Existence proof of a style layer — the plate only asks whether a twin is on the map. */
export interface StyleLayerRef {
  readonly id: string;
}

/** The map surface the plate writes to — a structural pick of MapLibre's Map. */
export interface PlateMap {
  setFeatureState(
    target: { source: string; sourceLayer?: string; id: string | number },
    state: Record<string, unknown>
  ): void;
  getLayer(id: string): StyleLayerRef | undefined;
  /** `unknown`: MapLibre types filters as `FilterSpecification | null | undefined`. */
  setFilter(id: string, filter: unknown): void;
}

/** The plated feature's identity — what a highlight handle must name to keep the plate. */
export interface PlateState {
  source: string;
  sourceLayer?: string;
  id: string | number;
}

/** A selection highlight handle as the selection store's `featureRef`s carry it. */
export interface PlateHandle {
  source?: string;
  sourceLayer?: string;
  id?: unknown;
}

/** The clicked rendered feature the plate is drawn for — a structural
 *  supertype of the click pipeline's `RenderedFeatureLike`. */
export interface PlateFeature {
  layer?: { id?: string; source?: string } | null;
  source?: string | null;
  sourceLayer?: string | null;
  id?: string | number | null;
  properties?: Record<string, unknown> | null;
}

/** Backend default filter of the twin: no raw feature carries an empty slug. */
export function twinHiddenFilter(): unknown[] {
  return ['==', ['get', 'slug'], ''];
}

/** Id of the `*-selected-icon` twin layer of a geoplaces source. */
export function twinLayerId(source: string): string {
  return `${source}-selected-icon`;
}

/** An empty-string id is a PLACEHOLDER, not an identity (cluster features
 *  carry slug=''): it never names a plate — a feature-state write on it
 *  would hit every cluster of the source at once. */
function isIdentity(id: unknown): boolean {
  return id !== undefined && id !== null && id !== '';
}

/** Whether a highlight handle names the plated feature (source + source-layer + id). */
export function namesFeature(handle: PlateHandle, state: PlateState): boolean {
  if (!isIdentity(handle.id) || !isIdentity(state.id)) return false;
  return (
    handle.source === state.source &&
    handle.sourceLayer === state.sourceLayer &&
    String(handle.id) === String(state.id)
  );
}

export interface PoiPlate {
  /** Plate `feature` (and forget the previous plate). `null` only clears. */
  set(map: PlateMap, feature: PlateFeature | null): void;
  /** Clear the plate: ring feature-state off, twin filter back to matching nothing. */
  clear(map: PlateMap): void;
  /** Align the plate with the controller's highlights: cleared once no handle names it. */
  reconcile(map: PlateMap, handles: readonly PlateHandle[]): void;
  /** Forget the plate without touching a map — engine teardown (a new
   *  engine starts with the styles' default filters and feature-state). */
  reset(): void;
  /** The plated feature, or null. */
  readonly current: PlateState | null;
}

export function createPoiPlate(): PoiPlate {
  let state: PlateState | null = null;

  function clear(map: PlateMap): void {
    if (!state) return;
    const prev = state;
    // Forgotten FIRST: a map mid-style-swap rejects both writes below —
    // nothing may linger to retry on a later clear.
    state = null;
    try {
      map.setFeatureState({ ...prev }, { selected: false, color: null });
    } catch {
      /* style not ready / source gone (overlay toggled off) */
    }
    const twin = twinLayerId(prev.source);
    try {
      if (map.getLayer(twin)) map.setFilter(twin, twinHiddenFilter());
    } catch {
      /* style not done loading (the watcher runs at arbitrary times) */
    }
  }

  function set(map: PlateMap, feature: PlateFeature | null): void {
    clear(map);
    if (!feature || !isIdentity(feature.id)) return;
    const source = String(feature.source ?? feature.layer?.source ?? '');
    const next: PlateState = {
      source,
      sourceLayer: feature.sourceLayer ?? undefined,
      id: feature.id as string | number,
    };
    const props = feature.properties ?? {};
    try {
      map.setFeatureState(next, {
        selected: true,
        color: typeof props.color === 'string' ? props.color : null,
      });
    } catch {
      return; // style not ready — no ring, so no plate
    }
    const twin = twinLayerId(source);
    try {
      if (map.getLayer(twin)) {
        map.setFilter(twin, ['==', ['get', 'slug'], String(props.slug ?? '')]);
      }
    } catch {
      /* style not done loading */
    }
    state = next;
  }

  function reconcile(map: PlateMap, handles: readonly PlateHandle[]): void {
    const plated = state;
    if (plated && !handles.some(handle => namesFeature(handle, plated))) clear(map);
  }

  function reset(): void {
    state = null;
  }

  return {
    set,
    clear,
    reconcile,
    reset,
    get current(): PlateState | null {
      return state;
    },
  };
}
