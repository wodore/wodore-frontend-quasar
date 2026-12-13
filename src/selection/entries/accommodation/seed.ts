/**
 * Accommodation identity seed — the MVT/tile property mapping (moved
 * verbatim from the legacy usePlace.seedPlaceFromMap; owner 2026-10:
 * "we have this info from the mvt properties"). Enough for the panel
 * header to paint before the details request resolves.
 */
import { currentLocale } from '@services/locale';
import type { schemasWodore } from '@clients/index';

/**
 * Which API feeds the sheet. The accommodation entry reads the unified
 * geoplace detail first (`/v1/geo/places/{slug}`) and falls back to the
 * huts model (`/v1/huts/{slug}`) while it still exists — the payload
 * carries the outcome so hut-only affordances can pick their endpoint
 * (gallery: place vs hut images) and stay hidden where the geoplace
 * contract has no counterpart (availability, attribution lines).
 */
export type AccommodationSource = 'geoplace' | 'huts';

/** The sheet's payload: the hut details shape (what the WdPlace*
 *  surfaces consume) plus the entry-owned source discriminator.
 *  Geoplace-backed places map ONLY what the unified contract carries —
 *  attribution/copyright members (`photos`, `photos_attribution`,
 *  `description_attribution`) stay absent (owner decision 2026-12). */
export type HutDetails = schemasWodore['HutSchemaDetails'] & {
  /** Set by the entry (seed + fetch). Absent only on hand-built
   *  payloads; consumers treat "absent" like 'huts'. */
  source?: AccommodationSource;
};

/** Build the identity partial from tile properties (+ optional
 *  geometry-derived location — present on the explicit
 *  seedPlaceFromMap path, absent when seeding from a search row).
 *  Returns null when NOTHING maps (empty props) — a truthy empty
 *  object would be cached and painted as a phantom seed. */
export function hutSeedPartial(
  properties: Record<string, unknown>,
  location?: { lat: number; lon: number }
): Partial<HutDetails> | null {
  const localeName = String(properties[`name_${currentLocale()}`] ?? properties.name ?? '');
  const elevationRaw = properties.elevation;
  const ownerName = properties.owner_name;

  const seed: Partial<HutDetails> = {};
  if (localeName) seed.name = localeName;
  if (typeof properties.has_availability === 'boolean') {
    seed.has_availability = properties.has_availability;
  }
  if (elevationRaw !== undefined && elevationRaw !== null) {
    const elevation = Number(elevationRaw);
    if (!Number.isNaN(elevation)) seed.elevation = elevation;
  }
  if (typeof ownerName === 'string' && ownerName) {
    seed.owner = { name: ownerName } as HutDetails['owner'];
  }
  // Geometry-derived location: enables the weather read + forecast while
  // details load.
  if (location && Number.isFinite(location.lat) && Number.isFinite(location.lon)) {
    seed.location = location as HutDetails['location'];
  }
  if (typeof properties.type_standard_slug === 'string') {
    // Partial type: consumers guard on `.name`/`.symbol`, so badges still
    // wait for the full payload. The title avatar renders instantly from
    // `slug` (WdCategoryIcon derives 'accommodation.{slug}' → direct SVG
    // URL, module-cached); the payload's symbol URL takes over later.
    seed.type_open = {
      slug: properties.type_standard_slug,
      color:
        typeof properties.type_standard_color === 'string'
          ? properties.type_standard_color
          : undefined,
    } as HutDetails['type_open'];
    // Hut-model tile props: the slug resolves on /v1/huts — the gallery
    // can go straight to the hut images endpoint (the fetch still tries
    // the geoplace endpoint first and self-corrects if the tile lies).
    seed.source = 'huts';
  } else if (typeof properties.category_identifier === 'string') {
    // GEOPLACE WRAP (backend tile-fields PR): the wd-accommodations
    // overlay carries the kind identifier ('accommodation.bhotel') + the
    // kind color instead of the hut type props — same instant-avatar
    // mapping (identifier parent.slug → type_open.slug). Guarded to the
    // accommodation family; other domains never seed a hut type.
    const [parent, ...rest] = properties.category_identifier.split('.');
    const kindSlug = rest.join('.') || parent;
    if (parent === 'accommodation' && kindSlug) {
      seed.type_open = {
        slug: kindSlug,
        color: typeof properties.color === 'string' ? properties.color : undefined,
      } as HutDetails['type_open'];
      // Geoplace-backed: place images endpoint for the gallery; and
      // geoplaces carry no hut availability — explicit false keeps the
      // availability block (and its header status request) hidden during
      // the seed window (strict-false guards).
      seed.source = 'geoplace';
      seed.has_availability = false;
    }
  }
  return Object.keys(seed).length ? seed : null;
}
