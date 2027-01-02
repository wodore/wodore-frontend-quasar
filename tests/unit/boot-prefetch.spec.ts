// @vitest-environment happy-dom
//
// First-visit boot prefetch (services/boot-prefetch + the style-prefetch
// slot in services/map-catalog) — perf/first-visit-boot. The first visit's
// critical path was strictly serial (map mount → GPU benchmark table →
// catalog → basemap style → tiles); the prefetch starts the catalog and the
// default basemap's style document at app boot, in parallel with the map
// mount. Pinned here: WHEN it prefetches (cold first visit only, probe
// verdict known) and that the stores' later fetches adopt the prefetched
// document instead of downloading it again.
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

const storageState = new Map<string, unknown>();
vi.mock('@services/storage', () => ({
  storageGet: (key: string) => storageState.get(key) ?? null,
  storageSet: (key: string, value: unknown) => storageState.set(key, value),
  storageRemove: (key: string) => storageState.delete(key),
  storageHas: (key: string) => storageState.has(key),
  storageClear: () => storageState.clear(),
}));
vi.mock('@services/locale', () => ({ currentLocale: () => 'de' }));
vi.mock('@clients/index', () => ({
  clientWodore: { GET: vi.fn() },
}));
vi.mock('@services/boot-timeline', () => ({ bootMark: vi.fn(), bootDebug: vi.fn() }));

import { clientWodore } from '@clients/index';
import {
  bootOverlayStylePath,
  bootStylePrefetchCovers,
  bootStylePath,
  clearMapCatalogCache,
  fetchMapStyle,
  prefetchBootStyle,
  resetBootStylePrefetch,
  styleUrlKey,
} from '@services/map-catalog';
import { planBootPrefetch, resetBootPrefetch, runBootPrefetch } from '@services/boot-prefetch';
import { storageGet } from '@services/storage';

const API = 'https://hub.example';
const STYLE_PATH = '/v1/map/styles/wd-outdoor-base-mtk-hill.json?spec=high';
const styleDoc = { version: 8, sources: {}, layers: [{ id: 'a', type: 'background' }] };

/** WebGL2 stub for the synchronous hardware probe (happy-dom has no GL). */
function stubWebgl2(capable: boolean): void {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
    () =>
      (capable
        ? {
            MAX_TEXTURE_SIZE: 3379,
            getParameter: (p: number) => (p === 3379 ? 16384 : null),
            getExtension: (name: string) =>
              name === 'WEBGL_lose_context' ? { loseContext: () => {} } : null,
          }
        : null) as unknown as WebGL2RenderingContext
  );
}

describe('styleUrlKey — the version token is not part of a document identity', () => {
  it('drops only the v param', () => {
    expect(styleUrlKey(`${API}/v1/map/styles/x.json?spec=high&v=abc`)).toBe(
      `${API}/v1/map/styles/x.json?spec=high`
    );
    expect(styleUrlKey(`${API}/v1/map/styles/x.json?v=abc`)).toBe(`${API}/v1/map/styles/x.json`);
    expect(styleUrlKey(`${API}/v1/map/styles/x.json?spec=high`)).toBe(
      `${API}/v1/map/styles/x.json?spec=high`
    );
    expect(styleUrlKey(`${API}/v1/map/styles/x.json`)).toBe(`${API}/v1/map/styles/x.json`);
  });

  it('bootStylePath is the version-less default basemap document for a spec', () => {
    expect(bootStylePath('high')).toBe(STYLE_PATH);
    expect(bootStylePath('low')).toBe('/v1/map/styles/wd-outdoor-base-mtk-hill.json?spec=low');
    expect(bootOverlayStylePath('huts')).toBe(
      '/v1/map/styles/huts.json?spec=medium&mode=tokenized'
    );
  });
});

describe('fetchMapStyle — adopting the boot prefetch', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    resetBootStylePrefetch();
    storageState.clear();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => styleDoc }));
  });
  afterEach(() => vi.unstubAllGlobals());

  it('the prefetched document answers the catalog URL that differs only in v — no second download', async () => {
    prefetchBootStyle(`${API}${STYLE_PATH}`);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe(`${API}${STYLE_PATH}`);
    expect(bootStylePrefetchCovers(`${API}${STYLE_PATH}&v=d2a6ff983a60`)).toBe(true);

    const doc = await fetchMapStyle(
      `${API}${STYLE_PATH}&v=d2a6ff983a60`,
      'wd-outdoor-base-mtk-hill'
    );
    expect(doc).toEqual(styleDoc);
    expect(fetchMock).toHaveBeenCalledTimes(1); // adopted, not fetched
  });

  it('one-shot: a later catalog with a NEW v is a new document and goes to the network (live refresh intact)', async () => {
    prefetchBootStyle(`${API}${STYLE_PATH}`);
    await fetchMapStyle(`${API}${STYLE_PATH}&v=old`);
    await fetchMapStyle(`${API}${STYLE_PATH}&v=new`);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[1]![0])).toContain('v=new');
    expect(bootStylePrefetchCovers(`${API}${STYLE_PATH}&v=other`)).toBe(false);
  });

  it('a different document (other slug or spec) never adopts the prefetch', async () => {
    prefetchBootStyle(`${API}${STYLE_PATH}`);
    await fetchMapStyle(`${API}/v1/map/styles/world-topo.json?spec=high&v=1`);
    await fetchMapStyle(`${API}/v1/map/styles/wd-outdoor-base-mtk-hill.json?spec=low&v=1`);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('a failed prefetch is not served twice: the next fetch retries for real', async () => {
    fetchMock.mockImplementationOnce(async () => ({ ok: false, status: 503 }));
    prefetchBootStyle(`${API}${STYLE_PATH}`);
    await expect(fetchMapStyle(`${API}${STYLE_PATH}&v=1`)).rejects.toThrow(/503/);
    await expect(fetchMapStyle(`${API}${STYLE_PATH}&v=1`)).resolves.toEqual(styleDoc);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });
});

describe('planBootPrefetch — pure decision', () => {
  it('cold first visit + capable probe → prefetch for spec=high, plus the default-active overlays', () => {
    expect(
      planBootPrefetch({
        hasPersistedLayers: false,
        savedBasemap: null,
        verdict: 'probe-capable',
        defaultActiveOverlaySlugs: ['huts'],
      })
    ).toEqual({ spec: 'high', verdict: 'probe-capable', activeOverlaySlugs: ['huts'] });
  });

  it('software rasterizer → the raster variants (spec=low)', () => {
    expect(
      planBootPrefetch({
        hasPersistedLayers: false,
        savedBasemap: undefined,
        verdict: 'software',
        defaultActiveOverlaySlugs: [],
      })
    ).toEqual({ spec: 'low', verdict: 'software', activeOverlaySlugs: [] });
  });

  it('defer (below the bar): detect-gpu decides the spec — no guess is downloaded', () => {
    expect(
      planBootPrefetch({
        hasPersistedLayers: false,
        savedBasemap: null,
        verdict: 'defer',
        defaultActiveOverlaySlugs: ['huts'],
      })
    ).toBeNull();
  });

  it('warm boot (persisted layers snapshot): the catalog is in hand already', () => {
    expect(
      planBootPrefetch({
        hasPersistedLayers: true,
        savedBasemap: null,
        verdict: 'probe-capable',
        defaultActiveOverlaySlugs: ['huts'],
      })
    ).toBeNull();
  });

  it('a saved basemap is not the default — the default style would be wasted', () => {
    expect(
      planBootPrefetch({
        hasPersistedLayers: false,
        savedBasemap: 'world-topo',
        verdict: 'probe-capable',
        defaultActiveOverlaySlugs: ['huts'],
      })
    ).toBeNull();
  });
});

describe('runBootPrefetch — wiring', () => {
  const fetchMock = vi.fn();
  beforeEach(() => {
    resetBootPrefetch();
    resetBootStylePrefetch();
    clearMapCatalogCache();
    storageState.clear();
    vi.mocked(clientWodore.GET).mockReset();
    fetchMock.mockReset();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockImplementation(async () => ({ ok: true, json: async () => styleDoc }));
    vi.mocked(clientWodore.GET).mockResolvedValue({
      data: { data: [], count: 0 },
      error: undefined,
      response: new Response('{}'),
    } as never);
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('cold first visit, capable probe: catalog (lang + spec=high) and the default style start at once', () => {
    stubWebgl2(true);
    expect(runBootPrefetch()).toEqual({
      spec: 'high',
      verdict: 'probe-capable',
      activeOverlaySlugs: ['huts'], // the default group's fresh-install view
    });
    expect(clientWodore.GET).toHaveBeenCalledTimes(1);
    const [path, init] = vi.mocked(clientWodore.GET).mock.calls[0]! as [
      string,
      { params: { query: Record<string, unknown> } },
    ];
    expect(path).toBe('/v1/map/layers');
    expect(init.params.query).toMatchObject({ lang: 'de', spec: 'high' });
    // the default basemap + the huts overlay's tokenized document
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(String(fetchMock.mock.calls[0]![0])).toContain(
      '/v1/map/styles/wd-outdoor-base-mtk-hill.json?spec=high'
    );
    expect(String(fetchMock.mock.calls[1]![0])).toMatch(
      /\/v1\/map\/styles\/huts\.json\?spec=medium&mode=tokenized$/
    );
  });

  it('idempotent per page: a second call issues nothing', () => {
    stubWebgl2(true);
    runBootPrefetch();
    expect(runBootPrefetch()).toBeNull();
    expect(clientWodore.GET).toHaveBeenCalledTimes(1);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('warm boot (persisted snapshot): nothing is prefetched', () => {
    storageState.set('mapLayersCache', {
      savedAt: new Date().toISOString(),
      lang: 'de',
      profile: null,
      data: [{ slug: 'huts', role: 'overlay', name: 'Huts', icon_url: null }],
    });
    expect(storageGet('mapLayersCache')).not.toBeNull(); // a current-shaped snapshot
    stubWebgl2(true);
    expect(runBootPrefetch()).toBeNull();
    expect(clientWodore.GET).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('a ?gpuTier= override decides the spec in the store — nothing prefetched', () => {
    window.location.href = 'http://localhost/?gpuTier=1';
    try {
      stubWebgl2(true);
      expect(runBootPrefetch()).toBeNull();
      expect(clientWodore.GET).not.toHaveBeenCalled();
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      window.location.href = 'http://localhost/';
    }
  });

  it('no WebGL2 / below the bar: the measured detect-gpu path decides — no prefetch', () => {
    stubWebgl2(false);
    expect(runBootPrefetch()).toBeNull();
    expect(clientWodore.GET).not.toHaveBeenCalled();
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
