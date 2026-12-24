import { describe, expect, it } from 'vitest';
import { nearPlaceTarget, overlayLayerIdOfNearPlace } from '@selection/near-places';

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
