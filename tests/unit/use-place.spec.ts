//
// usePlace error classification: the three failure kinds surfaced to the
// hut detail error state — server answered with an HTTP error status
// (bare status code, no API body text), the server could not be reached
// (network rejection while the browser reports online), and the user is
// offline (navigator.onLine false at failure time).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { effectScope, ref, nextTick } from 'vue';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('@stores/auth-store', () => ({
  useAuthStore: () => ({ access_token: '' }),
}));

// Prefetch handoff regression coverage: the real service no-ops under
// NODE_ENV=test, so the handoff branch is only reachable via this mock
// (controllable per test; default null = miss → normal fetch).
const consumePrefetch = vi.hoisted(() => vi.fn((): unknown => null));
vi.mock('@services/hut-prefetch', () => ({
  consumePrefetchedHut: consumePrefetch,
}));

// clientWodore captures WODORE_API_HOST and the global fetch at import
// time — both must be in place before the module graph evaluates
// (same pattern as api-version.spec.ts). Tests must mutate THIS mock
// instance (fetchMock), not re-stub globalThis.fetch.
vi.hoisted(() => {
  process.env.WODORE_API_HOST = 'http://test.local';
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => new Response('{}', { status: 200 }))
  );
});

import { usePlace, seedPlaceFromMap, fetchAccommodationLocation } from '@composables/usePlace';
import {
  __resetPlaceDetailEngine,
  PlaceRequestError,
  toPlaceError,
} from '@composables/usePlaceDetail';

// The mock instance openapi-fetch actually captured (stubbed in hoisted).
const fetchMock = vi.mocked(globalThis.fetch);

describe('usePlace error classification', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
  });

  async function errorForSlug(slug: string) {
    const { error } = usePlace(ref(slug));
    await vi.waitFor(() => expect(error.value).not.toBeNull());
    return error.value;
  }

  it('reports the HTTP status code when the server returns an error', async () => {
    fetchMock.mockImplementation(async () => new Response('{"code":"x"}', { status: 500 }));
    await expect(errorForSlug('spec-http-error')).resolves.toEqual({
      kind: 'http',
      status: 500,
    });
  });

  it('classifies a network rejection as unreachable while online', async () => {
    // Node's own navigator.onLine is false — pin it like a browser would report
    vi.stubGlobal('navigator', { onLine: true });
    fetchMock.mockImplementation(async () => Promise.reject(new TypeError('Failed to fetch')));
    await expect(errorForSlug('spec-unreachable')).resolves.toEqual({ kind: 'unreachable' });
  });

  it('classifies a network rejection as offline when navigator reports offline', async () => {
    vi.stubGlobal('navigator', { onLine: false });
    fetchMock.mockImplementation(async () => Promise.reject(new TypeError('Failed to fetch')));
    await expect(errorForSlug('spec-offline')).resolves.toEqual({ kind: 'offline' });
  });
});

describe('usePlace MVT identity seed', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
  });

  it('paints identity from tile properties before the details request resolves', async () => {
    // Details request never resolves — only the seed may paint
    fetchMock.mockImplementation(() => new Promise(() => {}));

    seedPlaceFromMap(
      'seeded-hut',
      {
        name: 'Aarbiwak SAC',
        name_de: 'Aarbiwak SAC',
        name_en: 'Aarbiwak SAC',
        elevation: '2731.0',
        owner_name: 'SAC Pilatus',
        type_standard_slug: 'bivouac',
        type_standard_color: '#6B46C1',
      },
      { lat: 46.555, lon: 8.152 }
    );

    const { place, loading } = usePlace(ref('seeded-hut'));
    await nextTick();

    expect(place.value?.name).toBe('Aarbiwak SAC');
    expect(place.value?.elevation).toBe(2731);
    expect(place.value?.owner?.name).toBe('SAC Pilatus');
    expect(place.value?.location?.lat).toBeCloseTo(46.555);
    expect(place.value?.location?.lon).toBeCloseTo(8.152);
    expect(place.value?.type_open?.color).toBe('#6B46C1');
    // Guarded fields stay unset — icons/badges still wait for the payload
    expect(place.value?.type_open?.name).toBeUndefined();
    expect(place.value?.type_open?.symbol).toBeUndefined();
    // The real request is still pending
    expect(loading.value).toBe(true);
  });

  it('is overwritten by the real payload when it arrives', async () => {
    seedPlaceFromMap(
      'overwritten-hut',
      { name: 'Seed Name', elevation: '1000.0' },
      { lat: 1, lon: 2 }
    );

    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ name: 'Real Name', elevation: 2000 }), {
          status: 200,
        })
    );

    const { place, loading } = usePlace(ref('overwritten-hut'));
    await nextTick();
    expect(place.value?.name).toBe('Seed Name'); // seed paints first

    await vi.waitFor(() => expect(loading.value).toBe(false));
    expect(place.value?.name).toBe('Real Name'); // payload wins
    expect(place.value?.elevation).toBe(2000);
  });

  it('does not paint a seed for a different slug', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    seedPlaceFromMap('other-hut', { name: 'Other Hut' }, { lat: 1, lon: 2 });

    const { place } = usePlace(ref('unseeded-hut'));
    await nextTick();
    expect(place.value).toBeUndefined();
  });

  it('empty tile properties paint NO seed (no phantom {} husk)', async () => {
    // Regression (GLM group-4 review): hutSeedPartial returns null for
    // empty props — an empty partial would be cached and painted as a
    // truthy {} payload while the fetch is in flight.
    fetchMock.mockImplementation(() => new Promise(() => {}));
    seedPlaceFromMap('empty-props-hut', {});

    const { place } = usePlace(ref('empty-props-hut'));
    await nextTick();
    expect(place.value).toBeUndefined();
  });

  it('seeds the type avatar from geoplace category_identifier tiles (wd-accommodations wrap)', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    seedPlaceFromMap(
      'geoplace-accommodation',
      {
        name: 'Berghotel Laresch',
        category_identifier: 'accommodation.bhotel',
        color: '#4B8E43',
      },
      { lat: 46.5, lon: 8.0 }
    );

    const { place } = usePlace(ref('geoplace-accommodation'));
    await nextTick();
    expect(place.value?.name).toBe('Berghotel Laresch');
    expect(place.value?.type_open?.slug).toBe('bhotel');
    expect(place.value?.type_open?.color).toBe('#4B8E43');
  });

  it('never seeds a hut type for non-accommodation category identifiers', async () => {
    fetchMock.mockImplementation(() => new Promise(() => {}));
    seedPlaceFromMap('amenity-place', {
      name: 'Restaurant B',
      category_identifier: 'restaurant.restaurant',
      color: '#4B8E43',
    });

    const { place } = usePlace(ref('amenity-place'));
    await nextTick();
    expect(place.value?.name).toBe('Restaurant B');
    expect(place.value?.type_open).toBeUndefined();
  });
});

describe('deep-link prefetch handoff', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock.mockReset();
    fetchMock.mockImplementation(async () => new Response('{}', { status: 200 }));
    consumePrefetch.mockReset();
    consumePrefetch.mockReturnValue(null);
  });

  it('unwraps the prefetched promise into the place payload (regression: the live Promise object was passed through as data)', async () => {
    // The boot chain resolves to WHICH endpoint answered plus its raw
    // JSON — a hut detail is adopted as-is (+ the source discriminator).
    consumePrefetch.mockReturnValue(
      Promise.resolve({ source: 'huts', data: { name: 'Prefetched Hut', elevation: 2500 } })
    );
    const { place, loading } = usePlace(ref('prefetched-hut'));

    await vi.waitFor(() => expect(loading.value).toBe(false));
    expect(place.value).toEqual({ name: 'Prefetched Hut', elevation: 2500, source: 'huts' });
    expect(place.value instanceof Promise).toBe(false);
  });

  it('maps a prefetched geoplace detail onto the sheet shape (the boot chain is geoplace-first too)', async () => {
    consumePrefetch.mockReturnValue(
      Promise.resolve({
        source: 'geoplace',
        data: {
          slug: 'prefetched-place',
          name: 'Prefetched Place',
          elevation: 2400,
          location: { lat: 1, lon: 2 },
        },
      })
    );
    const { place, loading, error } = usePlace(ref('prefetched-place'));

    await vi.waitFor(() => expect(loading.value).toBe(false));
    expect(error.value).toBeNull();
    expect(place.value).toMatchObject({
      source: 'geoplace',
      slug: 'prefetched-place',
      name: 'Prefetched Place',
      elevation: 2400,
      location: { lat: 1, lon: 2 },
      has_availability: false,
    });
  });

  it('falls back to a normal fetch when the prefetch request itself failed', async () => {
    consumePrefetch.mockReturnValue(Promise.reject(new Error('Hut prefetch HTTP 500')));
    fetchMock.mockImplementation(
      async () =>
        new Response(JSON.stringify({ name: 'Fallback Hut' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' },
        })
    );
    const { place, loading, error } = usePlace(ref('fallback-hut'));

    await vi.waitFor(() => expect(loading.value).toBe(false));
    expect(error.value).toBeNull();
    expect((place.value as { name?: string })?.name).toBe('Fallback Hut');
  });
});

// Geoplace-first detail resolution through the REAL typed client (only
// the transport is routed): the accommodation entry reads the unified
// place detail and falls back to the huts model on a 404 — so a
// geoplace slug never spends a /v1/huts request and a hut slug renders
// exactly as before (+ the `source` discriminator).
describe('geoplace-first detail fetch (real client, routed transport)', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
    fetchMock.mockReset();
    consumePrefetch.mockReset();
    consumePrefetch.mockReturnValue(null);
  });

  /** Route the stubbed transport by URL prefix; an unrouted URL fails
   *  the call (an unexpected endpoint request cannot pass silently). */
  function routeFetch(routes: Record<string, { status: number; body: unknown }>): string[] {
    const urls: string[] = [];
    fetchMock.mockImplementation(async input => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      const route = Object.entries(routes).find(([prefix]) => url.includes(prefix))?.[1];
      if (!route) throw new Error(`no fetch route for ${url}`);
      return new Response(JSON.stringify(route.body), {
        status: route.status,
        headers: { 'Content-Type': 'application/json' },
      });
    });
    return urls;
  }

  it('resolves a geoplace slug from the place detail alone — no /v1/huts request', async () => {
    const urls = routeFetch({
      '/v1/geo/places/': {
        status: 200,
        body: {
          slug: 'place-only',
          name: 'Geoplace Hut',
          elevation: 2000,
          location: { lat: 1, lon: 2 },
          domain: 'amenity',
          importance: 50,
          amenity: { operating_status: 'open', opening_months: { jul: 'yes' }, opening_hours: {} },
        },
      },
    });

    const { place, loading, error } = usePlace(ref('place-only'));

    await vi.waitFor(() => expect(loading.value).toBe(false));
    expect(error.value).toBeNull();
    expect(place.value).toMatchObject({
      source: 'geoplace',
      slug: 'place-only',
      name: 'Geoplace Hut',
      elevation: 2000,
      has_availability: false,
      open_monthly: { month_07: 'yes' },
    });
    expect(urls).toHaveLength(1);
    expect(urls[0]).toContain('/v1/geo/places/place-only');
  });

  it('falls back to the huts model for a hut slug (place 404 → hut 200); payload as-is + source', async () => {
    const urls = routeFetch({
      '/v1/geo/places/': { status: 404, body: { code: 'not_found' } },
      '/v1/huts/': {
        status: 200,
        body: {
          slug: 'hut-only',
          name: 'Hut Model Hut',
          elevation: 2100,
          capacity_open: 40,
          has_availability: true,
        },
      },
    });

    const { place, loading, error } = usePlace(ref('hut-only'));

    await vi.waitFor(() => expect(loading.value).toBe(false));
    expect(error.value).toBeNull();
    expect(place.value).toMatchObject({
      source: 'huts',
      slug: 'hut-only',
      name: 'Hut Model Hut',
      capacity_open: 40,
      has_availability: true,
    });
    expect(urls.map(url => new URL(url).pathname)).toEqual([
      '/v1/geo/places/hut-only',
      '/v1/huts/hut-only',
    ]);
  });

  it('surfaces a non-404 place failure without consulting the huts model', async () => {
    const urls = routeFetch({
      '/v1/geo/places/': { status: 500, body: { code: 'server_error' } },
      '/v1/huts/': { status: 200, body: { slug: 'broken', name: 'Must not be used' } },
    });

    const { error, loading } = usePlace(ref('broken'));

    await vi.waitFor(() => expect(loading.value).toBe(false));
    expect(error.value).toEqual({ kind: 'http', status: 500 });
    expect(urls.map(url => new URL(url).pathname)).toEqual(['/v1/geo/places/broken']);
  });
});

// The map view's `/hut/:slug` deep-link centring looks the place location
// up through the SAME accommodation entry fetch + request dedup the sheet
// uses — geoplace detail first, huts model only on a 404 — so a geoplace
// slug centres (it used to 404 on the hut endpoint and the map stayed at
// the default view), a hut slug centres as before, a failing lookup
// yields no centre (the caller keeps its view), and a deep link spends one
// detail request whichever of map view or sheet asks first.
describe('fetchAccommodationLocation — map-view deep-link centring lookup', () => {
  type Route = { status: number; body: unknown } | 'network';

  /** Routed transport over the REAL typed client. Responses arrive on a
   *  later macrotask (like a network round trip); routes matching a
   *  `hold` prefix wait for `release()` so concurrent consumers can be
   *  observed joining ONE pending request. An unrouted URL fails the call. */
  function routedTransport(
    routes: Record<string, Route>,
    hold: string[] = []
  ): { urls: string[]; release: () => Promise<void> } {
    const urls: string[] = [];
    const held: Array<() => void> = [];
    fetchMock.mockImplementation(async input => {
      const url = String(input instanceof Request ? input.url : input);
      urls.push(url);
      const route = Object.entries(routes).find(([prefix]) => url.includes(prefix))?.[1];
      if (!route) throw new Error(`no fetch route for ${url}`);
      const respond = (): Response => {
        if (route === 'network') throw new TypeError('Failed to fetch');
        return new Response(JSON.stringify(route.body), {
          status: route.status,
          headers: { 'Content-Type': 'application/json' },
        });
      };
      if (!hold.some(prefix => url.includes(prefix))) {
        await new Promise<void>(resolve => setTimeout(resolve, 0));
        return respond();
      }
      return new Promise<Response>((resolve, reject) => {
        held.push(() => {
          try {
            resolve(respond());
          } catch (err) {
            reject(err);
          }
        });
      });
    });
    return {
      urls,
      release: async () => {
        await vi.waitFor(() => expect(held.length).toBeGreaterThan(0));
        held.splice(0).forEach(resume => resume());
      },
    };
  }

  /** Detail endpoints only (not availability/images). */
  const detailPaths = (urls: string[]): string[] =>
    urls
      .map(url => new URL(url).pathname)
      .filter(path => /^\/v1\/(geo\/places|huts)\/[^/]+$/.test(path));

  const LOCATION = { lat: 46.3949826, lon: 7.8897949 };

  /** Shaped like the map view's call site: only the fulfilled branch
   *  applies a centre. */
  const settleLikeCallSite = (slug: string) =>
    fetchAccommodationLocation(slug).then(
      location => ({ applied: location ?? null, error: undefined as unknown }),
      (error: unknown) => ({ applied: null, error })
    );

  beforeEach(() => {
    __resetPlaceDetailEngine();
    setActivePinia(createPinia());
    fetchMock.mockReset();
    consumePrefetch.mockReset();
    consumePrefetch.mockReturnValue(null);
    vi.stubGlobal('navigator', { onLine: true });
  });

  it('centres a geoplace slug from the geoplace response — one request, none to the huts model', async () => {
    const { urls } = routedTransport({
      '/v1/geo/places/': {
        status: 200,
        body: {
          slug: 'baltscsac-6xpt4',
          name: 'Baltschiederklause SAC',
          domain: 'amenity',
          importance: 80,
          location: LOCATION,
        },
      },
      '/v1/huts/': { status: 200, body: { slug: 'x', location: { lat: 0, lon: 0 } } }, // must not be asked
    });

    await expect(fetchAccommodationLocation('baltscsac-6xpt4')).resolves.toEqual(LOCATION);
    expect(detailPaths(urls)).toEqual(['/v1/geo/places/baltscsac-6xpt4']);
  });

  it('still centres a hut slug via the hut endpoint (geoplace 404 → huts fallback)', async () => {
    const { urls } = routedTransport({
      '/v1/geo/places/': { status: 404, body: { code: 'not_found' } },
      '/v1/huts/': {
        status: 200,
        body: { slug: 'baltschiederklause', name: 'Baltschiederklause SAC', location: LOCATION },
      },
    });

    await expect(fetchAccommodationLocation('baltschiederklause')).resolves.toEqual(LOCATION);
    expect(detailPaths(urls)).toEqual([
      '/v1/geo/places/baltschiederklause',
      '/v1/huts/baltschiederklause',
    ]);
  });

  it('yields no centre when the lookup fails (non-404) — the centre-applying continuation never runs, the huts model is not consulted', async () => {
    const { urls } = routedTransport({
      '/v1/geo/places/': { status: 500, body: { code: 'server_error' } },
      '/v1/huts/': { status: 200, body: { slug: 'broken', location: LOCATION } }, // must not be asked
    });

    const outcome = await settleLikeCallSite('broken');

    expect(outcome.applied).toBeNull();
    expect(outcome.error).toBeInstanceOf(PlaceRequestError);
    expect((outcome.error as PlaceRequestError).placeError).toEqual({ kind: 'http', status: 500 });
    expect(detailPaths(urls)).toEqual(['/v1/geo/places/broken']);
  });

  it('yields no centre when the network is down (the default view stays, no crash)', async () => {
    const { urls } = routedTransport({
      '/v1/geo/places/': 'network',
      '/v1/huts/': { status: 200, body: { location: LOCATION } }, // must not be asked
    });

    const outcome = await settleLikeCallSite('offline');

    expect(outcome.applied).toBeNull();
    // The entry lets the fetch TypeError propagate; the engine's public
    // classifier is what reads it as unreachable (offline when navigator says so)
    expect(toPlaceError(outcome.error)).toEqual({ kind: 'unreachable' });
    expect(detailPaths(urls)).toEqual(['/v1/geo/places/offline']);
  });

  it('yields no centre for an unknown slug (both endpoints 404)', async () => {
    const notFound = { status: 404, body: { code: 'not_found' } };
    const { urls } = routedTransport({
      '/v1/geo/places/': notFound,
      '/v1/huts/': notFound,
    });

    const outcome = await settleLikeCallSite('nowhere');

    expect(outcome.applied).toBeNull();
    expect((outcome.error as PlaceRequestError).placeError).toEqual({ kind: 'http', status: 404 });
    expect(detailPaths(urls)).toEqual(['/v1/geo/places/nowhere', '/v1/huts/nowhere']);
  });

  it('resolves null (no centre) when the detail carries no location', async () => {
    routedTransport({
      '/v1/geo/places/': {
        status: 200,
        body: { slug: 'placeless', name: 'No Location', domain: 'amenity', importance: 1 },
      },
    });

    await expect(fetchAccommodationLocation('placeless')).resolves.toBeNull();
  });

  it('shares ONE detail request with the sheet when the sheet asked first (no duplicate)', async () => {
    const { urls, release } = routedTransport(
      {
        '/v1/geo/places/': {
          status: 200,
          body: {
            slug: 'shared-place',
            name: 'Shared',
            domain: 'amenity',
            importance: 1,
            location: LOCATION,
          },
        },
      },
      ['/v1/geo/places/']
    );

    const scope = effectScope();
    const sheet = scope.run(() => usePlace(ref('shared-place')))!;
    const lookup = fetchAccommodationLocation('shared-place');
    await vi.waitFor(() => expect(detailPaths(urls)).toHaveLength(1)); // joined the sheet's pending request
    await release();

    await vi.waitFor(() => expect(sheet.loading.value).toBe(false));
    await expect(lookup).resolves.toEqual(LOCATION);
    expect(sheet.place.value).toMatchObject({ slug: 'shared-place', location: LOCATION });
    expect(detailPaths(urls)).toHaveLength(1); // still the one request
    scope.stop();
  });

  it('shares ONE detail request with the sheet when the map view asked first (the sheet joins)', async () => {
    const { urls, release } = routedTransport(
      {
        '/v1/geo/places/': {
          status: 200,
          body: {
            slug: 'map-first',
            name: 'Map First',
            domain: 'amenity',
            importance: 1,
            location: LOCATION,
          },
        },
      },
      ['/v1/geo/places/']
    );

    const lookup = fetchAccommodationLocation('map-first');
    const scope = effectScope();
    const sheet = scope.run(() => usePlace(ref('map-first')))!;
    await vi.waitFor(() => expect(detailPaths(urls)).toHaveLength(1)); // the sheet joined the lookup's request
    await release();

    await vi.waitFor(() => expect(sheet.loading.value).toBe(false));
    await expect(lookup).resolves.toEqual(LOCATION);
    expect(sheet.place.value).toMatchObject({ slug: 'map-first', location: LOCATION });
    expect(detailPaths(urls)).toHaveLength(1);
    scope.stop();
  });

  it('keeps different places on separate requests', async () => {
    const { urls } = routedTransport({
      '/v1/geo/places/': {
        status: 200,
        body: { slug: 'a', name: 'A', domain: 'amenity', importance: 1, location: LOCATION },
      },
    });

    const lookups = Promise.all([fetchAccommodationLocation('a'), fetchAccommodationLocation('b')]);

    await expect(lookups).resolves.toEqual([LOCATION, LOCATION]);
    expect(detailPaths(urls)).toEqual(['/v1/geo/places/a', '/v1/geo/places/b']);
  });
});
