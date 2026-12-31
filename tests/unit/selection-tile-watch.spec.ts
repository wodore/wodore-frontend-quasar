//
// Selection tile watch (components/map/selection-tile-watch.ts): the
// selection's re-apply when a highlighted source's tiles arrive late.
// A plain fake map stands in for MapLibre's (the poi-selection-plate
// precedent) — the module is store-, Vue- and MapLibre-free.
import { describe, expect, it, vi } from 'vitest';
import { createSelectionTileWatch, type TileWatchMap } from '@components/map/selection-tile-watch';

type SourceHandler = (e: { sourceId: string; isSourceLoaded: boolean }) => void;
type IdleHandler = () => void;

function fakeMap(loaded: Record<string, boolean>) {
  const sources = new Map<string, Set<SourceHandler>>();
  const idle = new Set<IdleHandler>();
  const map: TileWatchMap & {
    emitSource(sourceId: string, isSourceLoaded: boolean): void;
    emitIdle(): void;
    listenerCount(): number;
  } = {
    on(type: 'sourcedata' | 'idle', cb: SourceHandler | IdleHandler) {
      if (type === 'idle') idle.add(cb as IdleHandler);
      else
        sources.set(
          'sourcedata',
          (sources.get('sourcedata') ?? new Set()).add(cb as SourceHandler)
        );
    },
    off(type: 'sourcedata' | 'idle', cb: SourceHandler | IdleHandler) {
      if (type === 'idle') idle.delete(cb as IdleHandler);
      else sources.get('sourcedata')?.delete(cb as SourceHandler);
    },
    isSourceLoaded: (sourceId: string) => loaded[sourceId] ?? false,
    emitSource(sourceId, isSourceLoaded) {
      for (const cb of [...(sources.get('sourcedata') ?? [])]) cb({ sourceId, isSourceLoaded });
    },
    emitIdle() {
      for (const cb of [...idle]) cb();
    },
    listenerCount() {
      return (sources.get('sourcedata')?.size ?? 0) + idle.size;
    },
  };
  return map;
}

describe('createSelectionTileWatch', () => {
  it('re-applies once when an awaited source reports its tiles loaded', () => {
    const map = fakeMap({ 'wd-groceries': false });
    const reapply = vi.fn();
    const watch = createSelectionTileWatch();
    watch.arm(map, ['wd-groceries'], reapply);
    expect(watch.watched).toEqual(['wd-groceries']);
    expect(map.listenerCount()).toBe(2); // sourcedata + the idle backstop

    map.emitSource('wd-groceries', false); // tiles still streaming
    map.emitSource('wd-huts', true); // another source's tiles are none of ours
    expect(reapply).not.toHaveBeenCalled();

    map.emitSource('wd-groceries', true);
    expect(reapply).toHaveBeenCalledTimes(1);
    expect(watch.watched).toEqual([]);
    expect(map.listenerCount()).toBe(0); // detached after the one re-apply
    map.emitSource('wd-groceries', true);
    map.emitIdle();
    expect(reapply).toHaveBeenCalledTimes(1);
  });

  it('falls back to idle once when the source never reports loaded', () => {
    const map = fakeMap({ 'wd-groceries': false });
    const reapply = vi.fn();
    const watch = createSelectionTileWatch();
    watch.arm(map, ['wd-groceries'], reapply);
    map.emitSource('wd-groceries', false);
    map.emitIdle();
    expect(reapply).toHaveBeenCalledTimes(1);
    expect(map.listenerCount()).toBe(0);
  });

  it('listens for nothing without a pending source and drops a previous watch', () => {
    const map = fakeMap({ 'wd-groceries': true });
    const reapply = vi.fn();
    const watch = createSelectionTileWatch();
    watch.arm(map, [], reapply);
    expect(map.listenerCount()).toBe(0);

    // a second highlight change (the place closed) disarms the earlier watch
    const slow = fakeMap({ 'wd-groceries': false });
    watch.arm(slow, ['wd-groceries'], reapply);
    watch.arm(map, [], reapply);
    expect(slow.listenerCount()).toBe(0);
    slow.emitSource('wd-groceries', true);
    expect(reapply).not.toHaveBeenCalled();
  });

  it('re-arming replaces the awaited sources and the callback', () => {
    const map = fakeMap({ a: false, b: false });
    const first = vi.fn();
    const second = vi.fn();
    const watch = createSelectionTileWatch();
    watch.arm(map, ['a'], first);
    watch.arm(map, ['b'], second);
    expect(map.listenerCount()).toBe(2);
    map.emitSource('a', true);
    expect(first).not.toHaveBeenCalled();
    map.emitSource('b', true);
    expect(second).toHaveBeenCalledTimes(1);
  });

  it('detaches on disarm (engine teardown)', () => {
    const map = fakeMap({});
    const watch = createSelectionTileWatch();
    watch.arm(map, ['x'], vi.fn());
    watch.disarm();
    expect(map.listenerCount()).toBe(0);
    expect(watch.watched).toEqual([]);
    map.emitIdle();
  });
});
