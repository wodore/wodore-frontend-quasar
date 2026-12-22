//
// POI selection plate (backend `*-selected` ring + `*-selected-icon`
// twin): the state machine of src/components/map/poi-selection-plate.ts
// over a fake map — the plate lives exactly as long as a highlight
// handle names the plated feature (owner report 2026-12-17: "after
// deselection I still see the larger and the smaller icon" — the twin's
// filter used to outlive the ring on every deselect path but the
// empty-map tap).
import { describe, it, expect } from 'vitest';
import {
  createPoiPlate,
  namesFeature,
  legacyTwinOf,
  twinHiddenFilter,
  twinNamingFilter,
  type PlateMap,
  gatesOnSelected,
} from '@components/map/poi-selection-plate';

interface Write {
  kind: 'state' | 'filter';
  id: unknown;
  value: unknown;
}

interface FakeOptions {
  /** `false`: the style carries no twin layer for the plated source. */
  twin?: boolean;
  throwOnSetFilter?: boolean;
  throwOnSetFeatureState?: boolean;
}

/** A map that only records what the plate writes — MapLibre's own
 *  behaviour on a missing source / an unloaded style is simulated by
 *  the `throwOn*` switches. */
function fakeMap(options: FakeOptions = {}) {
  const writes: Write[] = [];
  /** The twins' live paint — a later PREPARE (the raise) gates it. */
  const paint: Record<string, unknown> = {};
  const map: PlateMap = {
    setFeatureState(target, state) {
      if (options.throwOnSetFeatureState) throw new Error('Style is not done loading');
      writes.push({ kind: 'state', id: target, value: state });
    },
    getLayer(id) {
      return options.twin === false ? undefined : { id };
    },
    setFilter(id, filter) {
      if (options.throwOnSetFilter) throw new Error('Style is not done loading');
      writes.push({ kind: 'filter', id, value: filter });
    },
    getPaintProperty(id, name) {
      return paint[`${id}.${name}`];
    },
  };
  return {
    map,
    paint,
    writes,
    states: () => writes.filter(w => w.kind === 'state'),
    filters: () => writes.filter(w => w.kind === 'filter'),
  };
}

const ACC = 'wd-accommodations';
const featureA = {
  source: ACC,
  sourceLayer: 'geoplaces',
  id: 'a',
  properties: { slug: 'a', color: '#47617E' },
};
const handleA = { source: ACC, sourceLayer: 'geoplaces', id: 'a' };

describe('POI selection plate', () => {
  it('set draws the ring and names the slug in the twin filter', () => {
    const { map, states, filters } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, featureA);
    expect(states()).toEqual([
      {
        kind: 'state',
        id: { source: ACC, sourceLayer: 'geoplaces', id: 'a' },
        value: { selected: true, color: '#47617E' },
      },
    ]);
    expect(filters()).toEqual([
      { kind: 'filter', id: legacyTwinOf(ACC).layer, value: twinNamingFilter('slug', 'a') },
    ]);
    expect(plate.current).toEqual({
      source: ACC,
      sourceLayer: 'geoplaces',
      id: 'a',
      twin: legacyTwinOf(ACC),
    });
  });

  it('a missing or non-string color plates with a null ring color', () => {
    const { map, states } = fakeMap();
    createPoiPlate().set(map, { ...featureA, properties: { slug: 'a', color: 42 } });
    expect(states()[0]?.value).toEqual({ selected: true, color: null });
  });

  it('never plates an empty identity (no id, or a cluster placeholder id)', () => {
    const { map, writes } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, { ...featureA, id: undefined });
    plate.set(map, { ...featureA, id: '' });
    plate.set(map, null);
    expect(writes).toEqual([]);
    expect(plate.current).toBeNull();
  });

  it('set replaces a previous plate: the old ring goes off and its twin filter resets first', () => {
    const { map, writes } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, featureA);
    plate.set(map, { ...featureA, id: 'b', properties: { slug: 'b' } });
    expect(writes.slice(2)).toEqual([
      {
        kind: 'state',
        id: { source: ACC, sourceLayer: 'geoplaces', id: 'a' },
        value: { selected: false, color: null },
      },
      { kind: 'filter', id: legacyTwinOf(ACC).layer, value: twinHiddenFilter('slug') },
      {
        kind: 'state',
        id: { source: ACC, sourceLayer: 'geoplaces', id: 'b' },
        value: { selected: true, color: null },
      },
      { kind: 'filter', id: legacyTwinOf(ACC).layer, value: twinNamingFilter('slug', 'b') },
    ]);
    expect(plate.current?.id).toBe('b');
  });

  it('reconcile keeps the plate while a highlight handle names it', () => {
    const { map, writes } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, featureA);
    // detail first, a popup on top — the plated one is still named
    plate.reconcile(map, [{ source: 'wd-huts', id: 7 }, handleA]);
    expect(writes).toHaveLength(2);
    expect(plate.current?.id).toBe('a');
  });

  it('reconcile matches ids loosely (numeric feature id vs string) but needs source and source-layer', () => {
    expect(
      namesFeature(
        { source: ACC, sourceLayer: 'geoplaces', id: 5 },
        { source: ACC, sourceLayer: 'geoplaces', id: '5' }
      )
    ).toBe(true);
    expect(
      namesFeature({ source: ACC, id: 'a' }, { source: ACC, sourceLayer: 'geoplaces', id: 'a' })
    ).toBe(false);
    expect(
      namesFeature(
        { source: 'wd-huts', sourceLayer: 'geoplaces', id: 'a' },
        { source: ACC, sourceLayer: 'geoplaces', id: 'a' }
      )
    ).toBe(false);
    expect(
      namesFeature(
        { source: ACC, sourceLayer: 'geoplaces', id: 'b' },
        { source: ACC, sourceLayer: 'geoplaces', id: 'a' }
      )
    ).toBe(false);
    // placeholders never name anything
    expect(
      namesFeature(
        { source: ACC, sourceLayer: 'geoplaces', id: '' },
        { source: ACC, sourceLayer: 'geoplaces', id: '' }
      )
    ).toBe(false);
    expect(
      namesFeature(
        { source: ACC, sourceLayer: 'geoplaces' },
        { source: ACC, sourceLayer: 'geoplaces', id: 'a' }
      )
    ).toBe(false);
  });

  it('reconcile clears the plate once no handle names it — the deselect paths', () => {
    const { map, writes } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, featureA);
    // popup closed / detail closed / route left → highlights gone
    plate.reconcile(map, []);
    expect(writes.slice(2)).toEqual([
      {
        kind: 'state',
        id: { source: ACC, sourceLayer: 'geoplaces', id: 'a' },
        value: { selected: false, color: null },
      },
      { kind: 'filter', id: legacyTwinOf(ACC).layer, value: twinHiddenFilter('slug') },
    ]);
    expect(plate.current).toBeNull();
    // idempotent: nothing left to clear
    plate.reconcile(map, []);
    expect(writes).toHaveLength(4);
  });

  it('reconcile clears a popup plate once only the routed detail below it is highlighted', () => {
    // detail on A open (plated), popup on B (plated), popup B closed:
    // the highlights are back to [A] — B's plate must go, A keeps its ring.
    const { map, writes } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, featureA);
    plate.set(map, { ...featureA, id: 'b', properties: { slug: 'b' } });
    plate.reconcile(map, [handleA]);
    expect(writes.at(-2)).toEqual({
      kind: 'state',
      id: { source: ACC, sourceLayer: 'geoplaces', id: 'b' },
      value: { selected: false, color: null },
    });
    expect(plate.current).toBeNull();
  });

  it('reconcile without a plate writes nothing', () => {
    const { map, writes } = fakeMap();
    createPoiPlate().reconcile(map, [handleA]);
    expect(writes).toEqual([]);
  });

  it('a map mid-style-swap (setFilter throws) never breaks the watcher, and clear forgets the plate first', () => {
    // the ring write succeeds, the twin write throws — in clear …
    const clearing = fakeMap({ throwOnSetFilter: true });
    const plate = createPoiPlate();
    // seed the plate on a healthy map
    plate.set(fakeMap().map, featureA);
    expect(() => plate.reconcile(clearing.map, [])).not.toThrow();
    expect(plate.current).toBeNull(); // forgotten before the failing write
    expect(clearing.states()).toHaveLength(1);
    // … and in set (the feature-state write throws first → no plate)
    const setting = fakeMap({ throwOnSetFeatureState: true });
    expect(() => plate.set(setting.map, featureA)).not.toThrow();
    expect(plate.current).toBeNull();
    expect(setting.filters()).toEqual([]);
  });

  it('a style without the twin layer plates the ring only', () => {
    const { map, states, filters } = fakeMap({ twin: false });
    const plate = createPoiPlate();
    plate.set(map, featureA);
    expect(states()).toHaveLength(1);
    expect(filters()).toEqual([]);
    expect(plate.current?.id).toBe('a');
    plate.clear(map);
    expect(states()).toHaveLength(2);
  });

  it('reset forgets the plate without touching a map (engine teardown)', () => {
    const { map, writes } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, featureA);
    plate.reset();
    expect(plate.current).toBeNull();
    plate.reconcile(map, []);
    plate.clear(map);
    expect(writes).toHaveLength(2);
  });

  it('names the place through the style manifest: the twin layer and id property it declares', () => {
    // a Transitland stop: the twin is not named after its source, and
    // places are named by onestop_id (the feature-state id IS that value)
    const { map, writes } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, {
      source: 'transitland_stops',
      sourceLayer: 'stops',
      id: 's-u0jtb66q0q-zermattbahnhof',
      properties: {},
      twin: { layer: 'transport-stops-selected-icon', idProp: 'onestop_id' },
    });
    expect(writes[1]).toEqual({
      kind: 'filter',
      id: 'transport-stops-selected-icon',
      value: twinNamingFilter('onestop_id', 's-u0jtb66q0q-zermattbahnhof'),
    });
    expect(plate.current?.twin).toEqual({
      layer: 'transport-stops-selected-icon',
      idProp: 'onestop_id',
    });
    plate.clear(map);
    // clear: ring off (state), then the SAME twin layer and property reset
    expect(writes[2]).toMatchObject({ kind: 'state' });
    expect(writes[3]).toEqual({
      kind: 'filter',
      id: 'transport-stops-selected-icon',
      value: twinHiddenFilter('onestop_id'),
    });
  });

  const GATE = ['case', ['boolean', ['feature-state', 'selected'], false], 1, 0];

  it('a PREPARED twin needs no filter: the feature-state write shows it, clear writes no filter reset', () => {
    const { map, paint, writes } = fakeMap();
    paint['wd-huts-selected-icon.icon-opacity'] = GATE;
    const plate = createPoiPlate();
    plate.set(map, { ...featureA, twin: { layer: 'wd-huts-selected-icon', idProp: 'slug' } });
    expect(writes.map(w => w.kind)).toEqual(['state']); // no filter write
    plate.clear(map);
    expect(writes.map(w => w.kind)).toEqual(['state', 'state']); // still no filter write
  });

  it('prepared between a set and its clear (the race a stored flag lost): clear reads the twin LIVE and writes no filter', () => {
    // owner path: a deep link plates a place before the overlays (and their
    // raise) land — the twin is named by filter; the raise then prepares it
    const { map, paint, filters } = fakeMap();
    const plate = createPoiPlate();
    plate.set(map, { ...featureA, twin: { layer: 'wd-huts-selected-icon', idProp: 'slug' } });
    expect(filters()).toHaveLength(1); // unprepared: the place is named
    paint['wd-huts-selected-icon.icon-opacity'] = GATE; // the raise prepared it
    plate.clear(map);
    expect(filters()).toHaveLength(1); // no `id == ''` on a gated twin …
    plate.set(map, { ...featureA, twin: { layer: 'wd-huts-selected-icon', idProp: 'slug' } });
    expect(filters()).toHaveLength(1); // … and the next selection writes none either
  });

  it('gatesOnSelected matches the feature-state pair only — a name that merely contains the word is not a gate', () => {
    expect(gatesOnSelected(GATE)).toBe(true);
    expect(gatesOnSelected(['*', ['interpolate', ['linear'], ['zoom'], 12, 1, 14, 0], GATE])).toBe(
      true
    );
    expect(gatesOnSelected(['get', 'selected_name'])).toBe(false);
    expect(gatesOnSelected(['==', ['get', 'was_selected'], 1])).toBe(false);
    expect(gatesOnSelected(['case', ['has', 'selected'], 1, 0])).toBe(false);
    expect(gatesOnSelected(undefined)).toBe(false);
  });

  it('a null twin falls back to the suffix convention on slug (styles without a manifest)', () => {
    const { map, filters } = fakeMap();
    createPoiPlate().set(map, { ...featureA, twin: null });
    expect(filters()).toEqual([
      { kind: 'filter', id: legacyTwinOf(ACC).layer, value: twinNamingFilter('slug', 'a') },
    ]);
  });

  it('clear without a plate writes nothing', () => {
    const { map, writes } = fakeMap();
    createPoiPlate().clear(map);
    expect(writes).toEqual([]);
  });
});
