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
 * and which property the click-time filter uses. Styles served before
 * the manifest existed fall back to the suffix convention on `slug`
 * (`<source>-selected-icon`) — accommodations and the amenity overlays.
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
}

/**
 * Raise every twin that is on the map: its plate first, the twin above
 * it, to the very top of the style. Idempotent; layers a style lacks
 * (another family, another basemap) are skipped.
 */
export function raiseSelectedTwins(map: TwinMap, twins: readonly SelectedTwin[]): void {
  for (const { plate, twin } of twins) {
    if (!map.getLayer(twin)) continue;
    if (map.getLayer(plate)) map.moveLayer(plate);
    map.moveLayer(twin);
  }
}
