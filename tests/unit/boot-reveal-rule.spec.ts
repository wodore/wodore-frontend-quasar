// @vitest-environment happy-dom
//
// Splash reveal rule (components/map/boot-reveal-rule) — the owner's
// rule for the first-visit boot (perf/first-visit-boot): "the loading
// screen goes as soon as the map and the important overlays are ready —
// nothing else should hold it." Pure, no map: the inputs are booleans
// the WdMapView poll derives from MapLibre + the overlay store.
import { describe, it, expect } from 'vitest';
import {
  createTileContentTracker,
  importantOverlaysSettled,
  splashRelease,
  SPLASH_HARD_CAP_MS,
  SPLASH_LADDER_MS,
  SPLASH_SETTLE_MS,
  type SplashReadiness,
} from 'components/map/boot-reveal-rule';

const READY: SplashReadiness = {
  styleApplied: true,
  baseSettled: true,
  importantOverlaysSettled: true,
};

describe('splashRelease', () => {
  it('releases once the ready state held for the settle window and a frame painted after it', () => {
    expect(
      splashRelease(READY, {
        elapsedMs: 3000,
        settledForMs: SPLASH_SETTLE_MS,
        paintedAfterSettle: true,
      })
    ).toBe('painted');
  });

  it('holds while the ready state is younger than the settle window (PIXEL TRUTH: no white flash)', () => {
    expect(
      splashRelease(READY, {
        elapsedMs: 3000,
        settledForMs: SPLASH_SETTLE_MS - 1,
        paintedAfterSettle: true,
      })
    ).toBe('none');
  });

  it('holds until a frame rendered AFTER the ready state began (data in the worker is not pixels)', () => {
    expect(
      splashRelease(READY, { elapsedMs: 3000, settledForMs: 1000, paintedAfterSettle: false })
    ).toBe('none');
  });

  it('ready but no frame after settle: the ladder stays reachable past SPLASH_LADDER_MS (desktop/Fast 4G: settled at 13.1 s, idle until 19.5 s)', () => {
    expect(
      splashRelease(READY, {
        elapsedMs: SPLASH_LADDER_MS + 1000,
        settledForMs: 6000,
        paintedAfterSettle: false,
      })
    ).toBe('ladder');
  });

  it('the important overlays hold the splash: basemap alone is not ready', () => {
    const release = splashRelease(
      { ...READY, importantOverlaysSettled: false },
      { elapsedMs: 3000, settledForMs: undefined, paintedAfterSettle: true }
    );
    expect(release).toBe('none');
  });

  it('an unapplied style never releases below the caps (the empty boot style must not reveal)', () => {
    expect(
      splashRelease(
        { ...READY, styleApplied: false },
        { elapsedMs: 3000, settledForMs: 500, paintedAfterSettle: true }
      )
    ).toBe('none');
  });

  it('ladder: past SPLASH_LADDER_MS the settled basemap releases the splash even without the overlays', () => {
    expect(
      splashRelease(
        { ...READY, importantOverlaysSettled: false },
        { elapsedMs: SPLASH_LADDER_MS, settledForMs: undefined, paintedAfterSettle: false }
      )
    ).toBe('ladder');
  });

  it('ladder never releases an unsettled basemap (slow tiles keep the splash, not white)', () => {
    expect(
      splashRelease(
        { ...READY, baseSettled: false },
        { elapsedMs: SPLASH_LADDER_MS + 5000, settledForMs: undefined, paintedAfterSettle: false }
      )
    ).toBe('none');
  });

  it('hard cap: unconditional, even with nothing loaded', () => {
    const nothing: SplashReadiness = {
      styleApplied: false,
      baseSettled: false,
      importantOverlaysSettled: false,
    };
    expect(
      splashRelease(nothing, {
        elapsedMs: SPLASH_HARD_CAP_MS,
        settledForMs: undefined,
        paintedAfterSettle: false,
      })
    ).toBe('cap');
    expect(
      splashRelease(nothing, {
        elapsedMs: SPLASH_HARD_CAP_MS - 1,
        settledForMs: undefined,
        paintedAfterSettle: false,
      })
    ).toBe('none');
  });

  it('a ready map releases before the ladder (the ladder is a backstop, not a floor)', () => {
    expect(
      splashRelease(READY, {
        elapsedMs: SPLASH_LADDER_MS + 1,
        settledForMs: 1000,
        paintedAfterSettle: true,
      })
    ).toBe('painted');
  });
});

describe('importantOverlaysSettled', () => {
  const mounted = (ids: string[]) => (id: string) => ids.includes(id);

  it('nothing is "important" before the catalog settled — the set of active overlays is unknown', () => {
    expect(
      importantOverlaysSettled({
        catalogSettled: false,
        activeSourceIds: [],
        mounted: mounted([]),
        settled: () => true,
      })
    ).toBe(false);
  });

  it('every active overlay source must be mounted AND settled', () => {
    expect(
      importantOverlaysSettled({
        catalogSettled: true,
        activeSourceIds: ['wd-huts', 'wd-bookings'],
        mounted: mounted(['wd-huts', 'wd-bookings']),
        settled: id => id === 'wd-huts',
      })
    ).toBe(false);
    expect(
      importantOverlaysSettled({
        catalogSettled: true,
        activeSourceIds: ['wd-huts', 'wd-bookings'],
        mounted: mounted(['wd-huts', 'wd-bookings']),
        settled: () => true,
      })
    ).toBe(true);
  });

  it('an overlay whose attach is still parked (not mounted) holds the splash — never reveal basemap-only', () => {
    expect(
      importantOverlaysSettled({
        catalogSettled: true,
        activeSourceIds: ['wd-huts'],
        mounted: mounted([]),
        settled: () => true,
      })
    ).toBe(false);
  });

  it('no active overlays (or none with sources) → settled once the catalog is', () => {
    expect(
      importantOverlaysSettled({
        catalogSettled: true,
        activeSourceIds: [],
        mounted: mounted([]),
        settled: () => false,
      })
    ).toBe(true);
  });
});

// ── Tile content tracker — fonts must not hold the splash ──────────────────
// MapLibre 6: a parsed tile is 'loaded', but once its glyph/icon dependencies
// resolve the worker re-parses it ('reloading') and `isSourceLoaded` reports
// false again until every re-parse is done (desktop baseline: tiles parsed at
// 5.4 s, splash gone at 11.8 s, 37 glyph PBFs later). The tracker latches
// "content delivered" per tile and ignores re-parses.
describe('createTileContentTracker', () => {
  const tile = (state: string, key: string) => ({
    sourceId: 'mtk',
    tile: { state },
    coord: { key },
  });

  it('nothing seen → no content, nothing loading', () => {
    const t = createTileContentTracker();
    expect(t.hasContent('mtk')).toBe(false);
    expect(t.anyLoading('mtk')).toBe(false);
  });

  it('a tile in its initial fetch holds the source; parsed tiles release it', () => {
    const t = createTileContentTracker();
    t.observe(tile('loading', 'a'));
    t.observe(tile('loading', 'b'));
    expect(t.hasContent('mtk')).toBe(false);
    expect(t.anyLoading('mtk')).toBe(true);
    t.observe(tile('loaded', 'a'));
    expect(t.hasContent('mtk')).toBe(true);
    expect(t.anyLoading('mtk')).toBe(true); // b still fetching
    t.observe(tile('loaded', 'b'));
    expect(t.anyLoading('mtk')).toBe(false);
  });

  it("a glyph/icon re-parse ('reloading') over delivered content does NOT hold the source", () => {
    const t = createTileContentTracker();
    t.observe(tile('loading', 'a'));
    t.observe(tile('loaded', 'a'));
    t.observe(tile('reloading', 'a')); // fonts arrived, worker re-parses
    expect(t.hasContent('mtk')).toBe(true);
    expect(t.anyLoading('mtk')).toBe(false);
  });

  it("'expired' (cache-TTL refresh of a shown tile) counts as content, not loading", () => {
    const t = createTileContentTracker();
    t.observe(tile('expired', 'a'));
    expect(t.hasContent('mtk')).toBe(true);
    expect(t.anyLoading('mtk')).toBe(false);
  });

  it('an errored tile alone is neither content nor loading (the source-level errored set releases it)', () => {
    const t = createTileContentTracker();
    t.observe(tile('errored', 'a'));
    expect(t.hasContent('mtk')).toBe(false);
    expect(t.anyLoading('mtk')).toBe(false);
  });

  it('sources are tracked independently; events without a tile or source are ignored', () => {
    const t = createTileContentTracker();
    t.observe(tile('loaded', 'a'));
    t.observe({ sourceId: 'rocks', tile: { state: 'loading' }, coord: { key: 'r' } });
    t.observe({ sourceId: 'mtk' }); // source-level event (TileJSON in)
    t.observe({ tile: { state: 'loaded' } }); // no sourceId
    expect(t.hasContent('mtk')).toBe(true);
    expect(t.anyLoading('mtk')).toBe(false);
    expect(t.hasContent('rocks')).toBe(false);
    expect(t.anyLoading('rocks')).toBe(true);
  });

  it('an event without a coord keys a single slot (geojson/image sources)', () => {
    const t = createTileContentTracker();
    t.observe({ sourceId: 'wd-bookings', tile: { state: 'loaded' } });
    expect(t.hasContent('wd-bookings')).toBe(true);
  });

  it('reset forgets every tile (style swap)', () => {
    const t = createTileContentTracker();
    t.observe(tile('loaded', 'a'));
    t.reset();
    expect(t.hasContent('mtk')).toBe(false);
  });
});
