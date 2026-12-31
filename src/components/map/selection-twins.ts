/**
 * Selection twins — the frontend side of the backend's "selected icon
 * on top" contract (wodore-backend seed_lib `selected_twins_manifest`).
 *
 * MapLibre draws layers in style order with no z-index, so a SELECTED
 * place is drawn above everything by moving its selection PLATE (the
 * white disc + ring, opacity-gated on feature-state) and its ICON TWIN
 * (a copy of the icon layer with allow-overlap/ignore-placement) to the
 * top of the style.
 *
 * Every style that carries twins declares them in
 * `metadata["wd:selected_twins"]` — `{ plate, twin, icons, id, filter }`
 * per twin, where `icons` is the icon layer the twin mirrors, `id` the
 * tile property that names a place there (`slug`; `onestop_id` for
 * Transitland) and — since backend #632 `41346b6e34` — `filter` the
 * twin's UNGATED filter: the icon layer's with every zoom-dependent
 * clause removed (the count/kind/mode clauses kept). The manifest is THE
 * contract: which layers to raise, which property names a place, and —
 * backend-owned — what a prepared twin draws. Styles served before
 * `filter` existed fall back to `twinMirrorFilter` computing the same
 * form from the icon layer; styles served before the manifest existed
 * fall back to the suffix convention on `slug` (`<source>-selected-icon`).
 *
 * As served, a twin matches nothing until the frontend names the place
 * with a filter — and a filter change makes MapLibre re-parse every tile
 * of the layer's source: the selected icon popped in seconds late (owner
 * 2026-12-20: "this public transport does not show an icon" — Bern's
 * dense stop tiles), after the ring. So the raise PREPARES each twin
 * once instead: its filter becomes the ungated form, and its opacity is
 * gated on feature-state `selected` — the ring's mechanism. A selection
 * then is one feature-state write, no re-parse; the twin appears with
 * the ring. The at-rest price is one icon-only symbol bucket per tile
 * per twin family (measured at Bern z15: 675 instances, ~100 KB in view)
 * whose quads draw transparent — and a prepared twin must follow a UI
 * filter on its icon layer (`mirrorTwinFilter`: the overlay type filter
 * narrows the plates directly, the twin through the icon layer), or the
 * ring and the icon disagree.
 */
import type { StyleLayerRef } from './poi-selection-plate';

import { twinIsGated } from './poi-selection-plate';

export { twinIsGated };

export const SELECTED_TWINS_METADATA_KEY = 'wd:selected_twins';

/** One manifest entry: a plate, its icon twin, the icon layer it mirrors, the id property. */
export interface SelectedTwin {
  plate: string;
  twin: string;
  icons: string;
  id: string;
  /** The twin's UNGATED filter, backend-owned (manifests since #632
   *  `41346b6e34`): the icon layer's without every zoom-dependent clause.
   *  `undefined` on older manifests — `twinMirrorFilter` computes the form
   *  from the icon layer then. A boolean is a whole filter too (`true`). */
  filter?: unknown;
}

/** A manifest `filter` value: an expression array or a boolean literal. */
function isFilterSpec(value: unknown): boolean {
  return Array.isArray(value) || typeof value === 'boolean';
}

/** The fallback id property of the suffix convention (styles without a manifest). */
export const LEGACY_ID_PROP = 'slug';

/** The twin a source had before the manifest: `<source>-selected-icon` beside `<source>-selected`. */
export function legacyTwin(source: string): SelectedTwin {
  return {
    plate: `${source}-selected`,
    twin: `${source}-selected-icon`,
    icons: source,
    id: LEGACY_ID_PROP,
  };
}

function isEntry(value: unknown): SelectedTwin | null {
  if (typeof value !== 'object' || value === null) return null;
  const { plate, twin, icons, id, filter } = value as Record<string, unknown>;
  if (
    typeof plate === 'string' &&
    typeof twin === 'string' &&
    typeof icons === 'string' &&
    typeof id === 'string' &&
    plate.length > 0 &&
    twin.length > 0 &&
    icons.length > 0 &&
    id.length > 0
  ) {
    // a malformed `filter` (string, number, object) is dropped, not fatal:
    // the entry stays, the icon layer's filter is the fallback
    return { plate, twin, icons, id, ...(isFilterSpec(filter) ? { filter } : {}) };
  }
  return null;
}

/** The style's manifest entries, in document order; malformed entries are dropped, a missing manifest is `[]`. */
export function selectedTwins(style: { metadata?: unknown } | null | undefined): SelectedTwin[] {
  const raw = style?.metadata;
  if (typeof raw !== 'object' || raw === null) return [];
  const entries = (raw as Record<string, unknown>)[SELECTED_TWINS_METADATA_KEY];
  if (!Array.isArray(entries)) return [];
  return entries.map(isEntry).filter((entry): entry is SelectedTwin => entry !== null);
}

/**
 * Merge the manifest entries of further style documents into `twins` —
 * by twin layer id, an entry already known stays. A map's `getStyle()`
 * carries the BASE document's metadata only: every overlay the control
 * adds brings its own `wd:selected_twins` in its own document (the
 * transport overlay's two twins, the amenity overlays' one each), and
 * those were invisible to a manifest read off the map — the suffix rule
 * then guessed layers that do not exist (`transport-stops` on `slug`).
 */
export function mergeSelectedTwins(
  twins: SelectedTwin[],
  incoming: readonly SelectedTwin[]
): SelectedTwin[] {
  const known = new Set(twins.map(twin => twin.twin));
  for (const twin of incoming) {
    if (known.has(twin.twin)) continue;
    known.add(twin.twin);
    twins.push(twin);
  }
  return twins;
}

/** A map that can read its style document (MapLibre's `Map`). */
export interface StyleReader {
  getStyle?(): { metadata?: unknown } | null | undefined;
}

/**
 * The twins per map — remembered on every style load
 * (`rememberSelectedTwins`), the style's manifest PLUS the overlay-owned
 * twins the overlay control adds by the suffix convention. Reading the
 * manifest off the style means a full `getStyle()` serialize, and the
 * raise runs per overlay added, per group switch and per style load
 * while the plate resolves on every highlight change: those read the
 * remembered copy instead. The first reader that has seen no style load
 * yet (a control mounted after the style) reads the style's manifest
 * once.
 */
const twinsByMap = new WeakMap<StyleReader, readonly SelectedTwin[]>();

/** Remember `twins` as the twins on `map` — the overlay control does this on every style load with the manifest plus its suffix-convention twins. */
export function rememberSelectedTwins(
  map: StyleReader,
  twins: readonly SelectedTwin[]
): readonly SelectedTwin[] {
  twinsByMap.set(map, twins);
  return twins;
}

/** The remembered twins of `map` — the style's manifest, read once, when nothing was remembered yet. */
export function selectedTwinsFor(map: StyleReader): readonly SelectedTwin[] {
  const remembered = twinsByMap.get(map);
  if (remembered) return remembered;
  return map.getStyle ? rememberSelectedTwins(map, selectedTwins(map.getStyle())) : [];
}

/** The twin mirroring `layerId` in `map`'s remembered manifest (styles without one: `null`). */
export function twinForMapLayer(
  map: StyleReader,
  layerId: string | null | undefined
): SelectedTwin | null {
  if (!layerId) return null;
  return selectedTwinsFor(map).find(twin => twin.icons === layerId) ?? null;
}

/** The twin mirroring `layerId`, if the style declares one. */
export function twinForLayer(
  style: { metadata?: unknown } | null | undefined,
  layerId: string | null | undefined
): SelectedTwin | null {
  if (!layerId) return null;
  return selectedTwins(style).find(twin => twin.icons === layerId) ?? null;
}

/** The map surface the raise needs — a structural pick of MapLibre's Map. */
export interface TwinMap {
  getLayer(id: string): StyleLayerRef | undefined;
  moveLayer(id: string): void;
  getFilter(id: string): unknown;
  setFilter(id: string, filter: unknown): void;
  getPaintProperty(id: string, name: string): unknown;
  setPaintProperty(id: string, name: string, value: unknown): void;
}

/** `icon-opacity` of a prepared twin: 1 for the selected feature, 0 for every other. */
export const TWIN_SELECTED_GATE: unknown = [
  'case',
  ['boolean', ['feature-state', 'selected'], false],
  1,
  0,
];

/**
 * A twin's opacity with the selected gate folded in. A zoom ladder keeps
 * its shape with every stop multiplied by the gate — MapLibre allows
 * `zoom` only at the TOP of an interpolate/step, so `['*', ladder, gate]`
 * is rejected (the overlay twins' fade); anything else multiplies.
 */
export function gatedOpacity(own: unknown): unknown {
  if (own === undefined || own === null) return TWIN_SELECTED_GATE;
  if (!Array.isArray(own)) return ['*', own, TWIN_SELECTED_GATE];
  const expr = own as unknown[];
  const isZoom = (value: unknown) => JSON.stringify(value) === '["zoom"]';
  const gated = (value: unknown) => ['*', value, TWIN_SELECTED_GATE];
  if (expr[0] === 'interpolate' && isZoom(expr[2])) {
    // [interpolate, <curve>, [zoom], z0, v0, z1, v1 …]
    const out: unknown[] = [expr[0], expr[1], expr[2]];
    for (let i = 3; i + 1 < expr.length; i += 2) out.push(expr[i], gated(expr[i + 1]));
    return out;
  }
  if (expr[0] === 'step' && isZoom(expr[1])) {
    // [step, [zoom], base, z1, v1 …]
    const out: unknown[] = [expr[0], expr[1], gated(expr[2])];
    for (let i = 3; i + 1 < expr.length; i += 2) out.push(expr[i], gated(expr[i + 1]));
    return out;
  }
  return gated(own);
}

/** Whether an expression reads `zoom` — at its top or anywhere below. */
function usesZoom(expr: unknown): boolean {
  if (!Array.isArray(expr)) return false;
  if (expr.length === 1 && expr[0] === 'zoom') return true;
  return expr.some(usesZoom);
}

/**
 * The filter a prepared twin draws with: the manifest's own ungated
 * `filter` when it carries one (the backend owns that form — it also
 * handles shapes this module's heuristic cannot see), else the icon
 * layer's filter with its zoom gates dropped (`twinMirrorFilter`).
 */
export function twinFilterFor(twin: SelectedTwin, iconFilter: unknown): unknown {
  return twin.filter !== undefined ? twin.filter : twinMirrorFilter(iconFilter);
}

/**
 * The filter a prepared twin mirrors: the icon layer's, WITHOUT its zoom
 * importance gate. The gate decides which places the map DRAWS at a zoom
 * (declutter) — a SELECTED place must show its icon whatever its
 * importance (a chooser pick or a cluster member below the family's
 * gate), and the twin only ever draws the feature-state-selected one,
 * so relaxing it adds quads, never visible icons. Every top-level clause
 * that reads `zoom` is dropped whole: the POI families' `step` ladder on
 * `importance`, and the transit stations' `[">=", ["zoom"], n]` arms (the
 * backend's transit twins still carry them below z15). Other clauses
 * (the raw-place `count == 1`, UI filters) are kept. The FALLBACK for
 * manifests without a `filter` (older backends) — and the path a UI
 * filter on the icon layer takes onto a prepared twin, whatever its
 * manifest (`mirrorTwinFilter`).
 */
export function twinMirrorFilter(filter: unknown): unknown {
  if (!Array.isArray(filter) || filter[0] !== 'all') return filter;
  const kept = filter.slice(1).filter(clause => !usesZoom(clause));
  if (kept.length === filter.length - 1) return filter;
  if (kept.length === 0) return true; // a bare gate: the twin shows every place
  return kept.length === 1 ? kept[0] : ['all', ...kept];
}

/**
 * Prepare a twin for instant selection (once per style load; idempotent):
 * its filter becomes the ungated form (`twinFilterFor`), its opacity the
 * selected gate times whatever opacity the twin carried (a zoom fade,
 * say). An identical filter is a no-op in MapLibre — a real change
 * re-parses the source. A twin already prepared is left on its filter
 * when its manifest names one (the backend's form stands; a UI filter
 * reaches it through `mirrorTwinFilter`); a twin without a manifest
 * filter keeps re-mirroring its icon layer on every raise, as before.
 */
export function prepareSelectedTwin(map: TwinMap, twin: SelectedTwin): void {
  if (!map.getLayer(twin.twin) || !map.getLayer(twin.icons)) return;
  const prepared = twinIsGated(map, twin.twin);
  if (!prepared || twin.filter === undefined) {
    map.setFilter(twin.twin, twinFilterFor(twin, map.getFilter(twin.icons)));
  }
  if (prepared) return;
  map.setPaintProperty(
    twin.twin,
    'icon-opacity',
    gatedOpacity(map.getPaintProperty(twin.twin, 'icon-opacity'))
  );
}

/**
 * A prepared twin's filter is its icon layer's — FOREVER, not a snapshot
 * of the last raise: a UI filter (`applyFilter`) narrows or relaxes the
 * icon layer at any time, and a twin left on the old filter shows the
 * ring but not the icon of a newly allowed place. Called after every
 * `setFilter` on a mirrored icon layer; no-op without a prepared twin
 * (an unprepared twin names the place itself).
 */
export function mirrorTwinFilter(map: TwinMap & StyleReader, iconsLayerId: string): void {
  const twin = twinForMapLayer(map, iconsLayerId);
  if (!twin || !map.getLayer(twin.twin) || !map.getLayer(twin.icons)) return;
  if (!twinIsGated(map, twin.twin)) return;
  map.setFilter(twin.twin, twinMirrorFilter(map.getFilter(twin.icons)));
}

/** What the raise leaves at the very top of the style, bottom first:
 *  every present twin's plate (when it has one), THEN every present twin.
 *  Plates are opaque discs — one drawn ABOVE another family's twin would
 *  cover that twin's selected icon (the `-minor-selected` plate, which
 *  matches main-band places too, blanked the selected main-band icon:
 *  advisor measurement 2026-12-25, dark pixels 100 % → 0 % → 60 %). */
function targetTail(map: Pick<TwinMap, 'getLayer'>, twins: readonly SelectedTwin[]): string[] {
  const present = twins.filter(twin => map.getLayer(twin.twin));
  return [
    ...present.filter(twin => map.getLayer(twin.plate)).map(twin => twin.plate),
    ...present.map(twin => twin.twin),
  ];
}

/** The map surface the raise needs — plus the layer order, to skip moves that change nothing. */
export interface RaiseMap extends TwinMap {
  getLayersOrder(): string[];
}

/**
 * Raise every twin that is on the map — prepared for instant selection:
 *  the plates first, the twins above them all, to the very top of the
 *  style (see targetTail).
 * Idempotent; layers a style lacks (another family, another basemap)
 * are skipped. Nothing moves when the twins already form the top of
 * the style: `moveLayer` marks the style changed even for a no-op move,
 * and the raise runs per overlay added and per group switch.
 */
export function raiseSelectedTwins(map: RaiseMap, twins: readonly SelectedTwin[]): void {
  const tail = targetTail(map, twins);
  if (tail.length === 0) return;
  const order = map.getLayersOrder();
  const atTop = tail.every((id, i) => order[order.length - tail.length + i] === id);
  if (!atTop) {
    for (const id of tail) map.moveLayer(id);
  }
  for (const twin of twins) {
    if (map.getLayer(twin.twin)) prepareSelectedTwin(map, twin);
  }
}
