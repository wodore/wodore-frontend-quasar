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
import type { FeatureRef, MapTarget, Presentation } from '@selection/types';

/** Interim content-type kept for the legacy componentMap (removed with
 *  the PR1a entry/panel-composition task group). */
export type ContentType = 'place' | 'route' | 'admin' | null;

/** Route names — flipped to the /place family with the PR1b cutover. */
const CONTENT_ROUTE = 'map-hut';
const MAP_ROUTE = 'map';

export type OpenVia = 'map' | 'search' | 'link';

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

/** The tile's backend-computed `importance` (missing → below every real value). */
function tileImportance(item: FromMapItem): number {
  const raw = (item.target.props as Record<string, unknown>).importance;
  const n = Number(raw);
  return raw !== null && raw !== undefined && raw !== '' && Number.isFinite(n) ? n : -1;
}

/** Whether a stacked item is an accommodation: the hut tiles (`wd-huts`)
 *  or a geoplace of the accommodation family. */
function isAccommodationItem(item: FromMapItem): boolean {
  const handle = item.target.featureRef?.handle as { source?: string } | undefined;
  if (handle?.source === WD_HUTS_SOURCE) return true;
  return String(
    (item.target.props as Record<string, unknown>).category_identifier ?? ''
  ).startsWith('accommodation.');
}

/**
 * One row per house: a hut tile and the geoplace of the same house both
 * claim a tap and read as two identical rows (owner 2026-12-19). Keep
 * ONE per normalized name within the accommodation family — the hut
 * record, whose detail is the richer one — whatever the importance order.
 * Unnamed places and other families are never merged.
 */
function withoutAccommodationTwins(sorted: readonly FromMapItem[]): FromMapItem[] {
  const kept: FromMapItem[] = [];
  const byName = new Map<string, number>();
  sorted.forEach(item => {
    if (!isAccommodationItem(item)) {
      kept.push(item);
      return;
    }
    const name = String((item.target.props as Record<string, unknown>).name ?? '')
      .trim()
      .toLowerCase();
    if (!name) {
      kept.push(item);
      return;
    }
    const at = byName.get(name);
    if (at === undefined) {
      byName.set(name, kept.length);
      kept.push(item);
      return;
    }
    const handle = item.target.featureRef?.handle as { source?: string } | undefined;
    if (handle?.source === WD_HUTS_SOURCE) kept[at] = item; // the hut record wins
  });
  return kept;
}

/** The order a map click resolves its stacked items in: the backend's
 *  `importance` first (owner 2026-12-19: the overview should be by
 *  importance), then most routes (the main station), then alphabetical
 *  (stable tie-break).
 *  Render order (topmost-first) puts whichever tile feature draws last
 *  on top — not the one the user wants (owner 2026-11-01: "Zurich HB is
 *  still last in the list"). Pure and input-preserving: `openFromMap`
 *  opens the FIRST item, and the map adapter derives everything else
 *  from that same item — identity seed, fly-to, the D12 toggle
 *  prediction and the selection plate — so the plate can never name a
 *  feature the popup does not show. */
export function orderFromMapItems(items: readonly FromMapItem[]): FromMapItem[] {
  if (items.length <= 1) return [...items];
  return [...items].sort(
    (a, b) =>
      tileImportance(b) - tileImportance(a) ||
      candidateImportance(b) - candidateImportance(a) ||
      candidateSortLabel(a).localeCompare(candidateSortLabel(b))
  );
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
   *  targets: map toggles closed (D12), search/link re-anchor. */
  async function open(
    target: MapTarget,
    opts: { via?: OpenVia; entry?: Presentation; highlight?: boolean; pick?: boolean } = {}
  ): Promise<void> {
    const via: OpenVia = opts.via ?? 'map';
    const entry = opts.entry ?? defaultRegistry().resolve(target);
    if (!entry) return; // registry dev-warns on unresolved sources

    // POPUP toggle (owner 2026-11-01: "click the same layer again →
    // close, like outside click"): clicking the feature whose popup
    // is already open dismisses it.
    // (a pick from the stacked-places chooser is never a re-click, even
    // for the row the shell opened on)
    if (!opts.pick && popupTarget.value && popupTarget.value.key === target.key && via === 'map') {
      closePopup();
      return;
    }

    // Already-routed target (same slug → duplicated navigation, no
    // watcher would fire): D12 — map re-click toggles closed, search
    // re-select re-anchors.
    if (detailOpen.value && detailSlug.value === target.id) {
      if (via === 'map') {
        await close();
      } else {
        // D12 re-anchor: stage the fresh props (reseed) so a later cold
        // load paints them (GLM review F3 — the data layer's key watch
        // does not refire on an unchanged slug).
        stageSeed(target, entry);
        setTarget(routedTarget, target);
        routedEntry.value = markRaw(entry);
        applyDetailHighlight(target);
      }
      return;
    }

    const wantsPopup = isCapable(entry, 'popup') && (via === 'map' || !isCapable(entry, 'detail'));
    if (wantsPopup) {
      setTarget(popupTarget, target);
      popupEntry.value = markRaw(entry);
      // `highlight: false` — the stacked-places chooser opens on the first
      // candidate WITHOUT picking it: nothing is highlighted until a row is.
      applyPopupHighlight(opts.highlight === false ? null : target);
      return;
    }

    if (!isCapable(entry, 'detail')) return;
    await openDetail(target, entry);
  }

  function openFromMap(items: readonly FromMapItem[]): void {
    if (items.length === 0) return;
    // Sorted by importance BEFORE opening (orderFromMapItems).
    const sorted = withoutAccommodationTwins(orderFromMapItems(items));
    if (sorted.length > 1) {
      // SEVERAL places under one tap: the popup is the CHOOSER — whatever
      // ranks first (a detail-only hut ranks first by importance as easily
      // as a restaurant); nothing is opened or highlighted until a row is
      // picked (owner 2026-12-19). The shell lists the candidates.
      candidates.value = sorted.map(item => ({
        target: markRaw(item.target) as MapTarget,
        entry: item.entry,
      }));
      candidateIndex.value = 0;
      setTarget(popupTarget, sorted[0].target);
      const first = sorted[0].entry;
      popupEntry.value = first ? markRaw(first) : null;
      applyPopupHighlight(null);
      return;
    }
    candidates.value = [];
    candidateIndex.value = 0;
    void open(sorted[0].target, { via: 'map', entry: sorted[0].entry });
  }

  /** Forget the picked candidate while the chooser stays open — back
   *  from a place's detail to the list: nothing is selected (owner
   *  2026-12-19). The popup target stays (the shell shows the list). */
  function unpickCandidate(): void {
    applyPopupHighlight(null);
  }

  /** Cycle the disambiguation switcher to the next candidate (wraps).
   *  No-op without candidates. */
  async function cycleCandidates(): Promise<void> {
    const list = candidates.value;
    if (list.length < 2) return;
    candidateIndex.value = (candidateIndex.value + 1) % list.length;
    const item = list[candidateIndex.value];
    await open(item.target, { via: 'map', entry: item.entry, pick: true });
  }

  /** Pick candidate i from the disambiguation list. The CURRENT
   *  candidate is already open — picking it again must not run the map
   *  re-click toggle (which closes the popup); the list then just shows
   *  its detail. */
  async function selectCandidate(i: number): Promise<void> {
    const list = candidates.value;
    if (i < 0 || i >= list.length) return;
    if (i === candidateIndex.value && popupTarget.value?.key === list[i].target.key) {
      // the chooser's pick of the row it opened on: a popup-capable entry
      // just gets its highlight; a detail-only one (a hut) opens its sheet
      if (list[i].entry && isCapable(list[i].entry, 'popup')) {
        applyPopupHighlight(list[i].target);
        return;
      }
      candidateIndex.value = i;
      await open(list[i].target, { via: 'map', entry: list[i].entry, highlight: true, pick: true });
      return;
    }
    candidateIndex.value = i;
    const item = list[i];
    await open(item.target, { via: 'map', entry: item.entry, highlight: true, pick: true });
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
    unpickCandidate,
    cycleCandidates,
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
