/**
 * Server-side cluster click behavior (amenity overlays, 2026-11).
 *
 * The geoplaces tile function aggregates features into server-side
 * clusters below `cluster_max_zoom` (+ transition): cluster features
 * carry `count > 1` and NO slug/name. Clicks on them are intercepted by
 * the map adapter BEFORE the target pipeline (cluster features cannot
 * produce individual targets) and resolved here:
 *
 * - `count >= 6`: zoom in (`easeTo`, +1.5 z) to break the cluster apart.
 * - `count < 6`: open a member-list popup. Members are NOT in the tiles
 *   (the members-in-properties contract was abandoned — it inflated tile
 *   sizes +100–370%); the popup fetches them from the spatial near
 *   endpoint (services/cluster-members.ts), ordered by importance /
 *   distance around the cluster anchor (the server anchors clusters at
 *   their highest-importance member, so nearest-first ≈ the members).
 *
 * Pure functions only — unit-testable without a map.
 */
import { CLUSTER_LAYER_SUFFIX } from './map-layer-ids';
import type { MapTarget, PropsBag } from './types';
import { targetKey } from './types';

/** Member threshold above which a cluster zooms instead of listing (the
 *  fixed backend convention; long lists are useless in a 232px popup). */
export const CLUSTER_LIST_MAX = 6;

/** How far a cluster click zooms in (one notch breaks most clusters). */
export const CLUSTER_ZOOM_STEP = 1.5;

/**
 * Served TILE zoom for a map zoom: integer floor, capped at the
 * source's declared maxzoom (MapLibre's overzoom rule — a z9-max source
 * still serves z9 tiles at map z12). The near endpoint's grid snap
 * needs the zoom the clicked tile was BUILT for, not the fractional
 * camera zoom.
 */
export function servedTileZoom(zoom: number, sourceMaxZoom?: number): number {
  const z = Math.max(0, Math.floor(zoom));
  if (sourceMaxZoom === undefined || !Number.isFinite(sourceMaxZoom)) return z;
  return Math.min(z, Math.max(0, Math.floor(sourceMaxZoom)));
}

/**
 * The zoom of the tile a queried feature was RENDERED from: MapLibre
 * attaches `tile: {z, x, y}` to `queryRenderedFeatures` results, and an
 * overzoomed source serves an ANCESTOR tile (a z13.05 camera renders the
 * z12-built cluster of a `maxzoom`-capped source). The near endpoint must
 * snap to that grid, not the camera's — else it recomputes a different
 * cell and lists the wrong members (owner report: "9 places" over 2
 * rows). Null when the feature carries no usable tile (fallback
 * renderer, geojson sources with fractional zooms are floored).
 */
export function builtTileZoom(feature: unknown): number | null {
  const tile = (feature as { tile?: { z?: unknown } } | null | undefined)?.tile;
  const z = tile && typeof tile === 'object' ? tile.z : undefined;
  return typeof z === 'number' && Number.isFinite(z) ? Math.max(0, Math.floor(z)) : null;
}

/** Cluster-shaping tile-URL params the near endpoint accepts in cluster
 *  mode (forwarded verbatim so the grid snap sees the SAME cluster
 *  configuration the tiles were built with). */
export const FORWARDABLE_CLUSTER_PARAMS = [
  'importance_threshold',
  'cluster_max_zoom',
  'cluster_radius_m',
  'cluster_ref_zoom',
] as const;

export type ForwardableClusterParam = (typeof FORWARDABLE_CLUSTER_PARAMS)[number];

/**
 * Parse the forwardable cluster params off an overlay's tile URL (the
 * style source `tiles` entry): `?…&cluster_max_zoom=7&…`. Returns the
 * subset present; absent params stay absent (the backend applies its
 * own defaults). Defensive — a missing/garbage URL yields `{}`.
 */
export function clusterParamsFromTilesUrl(
  tilesUrl: string | null | undefined
): Partial<Record<ForwardableClusterParam, string>> {
  if (!tilesUrl) return {};
  let params: URLSearchParams;
  try {
    params = new URL(tilesUrl).searchParams;
  } catch {
    return {};
  }
  const out: Partial<Record<ForwardableClusterParam, string>> = {};
  for (const key of FORWARDABLE_CLUSTER_PARAMS) {
    const value = params.get(key);
    if (value !== null && value !== '') out[key] = value;
  }
  return out;
}

/** Cluster count off a feature's property bag (0 when absent/garbage). */
export function clusterCountOf(
  props: PropsBag | Record<string, unknown> | null | undefined
): number {
  const raw = props?.count;
  const n = typeof raw === 'number' ? raw : Number(raw);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** A server-side cluster feature? (`count > 1` — count==1 features are
 *  individuals, possibly without identity at clustered zooms.) */
export function isClusterProps(
  props: PropsBag | Record<string, unknown> | null | undefined
): boolean {
  return clusterCountOf(props) > 1;
}

/** What a click on a cluster feature does. */
export type ClusterClickAction = 'members' | 'zoom';

/** Small clusters list their members; big ones zoom in to break apart. */
export function clusterClickAction(count: number): ClusterClickAction {
  return count > 0 && count < CLUSTER_LIST_MAX ? 'members' : 'zoom';
}

/**
 * Subtree slug of a cluster/symbol layer id (`wd-restaurant-clusters` →
 * `restaurant`, `wd-accommodations` → `accommodations`), null for other
 * layer ids.
 */
export function subtreeOfLayerId(layerId: string | null | undefined): string | null {
  if (!layerId || !layerId.startsWith('wd-')) return null;
  return layerId.slice('wd-'.length).replace(/-clusters$/, '') || null;
}

/**
 * Category-tree query value for the near endpoint: the overlay subtrees
 * ARE category trees (`category_tree=restaurant`), except the
 * accommodations overlay which serves the `accommodation` tree.
 */
export function categoryTreeOfSubtree(subtree: string): string {
  return subtree === 'accommodations' ? 'accommodation' : subtree;
}

/** Highest zoom a cluster-member reveal flies to (the map's practical
 *  detail ceiling — beyond it the street grid only blurs). */
export const MEMBER_REVEAL_MAX_ZOOM = 17;

/** Zoom steps above a raw layer's floor when its filter carries no
 *  importance gate (the owner-agreed fallback). */
export const MEMBER_REVEAL_FLOOR_STEPS = 3;

/**
 * The zoom at which an overlay's raw layer draws EVERY place — the zoom
 * of the LAST stop of the importance gate in the layer filter
 * (`["step", ["zoom"], 60, 14, 60, 15, 48, 16, 0]` → 16: the stop where
 * the threshold bottoms out). Searches the filter expression recursively
 * for a `step` on `["zoom"]`; null when the filter has no such gate
 * (ungated overlays — accommodations).
 */
export function importanceGateAllRawZoom(filter: unknown): number | null {
  if (!Array.isArray(filter)) return null;
  if (filter[0] === 'step' && Array.isArray(filter[1]) && filter[1][0] === 'zoom') {
    // ['step', input, base, z1, v1, z2, v2, …] → the last stop zoom
    const lastStop =
      filter.length >= 5 && filter.length % 2 === 1 ? filter[filter.length - 2] : null;
    return typeof lastStop === 'number' && Number.isFinite(lastStop) ? lastStop : null;
  }
  let found: number | null = null;
  for (const part of filter) {
    const z = importanceGateAllRawZoom(part);
    if (z !== null) found = found === null ? z : Math.max(found, z);
  }
  return found;
}

/**
 * Zoom a picked cluster member reveals at: the overlay's "all raw" zoom
 * (gate's last stop, else raw floor + 3 — and never below the first
 * zoom the server stops clustering, `cluster_max_zoom + 1`), kept when
 * the user is already closer, clamped to {@link MEMBER_REVEAL_MAX_ZOOM}.
 * Without any layer info the current zoom stands (no guess).
 */
export function memberRevealZoom(input: {
  current: number;
  /** `minzoom` of the overlay's raw layer (`wd-<subtree>`). */
  rawMinzoom?: number | null;
  /** The raw layer's filter expression. */
  rawFilter?: unknown;
  /** `cluster_max_zoom` of the overlay's tile URL, when known. */
  clusterMaxZoom?: number | null;
}): number {
  const { current } = input;
  const gate = importanceGateAllRawZoom(input.rawFilter);
  let allRaw: number | null = gate;
  if (
    allRaw === null &&
    typeof input.rawMinzoom === 'number' &&
    Number.isFinite(input.rawMinzoom)
  ) {
    allRaw = input.rawMinzoom + MEMBER_REVEAL_FLOOR_STEPS;
    if (typeof input.clusterMaxZoom === 'number' && Number.isFinite(input.clusterMaxZoom)) {
      allRaw = Math.max(allRaw, input.clusterMaxZoom + 1);
    }
  }
  if (allRaw === null) return Math.min(current, MEMBER_REVEAL_MAX_ZOOM);
  return Math.min(Math.max(current, allRaw), MEMBER_REVEAL_MAX_ZOOM);
}

/**
 * The count a cluster popup headline states: the members the endpoint
 * actually returned wins over the tile `count` (on mismatch trust the
 * endpoint — a "9" over a list of 2 was the owner's report); before the
 * list is known (loading / failed) the tile count stands.
 */
export function clusterHeaderCount(tileCount: number, members: number | null): number {
  return members === null ? tileCount : members;
}

/**
 * Rows the cluster popup RESERVES while its members load: the tile
 * `count` (a cluster of n members lists n rows), at least one, never
 * more than the longest list a popup opens (`CLUSTER_LIST_MAX - 1`). The
 * skeleton rows share the real rows' geometry, so the card is its final
 * height from the first frame and does not grow when the list lands —
 * a list of a different length settles to its own rows.
 */
export function clusterSkeletonRows(tileCount: number): number {
  if (!Number.isFinite(tileCount) || tileCount <= 0) return 1;
  return Math.min(Math.floor(tileCount), CLUSTER_LIST_MAX - 1);
}

/** Longest a member pick waits for the place-detail lookup that names its
 *  position (only on a backend whose near rows carry no coordinates). */
export const MEMBER_LOCATION_WAIT_MS = 400;

/** Where a picked member's ONE camera move goes. */
export interface MemberFlyTarget {
  location: { lat: number; lon: number };
  /** The place's own position (the near row's coordinates, or a resolved
   *  detail) — `false` for the cluster's anchor, which the member merely
   *  lies near: the popup opens there and re-anchors when the position
   *  is known. */
  exact: boolean;
}

/**
 * The fly target of a picked cluster member: its own position when the
 * near row carries one (backend #632 — the fly starts at once), else the
 * cluster's anchor (the member lies in the cluster's grid cell; inexact
 * by up to the cluster radius, so the caller may refine it).
 */
export function memberFlyTarget(
  member: { location?: { lat: number; lon: number } | null },
  anchor: { lat: number; lon: number }
): MemberFlyTarget {
  const loc = member.location;
  if (
    loc &&
    Number.isFinite(loc.lat) &&
    Number.isFinite(loc.lon) &&
    Math.abs(loc.lat) <= 90 &&
    Math.abs(loc.lon) <= 180
  ) {
    return { location: { lat: loc.lat, lon: loc.lon }, exact: true };
  }
  return { location: { lat: anchor.lat, lon: anchor.lon }, exact: false };
}

/** The cluster's PIN off a feature's property bag — what the member
 *  fetch needs besides the anchor (services/cluster-members.ts): the
 *  tile's `category_identifier` (clusters group by category AND cell —
 *  one cell holds several category clusters) and its emitted `cell_x` /
 *  `cell_y` (MVT quantization of the anchor can cross a cell boundary,
 *  so anchor snapping alone may miss singleton clusters). Only well-typed
 *  values travel, under the prop names WdClusterPopup reads. */
export function clusterPinOf(props: Record<string, unknown> | null | undefined): {
  category_identifier?: string;
  cell_x?: number;
  cell_y?: number;
} {
  const pin: { category_identifier?: string; cell_x?: number; cell_y?: number } = {};
  const category = props?.category_identifier;
  if (typeof category === 'string' && category !== '') pin.category_identifier = category;
  const cell = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value);
  const { cell_x, cell_y } = props ?? {};
  if (cell(cell_x) && cell(cell_y)) {
    pin.cell_x = cell_x;
    pin.cell_y = cell_y;
  }
  return pin;
}

/** Minimal rendered-feature shape the adapter intercepts (structural —
 *  satisfies MapLibre's MapGeoJSONFeature without importing GL here). */
export interface ClusterFeatureLike {
  layer?: { id: string } | null;
  source?: string | null;
  sourceLayer?: string | null;
  id?: number | string | null;
  properties?: Record<string, unknown> | null;
  geometry?: { type: string; coordinates: unknown } | null;
}

/** Adapter-resolved context for a cluster click: the served tile zoom
 *  and the overlay's forwardable cluster params (both read from the
 *  style source — see WdMapView). */
export interface ClusterClickContext {
  tileZoom: number;
  nearParams: Partial<Record<ForwardableClusterParam, string>>;
}

/**
 * Build the synthetic popup target for a small cluster: source
 * `cluster`, geometry-anchored, carrying the count/subtree/colors plus
 * the near-query context (served TILE zoom + forwarded cluster params —
 * members come from the endpoint, not the tiles). The id is
 * layer@lng,lat — stable per cluster feature within a tile set, so
 * re-clicking the same cluster toggles the popup closed.
 */
export function clusterTargetFromFeature(
  feature: ClusterFeatureLike,
  ctx: ClusterClickContext
): MapTarget | null {
  const layerId = feature.layer?.id;
  const subtree = subtreeOfLayerId(layerId);
  const count = clusterCountOf(feature.properties);
  if (!layerId || !subtree || !isClusterLayerId(layerId) || !isClusterProps(feature.properties))
    return null;
  let location: MapTarget['location'];
  if (feature.geometry?.type === 'Point' && Array.isArray(feature.geometry.coordinates)) {
    const [lon, lat] = feature.geometry.coordinates as number[];
    if (Number.isFinite(lon) && Number.isFinite(lat)) location = { lat, lon };
  }
  if (!location) return null;
  const id = `${layerId}@${location.lon.toFixed(5)},${location.lat.toFixed(5)}`;
  const props = feature.properties ?? {};
  // Highlight handle only when the feature has a USABLE id: cluster
  // features share the empty-slug placeholder under promoteId, and an
  // ''-id feature-state write would select every cluster in the source
  // at once (the map adapter guards this too — belt and braces).
  const featureId = feature.id;
  const usableFeatureId =
    typeof featureId === 'number' || (typeof featureId === 'string' && featureId !== '')
      ? featureId
      : undefined;
  return {
    key: targetKey({ source: 'cluster', id }),
    source: 'cluster',
    id,
    location,
    props: {
      count,
      subtree,
      tileZoom: ctx.tileZoom,
      nearParams: ctx.nearParams,
      // tile source handle: a picked member's ring/twin are feature-state
      // writes on THIS source (ids are the places' slugs — promoteId)
      tileSource: feature.source ?? undefined,
      tileSourceLayer: feature.sourceLayer ?? undefined,
      color: props.color,
      parent_color: props.parent_color,
      parent_slug: props.parent_slug,
      // the pin the member fetch needs, under the prop names WdClusterPopup
      // reads (not passed before 2026-12-25: the near request went out
      // without it and listed the wrong members)
      ...clusterPinOf(props),
    },
    featureRef: usableFeatureId
      ? {
          engine: 'maplibre',
          handle: {
            source: feature.source ?? undefined,
            sourceLayer: feature.sourceLayer ?? undefined,
            id: usableFeatureId,
          },
        }
      : undefined,
  };
}

/** Whether a layer id is an amenity-family cluster layer (suffix check —
 *  the `-cluster-count` badge layers do NOT match: text sits inside the
 *  circle, the circle's claim covers them). */
export function isClusterLayerId(layerId: string | null | undefined): boolean {
  return (
    typeof layerId === 'string' &&
    layerId.startsWith('wd-') &&
    layerId.endsWith(CLUSTER_LAYER_SUFFIX)
  );
}
