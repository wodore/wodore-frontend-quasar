/**
 * Basemap presence ↔ interactive overlay contract (backend #506) — the
 * pure helpers. Fixtures mirror what the backend serves: the presence
 * layer ids come from `seed_lib.py` (accommodations + the legacy
 * `wd-basemap-transit-*` namespace of transport-stops, plus the tier-A
 * POI families' `poi-presence` block of map-style-templates D5), the
 * label order from `GET /v1/map/styles/wd-outdoor-base-mtk-hill.json`.
 */
import { describe, it, expect } from 'vitest';
import {
  KEEPER_LABEL_PREFIXES,
  hideReplacedPresence,
  labelBandAnchor,
  presenceFamilies,
  presenceLayerPrefix,
  presenceVisibility,
  resolveOverlayAnchor,
} from '@stores/map/utils/basemap-presence';
import {
  ACCOMMODATIONS_PRESENCE_LAYERS,
  AMENITY_PRESENCE_FAMILIES,
  AMENITY_PRESENCE_LAYERS,
  TRANSPORT_PRESENCE_LAYERS,
} from '@selection/map-layer-ids';

// The served mtk-hill order, trimmed to the layers the contract reads
// (real indices in comments).
const MTK_HILL_LAYER_IDS = [
  'land',
  'road_path_oneway_symbol', // 56 — the basemap's routes anchor
  'water_waterway_label_rank_5',
  'wd-basemap-accommodations-icons', // 86
  'wd-basemap-transit-stations', // 87
  'wd-basemap-transit-stations-label', // 88
  'wd-basemap-accommodations-labels', // 89
  'place_point_label_rank_5',
  'place_point_label_rank_4',
  'place_peak_label_rank_3', // 108 — first keeper label
  'place_line_label_rank_3',
  'place_point_label_rank_3',
  'place_peak_label_rank_2',
  'place_line_label_rank_2',
  'place_point_label_rank_2', // the catalog's places anchor (huts)
  'place_peak_label_rank_1',
  'place_line_label_rank_1',
  'place_point_label_rank_1',
];
const BAND = 'place_peak_label_rank_3';
const ACCOMMODATIONS_PRESENCE = [
  'wd-basemap-accommodations-icons',
  'wd-basemap-accommodations-labels',
];
const TRANSIT_PRESENCE = ['wd-basemap-transit-stations', 'wd-basemap-transit-stations-label'];

describe('presenceLayerPrefix', () => {
  it('derives the wd-basemap-<family>- namespace from the catalog slug', () => {
    expect(presenceLayerPrefix({ name: 'accommodations' })).toBe('wd-basemap-accommodations-');
    expect(presenceLayerPrefix({ name: 'restaurant' })).toBe('wd-basemap-restaurant-');
  });

  it('maps transport-stops onto its legacy transit namespace', () => {
    expect(presenceLayerPrefix({ name: 'transport-stops' })).toBe('wd-basemap-transit-');
  });

  it('prefers the catalog slug over a display alias', () => {
    expect(presenceLayerPrefix({ name: 'Transport', catalogSlug: 'transport-stops' })).toBe(
      'wd-basemap-transit-'
    );
  });
});

describe('presenceFamilies / presenceVisibility', () => {
  const overlays = (active: Record<string, boolean>) =>
    presenceFamilies(
      ['accommodations', 'transport-stops', 'huts'].map(name => ({ name, active: active[name] }))
    );

  it('replaces exactly the active family — the other family and non-presence layers are untouched', () => {
    const families = overlays({ accommodations: true });
    for (const id of ACCOMMODATIONS_PRESENCE) {
      expect(presenceVisibility(id, families)).toBe('none');
    }
    for (const id of TRANSIT_PRESENCE) {
      expect(presenceVisibility(id, families)).toBe('visible');
    }
    expect(presenceVisibility('place_point_label_rank_1', families)).toBeUndefined();
    expect(presenceVisibility('wd-accommodations', families)).toBeUndefined();
  });

  it('restores the family (visible) once its overlay is inactive', () => {
    const families = overlays({});
    for (const id of [...ACCOMMODATIONS_PRESENCE, ...TRANSIT_PRESENCE]) {
      expect(presenceVisibility(id, families)).toBe('visible');
    }
  });

  it('keeps a shared family replaced while ANY of its overlays is active', () => {
    const families = presenceFamilies([
      { name: 'transport-stops', active: false },
      { name: 'transport-stops', catalogSlug: 'transport-stops', active: true },
    ]);
    expect(families).toEqual([{ prefix: 'wd-basemap-transit-', hidden: true }]);
    expect(presenceVisibility('wd-basemap-transit-stations', families)).toBe('none');
  });

  it('assigns nested slugs to the longest matching prefix', () => {
    const families = presenceFamilies([
      { name: 'accommodations', active: true },
      { name: 'accommodations-alps', active: false },
    ]);
    // wd-basemap-accommodations- is a prefix of wd-basemap-accommodations-alps-…
    expect(presenceVisibility('wd-basemap-accommodations-alps-icons', families)).toBe('visible');
    expect(presenceVisibility('wd-basemap-accommodations-icons', families)).toBe('none');
  });
});

describe('hideReplacedPresence (style-document form)', () => {
  const iconLayer = {
    id: 'wd-basemap-accommodations-icons',
    type: 'symbol',
    minzoom: 10,
    layout: { 'icon-image': 'wd-sdf-accommodations:mono/x', 'icon-size': 1 },
  } as const;

  it('hides a replaced family layer, keeping every other layout key', () => {
    const families = presenceFamilies([{ name: 'accommodations', active: true }]);
    const hidden = hideReplacedPresence(iconLayer, families);
    expect(hidden).not.toBe(iconLayer);
    expect(hidden.layout).toEqual({
      'icon-image': 'wd-sdf-accommodations:mono/x',
      'icon-size': 1,
      visibility: 'none',
    });
    expect(hidden.id).toBe(iconLayer.id);
    expect(hidden.minzoom).toBe(10);
    // the served document is never mutated
    expect(iconLayer.layout).not.toHaveProperty('visibility');
  });

  it('returns inactive families and foreign layers as the same object', () => {
    const inactive = presenceFamilies([{ name: 'accommodations', active: false }]);
    expect(hideReplacedPresence(iconLayer, inactive)).toBe(iconLayer);
    const active = presenceFamilies([{ name: 'accommodations', active: true }]);
    const foreign = { id: 'place_point_label_rank_1' };
    expect(hideReplacedPresence(foreign, active)).toBe(foreign);
    // no overlay of the family at all → the served document is authoritative
    expect(hideReplacedPresence(iconLayer, [])).toBe(iconLayer);
  });
});

describe('labelBandAnchor', () => {
  it('is the first keeper label of the served order — place_peak_label_rank_3 on mtk-hill', () => {
    expect(labelBandAnchor(MTK_HILL_LAYER_IDS)).toBe(BAND);
    expect(MTK_HILL_LAYER_IDS.indexOf(BAND)).toBeLessThan(
      MTK_HILL_LAYER_IDS.indexOf('place_point_label_rank_1')
    );
  });

  it('is undefined for styles without keeper labels (raster/external basemaps)', () => {
    expect(labelBandAnchor(['land', 'label_city', 'label_town'])).toBeUndefined();
    expect(labelBandAnchor([])).toBeUndefined();
  });

  it('matches exactly the keepers of the served order — every place_point rank 1–2 and every peak rank', () => {
    const keepers = MTK_HILL_LAYER_IDS.filter(id =>
      KEEPER_LABEL_PREFIXES.some(prefix => id.startsWith(prefix))
    );
    expect(keepers).toEqual([
      'place_peak_label_rank_3',
      'place_peak_label_rank_2',
      'place_point_label_rank_2',
      'place_peak_label_rank_1',
      'place_point_label_rank_1',
    ]);
  });
});

describe('resolveOverlayAnchor', () => {
  const indexOf = (id: string) => MTK_HILL_LAYER_IDS.indexOf(id);

  it('settles unanchored ways overlays below the band instead of on top', () => {
    // accommodations/transport-stops carry no ways anchor on mtk-hill —
    // they used to append after place_point_label_rank_1.
    expect(resolveOverlayAnchor(undefined, 'ways', MTK_HILL_LAYER_IDS)).toBe(BAND);
  });

  it('caps a places anchor that sits above the band (huts: place_point_label_rank_2)', () => {
    expect(resolveOverlayAnchor('place_point_label_rank_2', 'places', MTK_HILL_LAYER_IDS)).toBe(
      BAND
    );
    expect(indexOf('place_point_label_rank_2')).toBeGreaterThan(indexOf(BAND));
  });

  it('keeps an anchor that already sits below the band', () => {
    expect(resolveOverlayAnchor('water_waterway_label_rank_5', 'ways', MTK_HILL_LAYER_IDS)).toBe(
      'water_waterway_label_rank_5'
    );
  });

  it('keeps the band position when the basemap anchor is missing from the style', () => {
    expect(resolveOverlayAnchor('Other place labels', 'ways', MTK_HILL_LAYER_IDS)).toBe(BAND);
  });

  it('leaves routes and background groups on the basemap anchors — even above the band', () => {
    expect(resolveOverlayAnchor(undefined, 'routes', MTK_HILL_LAYER_IDS)).toBeUndefined();
    expect(resolveOverlayAnchor('place_point_label_rank_1', 'routes', MTK_HILL_LAYER_IDS)).toBe(
      'place_point_label_rank_1'
    );
    expect(resolveOverlayAnchor(undefined, 'background', MTK_HILL_LAYER_IDS)).toBeUndefined();
    expect(resolveOverlayAnchor('land', undefined, MTK_HILL_LAYER_IDS)).toBe('land');
  });

  it('falls back to the basemap anchor when the style has no keeper labels', () => {
    const external = ['land', 'Other place labels', 'label_city'];
    expect(resolveOverlayAnchor(undefined, 'ways', external)).toBeUndefined();
    expect(resolveOverlayAnchor('Other place labels', 'ways', external)).toBe('Other place labels');
  });
});

// ── Opacity: POI families do not fade ──────────────────────────────────────
import { PRESENCE_FAMILIES, hasBasemapPresence } from '@stores/map/utils/basemap-presence';

describe('hasBasemapPresence — the no-fade predicate', () => {
  it('is true for the accommodation and transport families that ship a basemap presence', () => {
    expect(hasBasemapPresence({ name: 'transport-stops' })).toBe(true);
    expect(hasBasemapPresence({ name: 'accommodations' })).toBe(true);
  });

  it('is true for every POI family — their overlays must not fade against the solid presence (owner 2026-11-26)', () => {
    for (const name of AMENITY_PRESENCE_FAMILIES) {
      expect(hasBasemapPresence({ name })).toBe(true);
    }
    // …also through the display name / catalog slug pair the control passes
    expect(
      hasBasemapPresence({ name: 'Health & emergency', catalogSlug: 'health_and_emergency' })
    ).toBe(true);
  });

  it('covers the seven families that gained a presence on 2026-12-27 — no POI overlay keeps the generic zoom fade', () => {
    for (const name of [
      'groceries',
      'shopping',
      'tourism',
      'services',
      'finance',
      'utilities',
      'automotive',
    ]) {
      expect(hasBasemapPresence({ name }), name).toBe(true);
    }
  });

  it('prefers the catalog slug over the display name', () => {
    expect(
      hasBasemapPresence({ name: 'Public transport stops', catalogSlug: 'transport-stops' })
    ).toBe(true);
    expect(hasBasemapPresence({ name: 'transport-stops', catalogSlug: 'huts' })).toBe(false);
  });

  it('is false for every other overlay — the generic zoom fade still applies', () => {
    for (const name of ['huts', 'mtb', 'cycling', 'slopes', 'ch.swisstopo.swisstlm3d-wanderwege']) {
      expect(hasBasemapPresence({ name })).toBe(false);
    }
  });

  it('the family list matches the presence rows the backend seeds (every POI family since 2026-12-27, backend #632)', () => {
    expect([...PRESENCE_FAMILIES].sort()).toEqual([
      'accommodations',
      'automotive',
      'finance',
      'groceries',
      'health_and_emergency',
      'outdoor_services',
      'restaurant',
      'services',
      'shopping',
      'tourism',
      'transport-stops',
      'utilities',
    ]);
  });
});

// ── The two hard-coded lists agree ────────────────────────────────────────
// A family that gains a presence must join TWO lists (backend
// map-style-templates D5): PRESENCE_FAMILIES here (no fade) and the
// clickable presence claims in selection/map-layer-ids.ts. A family in
// one but not the other is exactly the owner-reported bug class — an
// overlay fading next to its solid twin (2026-11-26) or passive icons
// that render but are dead on tap.

describe('presence families ↔ clickable presence claims', () => {
  const claimedPresenceLayers = [
    ...TRANSPORT_PRESENCE_LAYERS,
    ...ACCOMMODATIONS_PRESENCE_LAYERS,
    ...AMENITY_PRESENCE_LAYERS.map(({ layer }) => layer),
  ];

  it('lists exactly the families whose presence the selection claims', () => {
    expect([...PRESENCE_FAMILIES].sort()).toEqual(
      [...AMENITY_PRESENCE_FAMILIES, 'accommodations', 'transport-stops'].sort()
    );
  });

  it('hides every layer the selection claims as clickable presence once its family is active', () => {
    // never doubled icons, and never an invisible-but-tappable layer
    const allActive = presenceFamilies(PRESENCE_FAMILIES.map(name => ({ name, active: true })));
    expect(claimedPresenceLayers.length).toBeGreaterThan(0);
    for (const layer of claimedPresenceLayers) {
      expect(presenceVisibility(layer, allActive), layer).toBe('none');
    }
  });
});

// ── Backend #632 layer grammar ──────────────────────────────────────────
// #632 moved the presence names into the icon layers, split every POI
// family into a high band (`-icons`) and a low band under the street
// labels (`-minor-icons`), and gave the bus stops their own layer. The
// selection claims the new ids AND keeps the pre-#632 name layers claimed,
// so a tap on a passive POI opens the place whichever backend is deployed
// (a claim for a layer the applied style lacks is inert).
describe('presence click claims across the #632 layer grammar', () => {
  it('claims the minor band of every POI family and the accommodations presence', () => {
    const claimed = [
      ...AMENITY_PRESENCE_LAYERS.map(({ layer }) => layer),
      ...ACCOMMODATIONS_PRESENCE_LAYERS,
    ];
    for (const family of [...AMENITY_PRESENCE_FAMILIES, 'accommodations']) {
      expect(claimed).toContain(`wd-basemap-${family}-icons`);
      expect(claimed).toContain(`wd-basemap-${family}-minor-icons`);
      // the pre-#632 names — still served by older backends
      expect(claimed).toContain(`wd-basemap-${family}-labels`);
    }
  });

  it('claims the bus stops, the other modes and the plain rail halts next to the stations, and keeps the station names', () => {
    expect(TRANSPORT_PRESENCE_LAYERS).toContain('wd-basemap-transit-stops');
    expect(TRANSPORT_PRESENCE_LAYERS).toContain('wd-basemap-transit-stations');
    expect(TRANSPORT_PRESENCE_LAYERS).toContain('wd-basemap-transit-stations-other');
    // backend #632 26dfc51740: the third band, no hover plate
    expect(TRANSPORT_PRESENCE_LAYERS).toContain('wd-basemap-transit-stations-halts');
    expect(TRANSPORT_PRESENCE_LAYERS).not.toContain('wd-basemap-transit-stations-halts-hover');
    expect(TRANSPORT_PRESENCE_LAYERS).toContain('wd-basemap-transit-stations-label');
  });
});

// ── POI families (backend map-style-templates D5) ─────────────────────────
// Every amenity overlay's passive presence (all ten since 2026-12-27): the
// shared `poi-presence` block — a selection plate, mono icons and names
// under `wd-basemap-<family>-`, the family being the overlay's catalog slug.
describe('POI presence families (map-style-templates D5)', () => {
  /** One POI family's composed block, in serve order. */
  const block = (family: string) => [
    `wd-basemap-${family}-selected`,
    `wd-basemap-${family}-icons`,
    `wd-basemap-${family}-labels`,
  ];
  const families = (active: string) =>
    presenceFamilies(AMENITY_PRESENCE_FAMILIES.map(name => ({ name, active: name === active })));

  it('derives the namespace straight from the overlay slug — no alias, for every family', () => {
    expect(presenceLayerPrefix({ name: 'restaurant' })).toBe('wd-basemap-restaurant-');
    expect(presenceLayerPrefix({ name: 'health_and_emergency' })).toBe(
      'wd-basemap-health_and_emergency-'
    );
    expect(presenceLayerPrefix({ name: 'outdoor_services' })).toBe('wd-basemap-outdoor_services-');
    for (const family of AMENITY_PRESENCE_FAMILIES) {
      expect(presenceLayerPrefix({ name: family }), family).toBe(`wd-basemap-${family}-`);
    }
  });

  it('replaces exactly the active family — plate, icons and labels — and leaves the siblings as served', () => {
    const replaced = families('health_and_emergency');
    for (const id of block('health_and_emergency')) {
      expect(presenceVisibility(id, replaced)).toBe('none');
    }
    for (const sibling of AMENITY_PRESENCE_FAMILIES.filter(f => f !== 'health_and_emergency')) {
      for (const id of block(sibling)) {
        expect(presenceVisibility(id, replaced), `${sibling} ${id}`).toBe('visible');
      }
    }
    // the interactive overlay's own layers are NOT presence layers
    for (const id of [
      'wd-health_and_emergency',
      'wd-health_and_emergency-clusters',
      'wd-health_and_emergency-selected',
      'wd-health_and_emergency-selected-icon',
    ]) {
      expect(presenceVisibility(id, replaced)).toBeUndefined();
    }
  });

  it('bakes the replaced block hidden into a switched-in style document', () => {
    const icons = {
      id: 'wd-basemap-outdoor_services-icons',
      type: 'symbol',
      minzoom: 12,
      layout: {
        'icon-image': 'wd-sdf-outdoor_services:mono/amenity.outdoor_services',
        'icon-allow-overlap': true,
      },
    } as const;
    const hidden = hideReplacedPresence(icons, families('outdoor_services'));
    expect(hidden.layout).toEqual({ ...icons.layout, visibility: 'none' });
    expect(hidden.minzoom).toBe(12);
    // a sibling family that is simply off: the served layer object is authoritative
    expect(hideReplacedPresence(icons, families('restaurant'))).toBe(icons);
  });

  it('is inert on a style without the rows — a backend that predates the presence composes no such layer', () => {
    // every layer of today's documents lies outside the POI namespaces:
    // nothing is touched, whether the overlay is on or off
    for (const active of ['restaurant', '']) {
      const doc = [
        'land',
        'place_point_label_rank_1',
        'wd-restaurant',
        'wd-basemap-accommodations-icons',
      ];
      for (const id of doc) {
        const layer = { id };
        expect(hideReplacedPresence(layer, families(active))).toBe(layer);
      }
    }
  });
});
