/**
 * Transport modes of a stop — from the tile's `route_types_basic` codes
 * to the `transport.<slug>` categories its icons live under. Store-free:
 * shared by the transport popup (icon + overline) and the stacked-places
 * chooser in the map popup shell (owner 2026-12-19: "transport does not
 * show an icon in the overview, but when I select it I see the icon").
 */

/** Transitland basic route type → the transport category slug. */
const BASIC_TYPE_TO_CATEGORY: Record<number, string> = {
  0: 'tram',
  1: 'metro',
  2: 'rail',
  3: 'bus',
  4: 'ferry',
  5: 'cablecar',
  6: 'gondola',
  7: 'funicular',
  11: 'trolleybus',
  12: 'monorail',
};

/** The modes shown at most (the popup's overline caps here too). */
export const TRANSPORT_MODE_CAP = 3;

function parseJsonArray(raw: unknown): unknown[] {
  if (typeof raw === 'string') {
    try {
      const parsed: unknown = JSON.parse(raw);
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }
  return Array.isArray(raw) ? raw : [];
}

/** The stop's distinct modes as transport category slugs, in tile order, capped. */
export function transportModes(props: Record<string, unknown>): string[] {
  const codes = parseJsonArray(props.route_types_basic).filter(
    (c): c is number => typeof c === 'number'
  );
  const seen = new Set<string>();
  const found: string[] = [];
  for (const code of codes) {
    const slug = BASIC_TYPE_TO_CATEGORY[code];
    if (!slug || seen.has(slug)) continue;
    seen.add(slug);
    found.push(slug);
  }
  return found.slice(0, TRANSPORT_MODE_CAP);
}

/** The category identifier of the stop's lead mode (`transport.bus`), or null. */
export function leadTransportCategory(props: Record<string, unknown>): string | null {
  const mode = transportModes(props)[0];
  return mode ? `transport.${mode}` : null;
}
