/**
 * Splash reveal rule (perf/first-visit-boot) — the owner's rule, pure:
 * "the loading screen goes as soon as the map and the important
 * overlays are ready — nothing else should hold it."
 *
 *  READY = a real basemap style is applied AND every visible basemap
 *  source is loaded-or-errored AND the IMPORTANT overlays — the ACTIVE
 *  overlays (the active group's view; huts by default) — are mounted
 *  with every source CONTENT-settled (see createTileContentTracker:
 *  every requested tile delivered and parsed — not necessarily re-parsed
 *  for its glyph/icon dependencies). Deliberately NOT part of the rule:
 *  glyphs (labels stream in after the reveal), sprites, the inactive
 *  overlays' style documents, the catalog refresh, analytics, the GPU
 *  benchmark table.
 *
 *  Why not MapLibre's `isSourceLoaded`: a parsed tile counts as loaded,
 *  but the moment its glyph (or sprite icon) dependencies resolve the
 *  worker re-parses it ('reloading') and the source reports NOT loaded
 *  again until every re-parse is done — measured on the desktop profile
 *  (perf/first-visit-boot baseline): all 9 basemap tiles parsed at
 *  5.4 s, the splash released at 11.8 s, 37 glyph PBFs (1.6 MB) later.
 *  The tracker below latches "content delivered" per tile and ignores
 *  re-parses: fonts never hold the splash.
 *
 *  Safety caps (unchanged from the previous inline poll): at
 *  SPLASH_LADDER_MS the splash drops with the basemap alone once its
 *  sources settled; at SPLASH_HARD_CAP_MS it drops unconditionally —
 *  a partial map always beats an infinite splash.
 */

export interface SplashReadiness {
  /** A real style is applied (≥ 2 layers — the empty boot style must
   *  never reveal an empty map). */
  styleApplied: boolean;
  /** Every visible basemap source is loaded or errored. */
  baseSettled: boolean;
  /** Every ACTIVE overlay's sources are mounted and loaded-or-errored
   *  (true once the catalog settled and nothing is active). */
  importantOverlaysSettled: boolean;
}

export type SplashRelease = 'none' | 'painted' | 'ladder' | 'cap';

/** Ladder: past this the basemap alone releases the splash. */
export const SPLASH_LADDER_MS = 8000;
/** Hard cap: unconditional release. */
export const SPLASH_HARD_CAP_MS = 20000;
/** The ready state must hold this long AND a frame must render after
 *  it (PIXEL TRUTH, owner report 2026-10-31: the worker can hold data
 *  long before the first painted pixel). */
export const SPLASH_SETTLE_MS = 150;

export interface SplashReleaseInputs {
  /** ms since the splash scheduler was armed. */
  elapsedMs: number;
  /** How long the READY state has held (undefined while not ready). */
  settledForMs: number | undefined;
  /** A frame rendered after the ready state began. */
  paintedAfterSettle: boolean;
}

/** The splash release decision for one poll tick. */
export function splashRelease(ready: SplashReadiness, inputs: SplashReleaseInputs): SplashRelease {
  if (inputs.elapsedMs >= SPLASH_HARD_CAP_MS) return 'cap';
  if (
    ready.styleApplied &&
    ready.baseSettled &&
    ready.importantOverlaysSettled &&
    inputs.settledForMs !== undefined &&
    inputs.settledForMs >= SPLASH_SETTLE_MS &&
    inputs.paintedAfterSettle
  ) {
    return 'painted';
  }
  // The ladder is a BACKSTOP that must stay reachable while the ready
  // state waits for its frame: a map whose last frame predates the
  // settle moment and then goes idle renders nothing until something
  // changes (measured desktop/Fast 4G: base settled at 13.1 s, no frame
  // until the staged terrain attach at 19.5 s — the previous inline
  // poll released through this ladder at 13.2 s).
  if (inputs.elapsedMs >= SPLASH_LADDER_MS && ready.baseSettled) return 'ladder';
  return 'none';
}

export interface ImportantOverlaysInputs {
  /** The catalog compile settled (every active bundle resolved or
   *  skipped) or failed — before that the set of important overlays is
   *  not known and nothing may reveal. */
  catalogSettled: boolean;
  /** Source ids of every ACTIVE overlay item (post-compile: dropped rows
   *  are gone, placeholders contribute nothing). */
  activeSourceIds: readonly string[];
  /** The source is mounted on the live style. */
  mounted(id: string): boolean;
  /** The source is loaded or errored (an errored source never loads —
   *  holding the splash for it is the infinite-splash hostage). */
  settled(id: string): boolean;
}

/** "Important overlays ready": every active overlay's sources are on the
 *  map and settled. An overlay that is not mounted yet (its attach is
 *  parked behind a style swap) holds the splash — the user must see the
 *  overlay, not a basemap-only view — bounded by the ladder. */
export function importantOverlaysSettled(inputs: ImportantOverlaysInputs): boolean {
  if (!inputs.catalogSettled) return false;
  return inputs.activeSourceIds.every(id => inputs.mounted(id) && inputs.settled(id));
}

/** A MapLibre `sourcedata` / `sourcedataloading` event, narrowed to what
 *  the tracker reads (the live event carries more). */
export interface SourceDataLike {
  sourceId?: string;
  tile?: { state?: string } | null;
  coord?: { key?: string | number } | unknown;
}

export interface TileContentTracker {
  /** Feed every sourcedata / sourcedataloading event. */
  observe(event: SourceDataLike): void;
  /** At least one of the source's tiles reached 'loaded' (parsed). */
  hasContent(sourceId: string): boolean;
  /** A tile of the source is in its INITIAL fetch/parse ('loading') —
   *  'reloading' (a dependency re-parse over delivered data) does not
   *  count: the tile has content and renders. */
  anyLoading(sourceId: string): boolean;
  /** Forget every tile (a style swap replaces the sources). */
  reset(): void;
}

/** Latch per-tile states from MapLibre's tile-level source events. Pure
 *  bookkeeping — unit-tested with synthetic events. */
export function createTileContentTracker(): TileContentTracker {
  const states = new Map<string, Map<string, string>>();
  const keyOf = (coord: unknown): string => {
    const c = coord as { key?: string | number } | undefined;
    if (c?.key !== undefined) return String(c.key);
    return 'single';
  };
  return {
    observe(event) {
      if (!event.sourceId || !event.tile?.state) return;
      let byTile = states.get(event.sourceId);
      if (!byTile) states.set(event.sourceId, (byTile = new Map()));
      byTile.set(keyOf(event.coord), event.tile.state);
    },
    hasContent(sourceId) {
      for (const state of states.get(sourceId)?.values() ?? []) {
        if (state === 'loaded' || state === 'reloading' || state === 'expired') return true;
      }
      return false;
    },
    anyLoading(sourceId) {
      for (const state of states.get(sourceId)?.values() ?? []) {
        if (state === 'loading') return true;
      }
      return false;
    },
    reset() {
      states.clear();
    },
  };
}
