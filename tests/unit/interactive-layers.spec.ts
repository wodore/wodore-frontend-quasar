import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type { StyleLayer } from 'maplibre-gl';
import {
  derivedClaimedLayers,
  derivedInteractiveLayers,
  interactiveLayerIdsNow,
  tapTargetsInteractiveLayer,
  visibleTapHits,
  type TapHitLike,
  type TapQueryMap,
} from '@stores/map/utils/interactive-layers';
import { MIN_HUT_CLICK_ZOOM } from '@stores/map/utils/map-constants';
import { createRegistry, setDefaultRegistry } from '@selection/registry';
import { definePresentation, type Presentation } from '@selection/types';
import { targetsFromFeatures, type RenderedFeatureLike } from '@selection/props-from-feature';
import { accommodationEntry } from '@selection/entries/accommodation';
import { amenityEntry } from '@selection/entries/amenity';
import { amenityClusterEntry } from '@selection/entries/amenity-cluster';
import { geoplaceDefaultEntry } from '@selection/entries/geoplace-default';
import { transportEntry } from '@selection/entries/transport';
import {
  ACCOMMODATIONS_PRESENCE_LAYERS,
  ACCOMMODATIONS_PRESENCE_MIN_ZOOM,
  AMENITY_LAYERS,
  AMENITY_PRESENCE,
  AMENITY_PRESENCE_FAMILIES,
  AMENITY_PRESENCE_LAYERS,
  AMENITY_PRESENCE_MIN_ZOOM,
  AMENITY_SUBTREES,
  TRANSPORT_PRESENCE_LAYERS,
  TRANSPORT_PRESENCE_MIN_ZOOM,
  WD_ACCOMMODATIONS_CLUSTER_LAYER,
  WD_ACCOMMODATIONS_LAYER,
} from '@selection/map-layer-ids';

/** Minimal MapLibre stub — only what the tap guard needs. `hidden`:
 *  layers whose visibility is `none` — set at runtime or baked into the
 *  style document; MapLibre reports both through getLayoutProperty. */
function stubMap(opts: {
  zoom: number;
  layers: string[];
  hits?: number;
  hidden?: string[];
  /** The hits `queryRenderedFeatures` answers with (default: `hits`
   *  empty slots — layers without a layer object pass every filter). */
  hitsWith?: TapHitLike[];
  /** Feature ids whose `hovered` state is true. */
  hovered?: unknown[];
}): TapQueryMap {
  return {
    getZoom: () => opts.zoom,
    getLayer: (id: string) => (opts.layers.includes(id) ? ({ id } as StyleLayer) : undefined),
    getLayoutProperty: (id: string) => ((opts.hidden ?? []).includes(id) ? 'none' : undefined),
    queryRenderedFeatures: vi.fn(() => opts.hitsWith ?? new Array(opts.hits ?? 0)),
    getFeatureState: vi.fn((target: { id?: unknown }) => ({
      hovered: (opts.hovered ?? []).includes(target.id),
    })),
  };
}

function entryWithClaim(id: string, layer: string, minZoom?: number): Presentation {
  return definePresentation<Record<string, unknown>>({
    id,
    match: { source: 'geoplace' },
    capabilities: ['detail'],
    mapLayers: [{ layer, minZoom }],
  });
}

describe('derived interactive layers', () => {
  it('compiles entry layer claims into the interactive list (order, gates)', () => {
    const a = entryWithClaim('a', 'layer-a', 7);
    const b = entryWithClaim('b', 'layer-b');
    expect(derivedInteractiveLayers([a, b])).toEqual([
      { id: 'layer-a', minZoom: 7 },
      { id: 'layer-b', minZoom: undefined },
    ]);
    // Claimed layers carry their owning entry (claim-based resolution).
    expect(derivedClaimedLayers([a, b]).map(c => c.entry.id)).toEqual(['a', 'b']);
  });

  it('includes the wd-huts claim with the hut-click zoom gate from the entries', () => {
    // The INSTALLED registry (entries/index via the store import chain is
    // not part of this spec — install explicitly).
    setDefaultRegistry(
      createRegistry([
        accommodationEntry,
        amenityEntry,
        amenityClusterEntry,
        transportEntry,
        geoplaceDefaultEntry,
      ])
    );
    try {
      const layers = derivedInteractiveLayers();
      const huts = layers.find(l => l.id === 'wd-huts');
      expect(huts).toEqual({ id: 'wd-huts', minZoom: MIN_HUT_CLICK_ZOOM });
      // The occupation circles carry the same claim (PR2 behavior
      // change): every wd-huts-family layer is interactive.
      expect(layers.filter(l => l.id.startsWith('wd-huts')).length).toBeGreaterThan(1);
    } finally {
      setDefaultRegistry(createRegistry([]));
    }
  });

  it('claims the accommodations overlay layer at floor 5 (hut details view)', () => {
    setDefaultRegistry(createRegistry([accommodationEntry]));
    try {
      const layers = derivedInteractiveLayers();
      expect(layers).toContainEqual({ id: WD_ACCOMMODATIONS_LAYER, minZoom: 5 });
      // Both claim families resolve to the SAME entry (the accommodation
      // detail surface serves huts and geoplace accommodations alike).
      const claims = derivedClaimedLayers();
      expect(claims.find(c => c.id === WD_ACCOMMODATIONS_LAYER)?.entry.id).toBe('accommodation');
      expect(claims.find(c => c.id === 'wd-huts')?.entry.id).toBe('accommodation');
    } finally {
      setDefaultRegistry(createRegistry([]));
    }
  });

  it('claims the TRANSPORT presence layers — a passive station icon is clickable (backend #506)', () => {
    // With the overlay OFF the presence IS the family's POI layer: a click
    // on a passive station icon/names opens the same place the overlay's
    // popup opens (owner 2026-11-26). Same entry → same popup pipeline.
    setDefaultRegistry(createRegistry([transportEntry]));
    try {
      const layers = derivedInteractiveLayers();
      const claims = derivedClaimedLayers();
      for (const layer of TRANSPORT_PRESENCE_LAYERS) {
        // the click gate is strict (zoom > minZoom): floor − 1 opens
        // exactly from the presence's own style floor
        expect(layers).toContainEqual({ id: layer, minZoom: TRANSPORT_PRESENCE_MIN_ZOOM - 1 });
        const claim = claims.find(c => c.id === layer);
        expect(claim?.entry.id).toBe('transport');
        expect(claim?.idProp).toBe('onestop_id');
      }
    } finally {
      setDefaultRegistry(createRegistry([]));
    }
  });

  it('presence ids follow the ONE naming source (legacy transit- alias included)', () => {
    // Derived from presenceLayerPrefix — a rename there follows here.
    // Backend #632: names live in the icon layers, every POI family has a
    // low band (`-minor-icons`) under the street labels, bus stops got their
    // own layer; the pre-#632 name layers stay claimed (inert once absent).
    expect([...TRANSPORT_PRESENCE_LAYERS]).toEqual([
      'wd-basemap-transit-stations',
      'wd-basemap-transit-stations-hover',
      'wd-basemap-transit-stations-other',
      'wd-basemap-transit-stations-other-hover',
      'wd-basemap-transit-stops',
      'wd-basemap-transit-stops-hover',
      'wd-basemap-transit-stations-label',
    ]);
    expect([...ACCOMMODATIONS_PRESENCE_LAYERS]).toEqual([
      'wd-basemap-accommodations-icons',
      'wd-basemap-accommodations-hover',
      'wd-basemap-accommodations-minor-icons',
      'wd-basemap-accommodations-minor-hover',
      'wd-basemap-accommodations-labels',
    ]);
  });

  it('claims the ACCOMMODATIONS presence layers — a passive icon is clickable', () => {
    setDefaultRegistry(createRegistry([accommodationEntry]));
    try {
      const layers = derivedInteractiveLayers();
      const claims = derivedClaimedLayers();
      for (const layer of ACCOMMODATIONS_PRESENCE_LAYERS) {
        expect(layers).toContainEqual({ id: layer, minZoom: ACCOMMODATIONS_PRESENCE_MIN_ZOOM - 1 });
        const claim = claims.find(c => c.id === layer);
        expect(claim?.entry.id).toBe('accommodation');
        expect(claim?.idProp).toBe('slug');
      }
    } finally {
      setDefaultRegistry(createRegistry([]));
    }
  });

  it('a tap on a presence station opens from its floor (strict gate)', () => {
    const map = stubMap({
      zoom: TRANSPORT_PRESENCE_MIN_ZOOM,
      layers: [...TRANSPORT_PRESENCE_LAYERS],
      hits: 1,
    });
    expect(
      tapTargetsInteractiveLayer(map, 10, 10, [
        { id: TRANSPORT_PRESENCE_LAYERS[0], minZoom: TRANSPORT_PRESENCE_MIN_ZOOM - 1 },
      ])
    ).toBe(true);
    // one zoom below the floor nothing renders → no claim
    const below = stubMap({
      zoom: TRANSPORT_PRESENCE_MIN_ZOOM - 1,
      layers: [...TRANSPORT_PRESENCE_LAYERS],
      hits: 1,
    });
    expect(
      tapTargetsInteractiveLayer(below, 10, 10, [
        { id: TRANSPORT_PRESENCE_LAYERS[0], minZoom: TRANSPORT_PRESENCE_MIN_ZOOM - 1 },
      ])
    ).toBe(false);
  });

  it('claims all ten amenity symbol layers at their tier floors, then the presence claims', () => {
    setDefaultRegistry(createRegistry([amenityEntry]));
    try {
      const layers = derivedInteractiveLayers();
      // the overlays' own symbol layers first, each at its tier floor …
      // … each with its hover plate (backend #632) at the same floor
      expect(layers.slice(0, AMENITY_LAYERS.length)).toEqual(
        AMENITY_SUBTREES.flatMap(({ subtree, minZoom }) => [
          { id: `wd-${subtree}`, minZoom },
          { id: `wd-${subtree}-hover`, minZoom },
        ])
      );
      // spot-check the three tiers (backend importance bands)
      expect(layers.find(l => l.id === 'wd-restaurant')).toEqual({
        id: 'wd-restaurant',
        minZoom: 5,
      });
      expect(layers.find(l => l.id === 'wd-groceries')).toEqual({
        id: 'wd-groceries',
        minZoom: 9,
      });
      expect(layers.find(l => l.id === 'wd-automotive')).toEqual({
        id: 'wd-automotive',
        minZoom: 13,
      });
      // … then the passive presence of the families that ship one (D5)
      expect(layers.slice(AMENITY_LAYERS.length)).toEqual(
        AMENITY_PRESENCE_LAYERS.map(({ layer, minZoom }) => ({ id: layer, minZoom }))
      );
      // claims resolve to the amenity entry (popup surface)
      for (const claim of derivedClaimedLayers()) {
        expect(claim.entry.id).toBe('amenity');
        expect(claim.idProp).toBe('slug');
      }
    } finally {
      setDefaultRegistry(createRegistry([]));
    }
  });

  it('claims the cluster layers at the same tier floors (cluster entry)', () => {
    setDefaultRegistry(createRegistry([amenityClusterEntry]));
    try {
      const layers = derivedInteractiveLayers();
      // ten subtree clusters + the accommodations cluster, floors mirror
      // the symbol layers
      expect(layers).toEqual([
        ...AMENITY_SUBTREES.map(({ subtree, minZoom }) => ({
          id: `wd-${subtree}-clusters`,
          minZoom,
        })),
        { id: WD_ACCOMMODATIONS_CLUSTER_LAYER, minZoom: 5 },
      ]);
      for (const claim of derivedClaimedLayers()) {
        expect(claim.entry.id).toBe('amenity-cluster');
      }
    } finally {
      setDefaultRegistry(createRegistry([]));
    }
  });
});

// ── Amenity POI presence (backend map-style-templates D5) ───────────────
// The tier-A amenity overlays (restaurant, health_and_emergency,
// outdoor_services) ship a passive basemap presence: `wd-basemap-<family>
// -{selected,icons,labels}`, icons from z12 (`POI_PRESENCE_ICON_FLOOR`),
// names from z15, the source promoting the same `slug` as the overlay.
// With the overlay OFF the presence IS the family's POI layer — a click
// on a passive icon must open the same place the overlay's popup opens
// (owner 2026-11-26).
describe('amenity POI presence claims (backend map-style-templates D5)', () => {
  beforeEach(() => setDefaultRegistry(createRegistry([amenityEntry])));
  afterEach(() => setDefaultRegistry(createRegistry([])));

  /** The entry's claims in the click handler's shape (WdMapView onMapClick). */
  const clickClaims = () =>
    derivedClaimedLayers().map(c => ({
      layer: c.id,
      source: c.entry.match.source,
      idProp: c.idProp,
      minZoom: c.minZoom,
      entry: c.entry,
    }));
  const presenceIds = AMENITY_PRESENCE_LAYERS.map(({ layer }) => layer);

  it("names every family's block from the ONE naming source — icons, hover plates, the minor band and the pre-#632 labels under one floor", () => {
    expect([...AMENITY_PRESENCE.keys()]).toEqual([
      'restaurant',
      'health_and_emergency',
      'outdoor_services',
    ]);
    // the backend composes `wd-basemap-{{layer.family}}-{icons,minor-icons,labels}` — no alias
    expect(AMENITY_PRESENCE.get('health_and_emergency')).toEqual({
      layers: [
        'wd-basemap-health_and_emergency-icons',
        'wd-basemap-health_and_emergency-hover',
        'wd-basemap-health_and_emergency-minor-icons',
        'wd-basemap-health_and_emergency-minor-hover',
        'wd-basemap-health_and_emergency-labels',
      ],
      iconFloor: 12,
    });
    expect(AMENITY_PRESENCE_LAYERS.map(({ layer }) => layer)).toEqual([
      'wd-basemap-restaurant-icons',
      'wd-basemap-restaurant-hover',
      'wd-basemap-restaurant-minor-icons',
      'wd-basemap-restaurant-minor-hover',
      'wd-basemap-restaurant-labels',
      'wd-basemap-health_and_emergency-icons',
      'wd-basemap-health_and_emergency-hover',
      'wd-basemap-health_and_emergency-minor-icons',
      'wd-basemap-health_and_emergency-minor-hover',
      'wd-basemap-health_and_emergency-labels',
      'wd-basemap-outdoor_services-icons',
      'wd-basemap-outdoor_services-hover',
      'wd-basemap-outdoor_services-minor-icons',
      'wd-basemap-outdoor_services-minor-hover',
      'wd-basemap-outdoor_services-labels',
    ]);
    // the backend icon floor (`POI_PRESENCE_ICON_FLOOR`); the claim sits one below it
    expect(AMENITY_PRESENCE_MIN_ZOOM).toBe(12);
    expect(AMENITY_PRESENCE_LAYERS.every(({ minZoom }) => minZoom === 11)).toBe(true);
  });

  it("claims each family's presence for the amenity entry, gated at floor − 1 with the overlay's id property", () => {
    const layers = derivedInteractiveLayers();
    const claims = derivedClaimedLayers();
    for (const family of AMENITY_PRESENCE_FAMILIES) {
      for (const layer of AMENITY_PRESENCE.get(family)?.layers ?? []) {
        // the click gate is strict (zoom > minZoom): floor − 1 opens
        // exactly from the presence's own icon floor
        expect(layers).toContainEqual({ id: layer, minZoom: AMENITY_PRESENCE_MIN_ZOOM - 1 });
        const claim = claims.find(c => c.id === layer);
        expect(claim?.entry.id).toBe('amenity');
        expect(claim?.idProp).toBe('slug');
      }
    }
  });

  it('does not claim the `-selected` plate — the ring around a CLICKED icon is nothing to click', () => {
    const claimed = derivedInteractiveLayers().map(l => l.id);
    for (const family of AMENITY_PRESENCE_FAMILIES) {
      expect(claimed).not.toContain(`wd-basemap-${family}-selected`);
    }
    // every claim is distinct; the overlay claims are untouched
    expect(new Set(claimed).size).toBe(claimed.length);
    for (const { layer } of AMENITY_LAYERS) expect(claimed).toContain(layer);
  });

  it("a click on a passive icon resolves to the SAME target as the overlay's icon (owner 2026-11-26)", () => {
    const claims = clickClaims();
    const presenceHit: RenderedFeatureLike = {
      layer: { id: 'wd-basemap-restaurant-icons' },
      source: 'wd-basemap-restaurant',
      properties: { slug: 'ristorante-alfio', count: 1 },
      geometry: { type: 'Point', coordinates: [8.15, 46.55] },
    };
    const overlayHit: RenderedFeatureLike = {
      ...presenceHit,
      layer: { id: 'wd-restaurant' },
      source: 'wd-restaurant',
    };
    const fromPresence = targetsFromFeatures([presenceHit], claims, 12);
    expect(fromPresence).toHaveLength(1);
    expect(fromPresence[0].entry?.id).toBe('amenity');
    expect(targetsFromFeatures([overlayHit], claims, 12).map(i => i.target.key)).toEqual([
      fromPresence[0].target.key,
    ]);
    // …from the icon floor on (z12 > gate 11); one zoom lower nothing renders
    expect(targetsFromFeatures([presenceHit], claims, 11)).toEqual([]);
    // the name is the same place too
    const labelHit: RenderedFeatureLike = {
      ...presenceHit,
      layer: { id: 'wd-basemap-restaurant-labels' },
    };
    expect(targetsFromFeatures([labelHit], claims, 15).map(i => i.target.key)).toEqual([
      fromPresence[0].target.key,
    ]);
    // stacked overlay icon + its passive twin: ONE target — never a 1/1 switcher
    expect(targetsFromFeatures([overlayHit, presenceHit], claims, 12)).toHaveLength(1);
  });

  it('with the overlay OFF the tap guard predicts a hit on the passive icons from the floor', () => {
    const map = stubMap({ zoom: AMENITY_PRESENCE_MIN_ZOOM, layers: presenceIds, hits: 1 });
    expect(tapTargetsInteractiveLayer(map, 10, 10)).toBe(true);
    expect(map.queryRenderedFeatures).toHaveBeenCalledWith([10, 10], { layers: presenceIds });
    // below the floor nothing renders → nothing is claimed, nothing is queried
    const below = stubMap({ zoom: AMENITY_PRESENCE_MIN_ZOOM - 1, layers: presenceIds, hits: 1 });
    expect(tapTargetsInteractiveLayer(below, 10, 10)).toBe(false);
    expect(below.queryRenderedFeatures).not.toHaveBeenCalled();
  });

  it('with the overlay ON its hidden presence is skipped — only the overlay layers are queried', () => {
    // syncPresenceVisibility set the family's presence to visibility:none
    const overlay = AMENITY_PRESENCE_FAMILIES.map(family => `wd-${family}`);
    const map = stubMap({
      zoom: 13,
      layers: [...overlay, ...presenceIds],
      hits: 1,
      hidden: presenceIds,
    });
    expect(tapTargetsInteractiveLayer(map, 10, 10)).toBe(true);
    expect(map.queryRenderedFeatures).toHaveBeenCalledWith([10, 10], { layers: overlay });
  });

  it('is a no-op on a style without the presence rows (frontend deployed before the backend)', () => {
    // The claims ship before or with the backend's rows: on a backend
    // without them the basemap style simply lacks those layers.
    const overlay = AMENITY_LAYERS.map(({ layer }) => layer);
    const map = stubMap({ zoom: 14, layers: overlay, hits: 0 });
    expect(tapTargetsInteractiveLayer(map, 10, 10)).toBe(false);
    // the overlay's own claims are unaffected; the absent ones are never queried
    expect(map.queryRenderedFeatures).toHaveBeenCalledTimes(1);
    expect(map.queryRenderedFeatures).toHaveBeenCalledWith([10, 10], { layers: overlay });
  });
});

describe('tapTargetsInteractiveLayer', () => {
  const LAYERS = [
    { id: 'wd-huts', minZoom: MIN_HUT_CLICK_ZOOM },
    { id: 'wd-huts-occupation', minZoom: MIN_HUT_CLICK_ZOOM },
  ];

  it('falls through at the zoom gate even when a feature renders', () => {
    // zoom === gate is NOT handled (strict >), mirroring the click handler
    const map = stubMap({ zoom: MIN_HUT_CLICK_ZOOM, layers: ['wd-huts'], hits: 1 });
    expect(tapTargetsInteractiveLayer(map, 5, 5, LAYERS)).toBe(false);
  });

  it('claims the tap above the gate when a feature renders', () => {
    const map = stubMap({ zoom: MIN_HUT_CLICK_ZOOM + 1, layers: ['wd-huts'], hits: 2 });
    expect(tapTargetsInteractiveLayer(map, 5, 5, LAYERS)).toBe(true);
    expect(map.queryRenderedFeatures).toHaveBeenCalledWith([5, 5], { layers: ['wd-huts'] });
  });

  it('falls through when no feature renders above the gate', () => {
    const map = stubMap({ zoom: 12, layers: ['wd-huts'], hits: 0 });
    expect(tapTargetsInteractiveLayer(map, 5, 5, LAYERS)).toBe(false);
  });

  it('ignores a HIDDEN claimed layer even where a feature renders', () => {
    // queryRenderedFeatures does not check `visibility`: a family's
    // passive presence, hidden while its overlay is on, still answers.
    // Without this filter an invisible stop would claim the tap and
    // keep it from the overlay's own icons. (A visibility baked into the
    // style document by a basemap switch is reported the same way.)
    const hidden = stubMap({ zoom: 12, layers: ['wd-huts'], hits: 1, hidden: ['wd-huts'] });
    expect(tapTargetsInteractiveLayer(hidden, 5, 5, LAYERS)).toBe(false);
    expect(hidden.queryRenderedFeatures).not.toHaveBeenCalled();
    // a layer with no visibility set is shown
    const shown = stubMap({ zoom: 12, layers: ['wd-huts'], hits: 1 });
    expect(tapTargetsInteractiveLayer(shown, 5, 5, LAYERS)).toBe(true);
    // …and the check never serializes the style: no getStyle on the map
    expect('getStyle' in shown).toBe(false);
  });

  it('treats a layer as not shown while its style cannot answer', () => {
    const broken = {
      ...stubMap({ zoom: 12, layers: ['wd-huts'], hits: 1 }),
      getLayoutProperty: () => {
        throw new Error('style not loaded');
      },
    };
    expect(tapTargetsInteractiveLayer(broken, 5, 5, LAYERS)).toBe(false);
  });

  it('skips layers absent from the current style (catalog epoch safety)', () => {
    const map = stubMap({ zoom: 12, layers: [], hits: 0 });
    expect(tapTargetsInteractiveLayer(map, 5, 5, LAYERS)).toBe(false);
    expect(map.queryRenderedFeatures).not.toHaveBeenCalled();
  });

  it('survives a style-not-loaded queryRenderedFeatures throw', () => {
    const map = stubMap({ zoom: 12, layers: ['wd-huts'], hits: 1 });
    (map.queryRenderedFeatures as ReturnType<typeof vi.fn>).mockImplementation(() => {
      throw new Error('style not loaded');
    });
    expect(tapTargetsInteractiveLayer(map, 5, 5, LAYERS)).toBe(false);
  });
});

describe('interactiveLayerIdsNow', () => {
  const LAYERS = [
    { id: 'wd-accommodations' }, // no gate
    { id: 'wd-huts', minZoom: MIN_HUT_CLICK_ZOOM },
    { id: 'wd-basemap-restaurant-icons', minZoom: 11 },
  ];

  it('lists the claimed layers that are shown and above their gate, in registry order', () => {
    const map = stubMap({
      zoom: 12,
      layers: ['wd-accommodations', 'wd-huts', 'wd-basemap-restaurant-icons'],
    });
    expect(interactiveLayerIdsNow(map, LAYERS)).toEqual([
      'wd-accommodations',
      'wd-huts',
      'wd-basemap-restaurant-icons',
    ]);
  });

  it('drops a hidden layer, a gated-out layer and one the style lacks', () => {
    // restaurant presence: absent from the style AND below its floor at z9;
    // accommodations: hidden (its overlay is on)
    const map = stubMap({
      zoom: 9,
      layers: ['wd-accommodations', 'wd-huts'],
      hidden: ['wd-accommodations'],
    });
    expect(interactiveLayerIdsNow(map, LAYERS)).toEqual(['wd-huts']);
  });
});

// ── Invisible geometry is not tappable ───────────────────────────────────
// Hover plates (`*-hover`, backend #632) are circle layers whose paint is
// opacity 0 unless the feature is hovered, yet queryRenderedFeatures
// answers with their geometry at every zoom. Owner 2026-12-25: a plain tap
// opened "Brig, Weri" (a bus stop) out of nothing at z12.78 — a plate hit
// counts only while the feature is hovered; invisible places stay reachable
// through right-click / long-press ("what's here") only.
describe('visibleTapHits', () => {
  const plate = (id: string, layer: string): TapHitLike => ({
    layer: { id: layer },
    source: 'wd-basemap-transitland-stops',
    sourceLayer: 'stops',
    id,
  });

  it('drops hover-plate hits whose feature is not hovered and keeps hovered ones', () => {
    const map = stubMap({ zoom: 12.8, layers: [], hitsWith: [], hovered: ['weri'] });
    const hits = [
      plate('weri', 'wd-basemap-transit-stops-hover'),
      plate('other', 'wd-basemap-transit-stops-hover'),
      plate('s1', 'wd-basemap-transit-stations'),
    ];
    expect(visibleTapHits(map, hits).map(h => h.id)).toEqual(['weri', 's1']);
  });

  it('passes icon-layer hits and hits without a layer object (fallback renderer, stubs)', () => {
    const map = stubMap({ zoom: 15, layers: [], hitsWith: [] });
    expect(
      visibleTapHits(map, [{ layer: { id: 'wd-groceries' }, id: 'a' }, {} as TapHitLike])
    ).toHaveLength(2);
  });

  it('keeps the tap guard honest: an unhovered plate does not make the map interactive there', () => {
    setDefaultRegistry(createRegistry([accommodationEntry]));
    try {
      const ids = derivedInteractiveLayers().map(l => l.id);
      const unhovered = stubMap({
        zoom: 12.8,
        layers: ids,
        hitsWith: [plate('x', 'wd-basemap-accommodations-hover')],
        hovered: [],
      });
      const hovered = stubMap({
        zoom: 12.8,
        layers: ids,
        hitsWith: [plate('x', 'wd-basemap-accommodations-hover')],
        hovered: ['x'],
      });
      expect(tapTargetsInteractiveLayer(unhovered, 10, 10)).toBe(false);
      expect(tapTargetsInteractiveLayer(hovered, 10, 10)).toBe(true);
    } finally {
      setDefaultRegistry(createRegistry([]));
    }
  });
});
