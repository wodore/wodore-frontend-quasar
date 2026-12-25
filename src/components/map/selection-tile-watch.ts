/**
 * Selection tile watch — keeps a selection's ring alive across tile
 * loads (owner 2026-12-24: "after the fly the selected place shows no
 * ring").
 *
 * The ring + the selected-icon twin are feature-state writes on the
 * place's tile source (ids are slugs — promoteId). A write that lands
 * while that source is still loading tiles — or before the source exists
 * on the style at all, as during an overlay add — is one MapLibre only
 * REPORTS (an `error` event), never throws: the caller's try/catch sees
 * nothing and the plate stays empty. MapLibre itself carries committed
 * state onto tiles that arrive later, so this is the belt to that
 * braces: whenever a highlight names a source whose tiles are not
 * loaded, the selection is re-applied ONCE when that source reports
 * `sourcedata` with `isSourceLoaded` (every tile of it in view parsed),
 * with a one-shot `idle` as the backstop — and disarmed on the next
 * highlight change.
 *
 * Store-free, Vue-free, MapLibre-free: the map is a structural pick of
 * MapLibre's `Map` (`on`/`off`/`once`/`isSourceLoaded`), so a plain fake
 * covers the state machine in unit tests (the poi-selection-plate
 * precedent).
 */

/** The map surface the watch needs — a structural pick of MapLibre's Map
 *  (its `on`/`off` return the map; a `void` return accepts that). */
export interface TileWatchMap {
  on(type: 'sourcedata', cb: (e: { sourceId: string; isSourceLoaded: boolean }) => void): void;
  on(type: 'idle', cb: () => void): void;
  off(type: 'sourcedata', cb: (e: { sourceId: string; isSourceLoaded: boolean }) => void): void;
  off(type: 'idle', cb: () => void): void;
  /** false for a source the style does not carry (yet) — see the module doc. */
  isSourceLoaded(sourceId: string): boolean;
}

export interface SelectionTileWatch {
  /**
   * Watch `sources` (the not-yet-loaded ones) and run `reapply` once when
   * the first of them is loaded — or on `idle`. An empty list (or a call
   * with no pending source) disarms whatever was armed before.
   */
  arm(map: TileWatchMap, sources: readonly string[], reapply: () => void): void;
  /** Detach every listener (engine teardown, or a highlight change that names no source). */
  disarm(): void;
  /** The sources currently awaited. */
  readonly watched: readonly string[];
}

export function createSelectionTileWatch(): SelectionTileWatch {
  let map: TileWatchMap | null = null;
  let watched: string[] = [];
  let reapply: (() => void) | null = null;

  function detach(): void {
    if (!map) return;
    map.off('sourcedata', onSourceData);
    map.off('idle', onIdle);
    map = null;
  }

  function fire(): void {
    const run = reapply;
    detach();
    watched = [];
    reapply = null;
    run?.();
  }

  function onSourceData(e: { sourceId: string; isSourceLoaded: boolean }): void {
    if (!watched.includes(e.sourceId) || !e.isSourceLoaded) return;
    fire();
  }

  function onIdle(): void {
    fire();
  }

  return {
    arm(next: TileWatchMap, sources: readonly string[], nextReapply: () => void): void {
      detach();
      watched = [...sources];
      reapply = nextReapply;
      if (watched.length === 0) {
        watched = [];
        reapply = null;
        return;
      }
      map = next;
      map.on('sourcedata', onSourceData);
      map.on('idle', onIdle);
    },
    disarm(): void {
      detach();
      watched = [];
      reapply = null;
    },
    get watched(): readonly string[] {
      return watched;
    },
  };
}
