/**
 * Selection store — the interaction state machine (OpenSpec
 * `add-place-interactions`, capability `place-interactions`).
 *
 * Surfaces: `popup` (ephemeral store state, never routed — D2) and
 * `detail` (the route, single source of truth). ONE route watcher is the
 * choke point clearing ephemeral state on content-slug change/leave.
 *
 * Reactivity discipline (capability `place-registry`): targets are
 * immutable wire data — markRaw'd at construction, held in shallowRefs,
 * never cloned. The highlight `featureRef` stays opaque here; map
 * adapters watch `highlightRef` and apply/clear engine state.
 *
 * PR1a compat surface: `contentOpen`/`contentType`/`contentSlug`/
 * `contentId`/`close` mirror the retired `map-content-store` API so the
 * MainLayout migration is a two-line change; the routed entry binds via
 * route meta until the PR1b probe chain (work doc T1). Map clicks keep
 * routing directly in PR1a — `open()` is exercised from PR1b/PR2.
 */
import { defineStore } from 'pinia';
import { computed, markRaw, shallowRef, watch } from 'vue';
import { useRoute, useRouter } from 'vue-router';
import { defaultRegistry } from '@selection/registry';
import { WD_HUTS_SOURCE } from '@selection/map-layer-ids';
// Registry installation side effect: populates the default registry
// (ordered entries) before any open() can resolve. Import direction is
// store → entries (entries are store-free — eslint-enforced boundary).
import '@selection/entries';
import { stageSeed } from '@composables/usePlaceDetail';
import type { FeatureRef, LatLng, MapTarget, Presentation } from '@selection/types';

/** Interim content-type kept for the legacy componentMap (removed with
 *  the PR1a entry/panel-composition task group). */
export type ContentType = 'place' | 'route' | 'admin' | null;

/** Route names — flipped to the /place family with the PR1b cutover. */
const CONTENT_ROUTE = 'map-hut';
const MAP_ROUTE = 'map';

export type OpenVia = 'map' | 'search' | 'link';

/** What `open` did — the stacked-places shell flips its card on `popup`
 *  only (a detail-only row routes its sheet; the card stays the chooser
 *  until the route clears the popup). */
export type OpenOutcome = 'popup' | 'detail' | 'closed' | 're-anchored' | 'none';

/** Click-pipeline item: a deduplicated target plus its CLAIM-resolved
 *  entry (map clicks know the claiming entry directly — no MatchSpec
 *  needed, tile props carry no taxonomy; Opus consolidated review #1). */
export interface FromMapItem {
  target: MapTarget;
  entry?: Presentation;
}

/** Surface capability read off the entry (sync — `capabilities` flag),
 *  defaulting to detail for entries that only declare a barrel. */
function isCapable(entry: Presentation, surface: 'popup' | 'detail'): boolean {
  const caps = entry.capabilities;
  if (!caps) return surface === 'detail';
  return caps.includes(surface);
}

/** Generic importance heuristic for sorting stacked click candidates:
 *  stops with more routes (parsed from the Transitland routes JSON)
 *  first — Zürich HB with 17 lines outranks its transliterated feed
 *  duplicates. Fallback: alphabetical by stop_name. */
function candidateImportance(item: FromMapItem): number {
  const routes = item.target.props.routes;
  if (typeof routes !== 'string') return 0;
  try {
    const parsed: unknown = JSON.parse(routes);
    return Array.isArray(parsed) ? parsed.length : 0;
  } catch {
    return 0;
  }
}

function candidateSortLabel(item: FromMapItem): string {
  const props = item.target.props as Record<string, unknown>;
  return String(props.stop_name ?? props.name ?? item.target.id);
}

/** The tile's backend-computed `importance`, or null when the tile
 *  carries none (Transitland stop tiles do — measured at Zürich z14:
 *  0 of 112 features; every POI family does). */
function tileImportance(item: FromMapItem): number | null {
  const raw = (item.target.props as Record<string, unknown>).importance;
  const n = Number(raw);
  return raw !== null && raw !== undefined && raw !== '' && Number.isFinite(n) ? n : null;
}

/** Whether a stacked item is an accommodation: the hut tiles (`wd-huts`)
 *  or a geoplace of the accommodation family. */
function isAccommodationItem(item: FromMapItem): boolean {
  return (
    isHutRecord(item) ||
    String((item.target.props as Record<string, unknown>).category_identifier ?? '').startsWith(
      'accommodation.'
    )
  );
}

/** The hut record itself (`wd-huts`), as opposed to a geoplace. */
function isHutRecord(item: FromMapItem): boolean {
  const handle = item.target.featureRef?.handle as { source?: string } | undefined;
  return handle?.source === WD_HUTS_SOURCE;
}

/** A Transitland stop: the transport entry claimed it, or it carries the
 *  stop props (a feed duplicate of the same stop). */
function isTransportItem(item: FromMapItem): boolean {
  if (item.entry?.id === 'transport') return true;
  return typeof (item.target.props as Record<string, unknown>).stop_name === 'string';
}

/** A place name as the twin compare sees it — ONE key for the spellings
 *  one place arrives in: diacritics stripped ("Genève" = "Geneve", a
 *  decomposed ü included), the German transliterations and the stripped
 *  forms folded back ("Zuerich" = "Zürich" = "Zurich", "Baeregg" =
 *  "Bäregg"), ß = ss = s. Transitland feeds spell one stop all three
 *  ways (owner 2026-11-01: "Zurich HB"), and a hut tile and its geoplace
 *  differ by locale. Equality of keys still needs the 50 m gate. */
function nameKey(raw: string): string {
  return raw
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '') // combining marks: ü → u, é → e
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .replace(/ae/g, 'a')
    .replace(/oe/g, 'o')
    .replace(/ue/g, 'u')
    .replace(/ss/g, 's');
}

function normalizedName(item: FromMapItem): string {
  const props = item.target.props as Record<string, unknown>;
  return nameKey(String(props.stop_name ?? props.name ?? '').trim());
}

/** Two records naming the same place: the SAME id, or the same name
 *  within a stone's throw — the hut tile's name and the geoplace's can
 *  differ by locale, and a same-named place farther away is another
 *  place. No location to check → not a twin (two rows beat a wrong
 *  merge). */
const TWIN_MAX_METERS = 50;
function namesSamePlace(item: FromMapItem, other: FromMapItem): boolean {
  if (item.target.id === other.target.id) return true;
  const name = normalizedName(item);
  if (!name || name !== normalizedName(other)) return false;
  const a = item.target.location;
  const b = other.target.location;
  if (!a || !b) return false;
  // equirectangular — exact enough at this scale
  const dy = (a.lat - b.lat) * 111_320;
  const dx = (a.lon - b.lon) * 111_320 * Math.cos((a.lat * Math.PI) / 180);
  return Math.hypot(dx, dy) <= TWIN_MAX_METERS;
}

/** One row per house (owner 2026-12-19: "Berghaus Bäregg" twice — hut
 *  tile + geoplace twin — read as two identical rows):
 *  - accommodation: exactly ONE hut record with ONE geoplace of the same
 *    house merge — the hut record, whose detail is the richer one, takes
 *    the row whatever the importance order. Two hut records or two
 *    geoplaces never merge, even when named alike.
 *  - transport: feed duplicates of one stop merge — the higher-ranked
 *    row (already kept: more routes) wins.
 *  Unnamed places and other families are never merged. */
function collapseStackedTwins(sorted: readonly FromMapItem[]): FromMapItem[] {
  const kept: FromMapItem[] = [];
  for (const item of sorted) {
    let merged = false;
    for (let i = 0; i < kept.length; i++) {
      const other = kept[i];
      if (!namesSamePlace(item, other)) continue;
      if (isAccommodationItem(item) && isAccommodationItem(other)) {
        if (isHutRecord(item) === isHutRecord(other)) continue;
        if (isHutRecord(item)) kept[i] = item; // the hut record wins
        merged = true;
        break;
      }
      if (isTransportItem(item) && isTransportItem(other)) {
        merged = true;
        break;
      }
    }
    if (!merged) kept.push(item);
  }
  return kept;
}

/** The order a map click resolves its stacked items in (owner 2026-12-19:
 *  the overview should be by importance; 2026-11-01: "Zurich HB is still
 *  last in the list"): group first — transit stops, importance-scored
 *  places, anything unscored — then the group's own score (importance, or
 *  routes for the stop rows), then the name. Pure and input-preserving.
 *  The rank is a lexicographic key, never a pairwise rule (see
 *  `stackRank`). */
export function orderFromMapItems(items: readonly FromMapItem[]): FromMapItem[] {
  if (items.length <= 1) return [...items];
  return [...items].sort(
    (a, b) => compareStackRank(a, b) || candidateSortLabel(a).localeCompare(candidateSortLabel(b))
  );
}

/** The rank key of a stacked item: group first, then the group's own
 *  score — a lexicographic key, so the comparator is a consistent total
 *  order for `Array.prototype.sort` (a pairwise "both without importance
 *  → routes" rule could cycle: stop < scored place < unscored place <
 *  stop).
 *  - 0: a transit stop (its tiles carry no importance) — most routes
 *       first, the main station. Should the backend ever put an
 *       importance on Transitland tiles, stops move to group 1 and the
 *       importance decides — the "stop first" rule is a consequence of
 *       the missing score, not a policy of its own.
 *  - 1: a place with the tile's importance — highest first.
 *  - 2: anything else without importance — after both. */
function stackRank(item: FromMapItem): [group: number, score: number] {
  const importance = tileImportance(item);
  if (importance !== null) return [1, -importance];
  return [isTransportItem(item) ? 0 : 2, -candidateImportance(item)];
}

function compareStackRank(a: FromMapItem, b: FromMapItem): number {
  const [groupA, scoreA] = stackRank(a);
  const [groupB, scoreB] = stackRank(b);
  return groupA - groupB || scoreA - scoreB;
}

export type MapResolution =
  | { kind: 'single'; item: FromMapItem }
  | { kind: 'chooser'; items: readonly FromMapItem[] };

/** What a map click resolves to — the ONE answer the store and the map
 *  adapter both read (`openFromMap` opens it; the click handler seeds and
 *  reveals from it): importance order → one row per house → a single
 *  place, or the chooser for a stack. Pure and input-preserving, so the
 *  identity seed, the reveal and the popup can never disagree with
 *  what actually opens. Null for no items. */
export function resolveFromMapItems(items: readonly FromMapItem[]): MapResolution | null {
  if (items.length === 0) return null;
  const sorted = collapseStackedTwins(orderFromMapItems(items));
  return sorted.length > 1
    ? { kind: 'chooser', items: sorted }
    : { kind: 'single', item: sorted[0] };
}

export const useSelectionStore = defineStore('selection', () => {
  const router = useRouter();
  const route = useRoute();

  // ── Ephemeral state (popup world — UI lands PR2, machine lands now) ──
  const popupTarget = shallowRef<MapTarget | null>(null);
  /** Entry resolved for the open popup — travels with the target so
   *  expand() never re-resolves (no drift, works with entry overrides). */
  const popupEntry = shallowRef<Presentation | null>(null);
  const candidates = shallowRef<readonly FromMapItem[]>([]);
  /** Index of the open candidate (minimal `1/n` cycling switcher). */
  const candidateIndex = shallowRef(0);
  /** Expand handoff: the popup target awaiting route adoption. */
  const detailPending = shallowRef<MapTarget | null>(null);
  /** Controller-owned highlights — adapters watch and apply/clear.
   *  DETAIL highlight persists while the detail route is active (a hut
   *  stays highlighted even when a popup opens on top — owner
   *  2026-11-01). POPUP highlight is ephemeral (cleared on popup close). */
  const detailHighlightRef = shallowRef<FeatureRef | null>(null);
  const popupHighlightRef = shallowRef<FeatureRef | null>(null);
  /** All active highlights (detail first — higher precedence). */
  const highlightRef = computed(
    () => [detailHighlightRef.value, popupHighlightRef.value].filter(Boolean) as FeatureRef[]
  );
  /** The HIGHLIGHTED targets themselves (same order): the map's selection
   *  plate reads the place's props off them — the plate follows the
   *  highlights and nothing else (a stacked-places chooser highlights
   *  nothing until a row is picked, owner 2026-12-19). */
  const detailHighlightTarget = shallowRef<MapTarget | null>(null);
  const popupHighlightTarget = shallowRef<MapTarget | null>(null);
  const highlightTargets = computed(
    () => [detailHighlightTarget.value, popupHighlightTarget.value].filter(Boolean) as MapTarget[]
  );

  /** A popup open that ALSO asks the camera to go to the place (a picked
   *  cluster member): the map watches it and reveals ONCE — the open and
   *  its camera move are one decision (owner 2026-12-24). `layerId` names
   *  the overlay layer whose "everything renders" zoom the reveal flies
   *  to. Popups alone never move the map. */
  const revealIntent = shallowRef<{
    id: string;
    location: LatLng;
    layerId: string;
    token: number;
  } | null>(null);
  let revealToken = 0;

  /** Publish the reveal intent of ONE selection (the map consumes it
   *  once): `open({ reveal })` for an open whose position is known, or
   *  `revealPopup` for a popup that opened before its position was. */
  function requestReveal(id: string, location: LatLng, layerId: string): void {
    revealIntent.value = { id, location, layerId, token: ++revealToken };
  }

  /** The ONE camera move of an already-open popup: a picked cluster
   *  member opened at its cluster's anchor (no coordinates on its near
   *  row) whose exact position resolved afterwards. Same intent as
   *  `open({ reveal })` — the map reveals once; without a popup, or with
   *  another one open (the user moved on), nothing happens (never a
   *  second move). */
  function revealPopup(id: string, location: LatLng, layerId: string): void {
    const target = popupTarget.value;
    if (!target || target.id !== id) return;
    requestReveal(target.id, location, layerId);
  }

  /** Move the open popup's anchor to `location`: the same place (same
   *  target key — no refetch, no highlight change, no camera move), at its
   *  exact position instead of the cluster anchor it was opened on.
   *  No-op for another target or the same position. */
  function retargetPopupLocation(id: string, location: LatLng): void {
    const target = popupTarget.value;
    if (!target || target.id !== id) return;
    const at = target.location;
    if (at && at.lat === location.lat && at.lon === location.lon) return;
    const next = markRaw({ ...target, location }) as MapTarget;
    setTarget(popupTarget, next);
    if (popupHighlightTarget.value?.id === id) popupHighlightTarget.value = next;
  }

  // ── Routed detail state ─────────────────────────────────────────────
  /** The target whose detail is routed (null on cold deep links — the
   *  host/resolver owns building it from the slug). */
  const routedTarget = shallowRef<MapTarget | null>(null);
  /** Entry RESOLVED for the routed target (Opus consolidated review #1):
   *  carries the CLAIM-resolved entry of map-clicked details — a hut's
   *  tile props carry no kind/domain, so MatchSpec re-resolution would
   *  mis-resolve to geoplace-default and render a blank panel. Mirrors
   *  popupEntry; adopted with the pending handoff, cleared on leave. */
  const routedEntry = shallowRef<Presentation | null>(null);
  /** Entry for the expand handoff (popupEntry at expand time). */
  const detailPendingEntry = shallowRef<Presentation | null>(null);

  const detailOpen = computed(() => Boolean(route.meta.content));
  const detailSlug = computed(() =>
    detailOpen.value ? ((route.params.slug as string | undefined) ?? undefined) : undefined
  );

  const mode = computed<'closed' | 'popup' | 'detail'>(() => {
    if (detailOpen.value) return 'detail';
    return popupTarget.value ? 'popup' : 'closed';
  });

  function setTarget(ref: { value: MapTarget | null }, target: MapTarget | null): void {
    // markRaw at the boundary: props/featureRef are wire data / live
    // engine objects — never deep-proxied (place-registry requirement).
    ref.value = target ? (markRaw(target) as MapTarget) : null;
  }

  function applyDetailHighlight(target: MapTarget | null): void {
    detailHighlightRef.value = (target?.featureRef as FeatureRef | undefined) ?? null;
    detailHighlightTarget.value = target ? (markRaw(target) as MapTarget) : null;
  }

  function applyPopupHighlight(target: MapTarget | null): void {
    popupHighlightRef.value = (target?.featureRef as FeatureRef | undefined) ?? null;
    popupHighlightTarget.value = target ? (markRaw(target) as MapTarget) : null;
  }

  // ── Choke point: ONE route watcher clears ephemeral state ───────────
  // MULTI-SOURCE watch (GLM review F1): a single getter returning a
  // fresh array would fire on EVERY route mutation (vue-router swaps the
  // route object on query/hash-only pushes too), killing the popup
  // world on unrelated navigations. Per-element sources fire only when
  // the content flag or slug actually changes.
  watch(
    [() => Boolean(route.meta.content), detailSlug],
    ([content, slug]) => {
      if (!content) {
        // Left the content family: clear everything, never resurrect.
        setTarget(popupTarget, null);
        popupEntry.value = null;
        candidates.value = [];
        setTarget(detailPending, null);
        routedEntry.value = null;
        detailPendingEntry.value = null;
        setTarget(routedTarget, null);
        detailHighlightRef.value = null;
        popupHighlightRef.value = null;
        detailHighlightTarget.value = null;
        popupHighlightTarget.value = null;
        return;
      }
      // Content route active.
      if (detailPending.value && detailPending.value.id === slug) {
        // Expand handoff adopted AFTER navigation committed.
        setTarget(routedTarget, detailPending.value);
        routedEntry.value = detailPendingEntry.value;
        setTarget(detailPending, null);
        detailPendingEntry.value = null;
      } else if (routedTarget.value && routedTarget.value.id !== slug) {
        // Re-targeted to a different slug while open: the old target is
        // gone (the host resolver builds the new one from the slug).
        setTarget(routedTarget, null);
        routedEntry.value = null;
      }
      // Detail supersedes the popup world (D2: back → map, no popup).
      setTarget(popupTarget, null);
      popupEntry.value = null;
      // Candidates SURVIVE the detail they caused (the switcher's
      // purpose: swap between stacked targets while the detail is
      // open) — but a slug outside the candidate list (search open,
      // unrelated navigation) clears them.
      if (candidates.value.length > 0 && !candidates.value.some(item => item.target.id === slug)) {
        candidates.value = [];
        candidateIndex.value = 0;
      }
      applyDetailHighlight(routedTarget.value);
    },
    { immediate: true }
  );

  // ── Actions ──────────────────────────────────────────────────────────

  /** Open a target on its entry's surface. Via picks the surface when
   *  the entry declares both (map → popup, search/link → detail); a
   *  single declared surface opens regardless of via. Already-routed
   *  targets: map toggles closed (D12), search/link re-anchor — and so
   *  does a chooser pick (never a map re-click). Resolves to what opened
   *  (the stacked-places shell flips its card on `popup` only). */
  async function open(
    target: MapTarget,
    opts: {
      via?: OpenVia;
      entry?: Presentation;
      highlight?: boolean;
      pick?: boolean;
      /** Popup opens only: reveal the place at `layerId`'s all-raw zoom. */
      reveal?: { layerId: string };
    } = {}
  ): Promise<OpenOutcome> {
    const via: OpenVia = opts.via ?? 'map';
    const entry = opts.entry ?? defaultRegistry().resolve(target);
    if (!entry) return 'none'; // registry dev-warns on unresolved sources

    // POPUP toggle (owner 2026-11-01: "click the same layer again →
    // close, like outside click"): clicking the feature whose popup
    // is already open dismisses it.
    // (a pick from the stacked-places chooser is never a re-click, even
    // for the row the shell opened on)
    if (!opts.pick && popupTarget.value && popupTarget.value.key === target.key && via === 'map') {
      closePopup();
      return 'closed';
    }

    // Already-routed target (same slug → duplicated navigation, no
    // watcher would fire): D12 — map re-click toggles closed, search
    // re-select re-anchors; a chooser pick of the routed place re-anchors
    // too (it must never close the sheet the user just chose).
    if (detailOpen.value && detailSlug.value === target.id) {
      if (via === 'map' && !opts.pick) {
        await close();
        return 'closed';
      }
      // D12 re-anchor: stage the fresh props (reseed) so a later cold
      // load paints them (GLM review F3 — the data layer's key watch
      // does not refire on an unchanged slug).
      stageSeed(target, entry);
      setTarget(routedTarget, target);
      routedEntry.value = markRaw(entry);
      applyDetailHighlight(target);
      return 're-anchored';
    }

    const wantsPopup = isCapable(entry, 'popup') && (via === 'map' || !isCapable(entry, 'detail'));
    if (wantsPopup) {
      setTarget(popupTarget, target);
      popupEntry.value = markRaw(entry);
      // `highlight: false` — the stacked-places chooser opens on the first
      // candidate WITHOUT picking it: nothing is highlighted until a row is.
      applyPopupHighlight(opts.highlight === false ? null : target);
      if (opts.reveal && target.location) {
        requestReveal(target.id, target.location, opts.reveal.layerId);
      }
      return 'popup';
    }

    if (!isCapable(entry, 'detail')) return 'none';
    await openDetail(target, entry);
    return 'detail';
  }

  function openFromMap(items: readonly FromMapItem[]): void {
    const resolved = resolveFromMapItems(items);
    if (!resolved) return;
    if (resolved.kind === 'chooser') {
      // SEVERAL places under one tap: the popup is the CHOOSER — whatever
      // ranks first (a detail-only hut ranks first by importance as easily
      // as a restaurant); nothing is opened or highlighted until a row is
      // picked (owner 2026-12-19). The shell lists the candidates.
      candidates.value = resolved.items.map(item => ({
        target: markRaw(item.target) as MapTarget,
        entry: item.entry,
      }));
      candidateIndex.value = 0;
      setTarget(popupTarget, resolved.items[0].target);
      const first = resolved.items[0].entry;
      popupEntry.value = first ? markRaw(first) : null;
      applyPopupHighlight(null);
      return;
    }
    candidates.value = [];
    candidateIndex.value = 0;
    void open(resolved.item.target, { via: 'map', entry: resolved.item.entry });
  }

  /** Forget the picked candidate while the chooser stays open — back
   *  from a place's detail to the list: nothing is selected (owner
   *  2026-12-19). The popup target stays (the shell shows the list). */
  function unpickCandidate(): void {
    applyPopupHighlight(null);
  }

  /** Pick candidate i from the disambiguation list. The CURRENT
   *  candidate is already open — picking it again must not run the map
   *  re-click toggle (which closes the popup); the list then just shows
   *  its detail. Resolves to whether the row opened IN THE POPUP (the
   *  shell flips its card to the place) — a detail-only row routes its
   *  sheet, and the card stays the chooser until the route clears the
   *  popup (never a half-flipped card). */
  async function selectCandidate(i: number): Promise<boolean> {
    const list = candidates.value;
    if (i < 0 || i >= list.length) return false;
    if (i === candidateIndex.value && popupTarget.value?.key === list[i].target.key) {
      // the chooser's pick of the row it opened on: a popup-capable entry
      // just gets its highlight; a detail-only one (a hut) opens its sheet
      if (list[i].entry && isCapable(list[i].entry, 'popup')) {
        applyPopupHighlight(list[i].target);
        return true;
      }
      candidateIndex.value = i;
      return (
        (await open(list[i].target, {
          via: 'map',
          entry: list[i].entry,
          highlight: true,
          pick: true,
        })) === 'popup'
      );
    }
    candidateIndex.value = i;
    const item = list[i];
    return (
      (await open(item.target, { via: 'map', entry: item.entry, highlight: true, pick: true })) ===
      'popup'
    );
  }

  /** Route the detail for a target (surface rule resolved by caller).
   *  The resolved entry travels with the routed target (Opus #1) —
   *  claim-resolved map clicks keep their entry across the routing. */
  async function openDetail(target: MapTarget, entry?: Presentation): Promise<void> {
    setTarget(routedTarget, target);
    routedEntry.value = entry ? markRaw(entry) : null;
    applyDetailHighlight(target);
    const failure = await router.push({
      name: CONTENT_ROUTE,
      params: { slug: target.id },
      query: route.query,
      hash: route.hash,
    });
    if (failure) {
      // Navigation cancelled (guard): the route watcher never fires —
      // undo the optimistic routed/highlight state (GLM review F4).
      setTarget(routedTarget, null);
      routedEntry.value = null;
      applyDetailHighlight(null);
    }
  }

  /** Expand a popup to its detail — HAND OFF, never abort: the pending
   *  target is adopted by the route watcher after navigation commits,
   *  then the popup world clears (place-interactions requirement). */
  async function expand(): Promise<void> {
    const target = popupTarget.value;
    if (!target) return;
    const entry = popupEntry.value ?? defaultRegistry().resolve(target);
    if (!entry || !isCapable(entry, 'detail')) return;
    setTarget(detailPending, target);
    const failure = await router.push({
      name: CONTENT_ROUTE,
      params: { slug: target.id },
      query: route.query,
      hash: route.hash,
    });
    if (failure) {
      // Navigation cancelled: the watcher never adopts — drop the
      // handoff, the popup stays open (GLM review F4).
      setTarget(detailPending, null);
    }
  }

  /** Close the detail (content family leave), preserving query/hash. */
  async function close(): Promise<void> {
    await router.push({ name: MAP_ROUTE, query: route.query, hash: route.hash });
  }

  /** Clear the popup world directly (popup ✕, engine swap). */
  function closePopup(): void {
    setTarget(popupTarget, null);
    popupEntry.value = null;
    candidates.value = [];
    popupHighlightRef.value = null;
    popupHighlightTarget.value = null;
    // The DETAIL highlight persists while the detail route is active
    // (owner: hut stays highlighted); clear it too when no detail is
    // open (there's nothing to persist).
    if (!detailOpen.value) {
      detailHighlightRef.value = null;
      detailHighlightTarget.value = null;
    }
  }

  return {
    // Ephemeral
    popupTarget,
    revealIntent,
    popupEntry,
    candidates,
    candidateIndex,
    detailPending,
    detailHighlightRef,
    popupHighlightRef,
    highlightRef,
    highlightTargets,
    // Routed
    routedTarget,
    routedEntry,
    detailOpen,
    detailSlug,
    mode,
    // Actions
    open,
    openDetail,
    openFromMap,
    revealPopup,
    retargetPopupLocation,
    unpickCandidate,
    selectCandidate,
    expand,
    close,
    closePopup,

    // ── PR1a compat surface (retired with the panel-composition group) ─
    contentOpen: detailOpen,
    contentType: computed(() => (route.meta.contentType as ContentType | undefined) ?? null),
    contentSlug: detailSlug,
    contentId: computed(() =>
      route.meta.content ? ((route.params.id as string | undefined) ?? undefined) : undefined
    ),
  };
});
