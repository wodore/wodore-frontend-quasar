/**
 * Selection store state machine — OpenSpec `add-place-interactions`
 * (capability `place-interactions`): open/expand/close, via-modes, D12
 * toggle-close vs re-anchor, expand handoff, route-watcher choke point,
 * re-target, cold deep link, popup replacement.
 *
 * @vitest-environment happy-dom
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createApp, nextTick } from 'vue';
import { createPinia, setActivePinia, type Pinia } from 'pinia';
import { createRouter, createMemoryHistory, type Router } from 'vue-router';
import {
  useSelectionStore,
  orderFromMapItems,
  resolveFromMapItems,
} from '@stores/map/selection-store';

/** Last active highlight (the array holds detail + popup refs). */
function lastHighlight(store: ReturnType<typeof useSelectionStore>) {
  const refs = store.highlightRef as unknown[];
  return refs.length > 0 ? refs[refs.length - 1] : null;
}
import { createRegistry, setDefaultRegistry } from '@selection/registry';
import { definePresentation, targetKey, type MapTarget } from '@selection/types';

function target(id: string, extra: { featureRef?: unknown } = {}): MapTarget {
  return {
    key: targetKey({ source: 'geoplace', id }),
    source: 'geoplace',
    id,
    props: { domain: 'amenity', name: id },
    ...extra,
  };
}

const detailOnly = definePresentation<{ name: string }>({
  id: 'accommodation',
  match: { source: 'geoplace', kindParent: 'accommodation' },
  capabilities: ['detail'],
});

const bothCapable = definePresentation<Record<string, unknown>>({
  id: 'transport',
  match: { source: 'geoplace', domain: 'amenity' },
  capabilities: ['popup', 'detail'],
});

const popupOnly = definePresentation<Record<string, unknown>>({
  id: 'geoplace-default',
  match: { source: 'geoplace' },
  capabilities: ['popup'],
});

function makeRouter(): Router {
  return createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/', name: 'map', component: { render: () => null } },
      {
        path: '/hut/:slug',
        name: 'map-hut',
        meta: { content: true, contentType: 'place' },
        component: { render: () => null },
      },
    ],
  });
}

/** Instantiate the store inside a component setup (useRouter needs the
 *  injection) and return it — the same conditions production gives. */
function instantiate(pinia: Pinia, router: Router): ReturnType<typeof useSelectionStore> {
  let store!: ReturnType<typeof useSelectionStore>;
  const app = createApp({
    setup() {
      store = useSelectionStore();
      return () => null;
    },
  });
  app.use(pinia);
  app.use(router);
  app.mount(document.createElement('div'));
  return store;
}

describe('selection store state machine', () => {
  let pinia: Pinia;
  let router: Router;

  beforeEach(() => {
    pinia = createPinia();
    setActivePinia(pinia);
    router = makeRouter();
  });

  it('via map + both-capable entry opens the POPUP (no route change)', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('water-x'), { via: 'map', entry: bothCapable });
    expect(store.mode).toBe('popup');
    expect(store.popupTarget?.id).toBe('water-x');
    expect(router.currentRoute.value.name).toBe('map');
  });

  it('via map + detail-only entry opens the ROUTED detail', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    const marker = { engine: 'maplibre', handle: { id: 7 } };
    await store.open(target('planing', { featureRef: marker }), {
      via: 'map',
      entry: detailOnly,
    });
    expect(router.currentRoute.value.name).toBe('map-hut');
    expect(router.currentRoute.value.params.slug).toBe('planing');
    expect(store.routedTarget?.id).toBe('planing');
    expect(store.mode).toBe('detail');
    expect(lastHighlight(store)).toBe(marker);
  });

  it('via search prefers the detail when both surfaces exist', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('stop-1'), { via: 'search', entry: bothCapable });
    expect(store.mode).toBe('detail');
    expect(router.currentRoute.value.params.slug).toBe('stop-1');
  });

  it('single popup surface opens regardless of via', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('peak-9'), { via: 'search', entry: popupOnly });
    expect(store.mode).toBe('popup');
  });

  it('D12: map re-click of the routed target toggles it CLOSED', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('planing'), { via: 'map', entry: detailOnly });
    expect(store.mode).toBe('detail');
    await store.open(target('planing'), { via: 'map', entry: detailOnly });
    expect(router.currentRoute.value.name).toBe('map');
    expect(store.mode).toBe('closed');
    expect(store.routedTarget).toBeNull();
    expect(store.highlightRef).toHaveLength(0);
  });

  it('D12: search re-select of the routed target re-anchors (stays open)', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    const first = target('planing');
    await store.open(first, { via: 'search', entry: detailOnly });
    const reanchored = target('planing', { featureRef: { engine: 'maplibre', handle: 42 } });
    await store.open(reanchored, { via: 'search', entry: detailOnly });
    expect(router.currentRoute.value.name).toBe('map-hut');
    expect(store.routedTarget).toBe(reanchored);
    expect(lastHighlight(store)).toBe(reanchored.featureRef);
  });

  it('rapid popup A→B replaces the target and the highlight', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    const a = target('a', { featureRef: { engine: 'maplibre', handle: 1 } });
    const b = target('b', { featureRef: { engine: 'maplibre', handle: 2 } });
    await store.open(a, { via: 'map', entry: popupOnly });
    await store.open(b, { via: 'map', entry: popupOnly });
    expect(store.popupTarget?.id).toBe('b');
    expect(lastHighlight(store)).toBe(b.featureRef);
    expect(store.candidates).toEqual([]);
  });

  it('expand hands the popup target off to the routed detail', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    const t = target('stop-1', { featureRef: { engine: 'maplibre', handle: 9 } });
    await store.open(t, { via: 'map', entry: bothCapable });
    expect(store.mode).toBe('popup');
    await store.expand();
    expect(store.mode).toBe('detail');
    expect(store.routedTarget).toBe(t);
    expect(store.popupTarget).toBeNull();
    expect(lastHighlight(store)).toBe(t.featureRef);
  });

  it('back/leave clears detail state without resurrecting the popup', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    const t = target('planing', { featureRef: { engine: 'maplibre', handle: 3 } });
    await store.open(t, { via: 'map', entry: detailOnly });
    await router.push({ name: 'map' });
    await nextTick();
    expect(store.mode).toBe('closed');
    expect(store.routedTarget).toBeNull();
    expect(store.highlightRef).toHaveLength(0);
    expect(store.popupTarget).toBeNull();
  });

  it('re-target while open drops the stale routed target (host rebuilds)', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('a'), { via: 'map', entry: detailOnly });
    // Direct navigation to another slug (e.g. legacy deep-link path)
    await router.push({ name: 'map-hut', params: { slug: 'other' } });
    await nextTick();
    expect(store.routedTarget).toBeNull();
    expect(store.detailSlug).toBe('other');
    expect(store.mode).toBe('detail');
  });

  it('cold deep link: routedTarget stays null for the host resolver', async () => {
    const store = instantiate(pinia, router);
    await router.push('/hut/cold-one');
    await nextTick();
    expect(store.mode).toBe('detail');
    expect(store.routedTarget).toBeNull();
    expect(store.contentSlug).toBe('cold-one');
    expect(store.popupTarget).toBeNull();
  });

  it('closePopup clears the popup world and (outside detail) the highlight', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('w', { featureRef: { engine: 'maplibre', handle: 5 } }), {
      via: 'map',
      entry: popupOnly,
    });
    store.closePopup();
    expect(store.mode).toBe('closed');
    expect(store.highlightRef).toHaveLength(0);
  });

  it('open resolves through the installed default registry', async () => {
    setDefaultRegistry(createRegistry([detailOnly, popupOnly]));
    try {
      await router.push('/');
      const store = instantiate(pinia, router);
      const hut = {
        ...target('registry-hut'),
        props: { domain: 'amenity', kind: { identifier: 'accommodation.hut' } },
      };
      await store.open(hut, { via: 'map' });
      expect(router.currentRoute.value.params.slug).toBe('registry-hut');
    } finally {
      setDefaultRegistry(createRegistry([]));
    }
  });

  // ── GLM review F1: choke point fires only on CONTENT changes ──────

  it('a query-only navigation does not kill the open popup', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('w'), { via: 'map', entry: bothCapable });
    expect(store.mode).toBe('popup');
    await router.push({ path: '/', query: { x: '2' } });
    await nextTick();
    expect(store.mode).toBe('popup');
    expect(store.popupTarget?.id).toBe('w');
    await router.push('/#foo');
    await nextTick();
    expect(store.mode).toBe('popup');
  });

  it('a hash-only navigation does not kill the open detail', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('h'), { via: 'map', entry: detailOnly });
    expect(store.mode).toBe('detail');
    await router.push('/hut/h#zoom');
    await nextTick();
    expect(store.mode).toBe('detail');
    expect(store.routedTarget?.id).toBe('h');
  });

  // ── GLM review F4: cancelled navigation must not leak state ────────

  it('a cancelled expand drops the handoff and keeps the popup', async () => {
    router.beforeEach(() => false); // cancel every navigation
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('stop'), { via: 'map', entry: bothCapable });
    expect(store.mode).toBe('popup');
    await store.expand();
    expect(store.mode).toBe('popup'); // detail route never landed
    expect(store.detailPending).toBeNull();
    expect(store.popupTarget?.id).toBe('stop');
  });

  it('a cancelled openDetail undoes the optimistic routed/highlight state', async () => {
    router.beforeEach(() => false); // cancel every navigation
    await router.push('/');
    const store = instantiate(pinia, router);
    const marker = { engine: 'maplibre' as const, handle: { id: 11 } };
    await store.open(target('planing', { featureRef: marker }), {
      via: 'search',
      entry: detailOnly,
    });
    expect(store.mode).toBe('closed'); // route never landed
    expect(store.routedTarget).toBeNull();
    expect(store.highlightRef).toHaveLength(0);
  });

  // ── PR2: click pipeline entry point ────────────────────────────────

  it('openFromMap routes the first item and carries its claim entry (Opus #1)', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    store.openFromMap([{ target: target('planing'), entry: detailOnly }]);
    await vi.waitFor(() => expect(store.mode).toBe('detail'));
    expect(router.currentRoute.value.params.slug).toBe('planing');
    // The claim-resolved entry travels with the routed target — a
    // props-poor map-click target must NOT be re-resolved via MatchSpec.
    expect(store.routedEntry).toBe(detailOnly);
  });

  it('openFromMap opens the item orderFromMapItems puts first — the map adapter derives the plate from the same one', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    const stop = (id: string, routes: number, name: string) => ({
      ...target(id),
      props: {
        domain: 'amenity',
        name,
        stop_name: name,
        routes: JSON.stringify(Array(routes).fill('x')),
      },
    });
    // render order (topmost first) ≠ importance: a feed duplicate with 2
    // lines draws on top of Zürich HB's 17
    const items = [
      { target: stop('zh-dup', 2, 'Zürich HB'), entry: bothCapable },
      { target: stop('bern', 17, 'Bern'), entry: bothCapable },
      { target: stop('zh-hb', 17, 'Zürich HB'), entry: bothCapable },
    ];
    expect(orderFromMapItems(items).map(item => item.target.id)).toEqual([
      'bern',
      'zh-hb',
      'zh-dup',
    ]);
    expect(items.map(item => item.target.id)).toEqual(['zh-dup', 'bern', 'zh-hb']); // input untouched
    store.openFromMap(items);
    expect(store.popupTarget?.id).toBe('bern'); // most routes, then alphabetical
    expect(store.candidates.map(c => c.target.id)).toEqual(['bern', 'zh-hb', 'zh-dup']);
    expect(orderFromMapItems([items[0]])).toEqual([items[0]]);
    expect(orderFromMapItems([])).toEqual([]);
  });

  it('a stack of detail-only places opens the chooser first; picking a row opens that sheet', async () => {
    // whatever ranks first (importance), a multi-place tap never opens one
    // place directly — the chooser lists them (owner 2026-12-19)
    await router.push('/');
    const store = instantiate(pinia, router);
    store.openFromMap([
      { target: target('a'), entry: detailOnly },
      { target: target('b'), entry: detailOnly },
    ]);
    expect(store.mode).toBe('popup');
    expect(store.popupTarget?.id).toBe('a'); // the shell anchors on the first
    expect(router.currentRoute.value.params.slug).toBeUndefined(); // nothing routed
    expect(store.candidates).toHaveLength(2);
    expect(store.candidateIndex).toBe(0);
    expect(store.highlightTargets).toEqual([]);
    await store.selectCandidate(1);
    await vi.waitFor(() => expect(router.currentRoute.value.params.slug).toBe('b'));
    expect(store.candidateIndex).toBe(1);
    expect(store.highlightTargets.map(t => t.id)).toEqual(['b']);
  });

  it('picking the row the chooser opened on opens a detail-only place too', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    store.openFromMap([
      { target: target('a'), entry: detailOnly },
      { target: target('b'), entry: detailOnly },
    ]);
    expect(store.mode).toBe('popup');
    await store.selectCandidate(0);
    await vi.waitFor(() => expect(router.currentRoute.value.params.slug).toBe('a'));
    expect(store.mode).toBe('detail');
  });

  it('a hut record and the geoplace of the same house become ONE chooser row — the hut record', async () => {
    // owner 2026-12-19: "Berghaus Bäregg" twice (hut tile + geoplace twin)
    await router.push('/');
    const store = instantiate(pinia, router);
    const withHandle = (id: string, source: string, props: Record<string, unknown>) => ({
      ...target(id, {
        featureRef: { engine: 'maplibre', handle: { source, id } },
        location: { lon: 8.06005, lat: 46.60042 }, // the same tap point
      }),
      props: { domain: 'amenity', ...props },
    });
    store.openFromMap([
      {
        target: withHandle('baregg-hut', 'wd-huts', {
          name: 'Berghaus Bäregg',
          importance: 50,
          type_standard_slug: 'bhotel',
        }),
        entry: detailOnly,
      },
      {
        target: withHandle('baregg-pz', 'wd-accommodations', {
          name: 'Berghaus Bäregg',
          importance: 80,
          category_identifier: 'accommodation.bhotel',
        }),
        entry: detailOnly,
      },
      {
        target: withHandle('baregg-rest', 'wd-basemap-restaurant', {
          name: 'Bäregg',
          importance: 60,
          category_identifier: 'restaurant.restaurant',
        }),
        entry: popupOnly,
      },
      {
        target: withHandle('nameless-a', 'wd-basemap-restaurant', {
          name: '',
          category_identifier: 'restaurant.restaurant',
        }),
        entry: popupOnly,
      },
      {
        target: withHandle('nameless-b', 'wd-basemap-restaurant', {
          name: '',
          category_identifier: 'restaurant.restaurant',
        }),
        entry: popupOnly,
      },
    ]);
    const ids = store.candidates.map(c => c.target.id);
    expect(ids).toHaveLength(4);
    expect(ids).toContain('baregg-hut'); // the hut record kept
    expect(ids).not.toContain('baregg-pz'); // its geoplace twin dropped
    expect(ids).toContain('baregg-rest'); // another name stays
    expect(ids).toContain('nameless-a'); // unnamed places never merge
    expect(ids).toContain('nameless-b');
  });

  it('orderFromMapItems ranks stops first, then by the tile importance, then routes, then name', () => {
    const item = (id: string, props: Record<string, unknown>) => ({
      target: { ...target(id), props: { domain: 'amenity', name: id, ...props } },
      entry: popupOnly,
    });
    const ordered = orderFromMapItems([
      item('b-low', { importance: 0.2 }),
      item('a-high', { importance: 0.9 }),
      item('c-none', {}),
      item('d-mid', { importance: 0.5 }),
    ]);
    expect(ordered.map(i => i.target.id)).toEqual(['a-high', 'd-mid', 'b-low', 'c-none']);
    // without importance the transport heuristic and the name decide
    const byRoutes = orderFromMapItems([
      item('zh-dup', { routes: '["1","2"]' }),
      item('zh-hb', {
        routes: '["1","2","3","4","5","6","7","8","9","10","11","12","13","14","15","16","17"]',
      }),
      item('bern', {
        routes: '["1","2","3","4","5","6","7","8","9","10","11","12","13","14","15","16","17"]',
      }),
    ]);
    expect(byRoutes.map(i => i.target.id)).toEqual(['bern', 'zh-hb', 'zh-dup']);
    // a transit stop's tiles carry NO importance (0 of 112 at Zürich z14):
    // the stop outranks an importance-scored place beside it — Zürich HB
    // over the restaurant — instead of sinking below every POI
    const stop = (id: string, routes: string) => ({
      target: { ...target(id), props: { domain: 'amenity', stop_name: id, routes } },
      entry: bothCapable,
    });
    const mixed = orderFromMapItems([
      item('restaurant', { importance: 60 }),
      stop('zh-hb', '["1","2","3"]'),
      item('pharmacy', { importance: 95 }),
    ]);
    expect(mixed.map(i => i.target.id)).toEqual(['zh-hb', 'pharmacy', 'restaurant']);
    // … and the order is a consistent total order: stop < scored place <
    // unscored place, whatever the input order (a pairwise "both without
    // importance → routes/name" rule cycled here: stop < scored < unscored
    // < stop when the stop had no routes and the unscored name sorted first)
    const unscored = item('a-unscored', {});
    const stopNoRoutes = stop('b-stop', '[]');
    const scored = item('m-scored', { importance: 50 });
    const [t, sc, un] = [stopNoRoutes, scored, unscored];
    for (const permutation of [
      [t, sc, un],
      [t, un, sc],
      [sc, t, un],
      [sc, un, t],
      [un, t, sc],
      [un, sc, t],
    ]) {
      expect(orderFromMapItems(permutation).map(i => i.target.id)).toEqual([
        'b-stop',
        'm-scored',
        'a-unscored',
      ]);
    }
  });

  it('picking a candidate from the list: the current one stays open, another one opens', async () => {
    // the stacked-places chooser: tapping the row of the candidate that is
    // already current must not run the map re-click toggle (which closed
    // the popup — the first row is the most common tap, owner 2026-12-19)
    await router.push('/');
    const store = instantiate(pinia, router);
    store.openFromMap([
      { target: target('stop-a'), entry: popupOnly },
      { target: target('stop-b'), entry: popupOnly },
    ]);
    expect(store.mode).toBe('popup');
    expect(store.popupTarget?.id).toBe('stop-a');
    await store.selectCandidate(0);
    expect(store.mode).toBe('popup');
    expect(store.popupTarget?.id).toBe('stop-a'); // still open, no toggle
    expect(store.candidateIndex).toBe(0);
    await store.selectCandidate(1);
    expect(store.mode).toBe('popup');
    expect(store.popupTarget?.id).toBe('stop-b');
    expect(store.candidateIndex).toBe(1);
    await store.selectCandidate(1);
    expect(store.mode).toBe('popup'); // again the current one: no toggle
  });

  it('a stacked-places chooser highlights NOTHING until a row is picked (owner 2026-12-19)', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    const withHandle = (id: string) =>
      target(id, { featureRef: { engine: 'maplibre', handle: { source: 's', id } } });
    store.openFromMap([
      { target: withHandle('a'), entry: popupOnly },
      { target: withHandle('b'), entry: popupOnly },
    ]);
    // the popup is open on the first candidate, but nothing is picked: no
    // highlight — hence no ring, no selection plate (they follow it)
    expect(store.mode).toBe('popup');
    expect(store.highlightRef).toEqual([]);
    expect(store.highlightTargets).toEqual([]);
    // picking the row it opened on highlights that place
    await store.selectCandidate(0);
    expect(store.highlightTargets.map(t => t.id)).toEqual(['a']);
    // picking another row moves the highlight
    await store.selectCandidate(1);
    expect(store.highlightTargets.map(t => t.id)).toEqual(['b']);
    expect(store.highlightRef).toHaveLength(1);
    // closing drops it
    store.closePopup();
    expect(store.highlightTargets).toEqual([]);
  });

  it('a single-place popup is highlighted from the start', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    store.openFromMap([
      {
        target: target('solo', {
          featureRef: { engine: 'maplibre', handle: { source: 's', id: 'solo' } },
        }),
        entry: popupOnly,
      },
    ]);
    expect(store.highlightTargets.map(t => t.id)).toEqual(['solo']);
  });

  // ── a picked cluster member: ONE camera move, at or after the open ──
  describe('a picked cluster member (owner 2026-12-24)', () => {
    const ANCHOR = { lat: 46.2304, lon: 7.3516 };
    const OWN = { lat: 46.2317698, lon: 7.3520982 };
    const member = (location: { lat: number; lon: number }) => ({
      ...target('delision', {
        featureRef: { engine: 'maplibre', handle: { source: 'wd-groceries', id: 'delision' } },
      }),
      location,
    });

    it('open({ reveal }) publishes the intent for the opened target (the near row named the position)', async () => {
      await router.push('/');
      const store = instantiate(pinia, router);
      expect(store.revealIntent).toBeNull();
      await store.open(member(OWN), {
        via: 'map',
        entry: popupOnly,
        reveal: { layerId: 'wd-groceries' },
      });
      expect(store.revealIntent).toMatchObject({
        id: 'delision',
        location: OWN,
        layerId: 'wd-groceries',
      });
    });

    it('revealPopup publishes the ONE reveal of a popup that opened at the cluster anchor — nothing without (or on another) popup', async () => {
      await router.push('/');
      const store = instantiate(pinia, router);
      store.revealPopup('delision', OWN, 'wd-groceries');
      expect(store.revealIntent).toBeNull();
      await store.open(member(ANCHOR), { via: 'map', entry: popupOnly });
      expect(store.revealIntent).toBeNull(); // opened without a reveal
      store.revealPopup('someone-else', OWN, 'wd-groceries'); // the user moved on
      expect(store.revealIntent).toBeNull();
      store.revealPopup('delision', OWN, 'wd-groceries');
      expect(store.revealIntent).toMatchObject({ id: 'delision', location: OWN });
    });

    it('retargetPopupLocation moves the open popup to the exact position: same key, same highlight, no reveal', async () => {
      await router.push('/');
      const store = instantiate(pinia, router);
      await store.open(member(ANCHOR), { via: 'map', entry: popupOnly });
      const before = store.popupTarget;
      store.retargetPopupLocation('delision', OWN);
      expect(store.popupTarget).not.toBe(before); // a new object: the shell re-anchors on identity
      expect(store.popupTarget?.key).toBe(before?.key); // same place — no refetch
      expect(store.popupTarget?.location).toEqual(OWN);
      expect(store.highlightTargets.map(t => t.id)).toEqual(['delision']);
      expect(store.highlightRef).toEqual([before?.featureRef]);
      expect(store.revealIntent).toBeNull(); // never a camera move
    });

    it('retargetPopupLocation ignores another target and the position it is already at', async () => {
      await router.push('/');
      const store = instantiate(pinia, router);
      await store.open(member(ANCHOR), { via: 'map', entry: popupOnly });
      const before = store.popupTarget;
      store.retargetPopupLocation('someone-else', OWN);
      store.retargetPopupLocation('delision', ANCHOR);
      expect(store.popupTarget).toBe(before);
    });
  });
  // ── resolveFromMapItems: the ONE answer the store and the click handler read ──
  it('resolveFromMapItems: a stack whose top item is detail-only is a CHOOSER — the click handler must not reveal it', () => {
    const stack = [
      { target: target('hut'), entry: detailOnly },
      { target: target('cafe'), entry: popupOnly },
    ];
    expect(resolveFromMapItems(stack)?.kind).toBe('chooser');
    const single = resolveFromMapItems([{ target: target('hut'), entry: detailOnly }]);
    expect(single?.kind).toBe('single');
    expect(single?.kind === 'single' && single.item.target.id).toBe('hut');
    expect(resolveFromMapItems([])).toBeNull();
  });

  describe('collapseStackedTwins (one row per house, never two rows of the same kind merged)', () => {
    const at = (lon: number, lat: number) => ({ lon, lat });
    /** A map target with the tile handle + the tap geometry. */
    const place = (
      id: string,
      source: string,
      props: Record<string, unknown>,
      location: { lon: number; lat: number }
    ): MapTarget => ({
      ...target(id, { featureRef: { engine: 'maplibre', handle: { source, id } }, location }),
      props: { domain: 'amenity', ...props },
    });
    const hut = (id: string, name: string, location: { lon: number; lat: number }) => ({
      target: place(id, 'wd-huts', { name }, location),
      entry: detailOnly,
    });
    const geoplace = (id: string, name: string, location: { lon: number; lat: number }) => ({
      target: place(
        id,
        'wd-accommodations',
        { name, category_identifier: 'accommodation.bhotel' },
        location
      ),
      entry: detailOnly,
    });
    /** The collapsed rows, whatever the resolution (a single place or the chooser). */
    const ids = (items: { target: MapTarget; entry?: unknown }[]) => {
      const resolved = resolveFromMapItems(items as never);
      if (!resolved) return [];
      return resolved.kind === 'chooser'
        ? resolved.items.map(item => item.target.id)
        : [resolved.item.target.id];
    };

    it('two geoplaces with the same name at one spot stay TWO rows', () => {
      const a = at(8.06, 46.6);
      expect(ids([geoplace('pz-a', 'Berghaus', a), geoplace('pz-b', 'Berghaus', a)])).toEqual([
        'pz-a',
        'pz-b',
      ]);
    });

    it('two hut records with the same name stay TWO rows', () => {
      const a = at(8.06, 46.6);
      expect(ids([hut('hut-a', 'Berghaus', a), hut('hut-b', 'Berghaus', a)])).toEqual([
        'hut-a',
        'hut-b',
      ]);
    });

    it('a hut record and a same-named geoplace 200 m apart are two places', () => {
      expect(
        ids([hut('hut', 'Berghaus', at(8.06, 46.6)), geoplace('pz', 'Berghaus', at(8.0624, 46.6))])
      ).toEqual(['hut', 'pz']);
    });

    it('the same id is the same record whatever the names (locale drift) — the hut record kept', () => {
      const a = at(8.06, 46.6);
      expect(
        ids([
          {
            ...geoplace('baregg', 'Bäregg', a),
            target: {
              ...geoplace('baregg', 'Bäregg', a).target,
              props: {
                domain: 'amenity',
                name: 'Bäregg',
                importance: 80,
                category_identifier: 'accommodation.bhotel',
              },
            },
          },
          hut('baregg', 'Berghaus Bäregg', a),
        ])
      ).toEqual(['baregg']);
    });

    it('transport feed duplicates of one stop become ONE row — the one with more routes', () => {
      const a = at(8.54, 47.377);
      const stop = (id: string, routes: number) => ({
        target: place(
          id,
          'wd-transit',
          { stop_name: 'Zürich HB', routes: JSON.stringify(Array(routes).fill('x')) },
          a
        ),
        entry: bothCapable,
      });
      expect(ids([stop('zh-dup', 2), stop('zh-hb', 17)])).toEqual(['zh-hb']);
    });

    it('feed duplicates of one stop in every spelling are ONE row — the one with more routes stays', () => {
      const a = at(8.54, 47.377);
      const stop = (id: string, name: string, routes: number) => ({
        target: place(
          id,
          'wd-transit',
          { stop_name: name, routes: JSON.stringify(Array(routes).fill('x')) },
          a
        ),
        entry: bothCapable,
      });
      // "Zürich HB" (umlaut), "Zuerich HB" (transliterated), "Zurich HB"
      // (stripped — the owner's quote), and a decomposed ü from a feed
      expect(
        ids([
          stop('zh-umlaut', 'Zürich HB', 2),
          stop('zh-translit', 'Zuerich HB', 17),
          stop('zh-stripped', 'Zurich HB', 5),
          stop('zh-nfd', 'Zu\u0308rich HB', 3),
        ])
      ).toEqual(['zh-translit']);
    });

    it('a hut record and its geoplace spelled in two locales (Genève / Geneve) are one row', () => {
      const a = at(6.15, 46.2);
      expect(
        ids([geoplace('g-acc', 'Auberge de Genève', a), hut('g-hut', 'Auberge de Geneve', a)])
      ).toEqual(['g-hut']); // the hut record kept
    });

    it('without a location nothing merges on a name alone', () => {
      expect(
        ids([
          {
            target: target('a', { props: { domain: 'amenity', name: 'Berghaus' } }),
            entry: popupOnly,
          },
          {
            target: target('b', { props: { domain: 'amenity', name: 'Berghaus' } }),
            entry: popupOnly,
          },
        ])
      ).toEqual(['a', 'b']);
    });
  });

  it('selectCandidate resolves to whether the row opened IN THE POPUP (the shell flips its card on true only)', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    store.openFromMap([
      { target: target('cafe'), entry: popupOnly },
      { target: target('hut'), entry: detailOnly },
    ]);
    expect(store.mode).toBe('popup');
    await expect(store.selectCandidate(0)).resolves.toBe(true); // popup-capable → flips
    expect(store.highlightTargets.map(t => t.id)).toEqual(['cafe']);
    await expect(store.selectCandidate(1)).resolves.toBe(false); // detail-only → sheet routes, card stays the chooser
    await vi.waitFor(() => expect(store.mode).toBe('detail'));
  });

  it('D12: a chooser pick of the already-routed place re-anchors — never closes the sheet', async () => {
    await router.push('/');
    const store = instantiate(pinia, router);
    await store.open(target('planing'), { via: 'map', entry: detailOnly });
    await vi.waitFor(() => expect(store.detailOpen).toBe(true));
    store.openFromMap([
      { target: target('planing'), entry: detailOnly },
      { target: target('cafe'), entry: popupOnly },
    ]);
    expect(store.candidates.map(c => c.target.id)).toEqual(['cafe', 'planing']); // the chooser lists the routed place
    await expect(store.selectCandidate(1)).resolves.toBe(false);
    expect(store.detailOpen).toBe(true);
    expect(store.routedEntry).toBe(detailOnly);
  });
});
