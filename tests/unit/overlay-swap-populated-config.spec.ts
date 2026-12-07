// @vitest-environment happy-dom
//
// Catalog swaps must not wipe the runtime-populated, category-driven
// config parts. The catalog compiles category-driven filters and legend
// sections with EMPTY options/items; overlay-config-store fills them from
// the category API after the epoch-driven swap signal. A menu-only swap
// (an unchanged warm-boot revalidation) replaces the items WITHOUT lifting
// that signal — the freshly compiled, still-empty config used to wipe the
// populated options and legend items: filters and legends went blank for
// the rest of the session (owner report, lane 2026-12-07).
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createPinia, setActivePinia } from 'pinia';

vi.mock('@indoorequal/vue-maplibre-gl', () => ({
  useMap: () => ({ map: null }),
}));

// Quasar's LocalStorage no-ops under happy-dom; back it with the real DOM storage
vi.mock('quasar', async importOriginal => {
  const actual = await importOriginal<typeof import('quasar')>();
  return {
    ...actual,
    LocalStorage: {
      getItem: (key: string) => {
        const raw = window.localStorage.getItem(key);
        if (raw === null) return null;
        try {
          return JSON.parse(raw);
        } catch {
          return raw;
        }
      },
      set: (key: string, value: unknown) => window.localStorage.setItem(key, JSON.stringify(value)),
      hasItem: (key: string) => window.localStorage.getItem(key) !== null,
      removeItem: (key: string) => window.localStorage.removeItem(key),
    },
  };
});

import { useOverlayStore } from '@stores/map/overlay-store';
import type { OverlaySwitchItem } from '@stores/map/utils/interfaces';

const style = { version: 8, sources: {}, layers: [] } as unknown as OverlaySwitchItem['style'];

/** A catalog-compiled item; `populated` adds what overlay-config-store
 *  fills in afterwards (category-driven filter options + legend items). */
function hutsItem(populated: boolean, name = 'huts'): OverlaySwitchItem {
  return {
    name,
    label: 'Huts',
    show: true,
    active: true,
    onLayer: 'ways',
    style,
    config: {
      filters: [
        {
          id: 'hutTypes',
          label: 'Accommodation types',
          type: 'multi-select',
          category: 'accommodation',
          defaultValue: [],
          ...(populated
            ? {
                options: [
                  { value: 'hut', label: 'Hut' },
                  { value: 'bivouac', label: 'Bivouac' },
                ],
              }
            : {}),
        },
        // Static filter — compiled WITH its options
        {
          id: 'season',
          label: 'Season',
          type: 'multi-select',
          defaultValue: [],
          options: [{ value: 'summer', label: 'Summer' }],
        },
      ],
      legend: {
        sections: [
          {
            title: 'Accommodation',
            type: 'symbol_dual',
            category: 'amenity.accommodation',
            items: populated ? [{ label: 'Hut' }, { label: 'Bivouac' }] : [],
          },
          // Static legend — compiled WITH its items
          { title: 'Lines', type: 'line', items: [{ label: 'Main', color: '#cc1f0c' }] },
        ],
      },
    },
  };
}

const categoryFilter = (item: OverlaySwitchItem) => item.config?.filters?.[0];
const categoryLegend = (item: OverlaySwitchItem) => item.config?.legend?.sections?.[0];

describe('applyCatalogOverlays — runtime-populated config survives swaps', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('menu-only swap keeps the populated filter options and legend items', () => {
    const store = useOverlayStore();
    store.applyCatalogOverlays([hutsItem(true)]);
    const epoch = store.overlaysEpoch;
    store.applyCatalogOverlays([hutsItem(false)], { bumpEpoch: false });
    // No epoch lift — overlay-config-store gets no re-population signal,
    // so the swap itself has to preserve what was populated.
    expect(store.overlaysEpoch).toBe(epoch);
    const item = store.overlays[0]!;
    expect(categoryFilter(item)?.options?.map(o => o.value)).toEqual(['hut', 'bivouac']);
    expect(categoryLegend(item)?.items.map(i => i.label)).toEqual(['Hut', 'Bivouac']);
  });

  it('hands over copies, not the outgoing references', () => {
    const store = useOverlayStore();
    const populated = hutsItem(true);
    store.applyCatalogOverlays([populated]);
    store.applyCatalogOverlays([hutsItem(false)], { bumpEpoch: false });
    const item = store.overlays[0]!;
    expect(categoryFilter(item)?.options).not.toBe(categoryFilter(populated)?.options);
    expect(categoryFilter(item)?.options).toEqual(categoryFilter(populated)?.options);
    expect(categoryLegend(item)?.items[0]).not.toBe(categoryLegend(populated)?.items[0]);
    expect(categoryLegend(item)?.items).toEqual(categoryLegend(populated)?.items);
  });

  it('never overwrites values the incoming item already carries', () => {
    const store = useOverlayStore();
    store.applyCatalogOverlays([hutsItem(true)]);
    const changed = hutsItem(true);
    const filter = categoryFilter(changed);
    if (filter) filter.options = [{ value: 'rescue_point', label: 'Rescue point' }];
    store.applyCatalogOverlays([changed], { bumpEpoch: false });
    expect(categoryFilter(store.overlays[0]!)?.options?.map(o => o.value)).toEqual([
      'rescue_point',
    ]);
  });

  it('leaves static config and overlays without a predecessor alone', () => {
    const store = useOverlayStore();
    store.applyCatalogOverlays([hutsItem(true)]);
    store.applyCatalogOverlays([hutsItem(false), hutsItem(false, 'accommodations')], {
      bumpEpoch: false,
    });
    const [huts, added] = store.overlays;
    // A newly listed overlay has no populated predecessor: its
    // category-driven parts stay empty for the config store's own init.
    expect(added && categoryFilter(added)?.options).toBeUndefined();
    // Static parts are compiled with their values — never touched.
    expect(huts?.config?.filters?.[1]?.options?.map(o => o.value)).toEqual(['summer']);
    expect(huts?.config?.legend?.sections?.[1]?.items.map(i => i.label)).toEqual(['Main']);
  });
});
