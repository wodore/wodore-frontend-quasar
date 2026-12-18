//
// Feature hover (feature-hover.ts): the `hovered` feature-state writer —
// mouse-only (a touch tap's compatibility mouse events never hover), one
// hover per pointer position over the shown/zoom-gated interactive
// layers, and never on a selected feature (owner report 2026-12-18:
// "sometimes a selected icon changes line width or color — only the ring
// should show").
import { describe, it, expect } from 'vitest';
import type { StyleLayer } from 'maplibre-gl';
import {
  createFeatureHover,
  hoverTargetOf,
  pointerCanHover,
  type HoverCandidate,
  type HoverMap,
} from '@components/map/feature-hover';
import type { PlateState } from '@components/map/poi-selection-plate';

interface Write {
  target: PlateState;
  state: Record<string, unknown>;
}

/** A map that records what hover asks of it. `features` is what every
 *  query returns (the caller asserts the queried layer list itself). */
function fakeMap(
  opts: {
    layers?: string[];
    hidden?: string[];
    zoom?: number;
    features?: HoverCandidate[];
    throwOnQuery?: boolean;
    throwOnState?: boolean;
  } = {}
) {
  const writes: Write[] = [];
  const queries: Array<{ point: [number, number]; layers: string[] }> = [];
  const canvas = { style: { cursor: '' } };
  const map: HoverMap = {
    getZoom: () => opts.zoom ?? 15,
    getLayer: id => ((opts.layers ?? []).includes(id) ? ({ id } as StyleLayer) : undefined),
    getLayoutProperty: id => ((opts.hidden ?? []).includes(id) ? 'none' : undefined),
    queryRenderedFeatures(point, options) {
      if (opts.throwOnQuery) throw new Error('Style is not done loading');
      queries.push({ point, layers: options.layers });
      return opts.features ?? [];
    },
    setFeatureState(target, state) {
      if (opts.throwOnState) throw new Error('source not ready');
      writes.push({ target, state });
    },
    getCanvas: () => canvas,
  };
  return { map, writes, queries, canvas };
}

const LAYERS = [
  { id: 'wd-accommodations' },
  { id: 'wd-huts', minZoom: 8 },
  { id: 'wd-basemap-restaurant-icons', minZoom: 11 },
];
const ALL_IDS = ['wd-accommodations', 'wd-huts', 'wd-basemap-restaurant-icons'];
const ACC = 'wd-accommodations';
const accA: HoverCandidate = { source: ACC, sourceLayer: 'geoplaces', id: 'a' };
const accB: HoverCandidate = { source: ACC, sourceLayer: 'geoplaces', id: 'b' };
const handleA = { source: ACC, sourceLayer: 'geoplaces', id: 'a' };
const hovered = (writes: Write[]) => writes.filter(w => w.state.hovered === true);
const cleared = (writes: Write[]) => writes.filter(w => w.state.hovered === false);

describe('pointerCanHover', () => {
  it('lets a mouse hover and nothing else (a pen tap behaves like a touch tap)', () => {
    expect(pointerCanHover('mouse')).toBe(true);
    expect(pointerCanHover(undefined)).toBe(true); // no pointer seen yet
    expect(pointerCanHover('touch')).toBe(false);
    expect(pointerCanHover('pen')).toBe(false);
  });
});

describe('hoverTargetOf', () => {
  it('is the TOPMOST feature, when it carries an identity', () => {
    expect(hoverTargetOf([accA, accB])).toEqual({ source: ACC, sourceLayer: 'geoplaces', id: 'a' });
    expect(hoverTargetOf([{ source: 'wd-huts', sourceLayer: 'huts', id: 7 }])).toEqual({
      source: 'wd-huts',
      sourceLayer: 'huts',
      id: 7,
    });
    expect(hoverTargetOf([])).toBeNull();
  });

  it('is nothing when the topmost feature has no identity — an icon beneath a cluster never lights up', () => {
    // a cluster placeholder (promoteId with an empty slug) on top: the click
    // pipeline acts on the cluster first, so hover must not skip past it
    expect(hoverTargetOf([{ source: ACC, sourceLayer: 'geoplaces', id: '' }, accB])).toBeNull();
    expect(hoverTargetOf([{ source: ACC }, accB])).toBeNull();
    expect(hoverTargetOf([{ source: ACC, id: null }, accB])).toBeNull();
  });
});

describe('feature hover', () => {
  it('moves over a feature: hovers it and shows the pointer cursor', () => {
    const { map, writes, canvas } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    expect(hovered(writes)).toEqual([{ target: handleA, state: { hovered: true } }]);
    expect(canvas.style.cursor).toBe('pointer');
    expect(hover.current).toEqual(handleA);
  });

  it('queries only the shown, zoom-gated interactive layers', () => {
    // the restaurant presence is hidden (its overlay is on) → not queried;
    // below its floor a gated layer is not queried either
    const hidden = fakeMap({
      layers: ALL_IDS,
      hidden: ['wd-basemap-restaurant-icons'],
      features: [accA],
    });
    createFeatureHover(LAYERS).move(hidden.map, 1, 1, []);
    expect(hidden.queries[0]).toEqual({ point: [1, 1], layers: ['wd-accommodations', 'wd-huts'] });

    const far = fakeMap({ layers: ALL_IDS, zoom: 9, features: [accA] });
    createFeatureHover(LAYERS).move(far.map, 1, 1, []);
    expect(far.queries[0]).toEqual({ point: [1, 1], layers: ['wd-accommodations', 'wd-huts'] });
  });

  it('does not query at all when no interactive layer is live', () => {
    const { map, queries, canvas } = fakeMap({ layers: [], features: [accA] });
    createFeatureHover(LAYERS).move(map, 1, 1, []);
    expect(queries).toEqual([]);
    expect(canvas.style.cursor).toBe('');
  });

  it('stays put while the pointer moves within the same feature', () => {
    const { map, writes } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    hover.move(map, 12, 22, []);
    expect(writes).toHaveLength(1);
  });

  it('moving to empty map clears the hover and the cursor', () => {
    const { map } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    const then = fakeMap({ layers: ALL_IDS, features: [] });
    hover.move(then.map, 30, 40, []);
    expect(then.writes).toEqual([{ target: handleA, state: { hovered: false } }]);
    expect(then.canvas.style.cursor).toBe('');
    expect(hover.current).toBeNull();
  });

  it('switches hover when the pointer moves onto another feature (old off, new on)', () => {
    const { map, writes } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    const other = fakeMap({ layers: ALL_IDS, features: [accB] });
    hover.move(other.map, 11, 21, []);
    expect(other.writes).toEqual([
      { target: handleA, state: { hovered: false } },
      { target: { source: ACC, sourceLayer: 'geoplaces', id: 'b' }, state: { hovered: true } },
    ]);
    expect(writes).toHaveLength(1);
  });

  it('the topmost feature is the one hovered — one write, however many layers are stacked', () => {
    // one tap used to fire every layer's mouseenter; the last delegate won
    const stacked = fakeMap({
      layers: ALL_IDS,
      features: [{ source: 'wd-huts', sourceLayer: 'huts', id: 'trift' }, accB],
    });
    createFeatureHover(LAYERS).move(stacked.map, 5, 5, []);
    expect(hovered(stacked.writes).map(w => w.target)).toEqual([
      { source: 'wd-huts', sourceLayer: 'huts', id: 'trift' },
    ]);
  });

  it('a cluster on top hovers nothing (the icon beneath stays plain), cursor still points', () => {
    const stacked = fakeMap({
      layers: ALL_IDS,
      features: [{ source: ACC, sourceLayer: 'geoplaces', id: '' }, accB],
    });
    createFeatureHover(LAYERS).move(stacked.map, 5, 5, []);
    expect(stacked.writes).toEqual([]);
    expect(stacked.canvas.style.cursor).toBe('pointer');
  });

  it('without an explicit layer list it reads the registry per move (empty registry → no query)', () => {
    const { map, queries, canvas } = fakeMap({ layers: ALL_IDS, features: [accA] });
    createFeatureHover().move(map, 1, 1, []);
    expect(queries).toEqual([]);
    expect(canvas.style.cursor).toBe('');
  });
});

describe('feature hover — only a mouse hovers', () => {
  it('a touch tap never hovers: the compatibility mousemove is ignored, cursor untouched', () => {
    const { map, writes, queries, canvas } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.observePointer('touch');
    hover.move(map, 10, 20, []);
    hover.leave(map);
    expect(writes).toEqual([]);
    expect(queries).toEqual([]);
    expect(canvas.style.cursor).toBe('');
    expect(hover.active).toBe(false);
  });

  it('a pen tap behaves like a touch tap', () => {
    const { map, writes } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.observePointer('pen');
    hover.move(map, 10, 20, []);
    expect(writes).toEqual([]);
  });

  it('a finger after a mouse RELEASES the stale hover and the pointer cursor (hybrid devices)', () => {
    // the mouse last rested on an icon; a tap elsewhere must not leave
    // that icon recolored — nor a stale `pointer` cursor, which the
    // focus-mode tap guard consults
    const { map, writes, canvas } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    expect(canvas.style.cursor).toBe('pointer');
    hover.observePointer('touch', map);
    expect(cleared(writes)).toEqual([{ target: handleA, state: { hovered: false } }]);
    expect(canvas.style.cursor).toBe('');
    expect(hover.current).toBeNull();
    // the tap's compatibility mousemove finds the gate shut
    hover.move(map, 10, 20, []);
    expect(writes).toHaveLength(2);
  });

  it('a flip without a map only closes the gate (nothing to release yet)', () => {
    const hover = createFeatureHover(LAYERS);
    expect(() => hover.observePointer('touch')).not.toThrow();
    expect(hover.active).toBe(false);
  });

  it('a mouseout after a touch leaves nothing behind', () => {
    const { map, writes, canvas } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.observePointer('touch', map);
    hover.leave(map);
    expect(writes).toEqual([]);
    expect(canvas.style.cursor).toBe('');
  });

  it('a real mouse re-enables hover after touch (hybrid devices)', () => {
    const { map, writes } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.observePointer('touch');
    hover.observePointer('mouse');
    hover.move(map, 10, 20, []);
    expect(hovered(writes)).toHaveLength(1);
    expect(hover.active).toBe(true);
  });

  it('an unknown pointer type observation changes nothing', () => {
    const hover = createFeatureHover(LAYERS);
    hover.observePointer('touch');
    hover.observePointer(undefined);
    expect(hover.active).toBe(false);
  });
});

describe('feature hover — a selected feature is never hovered', () => {
  it('moving onto a highlighted feature keeps it plain (cursor still points)', () => {
    const { map, writes, canvas } = fakeMap({ layers: ALL_IDS, features: [accA] });
    createFeatureHover(LAYERS).move(map, 10, 20, [handleA]);
    expect(writes).toEqual([]);
    expect(canvas.style.cursor).toBe('pointer');
  });

  it('a highlight landing on the hovered feature clears the hover', () => {
    const { map, writes } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    hover.reconcile(map, [handleA]);
    expect(cleared(writes)).toEqual([{ target: handleA, state: { hovered: false } }]);
    expect(hover.current).toBeNull();
  });

  it('a highlight handle without a source or with a placeholder id never blocks the hover', () => {
    const { map, writes } = fakeMap({ layers: ALL_IDS, features: [accA] });
    createFeatureHover(LAYERS).move(map, 10, 20, [{ id: 'a' }, { source: ACC, id: '' }]);
    expect(hovered(writes)).toHaveLength(1);
  });

  it('a highlight elsewhere leaves the hover alone; detail + popup highlights both count', () => {
    const { map, writes } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    hover.reconcile(map, [{ source: 'wd-huts', id: 7 }]);
    expect(hover.current).toEqual(handleA);
    hover.reconcile(map, [
      { source: 'wd-huts', id: 7 },
      { source: ACC, sourceLayer: 'geoplaces', id: 'a' },
    ]);
    expect(hover.current).toBeNull();
    expect(writes).toHaveLength(2);
  });
});

describe('feature hover — robustness', () => {
  it('leave clears cursor and hover', () => {
    const { map, writes, canvas } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    hover.leave(map);
    expect(canvas.style.cursor).toBe('');
    expect(cleared(writes)).toHaveLength(1);
    hover.leave(map); // idempotent
    expect(writes).toHaveLength(2);
  });

  it('a style mid-swap (query throws) clears the hover and never propagates', () => {
    const seeded = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(seeded.map, 10, 20, []);
    const swapped = fakeMap({ layers: ALL_IDS, throwOnQuery: true });
    expect(() => hover.move(swapped.map, 10, 20, [])).not.toThrow();
    expect(swapped.canvas.style.cursor).toBe('');
    expect(hover.current).toBeNull();
  });

  it('a source that cannot take feature-state is tolerated (no hover, no throw)', () => {
    const { map, canvas } = fakeMap({ layers: ALL_IDS, features: [accA], throwOnState: true });
    const hover = createFeatureHover(LAYERS);
    expect(() => hover.move(map, 10, 20, [])).not.toThrow();
    expect(hover.current).toBeNull();
    expect(canvas.style.cursor).toBe('pointer');
  });

  it('reset forgets the hover without touching a map (engine teardown)', () => {
    const { map, writes } = fakeMap({ layers: ALL_IDS, features: [accA] });
    const hover = createFeatureHover(LAYERS);
    hover.move(map, 10, 20, []);
    hover.reset();
    expect(hover.current).toBeNull();
    const fresh = fakeMap({ layers: ALL_IDS, features: [accA] });
    hover.leave(fresh.map);
    hover.reconcile(fresh.map, [handleA]);
    expect(fresh.writes).toEqual([]);
    expect(writes).toHaveLength(1);
  });
});
