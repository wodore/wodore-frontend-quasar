// @vitest-environment happy-dom
//
// Catalog swaps must not wipe the runtime-populated, category-driven
// config parts. The catalog compiles category-driven filters and legend
// sections with EMPTY options/items; overlay-config-store fills them from
// the category API after the swap signal. A menu-only swap (an unchanged
// warm-boot revalidation) replaces the items WITHOUT lifting the epoch —
// the freshly compiled, still-empty config used to wipe the populated
// options and legend items: filters and legends went blank for the rest
// of the session (owner report, lane 2026-12-07).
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
import type { OverlayConfig } from '@stores/map/overlay-configs/types';

/** Minimal view of an overlay item — the store's own type carries the
 *  recursive maplibre style into every comparison (TS2589), and the swap
 *  logic under test reads nothing but name/config. Items enter the store
 *  through `as never` (the convention of the sibling store specs). */
interface SwapItem {
  name: string;
  label: string;
  show: boolean;
  active: boolean;
  onLayer: string;
  style: unknown;
  config: OverlayConfig;
}

/** A catalog-compiled item; `populated` adds what overlay-config-store
 *  fills in afterwards (category-driven filter options + legend items). */
function hutsItem(populated: boolean, name = 'huts'): SwapItem {
  return {
    name,
    label: 'Huts',
    show: true,
    active: true,
    onLayer: 'ways',
    style: {},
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
            items: populated
              ? [{ label: 'Hut', metadata: { iconColor: 'hut.svg' } }, { label: 'Bivouac' }]
              : [],
          },
          // Static legend — compiled WITH its items
          { title: 'Lines', type: 'line', items: [{ label: 'Main', color: '#cc1f0c' }] },
        ],
      },
    },
  };
}

/** Narrow store view — the real store type carries the recursive maplibre
 *  style through `overlays` into every use (TS2589); the swap logic under
 *  test exposes nothing else. Same pattern as the sibling store specs. */
interface OverlayStoreView {
  overlays: SwapItem[];
  overlaysEpoch: number;
  overlaysRevision: number;
  applyCatalogOverlays: (items: never[], opts?: { bumpEpoch?: boolean }) => void;
}
const useStore = () => useOverlayStore() as unknown as OverlayStoreView;
const liveItems = () => useStore().overlays;
const categoryFilter = (item: SwapItem | undefined) => item?.config?.filters?.[0];
const categoryLegend = (item: SwapItem | undefined) => item?.config?.legend?.sections?.[0];

describe('applyCatalogOverlays — runtime-populated config survives swaps', () => {
  beforeEach(() => {
    setActivePinia(createPinia());
  });

  it('menu-only swap keeps the populated filter options and legend items', () => {
    const store = useStore();
    store.applyCatalogOverlays([hutsItem(true) as never]);
    const epoch = store.overlaysEpoch;
    store.applyCatalogOverlays([hutsItem(false) as never], { bumpEpoch: false });
    // No epoch lift — the map content did not change, so the swap itself
    // has to preserve what was populated.
    expect(store.overlaysEpoch).toBe(epoch);
    const item = liveItems()[0];
    expect(categoryFilter(item)?.options?.map(o => o.value)).toEqual(['hut', 'bivouac']);
    expect(categoryLegend(item)?.items.map(i => i.label)).toEqual(['Hut', 'Bivouac']);
  });

  it('hands over BY VALUE — the outgoing objects never leak into the swapped-in item', () => {
    const store = useStore();
    const populated = hutsItem(true);
    store.applyCatalogOverlays([populated as never]);
    store.applyCatalogOverlays([hutsItem(false) as never], { bumpEpoch: false });
    const item = liveItems()[0];
    expect(categoryFilter(item)?.options).toEqual(categoryFilter(populated)?.options);
    expect(categoryLegend(item)?.items).toEqual(categoryLegend(populated)?.items);
    // Mutate what the outgoing item still references: the swapped-in copy
    // must not see it (option objects, legend items AND their metadata
    // are copied, never shared).
    const outgoingOption = categoryFilter(populated)?.options?.[0];
    const outgoingLegend = categoryLegend(populated)?.items[0];
    const outgoingMeta = outgoingLegend?.metadata;
    if (outgoingOption) outgoingOption.label = 'MUTATED';
    if (outgoingLegend) outgoingLegend.label = 'MUTATED';
    if (outgoingMeta) outgoingMeta.iconColor = 'mutated.svg';
    expect(categoryFilter(item)?.options?.map(o => o.label)).toEqual(['Hut', 'Bivouac']);
    expect(categoryLegend(item)?.items.map(i => i.label)).toEqual(['Hut', 'Bivouac']);
    expect(categoryLegend(item)?.items[0]?.metadata?.iconColor).toBe('hut.svg');
  });

  it('lifts the revision on every swap — the epoch only when asked', () => {
    const store = useStore();
    store.applyCatalogOverlays([hutsItem(true) as never]);
    const epoch = store.overlaysEpoch;
    const revision = store.overlaysRevision;
    store.applyCatalogOverlays([hutsItem(false) as never], { bumpEpoch: false });
    expect(store.overlaysEpoch).toBe(epoch); // no map-content change …
    expect(store.overlaysRevision).toBe(revision + 1); // … but the items were swapped
    store.applyCatalogOverlays([hutsItem(false) as never]);
    expect(store.overlaysEpoch).toBe(epoch + 1);
    expect(store.overlaysRevision).toBe(revision + 2);
  });

  it('never overwrites values the incoming item already carries', () => {
    const store = useStore();
    store.applyCatalogOverlays([hutsItem(true) as never]);
    const changed = hutsItem(true);
    const filter = categoryFilter(changed);
    if (filter) filter.options = [{ value: 'rescue_point', label: 'Rescue point' }];
    store.applyCatalogOverlays([changed as never], { bumpEpoch: false });
    expect(categoryFilter(liveItems()[0])?.options?.map(o => o.value)).toEqual(['rescue_point']);
  });

  it('leaves static config and overlays without a predecessor alone', () => {
    const store = useStore();
    store.applyCatalogOverlays([hutsItem(true) as never]);
    store.applyCatalogOverlays(
      [hutsItem(false) as never, hutsItem(false, 'accommodations') as never],
      { bumpEpoch: false }
    );
    const [huts, added] = liveItems();
    // A newly listed overlay has no populated predecessor: its
    // category-driven parts stay empty for the config store's own init.
    expect(added && categoryFilter(added)?.options).toBeUndefined();
    // Static parts are compiled with their values — never touched.
    expect(huts?.config?.filters?.[1]?.options?.map(o => o.value)).toEqual(['summer']);
    expect(huts?.config?.legend?.sections?.[1]?.items.map(i => i.label)).toEqual(['Main']);
  });
});
