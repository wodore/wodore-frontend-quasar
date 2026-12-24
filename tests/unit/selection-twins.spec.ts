//
// Selection twins (src/components/map/selection-twins.ts): the frontend
// side of the backend's "selected icon on top" contract — the style's
// `wd:selected_twins` manifest says which layers to raise and which tile
// property names a place in each twin; styles without one keep the
// `<source>-selected-icon` / `slug` convention (wodore-backend #631).
import { describe, it, expect } from 'vitest';
import {
  SELECTED_TWINS_METADATA_KEY,
  TWIN_SELECTED_GATE,
  gatedOpacity,
  legacyTwin,
  prepareSelectedTwin,
  raiseSelectedTwins,
  selectedTwins,
  twinForLayer,
  twinForMapLayer,
  twinIsGated,
  mirrorTwinFilter,
  twinMirrorFilter,
  rememberSelectedTwins,
  selectedTwinsFor,
  type SelectedTwin,
  type TwinMap,
} from '@components/map/selection-twins';

const HUTS: SelectedTwin = {
  plate: 'wd-huts-selected',
  twin: 'wd-huts-selected-icon',
  icons: 'wd-huts',
  id: 'slug',
};
const STOP: SelectedTwin = {
  plate: 'transport-stops-selected',
  twin: 'transport-stops-selected-icon',
  icons: 'transport-stops-icons',
  id: 'onestop_id',
};
const STOP_DETAIL: SelectedTwin = {
  ...STOP,
  plate: 'transport-stops-selected-detail',
  twin: 'transport-stops-selected-detail-icon',
  icons: 'transport-stops-icons-detail',
};
const PRESENCE: SelectedTwin = {
  plate: 'wd-basemap-restaurant-selected',
  twin: 'wd-basemap-restaurant-selected-icon',
  icons: 'wd-basemap-restaurant-icons',
  id: 'slug',
};
const styleWith = (...twins: unknown[]) => ({ metadata: { [SELECTED_TWINS_METADATA_KEY]: twins } });

describe('selectedTwins — the manifest', () => {
  it('reads the entries in document order', () => {
    expect(selectedTwins(styleWith(HUTS, STOP, PRESENCE))).toEqual([HUTS, STOP, PRESENCE]);
  });

  it('is empty without a manifest, and drops malformed entries', () => {
    expect(selectedTwins(null)).toEqual([]);
    expect(selectedTwins({})).toEqual([]);
    expect(selectedTwins({ metadata: null })).toEqual([]);
    expect(selectedTwins({ metadata: { other: 1 } })).toEqual([]);
    expect(selectedTwins({ metadata: { [SELECTED_TWINS_METADATA_KEY]: 'nope' } })).toEqual([]);
    expect(
      selectedTwins(styleWith(HUTS, { plate: 'x', twin: 'y' }, { ...PRESENCE, id: 7 }, null))
    ).toEqual([HUTS]);
  });
});

describe('twinForLayer', () => {
  it('resolves the twin mirroring the clicked icon layer — per zoom band', () => {
    const style = styleWith(HUTS, STOP, STOP_DETAIL, PRESENCE);
    expect(twinForLayer(style, 'wd-huts')).toEqual(HUTS);
    expect(twinForLayer(style, 'transport-stops-icons')).toEqual(STOP);
    expect(twinForLayer(style, 'transport-stops-icons-detail')).toEqual(STOP_DETAIL);
    expect(twinForLayer(style, 'wd-basemap-restaurant-icons')).toEqual(PRESENCE);
    expect(twinForLayer(style, 'building_base')).toBeNull();
    expect(twinForLayer(style, undefined)).toBeNull();
    expect(twinForLayer(null, 'wd-huts')).toBeNull();
  });
});

describe('legacyTwin', () => {
  it('is the suffix convention on slug — the twins styles had before the manifest', () => {
    expect(legacyTwin('wd-accommodations')).toEqual({
      plate: 'wd-accommodations-selected',
      twin: 'wd-accommodations-selected-icon',
      icons: 'wd-accommodations',
      id: 'slug',
    });
  });
});

describe('raiseSelectedTwins', () => {
  /** A map with an order, per-layer filters and paint — what the raise touches. */
  function fakeMap(
    layers: string[],
    filters: Record<string, unknown> = {},
    paint: Record<string, unknown> = {},
    style: { metadata?: unknown } = {}
  ) {
    const order = [...layers];
    const filterState = { ...filters };
    const paintState = { ...paint };
    const map: TwinMap & {
      order: string[];
      filterState: Record<string, unknown>;
      paintState: Record<string, unknown>;
      getLayersOrder(): string[];
      moves: number;
      getStyle(): { metadata?: unknown };
    } = {
      order,
      filterState,
      paintState,
      getStyle: () => style,
      getLayer: id => (order.includes(id) ? { id } : undefined),
      getLayersOrder: () => [...order],
      moves: 0,
      moveLayer: id => {
        map.moves++;
        order.splice(order.indexOf(id), 1);
        order.push(id);
      },
      getFilter: id => filterState[id],
      setFilter: (id, filter) => {
        filterState[id] = filter;
      },
      getPaintProperty: (id, name) => paintState[`${id}.${name}`],
      setPaintProperty: (id, name, value) => {
        paintState[`${id}.${name}`] = value;
      },
    };
    return map;
  }

  it("prepares each twin for instant selection: the icon layer's filter, opacity gated on feature-state selected", () => {
    const map = fakeMap(['wd-huts', 'wd-huts-selected', 'wd-huts-selected-icon'], {
      'wd-huts': ['==', ['get', 'count'], 1],
      'wd-huts-selected-icon': ['==', ['get', 'slug'], ''],
    });
    raiseSelectedTwins(map, [HUTS]);
    expect(map.filterState['wd-huts-selected-icon']).toEqual(['==', ['get', 'count'], 1]);
    expect(map.paintState['wd-huts-selected-icon.icon-opacity']).toEqual(TWIN_SELECTED_GATE);
    expect(twinIsGated(map, 'wd-huts-selected-icon')).toBe(true);
    // raising again leaves the prepared twin alone (idempotent gate)
    raiseSelectedTwins(map, [HUTS]);
    expect(map.paintState['wd-huts-selected-icon.icon-opacity']).toEqual(TWIN_SELECTED_GATE);
  });

  it('folds the gate into a zoom fade stop by stop (zoom may only sit at the top of an interpolate)', () => {
    const fade = ['interpolate', ['linear'], ['zoom'], 8, 0.9, 14, 0.6, 22, 0.5];
    const map = fakeMap(
      ['wd-huts', 'wd-huts-selected', 'wd-huts-selected-icon'],
      {},
      { 'wd-huts-selected-icon.icon-opacity': fade }
    );
    prepareSelectedTwin(map, HUTS);
    expect(map.paintState['wd-huts-selected-icon.icon-opacity']).toEqual([
      'interpolate',
      ['linear'],
      ['zoom'],
      8,
      ['*', 0.9, TWIN_SELECTED_GATE],
      14,
      ['*', 0.6, TWIN_SELECTED_GATE],
      22,
      ['*', 0.5, TWIN_SELECTED_GATE],
    ]);
    expect(twinIsGated(map, 'wd-huts-selected-icon')).toBe(true);
  });

  it('gatedOpacity: step ladders, plain values, nothing', () => {
    expect(gatedOpacity(undefined)).toEqual(TWIN_SELECTED_GATE);
    expect(gatedOpacity(0.8)).toEqual(['*', 0.8, TWIN_SELECTED_GATE]);
    expect(gatedOpacity(['step', ['zoom'], 0.5, 10, 1])).toEqual([
      'step',
      ['zoom'],
      ['*', 0.5, TWIN_SELECTED_GATE],
      10,
      ['*', 1, TWIN_SELECTED_GATE],
    ]);
    expect(gatedOpacity(['get', 'x'])).toEqual(['*', ['get', 'x'], TWIN_SELECTED_GATE]);
  });

  it('prepares nothing for a twin whose mirrored icon layer is not on the map', () => {
    const map = fakeMap(['wd-huts-selected-icon']);
    prepareSelectedTwin(map, HUTS);
    expect(map.filterState).toEqual({});
    expect(twinIsGated(map, 'wd-huts-selected-icon')).toBe(false);
  });

  it('moves each present plate first, then its twin, to the top — in the given order', () => {
    const map = fakeMap([
      'labels',
      'wd-huts-selected',
      'wd-huts-selected-icon',
      'wd-huts',
      'transport-stops-selected',
      'transport-stops-selected-icon',
      'transport-stops-icons',
    ]);
    raiseSelectedTwins(map, [HUTS, STOP]);
    expect(map.order).toEqual([
      'labels',
      'wd-huts',
      'transport-stops-icons',
      'wd-huts-selected',
      'wd-huts-selected-icon',
      'transport-stops-selected',
      'transport-stops-selected-icon',
    ]);
  });

  it('skips twins the style lacks (other family, other basemap) and a twin whose plate is missing', () => {
    const map = fakeMap(['a', 'transport-stops-selected-icon', 'transport-stops-icons', 'b']);
    raiseSelectedTwins(map, [HUTS, STOP]);
    expect(map.order).toEqual(['a', 'transport-stops-icons', 'b', 'transport-stops-selected-icon']);
  });

  it('is idempotent', () => {
    const map = fakeMap(['labels', 'wd-huts-selected', 'wd-huts-selected-icon', 'wd-huts']);
    raiseSelectedTwins(map, [HUTS]);
    const once = [...map.order];
    raiseSelectedTwins(map, [HUTS]);
    expect(map.order).toEqual(once);
  });

  it('moves nothing when the twins already form the top of the style (moveLayer marks the style changed even as a no-op)', () => {
    const map = fakeMap([
      'labels',
      'wd-huts',
      'wd-huts-selected',
      'wd-huts-selected-icon',
      'transport-stops-selected',
      'transport-stops-selected-icon',
    ]);
    raiseSelectedTwins(map, [HUTS, STOP]);
    expect(map.moves).toBe(0);
    // a layer added above them (an overlay) → one full re-raise
    map.order.push('new-overlay');
    raiseSelectedTwins(map, [HUTS, STOP]);
    expect(map.moves).toBe(4);
    expect(map.order.slice(-4)).toEqual([
      'wd-huts-selected',
      'wd-huts-selected-icon',
      'transport-stops-selected',
      'transport-stops-selected-icon',
    ]);
  });
  // ── the prepared twin's filter follows its icon layer forever ──

  function preparedMap() {
    const map = fakeMap(
      ['wd-huts', 'wd-huts-selected', 'wd-huts-selected-icon'],
      { 'wd-huts': ['has', 'name'] },
      {},
      styleWith(HUTS)
    );
    rememberSelectedTwins(map, [HUTS]);
    raiseSelectedTwins(map, [HUTS]); // prepares: filter := icons, opacity gated
    return map;
  }

  it('copies a UI filter on the icon layer onto the prepared twin (a stale twin would ring without the icon)', () => {
    const map = preparedMap();
    map.setFilter('wd-huts', ['in', ['get', 'kind'], ['literal', ['hut']]]);
    mirrorTwinFilter(map, 'wd-huts');
    expect(map.filterState['wd-huts-selected-icon']).toEqual([
      'in',
      ['get', 'kind'],
      ['literal', ['hut']],
    ]);
  });

  it('is a no-op for an unprepared twin (it names the place itself), a layer without a twin, a twin off the map', () => {
    const map = fakeMap(['wd-huts', 'wd-huts-selected-icon'], {}, {}, styleWith(HUTS, STOP));
    rememberSelectedTwins(map, [HUTS, STOP]);
    map.setFilter('wd-huts', ['has', 'x']);
    mirrorTwinFilter(map, 'wd-huts'); // unprepared: the naming filter stays
    expect(map.filterState['wd-huts-selected-icon']).toBeUndefined();
    mirrorTwinFilter(map, 'other-layer'); // no twin
    mirrorTwinFilter(map, 'transport-stops-icons'); // twin off the map
    expect(map.moves).toBe(0);
  });
});

describe('the remembered twins', () => {
  const style = styleWith(HUTS, STOP);
  it('are read off the style manifest once for a map that saw no style load, then served from memory', () => {
    let reads = 0;
    const map = { getStyle: () => (reads++, style) };
    expect(twinForMapLayer(map, 'wd-huts')).toEqual(HUTS); // lazy: one read
    expect(reads).toBe(1);
    expect(twinForMapLayer(map, 'transport-stops-icons')).toEqual(STOP); // remembered: no read
    expect(reads).toBe(1);
  });
  it('are whatever the control remembered — the manifest plus the overlay-owned (suffix) twins; a style load replaces them', () => {
    const map = { getStyle: () => style };
    // the overlay control: the style's manifest + a twin it added itself
    rememberSelectedTwins(map, [...selectedTwins(style), legacyTwin('wd-bookings')]);
    expect(twinForMapLayer(map, 'wd-bookings')).toEqual(legacyTwin('wd-bookings'));
    expect(twinForMapLayer(map, 'wd-huts')).toEqual(HUTS);
    // a basemap switch is a new document with its own twins
    rememberSelectedTwins(map, selectedTwins(styleWith(PRESENCE)));
    expect(twinForMapLayer(map, 'wd-huts')).toBeNull();
    expect(twinForMapLayer(map, 'wd-bookings')).toBeNull();
    expect(twinForMapLayer(map, 'wd-basemap-restaurant-icons')).toEqual(PRESENCE);
  });
  it('is empty for a map that cannot read a style', () => {
    expect(selectedTwinsFor({})).toEqual([]);
    expect(twinForMapLayer({}, 'wd-huts')).toBeNull();
  });
});

describe('twinMirrorFilter — the twin shows a selected place below the icon gate', () => {
  const COUNT = ['==', ['get', 'count'], 1];
  const GATE = ['>=', ['get', 'importance'], ['step', ['zoom'], 60, 14, 60, 15, 0]];

  it('drops the zoom importance gate, keeps the raw-place clause', () => {
    expect(twinMirrorFilter(['all', COUNT, GATE])).toEqual(COUNT);
  });

  it('keeps every other clause (UI filters) in an all', () => {
    const ui = ['in', ['get', 'category_identifier'], ['literal', ['groceries.bakery']]];
    expect(twinMirrorFilter(['all', COUNT, GATE, ui])).toEqual(['all', COUNT, ui]);
  });

  it('leaves ungated filters untouched', () => {
    expect(twinMirrorFilter(COUNT)).toBe(COUNT);
    const plain = ['all', COUNT, ['has', 'name']];
    expect(twinMirrorFilter(plain)).toBe(plain);
    expect(twinMirrorFilter(undefined)).toBeUndefined();
  });
});
