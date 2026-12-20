/**
 * Selection twins — the frontend side of the backend's "selected icon
 * on top" contract (wodore-backend seed_lib `selected_twins_manifest`).
 *
 * MapLibre draws layers in style order with no z-index, so a SELECTED
 * place is drawn above everything by moving its selection PLATE (the
 * white disc + ring, opacity-gated on feature-state) and its ICON TWIN
 * (a copy of the icon layer with allow-overlap/ignore-placement whose
 * filter matches nothing until the frontend names the selected place)
 * to the top of the style. Invisible at rest: the plate is transparent
 * until selected, the twin lays out zero symbols (measured).
 *
 * Every style that carries twins declares them in
 * `metadata["wd:selected_twins"]` — `{ plate, twin, icons, id }` per
 * twin, where `icons` is the icon layer the twin mirrors and `id` the
 * tile property that names a place there (`slug`; `onestop_id` for
 * Transitland). The manifest is THE contract: which layers to raise,
 * and which property names a place. Styles served before the manifest
 * existed fall back to the suffix convention on `slug`
 * (`<source>-selected-icon`) — accommodations and the amenity overlays.
 *
 * As served, a twin matches nothing until the frontend names the place
 * with a filter — and a filter change makes MapLibre re-parse and
 * re-lay out every tile of the layer: the selected icon popped in
 * seconds late (owner 2026-12-20: "this public transport does not show
 * an icon" — Bern's dense stop tiles), after the ring. So the raise
 * PREPARES each twin once instead: its filter becomes the icon layer's
 * own (the raw places), and its opacity is gated on feature-state
 * `selected` — the ring's mechanism. A selection then is one
 * feature-state write, no re-parse; the twin appears with the ring.
 */
import type { StyleLayerRef } from './poi-selection-plate';

export const SELECTED_TWINS_METADATA_KEY = 'wd:selected_twins';

/** One manifest entry: a plate, its icon twin, the icon layer it mirrors, the id property. */
export interface SelectedTwin {
  plate: string;
  twin: string;
  icons: string;
  id: string;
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

function isEntry(value: unknown): value is SelectedTwin {
  if (typeof value !== 'object' || value === null) return false;
  const v = value as Record<string, unknown>;
  return [v.plate, v.twin, v.icons, v.id].every(
    part => typeof part === 'string' && part.length > 0
  );
}

/** The style's manifest entries, in document order; malformed entries are dropped, a missing manifest is `[]`. */
export function selectedTwins(style: { metadata?: unknown } | null | undefined): SelectedTwin[] {
  const raw = style?.metadata;
  if (typeof raw !== 'object' || raw === null) return [];
  const entries = (raw as Record<string, unknown>)[SELECTED_TWINS_METADATA_KEY];
  return Array.isArray(entries) ? entries.filter(isEntry) : [];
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

/** Whether a twin layer's opacity already follows `feature-state selected`. */
export function twinIsGated(map: Pick<TwinMap, 'getPaintProperty'>, twin: string): boolean {
  return JSON.stringify(map.getPaintProperty(twin, 'icon-opacity') ?? null).includes('selected');
}

/**
 * Prepare a twin for instant selection (once per style load; idempotent):
 * its filter becomes the mirrored icon layer's (the raw places — and no
 * anonymous clusters), its opacity the selected gate times whatever
 * opacity the twin carried (a zoom fade, say).
 */
export function prepareSelectedTwin(map: TwinMap, twin: SelectedTwin): void {
  if (!map.getLayer(twin.twin) || !map.getLayer(twin.icons)) return;
  map.setFilter(twin.twin, map.getFilter(twin.icons));
  if (twinIsGated(map, twin.twin)) return;
  map.setPaintProperty(
    twin.twin,
    'icon-opacity',
    gatedOpacity(map.getPaintProperty(twin.twin, 'icon-opacity'))
  );
}

/**
 * Raise every twin that is on the map — prepared for instant selection:
 * its plate first, the twin above it, to the very top of the style.
 * Idempotent; layers a style lacks (another family, another basemap)
 * are skipped.
 */
export function raiseSelectedTwins(map: TwinMap, twins: readonly SelectedTwin[]): void {
  for (const twin of twins) {
    if (!map.getLayer(twin.twin)) continue;
    prepareSelectedTwin(map, twin);
    if (map.getLayer(twin.plate)) map.moveLayer(twin.plate);
    map.moveLayer(twin.twin);
  }
}
