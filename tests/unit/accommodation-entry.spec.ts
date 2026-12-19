//
// Accommodation entry — geoplace-first fetch (owner 2026-12: geoplaces
// become the only source for huts/accommodations; the sheet must render
// the same information whichever API feeds it).
//
// The entry reads /v1/geo/places/{slug} first and maps the unified place
// detail onto the hut details shape; /v1/huts/{slug} is only the fallback
// for slugs the geoplace endpoint does not know (404). These specs fake
// the openapi-fetch transport with URL routing, so "which endpoint was
// asked" is an assertion, not an inference.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Minimal auth store stub: the client's auth middleware only reads
// access_token (and is never registered on the fake client anyway).
vi.mock('@stores/auth-store', () => ({
  useAuthStore: () => ({ access_token: '' }),
}));

// Deep-link prefetch handoff: controllable per test (default null = miss
// → normal fetch). Partial mock — the boot chain itself
// (`prefetchAccommodation`) stays real for its own describe block below.
const consumePrefetch = vi.hoisted(() => vi.fn((): unknown => null));
vi.mock('@services/hut-prefetch', async importOriginal => ({
  ...(await importOriginal<typeof import('@services/hut-prefetch')>()),
  consumePrefetchedHut: consumePrefetch,
}));

vi.hoisted(() => {
  process.env.WODORE_API_HOST = 'http://test.local';
});

/** URL-routing fake of the typed client: every GET is recorded, and the
 *  response comes from the registered route (a missing route FAILS the
 *  call — an unexpected endpoint request cannot pass silently). */
const fake = vi.hoisted(() => ({
  calls: [] as string[],
  routes: new Map<string, { status: number; body: unknown }>(),
}));

vi.mock('openapi-fetch', () => ({
  default: () => ({
    use: () => undefined,
    async GET(
      url: string,
      opts?: { params?: { path?: Record<string, string> } }
    ): Promise<{ data: unknown; error: unknown; response: Response }> {
      const params = opts?.params?.path ?? {};
      const concrete = url.replace(/\{[^}]+\}/g, name => params[name.slice(1, -1)] ?? '');
      fake.calls.push(concrete);
      const route = fake.routes.get(concrete);
      if (!route) throw new Error(`no route registered for ${concrete}`);
      const response = new Response(JSON.stringify(route.body), {
        status: route.status,
        headers: { 'Content-Type': 'application/json' },
      });
      return route.status >= 200 && route.status < 300
        ? { data: route.body, error: undefined, response }
        : { data: undefined, error: route.body, response };
    },
  }),
}));

import { accommodationEntry } from '@selection/entries/accommodation';
import { hutDetailsFromGeoPlace } from '@selection/entries/accommodation/geoplace';
import { hutSeedPartial } from '@selection/entries/accommodation/seed';
import { PlaceRequestError } from '@composables/usePlaceDetail';
import { prefetchAccommodation } from '@services/hut-prefetch';
import type { schemasWodore } from '@clients/index';

type GeoPlaceDetail = schemasWodore['GeoPlaceDetailSchema'];

const SYMBOL = {
  color: 'https://hub.test/media/symbols/color__hut.svg',
  primitive: 'https://hub.test/media/symbols/primitive__hut.svg',
  mono: 'https://hub.test/media/symbols/mono__hut.svg',
};

/** The mode associations: standard (the kind, with its capacity) and
 *  reduced (the winter room type with its own). */
const CATEGORIES: NonNullable<GeoPlaceDetail['categories']> = [
  {
    slug: 'hut',
    name: 'hut',
    description: 'staffed hut',
    symbol: SYMBOL,
    classifier: 'mode.standard',
    extra: { capacity: 71 },
  },
  {
    slug: 'selfhut',
    name: 'unattended',
    description: 'unattended hut which are usually well equipped',
    symbol: { ...SYMBOL, mono: 'https://hub.test/media/symbols/mono__selfhut.svg' },
    classifier: 'mode.reduced',
    extra: { capacity: 10 },
  },
];

/** The staging shape of `baltscsac-6xpt4` plus what the backend task is
 *  bringing: a standard association with capacity, a named operator, a
 *  website link and a description. */
const GEOPLACE_DETAIL: GeoPlaceDetail = {
  slug: 'baltscsac-6xpt4',
  name: 'Baltschiederklause SAC',
  country_code: 'CH',
  elevation: 2783,
  importance: 80,
  domain: 'amenity',
  kind: {
    identifier: 'accommodation.hut',
    slug: 'hut',
    color: '#C05621',
    name: 'hut',
    symbol: SYMBOL,
    classifier: 'mode.standard',
    extra: null,
  },
  location: { lat: 46.3949826, lon: 7.8897949 },
  categories: CATEGORIES,
  // The identity source (no per-place link → no button); the mapping
  // and its link-carrying siblings are covered in the source-buttons
  // block below.
  sources: [
    { source: { slug: 'wodore', name: 'Wodore', logo: null }, source_id: 'baltschiederklause' },
  ],
  parties: [
    { role: 'role.brand', slug: 'sac', name: null, links: [], symbol: null },
    {
      role: 'role.operator',
      slug: 'sacblue-lcxfsc2',
      name: 'SAC Blüemlisalp',
      links: [{ label: 'SAC Blüemlisalp', url: 'https://www.sac-bluemlisalp.ch' }],
      symbol: null,
    },
  ],
  description: 'Classic SAC cabin in the rearmost area of the Baltschiedertal.',
  review_status: 'new',
  amenity: {
    operating_status: 'open',
    opening_months: {
      jan: 'no',
      feb: 'no',
      mar: 'no',
      apr: 'no',
      may: 'no',
      jun: 'maybe',
      jul: 'yes',
      aug: 'yes',
      sep: 'yes',
      oct: 'no',
      nov: 'no',
      dec: 'no',
    },
    opening_hours: {},
  },
  links: [
    { uri: 'uri.phone', url: 'tel:+41271234567', label: null, symbol: null },
    {
      uri: 'uri.website',
      url: 'http://www.baltschiederklause.ch',
      label: 'Website',
      symbol: null,
    },
  ],
};

/** What the huts API returns for the same place (abridged). */
const HUT_DETAIL = {
  slug: 'baltschiederklause',
  name: 'Baltschiederklause SAC',
  description: 'Classic SAC cabin …',
  description_attribution: '&copy; SAC-CAS',
  owner: { slug: 'sac-bluemlisalp', name: 'SAC Blüemlisalp', url: '' },
  type_open: { order: 50, slug: 'hut', color: '#C05621', name: 'hut', symbol: SYMBOL },
  type_closed: { order: 40, slug: 'selfhut', color: '#5D4433', name: 'unattended', symbol: SYMBOL },
  elevation: 2783,
  location: { lat: 46.3949826, lon: 7.8897949 },
  url: 'http://www.baltschiederklause.ch',
  capacity_open: 71,
  capacity_closed: 10,
  sources: [
    {
      slug: 'osm',
      name: 'OSM',
      fullname: 'Open Street Map',
      link: 'https://www.openstreetmap.org/node/1',
      logo: '',
      public: true,
      source_id: '1',
    },
  ],
  photos: '',
  photos_attribution: '',
  open_monthly: {
    url: '',
    month_01: 'no',
    month_02: 'no',
    month_03: 'no',
    month_04: 'no',
    month_05: 'no',
    month_06: 'maybe',
    month_07: 'yes',
    month_08: 'yes',
    month_09: 'yes',
    month_10: 'no',
    month_11: 'no',
    month_12: 'no',
  },
  has_availability: true,
};

const NOT_FOUND = { code: 'not_found', detail: 'Place not found' };

function route(url: string, status: number, body: unknown) {
  fake.routes.set(url, { status, body });
}

const fetchEntry = (id: string, lang = 'en') =>
  accommodationEntry.fetch?.({ id, lang, signal: new AbortController().signal }) as Promise<
    Record<string, unknown>
  >;

beforeEach(() => {
  fake.calls = [];
  fake.routes = new Map();
  consumePrefetch.mockReset();
  consumePrefetch.mockReturnValue(null);
});

describe('accommodation entry — geoplace-first fetch', () => {
  it('resolves a geoplace slug from the place detail alone (no /v1/huts request)', async () => {
    route('/v1/geo/places/baltscsac-6xpt4', 200, GEOPLACE_DETAIL);

    const details = await fetchEntry('baltscsac-6xpt4');

    // One request, the geoplace one — the hut endpoint has NO route, so
    // any request to it would have thrown.
    expect(fake.calls).toEqual(['/v1/geo/places/baltscsac-6xpt4']);
    expect(details).toMatchObject({
      source: 'geoplace',
      slug: 'baltscsac-6xpt4',
      name: 'Baltschiederklause SAC',
      elevation: 2783,
      has_availability: false,
    });
  });

  it('falls back to the huts model only on a geoplace 404 (hut slug) — payload as-is + source', async () => {
    route('/v1/geo/places/baltschiederklause', 404, NOT_FOUND);
    route('/v1/huts/baltschiederklause', 200, HUT_DETAIL);

    const details = await fetchEntry('baltschiederklause');

    expect(fake.calls).toEqual([
      '/v1/geo/places/baltschiederklause',
      '/v1/huts/baltschiederklause',
    ]);
    expect(details).toEqual({ ...HUT_DETAIL, source: 'huts' });
  });

  it('does not touch the huts endpoint on a non-404 geoplace failure', async () => {
    route('/v1/geo/places/broken', 500, { code: 'server_error' });
    route('/v1/huts/broken', 200, HUT_DETAIL); // must NOT be used

    await expect(fetchEntry('broken')).rejects.toMatchObject({
      placeError: { kind: 'http', status: 500 },
    });
    expect(fake.calls).toEqual(['/v1/geo/places/broken']);
  });

  it('reports the hut 404 once both endpoints miss', async () => {
    route('/v1/geo/places/nowhere', 404, NOT_FOUND);
    route('/v1/huts/nowhere', 404, { code: 'not_found', detail: "Could not find 'nowhere'." });

    await expect(fetchEntry('nowhere')).rejects.toEqual(
      new PlaceRequestError({ kind: 'http', status: 404 }, 'Failed to fetch place "nowhere"')
    );
  });

  it('reports the hut error status on the fallback path', async () => {
    route('/v1/geo/places/hut-500', 404, NOT_FOUND);
    route('/v1/huts/hut-500', 503, { code: 'unavailable' });

    await expect(fetchEntry('hut-500')).rejects.toMatchObject({
      placeError: { kind: 'http', status: 503 },
    });
  });

  it('passes the language through to the request', async () => {
    route('/v1/geo/places/baltscsac-6xpt4', 200, GEOPLACE_DETAIL);
    await fetchEntry('baltscsac-6xpt4', 'de');
    expect(fake.calls).toEqual(['/v1/geo/places/baltscsac-6xpt4']);
  });

  it("carries the place's linked sources on the payload (geoplace-backed source buttons)", async () => {
    route('/v1/geo/places/baltscsac-6xpt4', 200, GEOPLACE_WITH_SOURCES);

    const details = await fetchEntry('baltscsac-6xpt4');

    expect(fake.calls).toEqual(['/v1/geo/places/baltscsac-6xpt4']);
    expect(details.source).toBe('geoplace');
    expect((details.sources as Array<{ slug: string; link: string }>).map(s => s.slug)).toEqual([
      'hrs',
      'sac',
      'osm',
    ]);
  });

  it('leaves a hut-backed payload exactly as the huts API returns it (sources untouched)', async () => {
    route('/v1/geo/places/baltschiederklause', 404, NOT_FOUND);
    route('/v1/huts/baltschiederklause', 200, HUT_DETAIL);

    const details = await fetchEntry('baltschiederklause');

    expect(details).toEqual({ ...HUT_DETAIL, source: 'huts' });
  });
});

describe('accommodation entry — deep-link prefetch handoff', () => {
  it('maps a prefetched geoplace detail without any client request', async () => {
    consumePrefetch.mockReturnValue(Promise.resolve({ source: 'geoplace', data: GEOPLACE_DETAIL }));

    const details = await fetchEntry('baltscsac-6xpt4', 'de');

    expect(consumePrefetch).toHaveBeenCalledWith('baltscsac-6xpt4', 'de');
    expect(fake.calls).toEqual([]);
    expect(details).toMatchObject({ source: 'geoplace', capacity_open: 71, capacity_closed: 10 });
  });

  it('adopts a prefetched hut detail without any client request', async () => {
    consumePrefetch.mockReturnValue(Promise.resolve({ source: 'huts', data: HUT_DETAIL }));

    const details = await fetchEntry('baltschiederklause');

    expect(fake.calls).toEqual([]);
    expect(details).toEqual({ ...HUT_DETAIL, source: 'huts' });
  });

  it('fetches normally when the prefetch rejected', async () => {
    consumePrefetch.mockReturnValue(Promise.reject(new Error('Hut prefetch HTTP 500')));
    route('/v1/geo/places/baltscsac-6xpt4', 200, GEOPLACE_DETAIL);

    const details = await fetchEntry('baltscsac-6xpt4');

    expect(fake.calls).toEqual(['/v1/geo/places/baltscsac-6xpt4']);
    expect(details).toMatchObject({ source: 'geoplace', slug: 'baltscsac-6xpt4' });
  });

  it("maps a prefetched geoplace detail's sources too (deep link → source buttons)", async () => {
    consumePrefetch.mockReturnValue(
      Promise.resolve({ source: 'geoplace', data: GEOPLACE_WITH_SOURCES })
    );

    const details = await fetchEntry('baltscsac-6xpt4');

    expect(fake.calls).toEqual([]);
    expect((details.sources as Array<{ slug: string; link: string }>)[0]).toMatchObject({
      slug: 'hrs',
      link: 'https://www.alpsonline.org/reservation/calendar?hut_id=349&lang=en',
    });
  });
});

describe('hutDetailsFromGeoPlace — the parity mapping', () => {
  it('maps everything the contract carries onto the hut sheet shape', () => {
    const details = hutDetailsFromGeoPlace(GEOPLACE_DETAIL) as Record<string, unknown>;

    expect(details).toMatchObject({
      source: 'geoplace',
      slug: 'baltscsac-6xpt4',
      name: 'Baltschiederklause SAC',
      elevation: 2783,
      description: 'Classic SAC cabin in the rearmost area of the Baltschiedertal.',
      location: { lat: 46.3949826, lon: 7.8897949 },
      review_status: 'new',
      has_availability: false,
      // types + bed counts from the mode associations
      type_open: { slug: 'hut', name: 'hut', color: '#C05621', symbol: SYMBOL },
      type_closed: {
        slug: 'selfhut',
        name: 'unattended',
        color: '#C05621',
        symbol: { ...SYMBOL, mono: 'https://hub.test/media/symbols/mono__selfhut.svg' },
      },
      capacity_open: 71,
      capacity_closed: 10,
      // operator ← role.operator party (the brand party is ignored)
      owner: {
        slug: 'sacblue-lcxfsc2',
        name: 'SAC Blüemlisalp',
        url: 'https://www.sac-bluemlisalp.ch',
      },
      // external link ← the website-kind link (the phone link is skipped)
      url: 'http://www.baltschiederklause.ch',
      // year stripe ← opening months on the hut open_monthly vocabulary
      open_monthly: {
        url: '',
        month_01: 'no',
        month_02: 'no',
        month_03: 'no',
        month_04: 'no',
        month_05: 'no',
        month_06: 'maybe',
        month_07: 'yes',
        month_08: 'yes',
        month_09: 'yes',
        month_10: 'no',
        month_11: 'no',
        month_12: 'no',
      },
    });
  });

  it('never invents attribution, copyright or edit links — nor a source button for a link-less source', () => {
    const details = hutDetailsFromGeoPlace(GEOPLACE_DETAIL) as Record<string, unknown>;

    expect(details).not.toHaveProperty('description_attribution');
    expect(details).not.toHaveProperty('photos');
    expect(details).not.toHaveProperty('photos_attribution');
    // the only source is the `wodore` identity row: no link, no button
    expect(details).not.toHaveProperty('sources');
    expect(details).not.toHaveProperty('edit_link');
    expect(details).not.toHaveProperty('availability_source');
  });

  it('renders nothing for data the staging place lacks today (no standard association, unnamed operator, no links, no description)', () => {
    const staging = {
      ...GEOPLACE_DETAIL,
      // only the reduced association, and on staging today its `extra`
      // is empty (no capacity published)
      categories: [{ ...CATEGORIES[1], extra: {} }],
      // The real staging wire OMITS the `name` key entirely (the generated
      // type cannot express that) — simulated through the cast.
      parties: [
        { role: 'role.operator', slug: 'sacblue-lcxfsc2', links: [], symbol: null },
      ] as unknown as GeoPlaceDetail['parties'],
      links: null,
      description: '',
    };
    const details = hutDetailsFromGeoPlace(staging) as Record<string, unknown>;

    // the anchoring kind stands in for the standard type
    expect(details.type_open).toEqual({
      slug: 'hut',
      name: 'hut',
      color: '#C05621',
      symbol: SYMBOL,
    });
    expect(details.type_closed).toMatchObject({ slug: 'selfhut', name: 'unattended' });
    // capacities: none published → absent (the badges show no bed count)
    expect(details).not.toHaveProperty('capacity_open');
    expect(details).not.toHaveProperty('capacity_closed');
    // operator: unnamed → no owner (no empty subtitle row)
    expect(details).not.toHaveProperty('owner');
    // links: none → no external link on the title
    expect(details).not.toHaveProperty('url');
    expect(details.description).toBe('');
    // opening months are populated on staging → the year stripe renders
    expect(details.open_monthly).toMatchObject({ month_01: 'no', month_07: 'yes' });
  });

  it('leaves the year stripe absent when no month status is known', () => {
    const unknown = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      amenity: {
        operating_status: 'open',
        opening_months: { jan: 'unknown', jul: 'bogus' },
        opening_hours: {},
      },
    }) as Record<string, unknown>;
    expect(unknown).not.toHaveProperty('open_monthly');

    const empty = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      amenity: { operating_status: 'open', opening_months: {}, opening_hours: {} },
    }) as Record<string, unknown>;
    expect(empty).not.toHaveProperty('open_monthly');

    const none = hutDetailsFromGeoPlace({ ...GEOPLACE_DETAIL, amenity: null }) as Record<
      string,
      unknown
    >;
    expect(none).not.toHaveProperty('open_monthly');
  });

  it('treats bare category slugs (sparse fieldset) as unclassified entries', () => {
    const details = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      categories: ['hut', 'selfhut'],
    }) as Record<string, unknown>;

    // no mode association → the kind is the standard type, no reduced type
    expect(details.type_open).toMatchObject({ slug: 'hut' });
    expect(details).not.toHaveProperty('type_closed');
    expect(details).not.toHaveProperty('capacity_open');
  });

  it('keeps a reduced `accommodation.unknown` association (capacity without a closed type), like the hut sheet', () => {
    const details = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      categories: [
        {
          slug: 'unknown',
          name: 'unknown',
          description: '',
          symbol: null,
          classifier: 'mode.reduced',
          extra: { capacity: 0 },
        },
      ],
    }) as Record<string, unknown>;

    expect(details.type_closed).toMatchObject({ slug: 'unknown', name: 'unknown' });
    expect(details.capacity_closed).toBe(0);
  });

  it('accepts only non-negative integer capacities', () => {
    const withCapacity = (capacity: unknown) =>
      hutDetailsFromGeoPlace({
        ...GEOPLACE_DETAIL,
        categories: [
          {
            slug: 'hut',
            name: 'hut',
            description: '',
            symbol: SYMBOL,
            classifier: 'mode.standard',
            extra: { capacity },
          },
        ],
      }) as Record<string, unknown>;

    expect(withCapacity(-1)).not.toHaveProperty('capacity_open');
    expect(withCapacity(12.5)).not.toHaveProperty('capacity_open');
    expect(withCapacity('40')).not.toHaveProperty('capacity_open');
    expect(withCapacity(null)).not.toHaveProperty('capacity_open');
    expect(withCapacity(40).capacity_open).toBe(40);
  });

  it('falls back to a bare http(s) link when no website kind is tagged', () => {
    const details = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      links: [
        { uri: 'uri.phone', url: 'tel:+41271234567', label: null, symbol: null },
        { uri: '', url: 'https://example.org/hut', label: null, symbol: null },
      ],
    }) as Record<string, unknown>;
    expect(details.url).toBe('https://example.org/hut');
  });

  it('omits the type blocks entirely when neither categories nor kind exist', () => {
    const details = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      kind: null,
      categories: null,
    }) as Record<string, unknown>;
    expect(details).not.toHaveProperty('type_open');
    expect(details).not.toHaveProperty('type_closed');
    expect(details).toMatchObject({
      source: 'geoplace',
      has_availability: false,
      slug: 'baltscsac-6xpt4',
    });
  });
});

/** The place `sources[]` wire shape (backend #628,
 *  `OrganizationSourceIdDetailSchema`): the organization under `source`
 *  with its unset optionals ABSENT, `source_id` and the per-place `link`
 *  — absent for the `wodore` identity row. The generated types spell the
 *  unset optionals as nullable members while the wire omits the keys,
 *  hence the cast at every use. */
const PLACE_SOURCES: Record<string, unknown>[] = [
  {
    source: {
      slug: 'hrs',
      name: 'Alpsonline',
      fullname: 'Alpsonline',
      logo: 'https://hub.test/media/orgs/hrs.png',
      public: true,
    },
    source_id: '349',
    link: 'https://www.alpsonline.org/reservation/calendar?hut_id=349&lang=en',
  },
  {
    // no fullname → falls back to the name; non-public → admins only
    source: {
      slug: 'sac',
      name: 'SAC',
      logo: 'https://hub.test/media/orgs/sac.png',
      public: false,
    },
    source_id: '2712',
    link: 'https://www.sac-cas.ch/en/huts/2712',
  },
  {
    // no logo → omitted (the button falls back to a glyph)
    source: { slug: 'osm', name: 'OSM', fullname: 'OpenStreetMap', public: true },
    source_id: '4812',
    link: 'https://www.openstreetmap.org/node/4812',
  },
  {
    // the identity row: no link → no button
    source: { slug: 'wodore', name: 'Wodore', public: true },
    source_id: 'baltschiederklause',
  },
];

/** The fixture (or any raw rows) as the generated `sources` member. */
const placeSources = (entries: Record<string, unknown>[]) =>
  entries as unknown as GeoPlaceDetail['sources'];

/** The staging place detail carrying its listing organizations. */
const GEOPLACE_WITH_SOURCES = {
  ...GEOPLACE_DETAIL,
  sources: placeSources(PLACE_SOURCES),
};

describe('hutDetailsFromGeoPlace — source buttons (place sources[] → hut rows)', () => {
  it('maps one hut-shape row per linked source, in order, with only real values', () => {
    const details = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      sources: placeSources(PLACE_SOURCES),
    }) as Record<string, unknown>;

    expect(details.sources).toEqual([
      {
        slug: 'hrs',
        name: 'Alpsonline',
        fullname: 'Alpsonline',
        link: 'https://www.alpsonline.org/reservation/calendar?hut_id=349&lang=en',
        logo: 'https://hub.test/media/orgs/hrs.png',
        public: true,
        source_id: '349',
      },
      {
        slug: 'sac',
        name: 'SAC',
        fullname: 'SAC', // no fullname on the wire → the name stands in
        link: 'https://www.sac-cas.ch/en/huts/2712',
        logo: 'https://hub.test/media/orgs/sac.png',
        public: false, // passed through: the sheet hides it from non-admins
        source_id: '2712',
      },
      {
        slug: 'osm',
        name: 'OSM',
        fullname: 'OpenStreetMap',
        link: 'https://www.openstreetmap.org/node/4812',
        public: true,
        source_id: '4812', // no logo key at all — nothing invented
      },
    ]);
  });

  it('drops entries without a usable link', () => {
    const details = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      sources: placeSources([
        ...PLACE_SOURCES,
        // a relative or non-http link cannot be opened externally
        {
          source: { slug: 'rel', name: 'Relative', public: true },
          source_id: '1',
          link: '/huts/1',
        },
        // the slug-only list variant never carries a link
        { source: 'osm', source_id: '4812' },
        // malformed rows
        { source: null, source_id: '2', link: 'https://x.test/2' },
        { source: { name: 'No slug' }, link: 'https://x.test/3' },
      ]),
    }) as Record<string, unknown>;

    expect((details.sources as Array<{ slug: string }>).map(row => row.slug)).toEqual([
      'hrs',
      'sac',
      'osm',
    ]);
  });

  it('omits `sources` entirely when no entry carries a link', () => {
    expect(
      hutDetailsFromGeoPlace({ ...GEOPLACE_DETAIL, sources: placeSources(PLACE_SOURCES.slice(3)) })
    ).not.toHaveProperty('sources');
    expect(hutDetailsFromGeoPlace({ ...GEOPLACE_DETAIL, sources: null })).not.toHaveProperty(
      'sources'
    );
    expect(hutDetailsFromGeoPlace({ ...GEOPLACE_DETAIL, sources: [] })).not.toHaveProperty(
      'sources'
    );
  });

  it('leaves name/fullname/source_id absent when the wire carries none', () => {
    const details = hutDetailsFromGeoPlace({
      ...GEOPLACE_DETAIL,
      sources: placeSources([{ source: { slug: 'bare' }, link: 'https://x.test/bare' }]),
    }) as Record<string, unknown>;

    expect(details.sources).toEqual([{ slug: 'bare', link: 'https://x.test/bare' }]);
  });
});

describe('hutSeedPartial — source discriminator', () => {
  it('seeds huts-backed from hut-model tile props', () => {
    const seed = hutSeedPartial({ name: 'Aarbiwak SAC', type_standard_slug: 'bivouac' }) as Record<
      string,
      unknown
    >;
    expect(seed.source).toBe('huts');
    expect(seed.type_open).toMatchObject({ slug: 'bivouac' });
  });

  it('seeds geoplace-backed (and no availability) from accommodation category tiles', () => {
    const seed = hutSeedPartial({
      name: 'Berghotel Laresch',
      category_identifier: 'accommodation.bhotel',
      color: '#4B8E43',
    }) as Record<string, unknown>;
    expect(seed.source).toBe('geoplace');
    expect(seed.has_availability).toBe(false);
    expect(seed.type_open).toMatchObject({ slug: 'bhotel', color: '#4B8E43' });
  });

  it('seeds no source when the tile props name neither family', () => {
    const seed = hutSeedPartial({ name: 'Search Row', elevation: '1000' }) as Record<
      string,
      unknown
    >;
    expect(seed).not.toHaveProperty('source');
  });
});

describe('prefetchAccommodation — geoplace-first boot chain', () => {
  type FetchRoute = { status: number; body?: unknown } | 'network';

  function stubFetch(routes: Record<string, FetchRoute>) {
    const urls: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (input: RequestInfo | URL) => {
        const url = String(input instanceof Request ? input.url : input);
        urls.push(url);
        const route = Object.entries(routes).find(([prefix]) => url.includes(prefix))?.[1];
        if (!route) throw new Error(`no fetch route for ${url}`);
        if (route === 'network') throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify(route.body ?? {}), {
          status: route.status,
          headers: { 'Content-Type': 'application/json' },
        });
      })
    );
    return urls;
  }

  beforeEach(() => {
    process.env.WODORE_API_HOST = 'http://test.local';
  });

  it('resolves geoplace-backed from one place request', async () => {
    const urls = stubFetch({ '/v1/geo/places/': { status: 200, body: GEOPLACE_DETAIL } });

    await expect(prefetchAccommodation('baltscsac-6xpt4', 'de')).resolves.toEqual({
      source: 'geoplace',
      data: GEOPLACE_DETAIL,
    });
    expect(urls).toEqual(['http://test.local/v1/geo/places/baltscsac-6xpt4?lang=de']);
  });

  it('falls back to the huts endpoint on a place 404', async () => {
    const urls = stubFetch({
      '/v1/geo/places/': { status: 404, body: NOT_FOUND },
      '/v1/huts/': { status: 200, body: HUT_DETAIL },
    });

    await expect(prefetchAccommodation('baltschiederklause', 'en')).resolves.toEqual({
      source: 'huts',
      data: HUT_DETAIL,
    });
    expect(urls).toEqual([
      'http://test.local/v1/geo/places/baltschiederklause?lang=en',
      'http://test.local/v1/huts/baltschiederklause?lang=en',
    ]);
  });

  it('rejects (no huts attempt) on a non-404 place failure or a network error', async () => {
    const server = stubFetch({
      '/v1/geo/places/': { status: 500, body: {} },
      '/v1/huts/': { status: 200, body: HUT_DETAIL },
    });
    await expect(prefetchAccommodation('x', 'en')).rejects.toMatchObject({ status: 500 });
    expect(server).toEqual(['http://test.local/v1/geo/places/x?lang=en']);

    const offline = stubFetch({
      '/v1/geo/places/': 'network',
      '/v1/huts/': { status: 200, body: HUT_DETAIL },
    });
    await expect(prefetchAccommodation('y', 'en')).rejects.toThrow('Failed to fetch');
    expect(offline).toEqual(['http://test.local/v1/geo/places/y?lang=en']);
  });

  it('rejects when both endpoints miss', async () => {
    stubFetch({
      '/v1/geo/places/': { status: 404, body: NOT_FOUND },
      '/v1/huts/': { status: 404, body: NOT_FOUND },
    });
    await expect(prefetchAccommodation('nowhere', 'en')).rejects.toMatchObject({ status: 404 });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });
});
