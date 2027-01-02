// @vitest-environment happy-dom
//
// Catalog → switch-item mapping: overlay/basemap compilation, slug
// aliases, slot mapping, legend mapping, coverage-driven country
// fallback, sprite pack merge and the factory merge strategy.
import { describe, it, expect, vi, beforeAll } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';
import type { StyleSpecification } from 'maplibre-gl';

vi.mock('@indoorequal/vue-maplibre-gl', () => ({
  useMap: () => ({ map: null }),
}));

// i18n labels resolve through the app's locale service — the happy-dom
// environment boots it; factories are imported dynamically after pinia.
import {
  catalogIconUrls,
  mapCatalogOverlay,
  mapCatalogBasemap,
  mergeSpritePacks,
  opacityFromParameters,
  isUsableStyle,
} from '@stores/map/utils/catalog-mapping';
import type { MapCatalogLayer, MapLayerParameter } from '@services/map-catalog';
import type { OverlaySwitchItem } from '@stores/map/utils/interfaces';

function layer(partial: Partial<MapCatalogLayer> & { slug: string }): MapCatalogLayer {
  return {
    role: 'overlay',
    name: 'Test layer',
    description: '',
    icon_url: null,
    icon_color: null,
    icon_badge: '',
    slot: 'ways',
    order: 0,
    show: true,
    is_default: false,
    min_zoom: null,
    max_zoom: null,
    coverage_bbox: null,
    fallback_min_zoom: null,
    fallback: null,
    anchors: null,
    preview_url: null,
    config: null,
    interaction: null,
    parameters: [],
    categories: [],
    attributions: [],
    license: null,
    legend: null,
    spec: 'high',
    style_url: '/v1/map/styles/x.json?spec=high',
    modified: null,
    ...partial,
  };
}

function style(): StyleSpecification {
  return {
    version: 8,
    sources: { 'wd-x': { type: 'raster', tiles: ['https://t/{z}/{x}/{y}.png'], tileSize: 256 } },
    layers: [{ id: 'wd-x', type: 'raster', source: 'wd-x' }],
  };
}

describe('mapCatalogOverlay', () => {
  beforeAll(() => {
    setActivePinia(createPinia());
  });

  it('maps catalog fields onto the switch item', () => {
    const item = mapCatalogOverlay(layer({ slug: 'mtb', name: 'Mountain bike routes' }), {
      style: style(),
    });
    expect(item.name).toBe('mtb');
    expect(item.onLayer).toBe('ways');
    expect(item.show).toBe(true);
    expect(item.style.layers[0]!.id).toBe('wd-x');
    expect(item.parameters).toBeUndefined();
  });

  // ── Menu icon (backend #576: icons come from categories) ──────────────

  it('resolves the root-relative category icon against the API host (never the page origin)', () => {
    process.env.WODORE_API_HOST = 'https://hub.example.com';
    try {
      const item = mapCatalogOverlay(
        layer({
          slug: 'finance',
          icon_url: '/media/symbols/mono__finance_bb6b02dcb7.svg',
          icon_color: '#065f46',
        }),
        { style: style() }
      );
      expect(item.iconUrl).toBe(
        'https://hub.example.com/media/symbols/mono__finance_bb6b02dcb7.svg'
      );
      // The category tint travels along as a hint only — the owner
      // decided icons render black; nothing consumes it yet.
      expect(item.iconColor).toBe('#065f46');
    } finally {
      delete process.env.WODORE_API_HOST;
    }
  });

  it('passes absolute icon URLs through untouched', () => {
    process.env.WODORE_API_HOST = 'https://hub.example.com';
    try {
      const item = mapCatalogOverlay(
        layer({ slug: 'x', icon_url: 'https://cdn.example.com/glyph.svg', icon_color: null }),
        { style: style() }
      );
      expect(item.iconUrl).toBe('https://cdn.example.com/glyph.svg');
      expect(item.iconColor).toBeUndefined();
    } finally {
      delete process.env.WODORE_API_HOST;
    }
  });

  it('leaves iconUrl undefined when the layer has neither a category nor an override', () => {
    const item = mapCatalogOverlay(layer({ slug: 'x', icon_url: null, icon_color: null }), {
      style: style(),
    });
    // The control renders its neutral generic glyph for this — no
    // bundled per-layer asset, no guessed icon-library ref.
    expect(item.iconUrl).toBeUndefined();
    expect(item.iconColor).toBeUndefined();
  });

  it('ignores the retired icon-library ref of a pre-#576 snapshot (warm boot)', () => {
    // Persisted catalog rows from before the backend change carry the
    // removed `icon` member and no `icon_url`: they compile without an
    // icon (neutral glyph) until the background refresh revalidates.
    const legacy = layer({ slug: 'huts' }) as Omit<MapCatalogLayer, 'icon_url'> & {
      icon?: string;
      icon_url?: string | null;
    };
    legacy.icon = 'fluent-emoji/bank@mono';
    delete legacy.icon_url;
    // SAFETY: the missing member is exactly the pre-#576 shape the
    // mapping must tolerate — the compile reads `icon_url` as falsy.
    const item = mapCatalogOverlay(legacy as MapCatalogLayer, {
      style: style(),
    });
    expect(item.iconUrl).toBeUndefined();
    expect(item).not.toHaveProperty('icon');
  });

  it('uses the catalog slug as the item identity (no aliases)', () => {
    const item = mapCatalogOverlay(layer({ slug: 'ch.swisstopo.swisstlm3d-wanderwege' }), {
      style: style(),
    });
    expect(item.name).toBe('ch.swisstopo.swisstlm3d-wanderwege');
    expect(item.catalogSlug).toBe('ch.swisstopo.swisstlm3d-wanderwege');
  });

  it('maps catalog slots to insertion anchors and falls back to ways for null or unknown slots', () => {
    expect(
      mapCatalogOverlay(layer({ slug: 'huts', slot: 'places' }), { style: style() }).onLayer
    ).toBe('places');
    expect(
      mapCatalogOverlay(layer({ slug: 'mtb', slot: 'routes' }), { style: style() }).onLayer
    ).toBe('routes');
    expect(
      mapCatalogOverlay(layer({ slug: 'slopes', slot: 'background' }), { style: style() }).onLayer
    ).toBe('background');
    expect(mapCatalogOverlay(layer({ slug: 'x', slot: null }), { style: style() }).onLayer).toBe(
      'ways'
    );
    expect(
      mapCatalogOverlay(layer({ slug: 'x', slot: 'unknown-slot' }), { style: style() }).onLayer
    ).toBe('ways');
  });

  it('compiles the overlay opacity from the opacity-curve parameter', () => {
    const parameters: MapLayerParameter[] = [
      {
        slug: 'mtb.opacity',
        kind: 'opacity-curve',
        label: 'Opacity',
        description: '',
        default: ['interpolate', ['linear'], ['zoom'], 8, 0.6, 16, 0.7],
      },
    ];
    const item = mapCatalogOverlay(layer({ slug: 'mtb', parameters }), {
      style: style(),
    });
    expect(item.opacity).toEqual(['interpolate', ['linear'], ['zoom'], 8, 0.6, 16, 0.7]);
    expect(opacityFromParameters(parameters)).toEqual(item.opacity);
    expect(opacityFromParameters([])).toBeUndefined();
  });

  it('clamps style layers to the registry min_zoom', () => {
    const item = mapCatalogOverlay(layer({ slug: 'slopes', min_zoom: 8 }), {
      style: style(),
    });
    expect(item.style.layers[0]!.minzoom).toBe(8);
  });

  it('maps legends: static items resolve token colors, category sections degrade to the API source', () => {
    const legend = {
      sections: [
        {
          title: 'Routes',
          type: 'line',
          items: [{ label: 'Main', color: '{{routes.color}}' }],
        },
        {
          title: 'Accommodation',
          type: 'symbol_dual',
          category: {
            slug: 'accommodation',
            identifier: 'accommodation',
            name: 'Accommodation',
            color: null,
            use: 'legend',
            order: 0,
            children: [],
          },
        },
      ],
      links: [{ name: 'More', url: 'https://example.com' }],
    };
    const item = mapCatalogOverlay(
      layer({
        slug: 'mtb',
        legend,
        parameters: [
          {
            slug: 'routes.color',
            kind: 'color',
            label: 'Color',
            description: '',
            default: '#cc1f0c',
          },
        ],
      }),
      { style: style() }
    );
    expect(item.config?.legend?.sections[0]?.items[0]?.color).toBe('#cc1f0c');
    // No symbols in the projection → string category (existing API fetch)
    expect(item.config?.legend?.sections[1]?.category).toBe('accommodation');
    expect(item.config?.legend?.links).toEqual([{ name: 'More', url: 'https://example.com' }]);
  });
});

describe('catalogIconUrls (chip glyph prefetch list)', () => {
  it('absolutizes and dedupes the icon URLs in list order, skipping layers without one', () => {
    process.env.WODORE_API_HOST = 'https://hub.example.com';
    try {
      const urls = catalogIconUrls([
        layer({ slug: 'huts', icon_url: null }),
        layer({
          slug: 'nature',
          icon_url: '/media/symbols/mono__wildlife_protection_9f425084d4.svg',
        }),
        layer({ slug: 'a', icon_url: 'https://cdn.example.com/glyph.svg' }),
        layer({ slug: 'b', icon_url: '/media/symbols/mono__wildlife_protection_9f425084d4.svg' }),
      ]);
      expect(urls).toEqual([
        'https://hub.example.com/media/symbols/mono__wildlife_protection_9f425084d4.svg',
        'https://cdn.example.com/glyph.svg',
      ]);
    } finally {
      delete process.env.WODORE_API_HOST;
    }
  });

  it('agrees with the compiled iconUrl of the same rows', () => {
    process.env.WODORE_API_HOST = 'https://hub.example.com';
    try {
      const rows = [
        layer({ slug: 'x', icon_url: '/media/symbols/mono__restaurant_dc7259e61b.svg' }),
        layer({ slug: 'y', icon_url: null }),
      ];
      expect(catalogIconUrls(rows)).toEqual(
        rows.map(r => mapCatalogOverlay(r, { style: style() }).iconUrl).filter(Boolean)
      );
    } finally {
      delete process.env.WODORE_API_HOST;
    }
  });

  it('returns an empty list for an empty selection', () => {
    expect(catalogIconUrls([])).toEqual([]);
  });
});

describe('mapCatalogBasemap', () => {
  beforeAll(() => {
    setActivePinia(createPinia());
  });

  it('compiles coverage into the country fallback fields', () => {
    const item = mapCatalogBasemap(
      layer({
        slug: 'ch-swisstopo-full',
        role: 'basemap',
        coverage_bbox: [5.9, 45.8, 10.5, 47.9],
        fallback_min_zoom: 7,
      }),
      'https://hub/v1/map/styles/ch-swisstopo-full.json?spec=high'
    );
    expect(item.countryOnly).toBe(true);
    expect(item.bbox).toEqual([5.9, 45.8, 10.5, 47.9]);
    expect(item.countryMinZoom).toBe(7);
    expect(item.style).toBe('https://hub/v1/map/styles/ch-swisstopo-full.json?spec=high');
  });

  it('keeps the fallback field and uses catalog anchors verbatim for every slot', () => {
    const item = mapCatalogBasemap(
      layer({
        slug: 'wd-outdoor-base-mtk',
        role: 'basemap',
        fallback: 'wd-outdoor-base-ofm',
        anchors: {
          ways: { before: null },
          background: { before: null },
          places: { before: 'place_point_label_rank_2' },
          routes: { before: 'wd-station-label' },
        },
      }),
      'https://hub/v1/map/styles/wd-outdoor-base-mtk.json?spec=high'
    );
    expect(item.fallback).toBe('wd-outdoor-base-ofm');
    expect(item.layers.ways.before).toBeUndefined();
    expect(item.layers.background.before).toBeUndefined();
    expect(item.layers.places?.before).toBe('place_point_label_rank_2');
    expect(item.layers.routes?.before).toBe('wd-station-label');
  });

  it('defaults ways and background anchors to undefined when the basemap has no catalog anchors', () => {
    const item = mapCatalogBasemap(
      layer({
        slug: 'wd-outdoor-base-mtk',
        role: 'basemap',
        anchors: null,
      }),
      'https://hub/v1/map/styles/wd-outdoor-base-mtk.json?spec=high'
    );
    expect(item.layers).toEqual({
      ways: { before: undefined },
      background: { before: undefined },
    });
  });

  it('uses catalog anchors verbatim when they define the slot', () => {
    const item = mapCatalogBasemap(
      layer({
        slug: 'ch-swisstopo-light',
        role: 'basemap',
        anchors: {
          ways: { before: 'Other place labels' },
          background: { before: 'Building line' },
        },
      }),
      'https://hub/v1/map/styles/ch-swisstopo-light.json?spec=low'
    );
    expect(item.layers.ways.before).toBe('Other place labels');
    expect(item.layers.background.before).toBe('Building line');
  });
});

describe('isUsableStyle', () => {
  beforeAll(() => {
    setActivePinia(createPinia());
  });

  it('accepts a structurally valid style', () => {
    expect(isUsableStyle(style())).toBe(true);
  });

  it('rejects an invalid authored expression (zoom inside a product)', () => {
    // The seeded huts icon-size: ["*", scale, ["interpolate", …, ["zoom"], …]]
    // — MapLibre rejects it at addLayer; the catalog item must fall back.
    const broken = style();
    (broken.layers[0] as unknown as { layout: Record<string, unknown> }).layout = {
      'icon-size': ['*', 1, ['interpolate', ['linear'], ['zoom'], 7, 0.1, 20, 2]],
    };
    expect(isUsableStyle(broken)).toBe(false);
  });
});

describe('mergeSpritePacks', () => {
  it('unions same-base sprite packs across overlays under one URL', () => {
    const a: OverlaySwitchItem = {
      name: 'huts',
      label: 'Huts',
      onLayer: 'ways',
      style: {
        version: 8,
        sources: {},
        sprite: [{ id: 'wd', url: 'https://tiles/sprite/accommodation' }],
        layers: [],
      },
    };
    const b: OverlaySwitchItem = {
      name: 'huts-availability',
      label: 'Huts availability',
      onLayer: 'ways',
      style: {
        version: 8,
        sources: {},
        sprite: [{ id: 'wd', url: 'https://tiles/sprite/availability' }],
        layers: [],
      },
    };
    mergeSpritePacks([a, b]);
    expect(a.style.sprite).toEqual([
      { id: 'wd', url: 'https://tiles/sprite/accommodation,availability' },
    ]);
    expect(b.style.sprite).toEqual([
      { id: 'wd', url: 'https://tiles/sprite/accommodation,availability' },
    ]);
  });

  it('leaves foreign sprite URLs alone', () => {
    const a: OverlaySwitchItem = {
      name: 'x',
      label: 'X',
      onLayer: 'ways',
      style: {
        version: 8,
        sources: {},
        sprite: [{ id: 'other', url: 'https://other/sprite.json' }],
        layers: [],
      },
    };
    mergeSpritePacks([a]);
    expect(a.style.sprite).toEqual([{ id: 'other', url: 'https://other/sprite.json' }]);
  });
});
