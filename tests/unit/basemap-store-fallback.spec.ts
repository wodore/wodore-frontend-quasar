// @vitest-environment happy-dom
//
// Basemap store — catalog refresh recovery for vanishing selections.
//
// The staging 2026-10 incident: a stale persisted layers snapshot
// booted onto wd-outdoor-base-mtk, whose style then 404'd ("No active
// map layer with slug"). The background catalog refresh returned a
// fresh layers list WITHOUT the slug — and the refresh skipped the
// re-apply block entirely, leaving no active basemap and a blank map
// until a reload rewrote the snapshot. The refresh must now switch to
// the catalog default when the active selection vanished, and keep
// the selection (without re-applying) when nothing changed.
import { describe, it, expect, vi, beforeAll, beforeEach, afterEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { MapCatalogLayer } from '@services/map-catalog';
import { classifyGpuTier, mapProfileForTier } from '@stores/map/basemap-store';
import { trackWhenUmamiReady } from '@services/analytics';

// Capture (not perform) the gpu-tier telemetry: the store under test
// calls trackWhenUmamiReady — the deferred-fire behavior itself is
// covered by analytics.spec.ts.
vi.mock('@services/analytics', () => ({
  default: vi.fn(),
  umamiOptedOut: () => false,
  trackWhenUmamiReady: vi.fn(),
}));

const API_HOST = 'https://hub.stg.wodore.com';

// ── Hoisted mock state (vi.mock factories run before the suite) ─────────
const { setStyleCalls, fakeMap, storageState, catalogResponse, mapEvents, fireMapEvent } =
  vi.hoisted(() => {
    const setStyleCalls: Array<{ style: unknown }> = [];
    // `once` listeners are recorded (not discarded) so tests can fire
    // map events — the live-refresh idle gate (idle-apply) waits for
    // 'idle' before swapping a changed basemap style.
    const mapEvents = new Map<string, Array<() => void>>();
    const fakeMap = {
      // The store applies basemaps via setStyle — recording the style
      // argument is the observable behavior under test.
      setStyle: (style: unknown) => setStyleCalls.push({ style }),
      on: () => {},
      once: (event: string, fn: () => void) => {
        mapEvents.set(event, [...(mapEvents.get(event) ?? []), fn]);
      },
      off: (event: string, fn: () => void) => {
        mapEvents.set(
          event,
          (mapEvents.get(event) ?? []).filter(f => f !== fn)
        );
      },
      getStyle: () => ({ layers: [] }),
    };
    const fireMapEvent = (event: string): void => {
      for (const fn of mapEvents.get(event) ?? []) fn();
    };
    return {
      setStyleCalls,
      fakeMap,
      mapEvents,
      fireMapEvent,
      storageState: new Map<string, unknown>(),
      catalogResponse: { layers: [] as MapCatalogLayer[] },
    };
  });

vi.mock('@indoorequal/vue-maplibre-gl', () => ({
  useMap: () => ({ map: fakeMap }),
}));

// Deterministic capable GPU → weak-GPU raster paths never engage. The
// hoisted promise is MUTABLE so the gpu-tier event tests can hang it
// (detect-timeout race) or vary the result per test — typed as the
// store's GpuTierResult so a detect-gpu FALLBACK/BLOCKLISTED shape fits.
const { detectGpuResult, DEFAULT_DETECT_RESULT } = vi.hoisted(() => {
  const DEFAULT_DETECT_RESULT: Promise<{
    tier: number;
    type?: string;
    gpu?: string | null;
    fps?: number;
    isMobile?: boolean;
  }> = Promise.resolve({ tier: 3, gpu: 'Test GPU', fps: 60 });
  return { detectGpuResult: { value: DEFAULT_DETECT_RESULT }, DEFAULT_DETECT_RESULT };
});
vi.mock('@pmndrs/detect-gpu', () => ({
  getGPUTier: () => detectGpuResult.value,
}));

vi.mock('quasar', async importOriginal => {
  const actual = await importOriginal<typeof import('quasar')>();
  return { ...actual, Notify: { create: () => {} } };
});

vi.mock('@services/storage', () => ({
  storageGet: (key: string) => (storageState.has(key) ? storageState.get(key) : null),
  storageSet: (key: string, value: unknown) => void storageState.set(key, value),
  storageHas: (key: string) => storageState.has(key),
  storageRemove: (key: string) => void storageState.delete(key),
}));

vi.mock('@services/locale', () => ({
  currentLocale: () => 'en',
  i18n: { global: { t: (key: string) => key, te: () => false } },
}));

vi.mock('@services/idle', () => ({ whenIdle: () => Promise.resolve() }));

vi.mock('@services/map-prewarm', () => ({
  prewarmCatalogStyles: () => {},
  prewarmStyleAssets: () => {},
  prewarmStyleGlyphs: () => {},
}));

// The catalog service: controlled layers response, cold boot (no
// persisted snapshot — the network answer is the only input).
vi.mock('@services/map-catalog', async importOriginal => {
  const actual = await importOriginal<typeof import('@services/map-catalog')>();
  return {
    ...actual,
    fetchMapCatalog: vi.fn(async () => ({
      data: catalogResponse.layers,
      count: catalogResponse.layers.length,
    })),
    loadPersistedLayers: () => null,
  };
});

// ── Deterministic style fetch ─────────────────────────────────────
// The staged boot path (prepareStagedStyle → loadStyleObject) fetches
// the style document via global fetch — without a stub every test does
// REAL network I/O to the staging host and the boot waitFor flakes with
// network latency (locally AND on CI). The stubbed style has nothing
// deferrable (no raster-dem/hillshade), so the splitter returns null
// and boot applies the style URL as-is — exactly the behavior the
// original assertions were written against.
const styleDoc = {
  version: 8,
  name: 'test-style',
  sources: { mtk: { type: 'vector', url: 'https://tiles.example.com/mtk.json' } },
  layers: [{ id: 'background', type: 'background' }],
};
vi.stubGlobal(
  'fetch',
  vi.fn(async () => ({ ok: true, json: async () => styleDoc }))
);

// ── Catalog fixtures ────────────────────────────────────────────────────

function layer(partial: Partial<MapCatalogLayer> & { slug: string }): MapCatalogLayer {
  return {
    role: 'basemap',
    name: partial.name ?? `Layer ${partial.slug}`,
    description: '',
    icon_url: null,
    icon_color: null,
    icon_badge: '',
    slot: null,
    order: 0,
    show: true,
    is_default: false,
    spec: 'high',
    style_url: `/v1/map/styles/${partial.slug}.json?spec=high`,
    modified: '2026-10-20T10:00:00.000Z',
    min_zoom: null,
    max_zoom: null,
    coverage_bbox: null,
    fallback_min_zoom: null,
    fallback: null,
    anchors: null,
    preview_url: null,
    config: null,
    interaction: null,
    parameters: [],
    categories: [],
    attributions: [],
    license: null,
    legend: null,
    ...partial,
  };
}

const MTK = () => layer({ slug: 'wd-outdoor-base-mtk', fallback: 'wd-outdoor-base-ofm', order: 1 });
const OFM = () => layer({ slug: 'wd-outdoor-base-ofm', show: false, order: 2 });
const HILL = () =>
  layer({ slug: 'wd-outdoor-base-mtk-hill', is_default: true, order: 0, name: 'Outdoor (relief)' });

const style = (slug: string) => `${API_HOST}/v1/map/styles/${slug}.json?spec=high`;

// ── Suite ───────────────────────────────────────────────────────────────

describe('basemap store — catalog refresh recovery', () => {
  let stores: typeof import('@stores/map/basemap-store');
  let warnSpy: ReturnType<typeof vi.spyOn>;
  // The tab-focus listener is a MODULE-LEVEL singleton that resolves
  // the ACTIVE pinia's store at event time (basemap-store) — so no
  // per-instance listeners pile up across tests and a dispatched
  // visibilitychange reaches exactly THIS test's store. (The previous
  // effectScope workaround never actually disposed anything: pinia
  // runs the setup in its own scope, vueuse bound the listener there,
  // and stale stores raced the hoisted fixtures across tests.)

  beforeAll(async () => {
    stores = await import('@stores/map/basemap-store');
  });

  beforeEach(async () => {
    setActivePinia(createPinia());
    setStyleCalls.length = 0;
    mapEvents.clear();
    storageState.clear();
    warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    // The user's saved selection is the layer the backend deactivates.
    storageState.set('basemapName', 'wd-outdoor-base-mtk');
    catalogResponse.layers = [HILL(), MTK(), OFM()];
    process.env.WODORE_API_HOST = API_HOST;
    stores.useBasemapStore();
    // Cold boot: the saved selection resolves from the catalog and is
    // applied exactly once.
    await vi.waitFor(() => expect(setStyleCalls.length).toBe(1), { timeout: 4000 });
    expect(setStyleCalls[0]!.style).toBe(style('wd-outdoor-base-mtk'));
  });

  afterEach(() => {
    warnSpy.mockRestore();
    delete process.env.WODORE_API_HOST;
  });

  it('keeps the active selection across an unchanged catalog refresh (no re-apply)', async () => {
    document.dispatchEvent(new Event('visibilitychange'));
    // Let the revalidation settle — same style URL → no second setStyle.
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(setStyleCalls.length).toBe(1);
    expect(storageState.get('basemapName')).toBe('wd-outdoor-base-mtk');
  });

  it('re-applies a changed style URL at map idle, not immediately (live refresh)', async () => {
    // Backend bumped the active basemap's style version (&v= token).
    // The tab-focus revalidation splices the new URL into the picker
    // immediately (menu-first) but the map-visible swap waits for the
    // idle gate — a hard setStyle mid-interaction is exactly what the
    // live-refresh design avoids.
    const bumped = { ...MTK(), style_url: `${MTK().style_url}&v=2` };
    catalogResponse.layers = [HILL(), bumped, OFM()];
    document.dispatchEvent(new Event('visibilitychange'));
    // Menu-first: the picker item carries the new immutable URL once
    // the refresh settled...
    await vi.waitFor(() =>
      expect(
        stores.useBasemapStore().basemaps.find(b => b.name === 'wd-outdoor-base-mtk')?.style
      ).toBe(style('wd-outdoor-base-mtk') + '&v=2')
    );
    // ...but nothing was re-applied yet — the idle gate holds (the
    // boot apply is still the only setStyle).
    expect(setStyleCalls.length).toBe(1);

    // Idle moment → the deferred swap applies the new style URL.
    fireMapEvent('idle');
    await vi.waitFor(() =>
      expect(setStyleCalls.at(-1)?.style).toBe(style('wd-outdoor-base-mtk') + '&v=2')
    );
    expect(setStyleCalls.length).toBe(2);
  });

  it('switches to the catalog default when the active selection vanished from the catalog', async () => {
    // Backend deactivated the layer — the fresh catalog drops the slug.
    catalogResponse.layers = [HILL(), OFM()];
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(
      () => expect(setStyleCalls.at(-1)?.style).toBe(style('wd-outdoor-base-mtk-hill')),
      // Loaded CI runners need more than the 1s default for the
      // visibilitychange → refresh → fallback chain.
      { timeout: 4000 }
    );
    expect(warnSpy).toHaveBeenCalledWith(
      expect.stringContaining("no longer in the catalog - switching to 'wd-outdoor-base-mtk-hill'")
    );
    // Persisted: the dead selection must not walk the same dead path
    // at the next boot.
    expect(storageState.get('basemapName')).toBe('wd-outdoor-base-mtk-hill');
    // The picker list carries an active default afterwards.
    const active = stores
      .useBasemapStore()
      .basemaps.filter(b => b.active)
      .map(b => b.name);
    expect(active).toEqual(['wd-outdoor-base-mtk-hill']);
  });

  it('falls back to the first remaining basemap when the default vanished too', async () => {
    // Even the default slug left the catalog — the terminal answer is
    // the order-first remaining basemap (same terminal as boot).
    catalogResponse.layers = [
      layer({ slug: 'wd-outdoor-base-ofm-hill', show: false, order: 1 }),
      OFM(),
    ];
    document.dispatchEvent(new Event('visibilitychange'));
    await vi.waitFor(
      () => expect(setStyleCalls.at(-1)?.style).toBe(style('wd-outdoor-base-ofm-hill')),
      { timeout: 4000 }
    );
  });
});

describe('classifyGpuTier — render-profile buckets (shared with the gpu-tier Umami event)', () => {
  // The classification is the single vocabulary behind
  // mapProfileForTier, shouldUseRaster AND the `gpu-tier` analytics
  // event — what gets reported is exactly what the renderer decided.
  // All fallback buckets (non-WebGL, software renderer, unidentifiable
  // GPU, detection failure incl. the detect-timeout race) must stay
  // distinguishable. tier < 0 is decided FIRST — main's capable-failure
  // doctrine: never treat failed detection as weak hardware.

  it('non-webgl: WEBGL_UNSUPPORTED (tier -1), even with a stale gpu string', () => {
    expect(classifyGpuTier({ tier: -1, type: 'WEBGL_UNSUPPORTED' })).toBe('non-webgl');
    expect(classifyGpuTier({ tier: -1, type: 'WEBGL_UNSUPPORTED', gpu: 'stale cache' })).toBe(
      'non-webgl'
    );
  });

  it('detection-failed: every other tier<0 outcome — blocklisted, timeout fallback, fetch failure', () => {
    expect(classifyGpuTier({ tier: -1, type: 'BLOCKLISTED', gpu: 'PowerVR Rogue' })).toBe(
      'detection-failed'
    );
    // the store's GPU-detect timeout race resolves this shape (never cached)
    expect(classifyGpuTier({ tier: -1, type: 'FALLBACK' })).toBe('detection-failed');
    expect(classifyGpuTier({ tier: -1, type: 'BENCHMARK_FETCH_FAILED' })).toBe('detection-failed');
  });

  it('no-gpu-name: tier ≥ 0 without a renderer string', () => {
    expect(classifyGpuTier({ tier: 1, type: 'BENCHMARK' })).toBe('no-gpu-name');
    expect(classifyGpuTier({ tier: 3, type: 'FALLBACK', gpu: null })).toBe('no-gpu-name');
    // the trimmed cached shape ({ tier }) classifies the same way
    expect(classifyGpuTier({ tier: 2 })).toBe('no-gpu-name');
  });

  it('software-renderer: known software rasterizers', () => {
    expect(classifyGpuTier({ tier: 3, gpu: 'ANGLE (Google, Vulkan SwiftShader)' })).toBe(
      'software-renderer'
    );
    expect(classifyGpuTier({ tier: 0, gpu: 'llvmpipe (Mesa)' })).toBe('software-renderer');
  });

  it('weak / medium / high by tier', () => {
    expect(classifyGpuTier({ tier: 0, gpu: 'Mali-400' })).toBe('weak');
    expect(classifyGpuTier({ tier: 1, gpu: 'Adreno 505' })).toBe('weak');
    expect(classifyGpuTier({ tier: 2, gpu: 'Iris Plus' })).toBe('medium');
    expect(classifyGpuTier({ tier: 3, gpu: 'RTX 4080' })).toBe('high');
  });

  it('software names match case-insensitively', () => {
    expect(classifyGpuTier({ tier: 3, gpu: 'SwiftShader' })).toBe('software-renderer');
  });
});

describe('mapProfileForTier — class → render profile table (refactor lock)', () => {
  // Pins the switch mapping after the classifyGpuTier refactor. dpr=3
  // exercises every Math.min cap. ONE deliberate unification vs the
  // historical inline branches: tier<0 WITHOUT a gpu string (benchmark
  // fetch failed, detect timeout) now gets the CAPABLE detection-failed
  // profile — the old !gpu-first order gave it LOWEST while
  // shouldUseRaster already treated it as vector. The timeout shape is
  // never cached, so the cache-fed mapProfileForTier callers rarely
  // see it at all.
  const dpr = 3;
  const LOWEST = {
    pixelRatio: 1,
    fadeDuration: 0,
    maxTileCacheSize: 100,
    maxParallelImageRequests: 8,
  };
  const CAPABLE = {
    pixelRatio: 2, // min(3, 2)
    fadeDuration: 0,
    maxTileCacheSize: 100,
    maxParallelImageRequests: 8,
  };

  it('null (first visit, no cached tier) → HIGH defaults', () => {
    expect(mapProfileForTier(null, dpr)).toEqual({
      pixelRatio: 3,
      fadeDuration: 300,
      maxTileCacheSize: 400,
      maxParallelImageRequests: 32,
    });
  });

  it('degraded buckets → lowest-spec profile', () => {
    // non-webgl, no-gpu-name (incl. the trimmed cached {tier} shape),
    // software-renderer — all cap at pixelRatio 1
    expect(mapProfileForTier({ tier: -1, type: 'WEBGL_UNSUPPORTED' }, dpr)).toEqual(LOWEST);
    expect(mapProfileForTier({ tier: 2 }, dpr)).toEqual(LOWEST);
    expect(mapProfileForTier({ tier: 3, gpu: 'ANGLE (Google, Vulkan SwiftShader)' }, dpr)).toEqual(
      LOWEST
    );
  });

  it('detection-failed (named, timeout, fetch-failed) → the capable profile', () => {
    expect(mapProfileForTier({ tier: -1, gpu: 'PowerVR Rogue', type: 'BLOCKLISTED' }, dpr)).toEqual(
      CAPABLE
    );
    expect(mapProfileForTier({ tier: -1, type: 'FALLBACK' }, dpr)).toEqual(CAPABLE);
    expect(mapProfileForTier({ tier: -1, type: 'BENCHMARK_FETCH_FAILED' }, dpr)).toEqual(CAPABLE);
  });

  it('weak / medium / high → their historical profiles', () => {
    expect(mapProfileForTier({ tier: 1, gpu: 'Adreno 505' }, dpr)).toEqual({
      pixelRatio: 1.5, // min(3, 1.5)
      fadeDuration: 0,
      maxTileCacheSize: 100,
      maxParallelImageRequests: 8,
    });
    expect(mapProfileForTier({ tier: 2, gpu: 'Iris Plus' }, dpr)).toEqual({
      pixelRatio: 2, // min(3, 2)
      fadeDuration: 300,
      maxTileCacheSize: 200,
      maxParallelImageRequests: 16,
    });
    expect(mapProfileForTier({ tier: 3, gpu: 'RTX 4080' }, dpr)).toEqual({
      pixelRatio: 3, // uncapped
      fadeDuration: 300,
      maxTileCacheSize: 400,
      maxParallelImageRequests: 32,
    });
  });
});

describe('basemap store — gpu-tier Umami event (runBasemapInit wiring)', () => {
  let stores: typeof import('@stores/map/basemap-store');

  beforeAll(async () => {
    stores = await import('@stores/map/basemap-store');
  });

  const bootStore = () => {
    stores.useBasemapStore();
  };

  beforeEach(() => {
    setActivePinia(createPinia());
    setStyleCalls.length = 0;
    storageState.clear();
    detectGpuResult.value = DEFAULT_DETECT_RESULT;
    vi.mocked(trackWhenUmamiReady).mockClear();
    catalogResponse.layers = [HILL()];
    process.env.WODORE_API_HOST = API_HOST;
  });

  afterEach(() => {
    delete process.env.WODORE_API_HOST;
    // the hardware-probe tests below stub the WebGL2 context
    vi.restoreAllMocks();
    window.location.href = 'http://localhost/';
  });

  /** Stub the ONE WebGL2 context the hardware probe reads (happy-dom
   *  has none — an un-stubbed canvas reads as "no WebGL2", i.e. weak).
   *  happy-dom's navigator reports 8 cores, so the probe's outcome
   *  hinges on the context: 16384-texture WebGL2 = a capable desktop. */
  const stubWebgl2 = (capable: boolean, renderer = 'Brave'): void => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        (capable
          ? {
              MAX_TEXTURE_SIZE: 3379,
              getParameter: (p: number) => (p === 3379 ? 16384 : p === 37446 ? renderer : null),
              getExtension: (name: string) =>
                name === 'WEBGL_debug_renderer_info'
                  ? { UNMASKED_RENDERER_WEBGL: 37446 }
                  : name === 'WEBGL_lose_context'
                    ? { loseContext: () => {} }
                    : null,
            }
          : null) as WebGL2RenderingContext | null
    );
  };

  const eventCall = async (timeout = 4000): Promise<[string, Record<string, unknown>]> => {
    await vi.waitFor(() => expect(trackWhenUmamiReady).toHaveBeenCalledTimes(1), { timeout });
    return vi.mocked(trackWhenUmamiReady).mock.calls[0]! as [string, Record<string, unknown>];
  };

  it('cached high tier: reports the bucket fields, never the raw gpu string', async () => {
    storageState.set('gpuTier', {
      tier: 3,
      gpu: 'Test GPU',
      type: 'BENCHMARK',
      fps: 60,
      isMobile: false,
    });
    storageState.set('gpuTierTime', Date.now());
    bootStore();
    const [name, data] = await eventCall();
    expect(name).toBe('gpu-tier');
    expect(data).toMatchObject({
      tier: 3,
      type: 'BENCHMARK',
      classification: 'high',
      spec: 'high',
      raster: false,
      source: 'cached',
      fps: 60,
      isMobile: false,
    });
    // privacy (review decision): the unmasked renderer string is a
    // fingerprinting vector — it must not be transmitted
    expect(data).not.toHaveProperty('gpu');
    expect(data).not.toHaveProperty('override');
    // present (value is environment-dependent: happy-dom has no WebGL)
    expect(typeof data.webgl2).toBe('boolean');
  });

  it('fresh detection: source=detected, optional keys absent from the tier are omitted', async () => {
    // no cached tier → the getGPUTier mock runs; it returns neither
    // `type` nor `isMobile` — those keys must be ABSENT, not undefined
    bootStore();
    const [name, data] = await eventCall();
    expect(name).toBe('gpu-tier');
    expect(data).toMatchObject({
      tier: 3,
      classification: 'high',
      source: 'detected',
      raster: false,
      spec: 'high',
      fps: 60,
    });
    expect(data).not.toHaveProperty('type');
    expect(data).not.toHaveProperty('isMobile');
    expect(data).not.toHaveProperty('gpu');
  });

  it('cached detection failure: treated as capable (detection-failed → vector, spec high)', async () => {
    // tier < 0 with a NAMED gpu — main's doctrine: a failed detection
    // is NOT weak hardware; raster must stay off (Leaflet-vs-MapLibre
    // and the render profile follow the same capable treatment).
    storageState.set('gpuTier', { tier: -1, gpu: 'PowerVR Rogue GE8320', type: 'BLOCKLISTED' });
    storageState.set('gpuTierTime', Date.now());
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({
      tier: -1,
      type: 'BLOCKLISTED',
      classification: 'detection-failed',
      spec: 'high',
      raster: false,
      source: 'cached',
    });
  });

  it('cached weak tier: raster path engaged (weak → spec low)', async () => {
    storageState.set('gpuTier', { tier: 1, gpu: 'Adreno 505', type: 'BENCHMARK' });
    storageState.set('gpuTierTime', Date.now());
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({
      tier: 1,
      classification: 'weak',
      spec: 'low',
      raster: true,
      source: 'cached',
    });
  });

  // ── Unidentified GPU → hardware probe (owner's desktop Brave, 2026-12) ──
  // detect-gpu's real answer for Brave's masked renderer "Brave":
  // { tier: 1, type: 'FALLBACK', gpu: 'brave (Brave)' } — tier 1 is its
  // default for an off-table GPU, not a measurement. Read as weak it put
  // a capable machine on the raster path; the probe decides instead.
  const BRAVE_FALLBACK = { tier: 1, type: 'FALLBACK', gpu: 'brave (Brave)', isMobile: false };

  it('Brave-masked renderer on capable hardware: probe-first → tier 2, vector, cached (source=probe-first)', async () => {
    // perf/first-visit-boot: the probe decides BEFORE detect-gpu's
    // benchmark table downloads — the event fires without awaiting it.
    detectGpuResult.value = new Promise(() => {}); // never resolves: must not be awaited
    stubWebgl2(true);
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({
      tier: 2,
      type: 'HARDWARE_PROBE',
      classification: 'medium',
      spec: 'high',
      raster: false,
      source: 'probe-first',
      webgl2: true,
    });
    // the PROBE verdict is what gets cached (not detect-gpu's default),
    // so the next visit consumes it without re-probing
    expect(storageState.get('gpuTier')).toEqual({
      tier: 2,
      type: 'HARDWARE_PROBE',
      gpu: 'Brave',
    });
    expect(typeof storageState.get('gpuTierTime')).toBe('number');
  });

  it('Brave-masked renderer without WebGL2: probe → tier 1, raster, cached too (a decision, not a default)', async () => {
    detectGpuResult.value = Promise.resolve(BRAVE_FALLBACK);
    stubWebgl2(false);
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({
      tier: 1,
      type: 'HARDWARE_PROBE',
      classification: 'weak',
      spec: 'low',
      raster: true,
      source: 'probe',
      webgl2: false,
    });
    expect(storageState.get('gpuTier')).toMatchObject({ tier: 1, type: 'HARDWARE_PROBE' });
  });

  it('a measured weak tier lands in the CACHE for the next visit; this session boots on the probe (probe-first)', async () => {
    // perf/first-visit-boot: on a cold cache the probe's verdict boots
    // the map (capable → vector) without waiting for the benchmark table;
    // detect-gpu's MEASURED weak tier is written to the cache by the
    // background fetch, so the NEXT visit takes the raster path.
    const measured = {
      tier: 1,
      type: 'BENCHMARK',
      gpu: 'qualcomm adreno 505',
      fps: 15,
      isMobile: true,
    };
    detectGpuResult.value = Promise.resolve(measured);
    stubWebgl2(true);
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({
      tier: 2,
      type: 'HARDWARE_PROBE',
      classification: 'medium',
      raster: false,
      source: 'probe-first',
    });
    await vi.waitFor(() => expect(storageState.get('gpuTier')).toEqual(measured));
  });

  it('SwiftShader (headless harness) stays on the raster path even with capable-looking signals', async () => {
    // The probe reads the unmasked renderer: a known software rasterizer
    // takes the raster path immediately (probe-first, no benchmark
    // download); detect-gpu's BLOCKLISTED verdict refines the cache.
    const blocklisted = { tier: 0, type: 'BLOCKLISTED', gpu: 'swiftshader' };
    detectGpuResult.value = Promise.resolve(blocklisted);
    stubWebgl2(
      true,
      'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)'
    );
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({
      tier: 0,
      type: 'HARDWARE_PROBE',
      classification: 'software-renderer',
      spec: 'low',
      raster: true,
      source: 'probe-first',
    });
    await vi.waitFor(() => expect(storageState.get('gpuTier')).toEqual(blocklisted));
  });

  it("a stale pre-probe cache entry (detect-gpu's FALLBACK tier 1) is re-probed and overwritten", async () => {
    // the owner's browser already holds this entry from before the fix
    storageState.set('gpuTier', BRAVE_FALLBACK);
    storageState.set('gpuTierTime', Date.now());
    stubWebgl2(true);
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({ tier: 2, type: 'HARDWARE_PROBE', raster: false, source: 'probe' });
    expect(storageState.get('gpuTier')).toEqual({
      ...BRAVE_FALLBACK,
      tier: 2,
      type: 'HARDWARE_PROBE',
    });
  });

  it('a cached probe verdict is consumed as-is (source=cached, no re-probe)', async () => {
    storageState.set('gpuTier', { ...BRAVE_FALLBACK, tier: 2, type: 'HARDWARE_PROBE' });
    storageState.set('gpuTierTime', Date.now());
    // hardware now reads as weak — irrelevant until the 2-day window lapses
    stubWebgl2(false);
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({
      tier: 2,
      type: 'HARDWARE_PROBE',
      classification: 'medium',
      raster: false,
      source: 'cached',
    });
    expect(storageState.get('gpuTier')).toMatchObject({ tier: 2, type: 'HARDWARE_PROBE' });
  });

  it('?gpuTier=1 override still wins over a probed-capable result (resolve runs before the override)', async () => {
    window.location.href = 'http://localhost/?gpuTier=1';
    detectGpuResult.value = Promise.resolve(BRAVE_FALLBACK);
    stubWebgl2(true);
    bootStore();
    const [, data] = await eventCall();
    expect(data).toMatchObject({
      tier: 1,
      classification: 'weak',
      raster: true,
      source: 'override',
      override: 1,
    });
  });

  it(
    'detection timeout: capable timeout fallback (source=timeout, detection-failed, vector)',
    { timeout: 12_000 },
    async () => {
      // A hung benchmark fetch (unpkg unreachable) trips the 3.5s
      // GPU-detect timeout race → {tier:-1, type:'FALLBACK'}, uncached.
      detectGpuResult.value = new Promise(() => {});
      bootStore();
      const [, data] = await eventCall(9000);
      expect(data).toMatchObject({
        tier: -1,
        type: 'FALLBACK',
        classification: 'detection-failed',
        source: 'timeout',
        raster: false,
        spec: 'high',
      });
      // the timeout fallback is never cached
      expect(storageState.has('gpuTier')).toBe(false);
    }
  );
});
