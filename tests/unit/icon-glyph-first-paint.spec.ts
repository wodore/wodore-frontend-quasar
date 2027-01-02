import { beforeEach, describe, expect, it, vi } from 'vitest';

// The lookup rides the generated clientWodore — mock the transport so the
// spec can count requests (the session cache under test).
vi.mock('@clients/index', () => ({
  clientWodore: { GET: vi.fn() },
}));
import { clientWodore } from '@clients/index';

import {
  bundledIconUrl,
  getBackendIconUrl,
  parseIconRef,
  preloadIconImage,
  preloadIconImages,
} from '@services/icons';

const layersGet = vi.mocked(clientWodore.GET);

beforeEach(() => {
  layersGet.mockReset();
});

function okResponse(urls: Record<string, string>): unknown {
  return {
    data: [{ slug: 'x', pack: 'fluent-emoji', lists: [], urls }],
    response: { ok: true, status: 200 },
  };
}

describe('bundledIconUrl (first-paint stand-in for the predefined group glyphs)', () => {
  it('resolves every predefined group icon to an inlined SVG asset', () => {
    // The refs are the defaults of layer-groups.ts createDefaultGroups().
    const urls = [
      'fluent-emoji/hiking-boot',
      'fluent-emoji/bicycle',
      'fluent-emoji/snowflake',
      'fluent-emoji/pushpin',
    ].map(ref => bundledIconUrl(parseIconRef(ref)));
    for (const url of urls) expect(url).toMatch(/^data:image\/svg\+xml/);
    // One glyph per group — no copy/paste mix-ups between the four files.
    expect(new Set(urls).size).toBe(4);
  });

  it('is color-look only — a mono pick inverts on dark surfaces and must not flash in color', () => {
    expect(bundledIconUrl(parseIconRef('fluent-emoji/hiking-boot@mono'))).toBeNull();
    // Legacy flat/detailed suffixes parse as the color look.
    expect(bundledIconUrl(parseIconRef('fluent-emoji/hiking-boot@detailed'))).toBe(
      bundledIconUrl(parseIconRef('fluent-emoji/hiking-boot'))
    );
  });

  it('has no stand-in for custom picks, other packs or junk', () => {
    expect(bundledIconUrl(parseIconRef('fluent-emoji/tent'))).toBeNull();
    expect(bundledIconUrl(parseIconRef('noto-emoji/hiking-boot'))).toBeNull();
    expect(bundledIconUrl(parseIconRef('tent'))).toBeNull();
    expect(bundledIconUrl(null)).toBeNull();
    expect(bundledIconUrl(undefined)).toBeNull();
  });
});

describe('getBackendIconUrl session cache', () => {
  it('collapses concurrent lookups of one ref into a single request', async () => {
    layersGet.mockResolvedValueOnce(
      okResponse({
        primitive: 'https://x/simple.svg',
        color: 'https://x/detailed.svg',
        mono: 'm.svg',
      }) as never
    );
    const [a, b] = await Promise.all([
      getBackendIconUrl('tent-concurrent', 'color', 'fluent-emoji'),
      getBackendIconUrl('tent-concurrent', 'color', 'fluent-emoji'),
    ]);
    expect(layersGet).toHaveBeenCalledTimes(1);
    expect(a).toBe('https://x/simple.svg');
    expect(b).toBe('https://x/simple.svg');
    // Later mounts (toolbar icon, group menu, strip reopen) hit the cache.
    expect(await getBackendIconUrl('tent-concurrent', 'color', 'fluent-emoji')).toBe(
      'https://x/simple.svg'
    );
    expect(layersGet).toHaveBeenCalledTimes(1);
  });

  it('keys the cache by look and pack — a mono pick is its own lookup', async () => {
    layersGet.mockResolvedValueOnce(okResponse({ primitive: 'c.svg', mono: 'm.svg' }) as never);
    layersGet.mockResolvedValueOnce(okResponse({ primitive: 'c.svg', mono: 'm.svg' }) as never);
    await getBackendIconUrl('tent-looks', 'color', 'fluent-emoji');
    await getBackendIconUrl('tent-looks', 'mono', 'fluent-emoji');
    await getBackendIconUrl('tent-looks', 'mono', 'noto-emoji');
    expect(layersGet).toHaveBeenCalledTimes(3);
    // SAFETY: the mocked GET's argument type is a union over every path —
    // narrowed by hand to the one this service calls.
    const monoCall = layersGet.mock.calls[1] as unknown as [
      string,
      { params?: { query?: Record<string, unknown> } },
    ];
    expect(monoCall[0]).toBe('/v1/icons/');
    expect(monoCall[1]?.params?.query).toMatchObject({
      slug: 'tent-looks',
      pack: 'fluent-emoji',
    });
  });

  it('caches an unresolvable ref as null instead of refetching on every mount', async () => {
    layersGet.mockResolvedValueOnce(
      okResponse({ detailed: 'd.svg' }) as never // no mono slot
    );
    expect(await getBackendIconUrl('tent-missing-mono', 'mono', 'fluent-emoji')).toBeNull();
    expect(await getBackendIconUrl('tent-missing-mono', 'mono', 'fluent-emoji')).toBeNull();
    expect(layersGet).toHaveBeenCalledTimes(1);
  });

  it('does not cache a failed transport — the next mount retries', async () => {
    layersGet.mockRejectedValueOnce(new TypeError('Failed to fetch'));
    layersGet.mockResolvedValueOnce(
      okResponse({ primitive: 'https://x/simple.svg', mono: 'm.svg' }) as never
    );
    expect(await getBackendIconUrl('tent-flaky', 'color', 'fluent-emoji')).toBeNull();
    expect(await getBackendIconUrl('tent-flaky', 'color', 'fluent-emoji')).toBe(
      'https://x/simple.svg'
    );
    expect(layersGet).toHaveBeenCalledTimes(2);
  });

  it('does not cache a non-OK response either', async () => {
    layersGet.mockResolvedValueOnce({
      data: undefined,
      response: { ok: false, status: 503 },
    } as never);
    layersGet.mockResolvedValueOnce(
      okResponse({ primitive: 'https://x/simple.svg', mono: 'm.svg' }) as never
    );
    expect(await getBackendIconUrl('tent-503', 'color', 'fluent-emoji')).toBeNull();
    expect(await getBackendIconUrl('tent-503', 'color', 'fluent-emoji')).toBe(
      'https://x/simple.svg'
    );
    expect(layersGet).toHaveBeenCalledTimes(2);
  });
});

describe('preloadIconImage(s) warm-up cache', () => {
  /** Minimal Image double: records every src assignment, fires load (or
   *  error) on the microtask that follows it. */
  function installFakeImage(fail = false): string[] {
    const constructed: string[] = [];
    class FakeImage {
      decoding = '';
      private listeners: Record<string, Array<() => void>> = {};
      addEventListener(type: string, fn: () => void) {
        (this.listeners[type] ??= []).push(fn);
      }
      setAttribute() {}
      set src(v: string) {
        constructed.push(v);
        queueMicrotask(() => (this.listeners[fail ? 'error' : 'load'] ?? []).forEach(fn => fn()));
      }
      get src() {
        return '';
      }
    }
    vi.stubGlobal('Image', FakeImage);
    return constructed;
  }

  it('dedupes a URL across concurrent and later callers and loads it once', async () => {
    const constructed = installFakeImage();
    const first = preloadIconImage('https://x/a.svg');
    const second = preloadIconImage('https://x/a.svg');
    expect(second).toBe(first);
    expect(await first).toBe(true);
    expect(constructed).toEqual(['https://x/a.svg']);
    expect(await preloadIconImage('https://x/a.svg')).toBe(true);
    expect(constructed).toEqual(['https://x/a.svg']);
    vi.unstubAllGlobals();
  });

  it('skips blank entries and collapses duplicates in a list', () => {
    const constructed = installFakeImage();
    preloadIconImages([
      'https://x/b.svg',
      null,
      undefined,
      'https://x/b.svg',
      '',
      'https://x/c.svg',
    ]);
    expect(constructed).toEqual(['https://x/b.svg', 'https://x/c.svg']);
    vi.unstubAllGlobals();
  });

  it('resolves false on an image error and forgets the attempt so a later caller retries', async () => {
    const constructed = installFakeImage(true);
    expect(await preloadIconImage('https://x/broken.svg')).toBe(false);
    expect(await preloadIconImage('https://x/broken.svg')).toBe(false);
    expect(constructed).toEqual(['https://x/broken.svg', 'https://x/broken.svg']);
    vi.unstubAllGlobals();
  });

  it('is a no-op without a DOM (SSR/unit)', async () => {
    vi.stubGlobal('Image', undefined);
    expect(await preloadIconImage('https://x/node.svg')).toBe(false);
    vi.unstubAllGlobals();
  });
});
