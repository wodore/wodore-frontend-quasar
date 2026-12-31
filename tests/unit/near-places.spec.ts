import { describe, expect, it } from 'vitest';
import {
  nearPlaceLayerIds,
  nearPlaceTarget,
  overlayLayerIdOfNearPlace,
} from '@selection/near-places';

const place = (identifier?: string) => ({ slug: 'yumi-1', name: 'YumiHana', identifier });
const ANCHOR = { lat: 46.9, lon: 7.4 };

describe('overlayLayerIdOfNearPlace', () => {
  it('maps the category tree onto the overlay icon layer', () => {
    expect(overlayLayerIdOfNearPlace(place('groceries.convenience'))).toBe('wd-groceries');
    expect(overlayLayerIdOfNearPlace(place('restaurant.pizza'))).toBe('wd-restaurant');
    expect(overlayLayerIdOfNearPlace(place('accommodation.hut'))).toBe('wd-accommodations');
  });
  it('is null without a category', () => {
    expect(overlayLayerIdOfNearPlace(place(undefined))).toBeNull();
  });
});

describe('nearPlaceTarget', () => {
  it('has no feature handle without an overlay layer (as before)', () => {
    const target = nearPlaceTarget(place('groceries.convenience'), ANCHOR);
    expect(target.featureRef).toBeUndefined();
    expect(target.layerId).toBeUndefined();
  });

  it('carries the place handle + layer so a pick rings it and raises its twin', () => {
    const target = nearPlaceTarget(place('groceries.convenience'), ANCHOR, {
      layerId: 'wd-groceries',
      source: 'wd-groceries',
      sourceLayer: 'geoplaces',
    });
    expect(target.layerId).toBe('wd-groceries');
    expect(target.featureRef).toEqual({
      engine: 'maplibre',
      handle: { source: 'wd-groceries', sourceLayer: 'geoplaces', id: 'yumi-1' },
    });
  });
});

describe('nearPlaceLayerIds — the layers a row can be drawn by, best first', () => {
  it("puts the overlay's icon layer first, then the family's clickable presence", () => {
    // with the overlay OFF the presence IS the family's POI layer — the
    // adapter takes the first candidate that is on the map and shown
    expect(nearPlaceLayerIds(place('restaurant.pizza'))).toEqual([
      'wd-restaurant',
      'wd-basemap-restaurant-icons',
      'wd-basemap-restaurant-minor-icons',
      'wd-basemap-restaurant-labels',
    ]);
    expect(nearPlaceLayerIds(place('health_and_emergency.clinic'))).toEqual([
      'wd-health_and_emergency',
      'wd-basemap-health_and_emergency-icons',
      'wd-basemap-health_and_emergency-minor-icons',
      'wd-basemap-health_and_emergency-labels',
    ]);
    // accommodations: the overlay slug differs from the category tree
    expect(nearPlaceLayerIds(place('accommodation.bhotel'))).toEqual([
      'wd-accommodations',
      'wd-basemap-accommodations-icons',
      'wd-basemap-accommodations-minor-icons',
      'wd-basemap-accommodations-labels',
    ]);
  });

  it('names the overlay layer only for a tree without a presence row (every POI family has one since 2026-12-27)', () => {
    expect(nearPlaceLayerIds(place('groceries.convenience'))).toEqual([
      'wd-groceries',
      'wd-basemap-groceries-icons',
      'wd-basemap-groceries-minor-icons',
      'wd-basemap-groceries-labels',
    ]);
    expect(nearPlaceLayerIds(place('unknown.thing'))).toEqual(['wd-unknown']);
  });

  it('is empty without a category', () => {
    expect(nearPlaceLayerIds(place(undefined))).toEqual([]);
  });
});
