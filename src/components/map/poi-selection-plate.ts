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
 * WHERE the twin lives and WHICH tile property names the place there
 * comes from the style's `wd:selected_twins` manifest (selection-twins.ts):
 * accommodations and the amenity overlays name places by `slug`, Transitland
 * stops by `onestop_id`, and the transport twins are not named after their
 * source. Styles served before the manifest keep the suffix convention
 * (`<source>-selected-icon`, `slug`). The plate remembers the twin it
 * wrote so `clear` resets the same layer and property — unless the twin
 * is PREPARED, which the plate reads live off its opacity
 * (`twinIsGated`): then the feature-state write alone shows the icon.
 *
 * Store-free, Vue-free, MapLibre-free: the map surface is a structural
 * `PlateMap`, so a plain fake covers the whole state machine in unit
 * tests (the `whats-here-gesture.ts` precedent).
 */

/** Existence proof of a style layer — the plate only asks whether a twin is on the map. */
export interface StyleLayerRef {
  readonly id: string;
}

/** The identity MapLibre's feature-state calls take — never the twin bookkeeping. */
function identity(state: PlateIdentity): PlateIdentity {
  return { source: state.source, sourceLayer: state.sourceLayer, id: state.id };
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
  /** The twin's live `icon-opacity` — whether it is PREPARED is read, never stored (see `twinIsGated`). */
  getPaintProperty(id: string, name: string): unknown;
}

/** Where the plate's icon twin lives and which tile property names the place there. */
export interface PlateTwin {
  /** The `*-selected-icon` layer id. */
  layer: string;
  /** The tile property the twin's filter matches (`slug`, `onestop_id`). */
  idProp: string;
}

/** A plated feature's identity — what a highlight handle must name. */
export interface PlateIdentity {
  source: string;
  sourceLayer?: string;
  id: string | number;
}

/** The plated feature — its identity plus the twin that was named (`clear` resets exactly that one). */
export interface PlateState extends PlateIdentity {
  twin: PlateTwin;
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
  /** The style's manifest entry for this feature's icon layer; omitted →
   *  the suffix convention on `slug` (styles without a manifest). */
  twin?: PlateTwin | null;
}

/** Backend default filter of a twin: no feature carries an empty id property. */
export function twinHiddenFilter(idProp: string): unknown[] {
  return ['==', ['get', idProp], ''];
}

/** The twin filter naming a place by its id property. */
export function twinNamingFilter(idProp: string, id: string | number): unknown[] {
  return ['==', ['get', idProp], String(id)];
}

/** The suffix convention's twin of a geoplaces source (`<source>-selected-icon`, places named by `slug`). */
export function legacyTwinOf(source: string): PlateTwin {
  return { layer: `${source}-selected-icon`, idProp: 'slug' };
}

/** Whether an `icon-opacity` expression gates on feature-state
 *  `selected` — the exact `["feature-state", "selected"]` pair anywhere
 *  in it (a name that merely contains the word does not count). */
export function gatesOnSelected(expr: unknown): boolean {
  if (!Array.isArray(expr)) return false;
  if (expr[0] === 'feature-state' && expr[1] === 'selected') return true;
  return expr.some(gatesOnSelected);
}

/** Whether a twin layer is PREPARED (selection-twins.ts): its opacity
 *  follows feature-state `selected`, so the ring's feature-state write
 *  shows it and the plate writes NO filter — neither the place's name on
 *  selection nor "match nothing" on clear. Read LIVE, never stored: a
 *  raise prepares twins at style load and after every overlay add, which
 *  can fall between a plate's set and its clear (a stored flag then
 *  wrote a naming filter on a gated twin, and the next clear parked it
 *  on `id == ''` for good). */
export function twinIsGated(map: Pick<PlateMap, 'getPaintProperty'>, layer: string): boolean {
  return gatesOnSelected(map.getPaintProperty(layer, 'icon-opacity'));
}

/** An empty-string id is a PLACEHOLDER, not an identity (cluster features
 *  carry slug=''): it never names a plate — a feature-state write on it
 *  would hit every cluster of the source at once. */
function isIdentity(id: unknown): boolean {
  return id !== undefined && id !== null && id !== '';
}

/** Whether a highlight handle names the plated feature (source + source-layer + id). */
export function namesFeature(handle: PlateHandle, state: PlateIdentity): boolean {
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
      map.setFeatureState(identity(prev), { selected: false, color: null });
    } catch {
      /* style not ready / source gone (overlay toggled off) */
    }
    try {
      // a prepared twin shows nothing once the feature-state is off — no filter to reset
      if (map.getLayer(prev.twin.layer) && !twinIsGated(map, prev.twin.layer)) {
        map.setFilter(prev.twin.layer, twinHiddenFilter(prev.twin.idProp));
      }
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
      twin: feature.twin ?? legacyTwinOf(source),
    };
    const props = feature.properties ?? {};
    try {
      map.setFeatureState(identity(next), {
        selected: true,
        color: typeof props.color === 'string' ? props.color : null,
      });
    } catch {
      return; // style not ready — no ring, so no plate
    }
    try {
      if (map.getLayer(next.twin.layer) && !twinIsGated(map, next.twin.layer)) {
        // unprepared (a style without the raise): the feature-state id IS
        // the id property's value (the source's promoteId)
        map.setFilter(next.twin.layer, twinNamingFilter(next.twin.idProp, next.id));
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
