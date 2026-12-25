/**
 * Accommodation entry (huts) — first-scope custom detail. The fetch and
 * seed are the legacy usePlace behavior, moved here (D4: keeps
 * `HutSchemaDetails` as the sheet payload; the huts→geoplace backend swap
 * is entry-local). Map clicks resolve to this entry via the wd-huts
 * LAYER CLAIM (claim-based resolution — no kind/domain tile props
 * needed); MatchSpec serves search rows and probe payloads.
 *
 * GEOPLACE-FIRST (owner 2026-12: geoplaces become the only source for
 * huts/accommodations — a place must render the same sheet whichever
 * API can serve it). The fetch reads the unified place detail
 * `/v1/geo/places/{slug}` and maps everything its contract carries onto
 * the sheet payload (see ./geoplace.ts); `/v1/huts/{slug}` stays only as
 * the fallback for slugs the geoplace endpoint does not know (404) while
 * the huts model still exists, so no hut regresses. The payload's
 * `source` records which API answered.
 */
import { definePresentation } from '@selection/types';
import { consumePrefetchedHut, type PrefetchedAccommodation } from '@services/hut-prefetch';
import { clientWodore } from '@clients/index';
import { PlaceRequestError } from '@composables/usePlaceDetail';
import {
  ACCOMMODATIONS_PRESENCE_LAYERS,
  ACCOMMODATIONS_PRESENCE_MIN_ZOOM,
  MIN_HUT_CLICK_ZOOM,
  WD_ACCOMMODATIONS_HOVER_LAYER,
  WD_ACCOMMODATIONS_LAYER,
  WD_HUTS_CLICK_LAYERS,
} from '@selection/map-layer-ids';
import { hutSeedPartial, type HutDetails } from './seed';
import { hutDetailsFromGeoPlace } from './geoplace';

export type { HutDetails, AccommodationSource } from './seed';
export { hutSeedPartial } from './seed';
export { hutDetailsFromGeoPlace } from './geoplace';

type GeoPlaceDetail = Parameters<typeof hutDetailsFromGeoPlace>[0];

/** A prefetched (raw JSON) detail → sheet payload, branched on the
 *  endpoint that answered. SAFETY: the hut prefetch payload IS a
 *  HutSchemaDetails (same endpoint, same shape as the typed GET); the
 *  geoplace one IS a GeoPlaceDetailSchema. The mapping is partial-safe
 *  for every nullable member. */
function fromPrefetched({ source, data }: PrefetchedAccommodation): HutDetails {
  if (source === 'huts') {
    return { ...(data as HutDetails), source: 'huts' };
  }
  return hutDetailsFromGeoPlace(data as GeoPlaceDetail);
}

/** The huts-model payload + the source discriminator. */
function hutDetails(data: HutDetails): HutDetails {
  return { ...data, source: 'huts' };
}

async function fetchGeoPlaceDetail(
  slug: string,
  lang: string,
  signal?: AbortSignal
): Promise<{ place: GeoPlaceDetail | null; status: number }> {
  const {
    data,
    error: apiError,
    response,
  } = await clientWodore.GET('/v1/geo/places/{slug}', {
    params: { path: { slug }, query: { lang } },
    signal,
  });
  const status = response?.status ?? 0;
  if (apiError || !data) {
    return { place: null, status };
  }
  return { place: data, status };
}

async function fetchHutDetail(
  slug: string,
  lang: string,
  signal?: AbortSignal
): Promise<HutDetails> {
  const {
    data,
    error: apiError,
    response,
  } = await clientWodore.GET('/v1/huts/{slug}', {
    params: { path: { slug }, query: { lang } },
    signal,
  });
  const status = response?.status ?? (data ? 200 : 0);
  if (apiError || !data) {
    throw new PlaceRequestError({ kind: 'http', status }, `Failed to fetch place "${slug}"`);
  }
  // SAFETY: the generated HutSchemaDetails IS the payload shape; the
  // cast only aligns the openapi-fetch response union, which widens
  // tuple members (country: string[] vs [string, string]) — an invariant
  // the generated types can't express.
  return hutDetails(data as HutDetails);
}

export const accommodationEntry = definePresentation<HutDetails>({
  id: 'accommodation',
  match: { source: 'geoplace', kindParent: 'accommodation' },
  capabilities: ['detail'],
  surfaces: () => import('./surfaces'),
  detailStart: 'minimized',
  // Claim-based map-click resolution (D5): every style layer whose
  // features are accommodations, with the shared hut-click zoom gate and
  // the canonical-id tile property. INTENDED behavior change vs the
  // legacy path (tasks.md PR2 note): the date-gated occupation circles
  // become clickable — clicking one IS clicking its hut. The
  // `wd-accommodations` overlay (backend amenity family, 2026-11) serves
  // geoplace accommodations (bhotel, bivouac amenities — NOT huts):
  // same detail surface, same source family, floor 5 per its style
  // minzoom (its features are importance-dense from low zooms).
  mapLayers: [
    ...WD_HUTS_CLICK_LAYERS.map(layer => ({
      layer,
      minZoom: MIN_HUT_CLICK_ZOOM,
      idProp: 'slug',
    })),
    { layer: WD_ACCOMMODATIONS_LAYER, minZoom: 5, idProp: 'slug' },
    // its hover plate (backend #632): a tap on the plate's margin is a tap
    // on the place, not on the map
    { layer: WD_ACCOMMODATIONS_HOVER_LAYER, minZoom: 5, idProp: 'slug' },
    // the family's passive basemap presence (accommodation icons +
    // names, backend #506) — clickable when the overlay is OFF; hidden
    // when it is ON (hidden layers are skipped at click/tap time —
    // queryRenderedFeatures itself ignores visibility)
    ...ACCOMMODATIONS_PRESENCE_LAYERS.map(layer => ({
      layer,
      idProp: 'slug',
      // strict gate (zoom > minZoom): floor − 1 opens from the floor
      minZoom: ACCOMMODATIONS_PRESENCE_MIN_ZOOM - 1,
    })),
  ],
  fetch: async (ctx): Promise<HutDetails> => {
    // Deep-link prefetch handoff (perf/hut-fast-first-paint): if the boot
    // already resolved this exact request, await its response — the
    // promise must be CHAINED (unwrapped into data); a REJECTED prefetch
    // (e.g. transient boot network error, or both endpoints 404) falls
    // back to a normal fetch below. A miss (other slug/lang) fetches
    // normally. The boot chain is geoplace-first too, so the handoff is
    // consumed for BOTH sources — never a wasted /v1/huts round trip.
    const prefetched = consumePrefetchedHut(ctx.id, ctx.lang);
    if (prefetched) {
      try {
        return fromPrefetched(await prefetched);
      } catch {
        // rejected prefetch → normal fetch
      }
    }

    // Geoplace-first: the unified place detail. A 200 maps onto the
    // sheet payload; a 404 means "not a geoplace slug" (hut-model slugs
    // while the huts model exists) and falls through to the huts
    // endpoint below. Any other outcome is a real error — offline is
    // offline on the huts endpoint too, and a 5xx must not be masked.
    const { place, status } = await fetchGeoPlaceDetail(ctx.id, ctx.lang, ctx.signal);
    if (place) return hutDetailsFromGeoPlace(place);
    if (status !== 404) {
      throw new PlaceRequestError({ kind: 'http', status }, `Failed to fetch place "${ctx.id}"`);
    }

    // Huts-model fallback (kept while the model exists — no hut
    // regresses); its own error contract is unchanged.
    return fetchHutDetail(ctx.id, ctx.lang, ctx.signal);
  },
  seed: props => hutSeedPartial(props),
});
