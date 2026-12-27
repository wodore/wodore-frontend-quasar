/**
 * Selection beacon — the picked cluster member's highlight BEFORE its
 * tile symbol exists (owner 2026-12-27: "cluster click and zoom in does
 * not highlight the selected one").
 *
 * A picked member is selected at once — feature-state on the overlay's
 * tile source — but nothing is visible until the target zoom's tile has
 * loaded AND its symbol is placed: MapLibre draws state only for tiles it
 * holds, and placement is incremental. On a phone that is seconds of
 * empty map under the popup. The beacon is a DOM marker at the place's
 * own position (the plate's look, positioned through the map projector
 * like the anchored popup, blind to taps), shown the moment the member
 * is picked and dropped the moment the place's symbol is actually placed
 * — a `queryRenderedFeatures` hit for its id on its raw icon layer or
 * its selected-icon twin — with a safety timeout so it can never linger
 * over a map that never places the symbol. It never moves the camera:
 * the reveal is the selection's ONE camera decision and stays the
 * adapter's.
 *
 * Store-free, Vue-free, MapLibre-free: the map is a structural pick (the
 * `isPlaced` probe the adapter answers), timers are injected and the
 * adapter's `show`/`hide` callbacks own the DOM — a fake covers the state
 * machine in unit tests (the selection-tile-watch precedent).
 */

/** The beacon never outlives this, placed or not. */
export const BEACON_TIMEOUT_MS = 6000;

/** What names a place on its layers: its canonical id (the tile
 *  source's promoted id — `slug`; `onestop_id` for Transitland), the
 *  property it is promoted from (the fallback where a source promotes
 *  nothing and `feature.id` is numeric), and the layers whose PLACED
 *  symbol stands for it — its raw icon layer and its selected-icon twin. */
export interface BeaconPlace {
  id: string;
  idProp: string;
  layerIds: readonly string[];
}

/** One rendered feature as the placement probe reads it. */
export interface PlacedFeatureLike {
  id?: unknown;
  properties?: Record<string, unknown> | null;
}

/** The map surface the probe reads — a structural pick of MapLibre's Map. */
export interface BeaconMap {
  getLayer(id: string): { id: string } | undefined;
  queryRenderedFeatures(options: { layers: string[] }): ReadonlyArray<PlacedFeatureLike>;
}

/**
 * Whether `place` has a PLACED symbol on the map now. A symbol layer
 * answers a query only for the symbols it placed — exactly the owner's
 * "highlighted" (the plate answers for every feature and is never asked).
 * False while the style lacks every layer (mid-swap, another basemap).
 */
export function placeIsPlaced(map: BeaconMap, place: BeaconPlace): boolean {
  if (!place.id) return false;
  const layers = place.layerIds.filter(id => map.getLayer(id));
  if (layers.length === 0) return false;
  try {
    return map
      .queryRenderedFeatures({ layers })
      .some(
        f =>
          String(f.id ?? '') === place.id || String(f.properties?.[place.idProp] ?? '') === place.id
      );
  } catch {
    return false; // style mid-swap — nothing is placed
  }
}

export interface SelectionBeacon {
  /**
   * Show the beacon for `place` — unless its symbol is placed already
   * (then there is nothing to bridge: returns false, nothing is shown).
   * Re-arms over a previous beacon.
   */
  arm(place: BeaconPlace): boolean;
  /**
   * Re-read the placement (the map settled, a tile arrived): hides the
   * beacon when the symbol is placed now. A no-op while nothing is shown.
   */
  check(): void;
  /** Hide and forget — the selection moved on, or the engine went away. */
  dismiss(): void;
  /** Whether the marker is up. */
  readonly shown: boolean;
  /** The place bridged right now, or null. */
  readonly current: BeaconPlace | null;
}

export function createSelectionBeacon<Timer>(deps: {
  /** The adapter's placement probe (`placeIsPlaced` on the live map). */
  isPlaced(place: BeaconPlace): boolean;
  show(place: BeaconPlace): void;
  hide(): void;
  /** The platform timer (`setTimeout` in the adapter, a fake in tests). */
  setTimer(fn: () => void, ms: number): Timer;
  clearTimer(handle: Timer): void;
  /** Defaults to {@link BEACON_TIMEOUT_MS}. */
  timeoutMs?: number;
}): SelectionBeacon {
  const timeoutMs = deps.timeoutMs ?? BEACON_TIMEOUT_MS;
  let current: BeaconPlace | null = null;
  let shown = false;
  let timer: Timer | undefined;

  function clear(): void {
    if (timer !== undefined) deps.clearTimer(timer);
    timer = undefined;
  }

  function dismiss(): void {
    clear();
    current = null;
    if (!shown) return;
    shown = false;
    deps.hide();
  }

  return {
    arm(place: BeaconPlace): boolean {
      dismiss();
      if (deps.isPlaced(place)) return false;
      current = place;
      shown = true;
      timer = deps.setTimer(dismiss, timeoutMs);
      deps.show(place);
      return true;
    },
    check(): void {
      if (!shown || !current) return;
      if (deps.isPlaced(current)) dismiss();
    },
    dismiss,
    get shown(): boolean {
      return shown;
    },
    get current(): BeaconPlace | null {
      return current;
    },
  };
}
