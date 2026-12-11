// @vitest-environment happy-dom
//
// Regression tests for the hut-image fetch loop.
//
// useMediaImages used to fire its fetch inline in a watchEffect. Starting a
// request runs the API client's loading middleware, which increments the
// shared reactive request counter (`activeCount.value++` in
// useRequestProgress — a read+write). Inside a watchEffect that read turned
// the counter into a dependency of the effect, so every increment
// re-triggered the effect and refetched endlessly (continuous
// /v1/geo/images/hut/{slug} requests, gallery never settled).
//
// These tests exercise the REAL middleware chain by faking only the
// openapi-fetch transport: the counter increments really happen, so the old
// pattern makes the call counts explode while the fixed watch-based
// composable performs exactly one request per source change.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { computed, effectScope, nextTick, ref } from 'vue';
import { createPinia, setActivePinia } from 'pinia';
import type { Middleware, MiddlewareCallbackParams } from 'openapi-fetch';

// Minimal auth store stub: the client's auth middleware only reads
// access_token; a full oidc store is unnecessary here.
vi.mock('@stores/auth-store', () => ({
  useAuthStore: () => ({ access_token: '' }),
}));

// Controllable reactive locale for the refetch-on-language-change contract.
vi.mock('@services/locale', async () => {
  const { ref } = await import('vue');
  const locale = ref<'de' | 'en'>('en');
  return {
    currentLocale: () => locale.value,
    __setLocaleForTests: (value: 'de' | 'en') => {
      locale.value = value;
    },
  };
});

/** Shared fake-client state (reset per test in beforeEach). */
const fake = vi.hoisted(() => ({
  getCalls: [] as string[],
  middlewares: [] as Middleware[],
}));

vi.mock('openapi-fetch', () => ({
  default: () => ({
    use: (middleware: Middleware) => {
      fake.middlewares.push(middleware);
    },
    async GET(url: string, opts: { params?: { path?: Record<string, string> } }) {
      // Substitute every path template ({hut_slug}, {place_slug}, …)
      const params = opts?.params?.path ?? {};
      const concrete = url.replace(/\{[^}]+\}/g, name => params[name.slice(1, -1)] ?? '');
      const request = new Request(`https://api.test${concrete}`);
      fake.getCalls.push(request.url);
      // What openapi-fetch hands its middlewares (the real ones registered
      // by the client read request/response only — never `options`).
      const callbackParams = (): MiddlewareCallbackParams => ({
        request,
        schemaPath: url,
        params: { path: params },
        id: String(fake.getCalls.length),
        options: {} as MiddlewareCallbackParams['options'],
      });
      for (const middleware of fake.middlewares) {
        if (middleware.onRequest) {
          await middleware.onRequest(callbackParams());
        }
      }
      for (const middleware of fake.middlewares) {
        if (middleware.onResponse) {
          await middleware.onResponse({ ...callbackParams(), response: new Response() });
        }
      }
      return { data: imageCollection(), error: undefined };
    },
  }),
}));

/** One-feature GeoJSON collection matching the API response shape. */
function imageCollection() {
  return {
    type: 'FeatureCollection',
    features: [
      {
        type: 'Feature',
        geometry: { type: 'Point', coordinates: [8.1, 46.58] },
        properties: {
          provider: { slug: 'wikicommons', name: 'WikiCommons', url: null, icon: null },
          source_id: 'wikicommons:File:Hut.jpg',
          attribution: { short: 'X', full: 'X' },
          license: { name: 'CC', slug: 'cc', url: null },
          author: { name: 'a', url: null },
          urls: {
            square: { xs: 'sq-xs', sm: 'sq-sm', md: 'sq-md', lg: 'sq-lg', xl: 'sq-xl' },
            landscape: {
              xs: 'la-xs',
              sm: 'la-sm',
              md: 'la-md',
              lg: 'la-lg',
              xl: 'la-xl',
            },
            portrait: { xs: 'po-xs', sm: 'po-sm', md: 'po-md', lg: 'po-lg', xl: 'po-xl' },
            original: { raw: 'r', proxy: 'p' },
          },
          sizes: { raw: { width: 4000, height: 3000 } },
          // Backend default: aspect-correct gray gradient placeholder hashes
          thumbhashes: {
            thumb_square: 'IQgGBwB4eIiPiId4iJiIeIh4BwAAAAAA',
            thumb_landscape: 'IQgGBYB4eHiPiIeIiJiIdwAAAAAA',
            thumb_portrait: 'IQgGBQB4eI+HeIiIh4eIdwAAAAAA',
            preview_square: 'IQgGBwB4eIiPiId4iJiIeIh4BwAAAAAA',
            preview_landscape: 'IQgGBYB4eHiPiIeIiJiIdwAAAAAA',
            preview_portrait: 'IQgGBQB4eI+HeIiIh4eIdwAAAAAA',
          },
          is_portrait: false,
          image_type: 'flat',
          distance_m: 0,
        },
      },
    ],
    metadata: { total: 1 },
  };
}

/** Let all pending microtasks/scheduler jobs settle before asserting. */
async function settle() {
  for (let i = 0; i < 5; i++) {
    await nextTick();
    await Promise.resolve();
  }
  await new Promise(resolve => setTimeout(resolve, 10));
}

describe('useMediaImages', () => {
  beforeEach(() => {
    fake.getCalls = [];
    fake.middlewares = [];
    setActivePinia(createPinia());
  });

  it('fetches hut images exactly once per slug (no refetch loop)', async () => {
    const { useHutImages } = await import('@composables/useHutImages');
    const scope = effectScope();
    scope.run(() => {
      const { images, loading } = useHutImages(ref('schreckhorn'));
      expect(loading.value).toBe(true);
      return { images };
    });

    await settle();

    expect(fake.getCalls.filter(url => url.includes('/geo/images/hut/'))).toHaveLength(1);
    scope.stop();
  });

  it('refetches once when the UI language changes', async () => {
    const localeService = (await import('@services/locale')) as unknown as {
      __setLocaleForTests: (value: 'de' | 'en') => void;
    };
    const { useHutImages } = await import('@composables/useHutImages');
    const scope = effectScope();
    scope.run(() => useHutImages(ref('schreckhorn')));

    await settle();
    expect(fake.getCalls).toHaveLength(1);

    localeService.__setLocaleForTests('de');
    await settle();
    expect(fake.getCalls).toHaveLength(2);

    // No further spontaneous refetches
    await settle();
    expect(fake.getCalls).toHaveLength(2);
    scope.stop();
  });

  it('refetches when the slug changes', async () => {
    const { useHutImages } = await import('@composables/useHutImages');
    const slug = ref('schreckhorn');
    const scope = effectScope();
    scope.run(() => useHutImages(computed(() => slug.value)));

    await settle();
    expect(fake.getCalls).toHaveLength(1);

    slug.value = 'aarbiwak';
    await settle();
    expect(fake.getCalls).toHaveLength(2);
    expect(fake.getCalls[1]).toContain('aarbiwak');
    scope.stop();
  });
});

// The accommodation sheet's gallery: geoplace-backed places read the
// unified place images endpoint, hut-backed ones the hut endpoint — the
// payload's `source` decides, and nothing is fetched before it is known
// (owner 2026-12: geoplaces become the only source for accommodations;
// the hut endpoint 404s for geoplace slugs and vice versa).
describe('useAccommodationImages', () => {
  type Target = { slug: string; source?: 'geoplace' | 'huts' } | null;

  beforeEach(() => {
    fake.getCalls = [];
    fake.middlewares = [];
    setActivePinia(createPinia());
  });

  it('reads the place images endpoint for geoplace-backed places (never the hut one)', async () => {
    const { useAccommodationImages } = await import('@composables/useHutImages');
    const scope = effectScope();
    const { images, loading } = scope.run(() =>
      useAccommodationImages(ref<Target>({ slug: 'baltscsac-6xpt4', source: 'geoplace' }))
    )!;

    await settle();

    expect(fake.getCalls).toHaveLength(1);
    expect(fake.getCalls[0]).toContain('/geo/images/place/baltscsac-6xpt4');
    expect(fake.getCalls.some(url => url.includes('/geo/images/hut/'))).toBe(false);
    expect(images.value).toHaveLength(1);
    expect(loading.value).toBe(false);
    scope.stop();
  });

  it('keeps the hut images endpoint for hut-backed places', async () => {
    const { useAccommodationImages } = await import('@composables/useHutImages');
    const scope = effectScope();
    scope.run(() => useAccommodationImages(ref<Target>({ slug: 'aarbiwak', source: 'huts' })));

    await settle();

    expect(fake.getCalls).toHaveLength(1);
    expect(fake.getCalls[0]).toContain('/geo/images/hut/aarbiwak');
    expect(fake.getCalls.some(url => url.includes('/geo/images/place/'))).toBe(false);
    scope.stop();
  });

  it('fetches nothing until the source is known, then follows it (deep link without a tile seed)', async () => {
    const { useAccommodationImages } = await import('@composables/useHutImages');
    const target = ref<Target>(null);
    const scope = effectScope();
    scope.run(() => useAccommodationImages(target));

    await settle();
    expect(fake.getCalls).toHaveLength(0);

    target.value = { slug: 'baltscsac-6xpt4', source: 'geoplace' };
    await settle();
    expect(fake.getCalls).toHaveLength(1);
    expect(fake.getCalls[0]).toContain('/geo/images/place/baltscsac-6xpt4');
    scope.stop();
  });

  it('switches endpoint when the payload corrects the seed (exactly one request per source)', async () => {
    const { useAccommodationImages } = await import('@composables/useHutImages');
    const target = ref<Target>({ slug: 'baltscsac-6xpt4', source: 'huts' });
    const scope = effectScope();
    scope.run(() => useAccommodationImages(target));

    await settle();
    expect(fake.getCalls).toHaveLength(1);
    expect(fake.getCalls[0]).toContain('/geo/images/hut/');

    target.value = { slug: 'baltscsac-6xpt4', source: 'geoplace' };
    await settle();
    expect(fake.getCalls).toHaveLength(2);
    expect(fake.getCalls[1]).toContain('/geo/images/place/baltscsac-6xpt4');
    scope.stop();
  });
});
