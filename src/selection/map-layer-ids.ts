import { presenceLayerPrefix } from '@stores/map/utils/basemap-presence';

/**
 * Style-layer id constants — the single home of the map-catalog naming
 * contract the selection framework depends on (work doc §2.6, D5).
 *
 * The catalog is backend-driven, so a backend rename cannot be caught at
 * compile time — the dev-only drift guard in the click pipeline warns
 * when a claimed id matches no layer of the applied style. If that
 * warning fires: the backend renamed a layer, update it HERE (one place).
 */

/** Hut symbol layer (MVT source `wd-huts`). */
export const WD_HUTS_LAYER = 'wd-huts';
/** Hut vector-tile source id. */
export const WD_HUTS_SOURCE = 'wd-huts';

/** Date-gated hut occupation/availability circle layers (composed into
 *  the huts overlay, visibility owned by the picked date — see
 *  `overlay-huts.ts` OCCUPATION_LAYER_IDS; clicking one IS clicking the
 *  hut, so they carry the same claim as the symbol layer). */
export const WD_HUTS_OCCUPATION_LAYERS = [
  'wd-huts-occupation',
  'wd-huts-occupation-day0',
  'wd-huts-occupation-day1',
  'wd-huts-occupation-day2',
  'wd-huts-occupation-day3',
] as const;

/** All wd-huts-family layer ids that produce accommodation targets. */
export const WD_HUTS_CLICK_LAYERS: readonly string[] = [
  WD_HUTS_LAYER,
  ...WD_HUTS_OCCUPATION_LAYERS,
];

/** Transport stop layers (probed from the staging catalog style: circle
 *  + two symbol layers, source `transitland_stops`). */
export const TRANSPORT_STOP_LAYERS = [
  'transport-stops',
  'transport-stops-icons',
  'transport-stops-icons-detail',
] as const;

// ── Basemap PRESENCE layers (backend #506) ──────────────────────────────
// Each POI family's PASSIVE presence is composed into the basemap
// (`wd-basemap-<family>-*`, see basemap-presence.ts). With the family's
// overlay OFF the presence IS its POI layer — so a click on a passive
// icon must open the same place the overlay's popup opens (owner
// 2026-11-26). The ids are derived from the ONE naming source
// (presenceLayerPrefix — it carries the legacy `transit-` alias), so a
// rename there follows here. Zoom floors: the LOWEST icon floor the
// backend has served for these layers — transport z13 (before backend
// #506 raised it to z14), accommodations z10. The click gate only has
// to be at or below the RENDERED floor: a tap where nothing renders
// hits nothing, while a gate above the rendered floor leaves dead
// icons — so transport keeps 13 until the raised floor is deployed
// everywhere (and it costs nothing after that).
const PRESENCE_TRANSPORT = presenceLayerPrefix({ name: 'transport-stops' });
/** Transport presence: station icons (+ their names, which live in the
 *  icon layer since backend #632), the other station modes (`-other`:
 *  tram/ferry/lifts/bus stations — rail/metro always draw in their own
 *  layer), the plain rail halts (`-halts`, backend #632 `26dfc51740`: a
 *  third band placed just below the overlay slot, route-rich stations
 *  stay topmost) and the bus stops (z16+). `stations-label` is the
 *  pre-#632 name layer — still claimed so a tap on a station name opens
 *  the place whichever backend is deployed. The `*-hover` plates are NOT
 *  claimed (see presenceBlock). */
export const TRANSPORT_PRESENCE_LAYERS = [
  `${PRESENCE_TRANSPORT}stations`,
  `${PRESENCE_TRANSPORT}stations-other`,
  `${PRESENCE_TRANSPORT}stations-halts`,
  `${PRESENCE_TRANSPORT}stops`,
  `${PRESENCE_TRANSPORT}stations-label`,
] as const;
/** Transport presence icon floor the click gate trusts (the gate is
 *  strict `zoom > minZoom`, so a claim passes floor − 1 to open from
 *  the floor). */
export const TRANSPORT_PRESENCE_MIN_ZOOM = 13;

/** One family's passive presence in the shared `accommodations-presence`
 *  / `poi-presence` grammar: the clickable layers and the icon floor the
 *  click gate trusts. */
export interface PresenceBlock {
  /** The layers a click opens the place from — the icon layers (names
   *  render inside them since backend #632) and the pre-#632 name layer. */
  readonly layers: readonly string[];
  /** The LOWEST icon floor the backend has served for the family. */
  readonly iconFloor: number;
}

/** `<prefix>icons` + `<prefix>minor-icons` (the low band under the
 *  street labels) + `<prefix>labels` (pre-#632 names) of one family — ids
 *  derived from the ONE naming source (presenceLayerPrefix), so a
 *  rename there follows here. The `-hover` plates (backend #632) are NOT
 *  part of a block: a circle answers `queryRenderedFeatures` with its
 *  geometry for EVERY feature while a symbol layer answers only for the
 *  symbols it PLACED — claiming the plate made collision-culled places
 *  hoverable (the plate lit up) and clickable out of nothing (advisor
 *  measurement 2026-12-25: 125 restaurant plates vs 50 placed icons at
 *  Bern z15). Hover, cursor, tap guard and click read PLACED symbols
 *  only; the click's ±10 px box covers the plate's margin. The
 *  `-selected` plates and their icon twins are nothing to click either:
 *  their opacity is gated on feature-state `selected`/the twin raise.
 *  A claim for a layer the applied style lacks is inert (the
 *  interactive-layer filter drops ids that do not exist; the dev drift
 *  guard notes them). */
function presenceBlock(family: string, iconFloor: number): PresenceBlock {
  const prefix = presenceLayerPrefix({ name: family });
  return {
    layers: [`${prefix}icons`, `${prefix}minor-icons`, `${prefix}labels`],
    iconFloor,
  };
}

/** Click claims of a presence block: every layer gated at floor − 1 (the
 *  click gate is strict `zoom > minZoom`: a claim passes floor − 1 to
 *  open from the floor). */
function presenceClaims({
  layers,
  iconFloor,
}: PresenceBlock): Array<{ layer: string; minZoom: number }> {
  return layers.map(layer => ({ layer, minZoom: iconFloor - 1 }));
}

const ACCOMMODATIONS_PRESENCE = presenceBlock('accommodations', 10);
/** Accommodations presence: icons + their names. */
export const ACCOMMODATIONS_PRESENCE_LAYERS: readonly string[] = ACCOMMODATIONS_PRESENCE.layers;
export const ACCOMMODATIONS_PRESENCE_MIN_ZOOM = ACCOMMODATIONS_PRESENCE.iconFloor;

// ── Amenity overlay family (backend amenity-overlays, 2026-11) ──────────
// Catalog-driven geoplace overlays: one subtree per overlay, each style
// ships four layers — `wd-<subtree>` symbols (count==1),
// `wd-<subtree>-clusters` circles (count>1), a `-cluster-count` badge
// and a feature-state `-selected` halo. The symbol layer's style
// `minzoom` is the subtree's importance tier floor; claims mirror it so
// the zoom gate never hides a rendered symbol (dead-tap guard).

/** Accommodation geoplaces overlay (hotels, bhotel, bivouac amenities —
 *  NOT huts; their slugs resolve via /v1/geo/places, not /v1/huts). */
export const WD_ACCOMMODATIONS_LAYER = 'wd-accommodations';
export const WD_ACCOMMODATIONS_CLUSTER_LAYER = 'wd-accommodations-clusters';

/** Cluster render-layer id suffix (backend naming convention — the
 *  cluster COUNT badge uses `-cluster-count`, see overlay-clusters.ts). */
export const CLUSTER_LAYER_SUFFIX = '-clusters';

/** The ten amenity subtrees with their interaction zoom floors (= the
 *  style symbol-layer minzooms, importance-tiered by the backend):
 *  high-importance subtrees from z5, mid from z9, low from z13. */
export const AMENITY_SUBTREES: ReadonlyArray<{ subtree: string; minZoom: number }> = [
  { subtree: 'restaurant', minZoom: 5 },
  { subtree: 'health_and_emergency', minZoom: 5 },
  { subtree: 'outdoor_services', minZoom: 5 },
  { subtree: 'groceries', minZoom: 9 },
  { subtree: 'shopping', minZoom: 9 },
  { subtree: 'tourism', minZoom: 9 },
  { subtree: 'services', minZoom: 9 },
  { subtree: 'finance', minZoom: 9 },
  { subtree: 'utilities', minZoom: 13 },
  { subtree: 'automotive', minZoom: 13 },
];

/** Amenity symbol layer claims (`wd-<subtree>`, count==1 features).
 *  The `wd-<subtree>-hover` plates (backend #632) are NOT claimed — the
 *  same reason as the presence blocks (see presenceBlock): a plate answers
 *  a query for every feature, placed or culled. */
export const AMENITY_LAYERS: ReadonlyArray<{ layer: string; minZoom: number }> =
  AMENITY_SUBTREES.map(({ subtree, minZoom }) => ({ layer: `wd-${subtree}`, minZoom }));

/** Amenity cluster layer claims (`wd-<subtree>-clusters`, count>1
 *  features — cluster clicks, not individual targets). */
export const AMENITY_CLUSTER_LAYERS: ReadonlyArray<{ layer: string; minZoom: number }> =
  AMENITY_SUBTREES.map(({ subtree, minZoom }) => ({
    layer: `wd-${subtree}${CLUSTER_LAYER_SUFFIX}`,
    minZoom,
  }));

// ── Amenity POI presence (backend map-style-templates D5) ───────────────
// EVERY amenity overlay ships a passive basemap presence (the shared
// `poi-presence` template, one `<family>-presence` row each — the
// accommodations grammar, same `slug` identity as the overlay; the
// tier-A three since owner decision 2026-12-08, the other seven since
// 2026-12-27, coordinated with backend #632): with the overlay OFF the
// presence IS the family's POI layer, so a click on a passive icon opens
// the same place the overlay's popup opens (owner 2026-11-26). The
// families are the overlay subtrees themselves — ONE table drives the
// claims — and each must also be in basemap-presence.ts
// PRESENCE_FAMILIES (the unit suite checks the two lists agree).

/** The amenity overlays whose passive basemap presence the backend
 *  composes into the wodore vector basemaps: every subtree, in
 *  AMENITY_SUBTREES order (tier A first). */
export const AMENITY_PRESENCE_FAMILIES: readonly string[] = AMENITY_SUBTREES.map(
  ({ subtree }) => subtree
);

/** The icon floor of every amenity presence row — the LOWEST floor the
 *  backend has served (z12 before #632; #632 raised the families to
 *  13/14/15 — the click gate only has to be at or below the rendered
 *  floor, so it keeps the lowest; the seven newer families's floors
 *  13/14 lie above it too). */
export const AMENITY_PRESENCE_MIN_ZOOM = 12;

/** family (overlay slug) → its passive presence block. */
export const AMENITY_PRESENCE: ReadonlyMap<string, PresenceBlock> = new Map(
  AMENITY_PRESENCE_FAMILIES.map(
    family => [family, presenceBlock(family, AMENITY_PRESENCE_MIN_ZOOM)] as const
  )
);

/** Amenity presence layer claims — every family's icon layers (+ the
 *  pre-#632 names), each gated at the floor − 1. */
export const AMENITY_PRESENCE_LAYERS: ReadonlyArray<{ layer: string; minZoom: number }> = [
  ...AMENITY_PRESENCE.values(),
].flatMap(presenceClaims);

// Re-exported for entry claims: entries are store-free (eslint boundary
// on **/stores/*), so the zoom gate travels through this module — the
// single definition lives in map-constants.ts.
export { MIN_HUT_CLICK_ZOOM } from '@stores/map/utils/map-constants';
