//
// Selection twins (src/components/map/selection-twins.ts): the frontend
// side of the backend's "selected icon on top" contract — the style's
// `wd:selected_twins` manifest says which layers to raise and which tile
// property names a place in each twin; styles without one keep the
// `<source>-selected-icon` / `slug` convention (wodore-backend #631).
import { describe, it, expect } from 'vitest';
import {
  SELECTED_TWINS_METADATA_KEY,
  legacyTwin,
  raiseSelectedTwins,
  selectedTwins,
  twinForLayer,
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
  function fakeMap(layers: string[]) {
    const order = [...layers];
    const map: TwinMap & { order: string[] } = {
      order,
      getLayer: id => (order.includes(id) ? { id } : undefined),
      moveLayer: id => {
        order.splice(order.indexOf(id), 1);
        order.push(id);
      },
    };
    return map;
  }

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
    const map = fakeMap(['a', 'transport-stops-selected-icon', 'b']);
    raiseSelectedTwins(map, [HUTS, STOP]);
    expect(map.order).toEqual(['a', 'b', 'transport-stops-selected-icon']);
  });

  it('is idempotent', () => {
    const map = fakeMap(['labels', 'wd-huts-selected', 'wd-huts-selected-icon', 'wd-huts']);
    raiseSelectedTwins(map, [HUTS]);
    const once = [...map.order];
    raiseSelectedTwins(map, [HUTS]);
    expect(map.order).toEqual(once);
  });
});
