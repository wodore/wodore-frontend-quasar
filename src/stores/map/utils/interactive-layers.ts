/**
 * Interactive map layers — the single source of truth for which style
 * layers consume taps/clicks.
 *
 * DERIVED from the presentation registry (OpenSpec
 * `add-place-interactions`, D5): each entry's `mapLayers` claims compile
 * into the interactive list. The mobile focus-mode tap guard predicts
 * MapLibre's layer-scoped click dispatch with the SAME registry — adding
 * an interactive layer is one claim on an entry; guard, cursor
 * affordance and the click handler follow automatically. The per-layer
 * zoom gate also prevents the dead-tap bug class: a tap is never
 * suppressed "for the detail" when that detail cannot open at the
 * current zoom.
 *
 * Entries install at module init (selection-store imports
 * '@selection/entries'); the derived list is stable per session. Style
 * layers come and go with catalog epoch bumps — the click handler
 * queries at click time and filters to layers that exist on the map, so
 * it never goes stale (per-layer bindings would).
 */
import type { StyleLayer } from 'maplibre-gl';
import { defaultRegistry } from '@selection/registry';
import type { Presentation } from '@selection/types';

export interface InteractiveLayer {
  /** MapLibre style layer id */
  id: string;
  /**
   * Strict lower zoom bound for handled interactions (`zoom > minZoom`,
   * mirrored by the click pipeline's per-claim gate). Omit = interactive
   * at all zooms.
   */
  minZoom?: number;
}

/**
 * Minimal structural view of a MapLibre map needed for tap hit-testing —
 * the real `maplibre-gl` Map satisfies it, and tests can stub it without
 * instantiating GL.
 */
export interface TapQueryMap {
  getZoom(): number;
  getLayer(id: string): StyleLayer | undefined;
  queryRenderedFeatures(point: [number, number], options: { layers: string[] }): unknown[];
  /** A layout property's value — the current one, including a
   *  `visibility` baked into the style document (MapLibre routes a
   *  layer's layout through these properties when it builds the layer);
   *  `undefined` when none is set. */
  getLayoutProperty(id: string, name: string): unknown;
  /** A feature's state entry (MapLibre `map.getFeatureState`) — the
   *  hover plates' visibility lives in `hovered`; `null`/`undefined` when
   *  the feature carries no state. */
  getFeatureState(
    target: { source?: string; sourceLayer?: string; id?: unknown },
    state: string
  ): FeatureStateLike;
}

/** A feature-state snapshot as the tap pipeline reads it. */
export type FeatureStateLike = Partial<Record<string, unknown>> | null | undefined;

/** One `queryRenderedFeatures` hit, as the tap pipeline reads it. */
export interface TapHitLike {
  layer?: { id?: string } | null;
  source?: string;
  sourceLayer?: string;
  id?: unknown;
}

/** Hover-plate layer id suffix (backend #632: `*-hover`, the white plate
 *  under a pointed icon — paint opacity 0 unless the feature is hovered). */
export const HOVER_PLATE_SUFFIX = '-hover';
export function isHoverPlateLayerId(id: string | undefined | null): boolean {
  return typeof id === 'string' && id.endsWith(HOVER_PLATE_SUFFIX);
}

/**
 * The tap hits that are VISIBLE: a hit from a hover-plate layer counts
 * only while its feature is hovered. A plate's paint is opacity 0 at
 * rest, yet `queryRenderedFeatures` answers with its geometry — without
 * this an unrendered place (a bus stop at z12, whose plate exists at
 * every zoom) is tappable out of nothing (owner 2026-12-25: "I can click
 * stuff which is not visible"). Invisible geometry stays reachable
 * through the deliberate gesture only (right-click / long-press → what's
 * here). Hits that carry no layer (fallback renderer, tests) pass.
 */
export function visibleTapHits<T extends TapHitLike>(map: TapQueryMap, hits: readonly T[]): T[] {
  // A plain loop, not filter: the stubs (and the fallback renderer) hand
  // over sparse arrays / bare entries, and every hit without a plate id
  // must survive — `filter` would drop the holes.
  const visible: T[] = [];
  for (const hit of hits) {
    if (!isHoverPlateLayerId(hit?.layer?.id)) {
      visible.push(hit);
      continue;
    }
    try {
      const state = map.getFeatureState(
        { source: hit.source, sourceLayer: hit.sourceLayer, id: hit.id },
        'hovered'
      );
      if (state?.hovered === true) visible.push(hit);
    } catch {
      // style mid-swap — nothing is shown
    }
  }
  return visible;
}

/** A registry entry's compiled claim: gate + target-building data. */
export interface ClaimedLayer extends InteractiveLayer {
  /** Owning presentation (claim-based resolution: layer → entry). */
  entry: Presentation;
  /** Which tile property carries the canonical id (default 'slug'). */
  idProp?: string;
}

/** All claimed layers across the installed entries, in registry order. */
export function derivedClaimedLayers(
  entries: readonly Presentation[] = defaultRegistry().entries()
): ClaimedLayer[] {
  const claimed: ClaimedLayer[] = [];
  for (const entry of entries) {
    for (const claim of entry.mapLayers ?? []) {
      claimed.push({
        id: claim.layer,
        minZoom: claim.minZoom,
        idProp: claim.idProp,
        entry,
      });
    }
  }
  return claimed;
}

/** The derived interactive list (guard/cursor view of the claims). */
export function derivedInteractiveLayers(entries?: readonly Presentation[]): InteractiveLayer[] {
  return derivedClaimedLayers(entries).map(({ id, minZoom }) => ({ id, minZoom }));
}

/**
 * Whether a claimed layer is SHOWN on the map: it exists, and it is not
 * hidden. `queryRenderedFeatures` ignores `visibility`, so a hidden layer
 * — a family's passive presence while its overlay is on — still answers
 * with features; the click handler and the tap guard drop such layers
 * themselves, or invisible features stay tappable.
 */
export function interactiveLayerIsShown(map: TapQueryMap, id: string): boolean {
  if (!map.getLayer(id)) return false;
  try {
    // No getStyle() here: it serializes the whole style, and this runs for
    // every claimed layer on every tap — twice (tap guard and click).
    return map.getLayoutProperty(id, 'visibility') !== 'none';
  } catch {
    // Style not loaded / mid-basemap-switch — nothing to show
    return false;
  }
}

/**
 * The claimed layers that are interactive RIGHT NOW: SHOWN on the map
 * (exist, not hidden — see interactiveLayerIsShown) and above their zoom
 * gate. The id list every pointer-time query runs with — the focus-mode
 * tap guard and the feature hover — so the two can never drift.
 */
export function interactiveLayerIdsNow(
  map: TapQueryMap,
  layers: readonly InteractiveLayer[] = derivedInteractiveLayers()
): string[] {
  const zoom = map.getZoom();
  const ids: string[] = [];
  for (const layer of layers) {
    if (
      (layer.minZoom === undefined || zoom > layer.minZoom) &&
      interactiveLayerIsShown(map, layer.id)
    ) {
      ids.push(layer.id);
    }
  }
  return ids;
}

/**
 * Whether any interactive layer claims the tap at this point: a layer
 * above its zoom gate that is SHOWN on the current map (exists, not
 * hidden — see interactiveLayerIsShown) AND renders a feature under the
 * point. Mirrors MapLibre's layer-scoped click dispatch, so the
 * focus-mode guard cannot drift from the handlers.
 */
export function tapTargetsInteractiveLayer(
  map: TapQueryMap,
  x: number,
  y: number,
  layers: readonly InteractiveLayer[] = derivedInteractiveLayers()
): boolean {
  const ids = interactiveLayerIdsNow(map, layers);
  if (ids.length === 0) return false;
  try {
    return (
      visibleTapHits(
        map,
        map.queryRenderedFeatures([x, y], { layers: ids }) as readonly TapHitLike[]
      ).length > 0
    );
  } catch {
    // Style not loaded / mid-basemap-switch — treat as empty map
    return false;
  }
}
