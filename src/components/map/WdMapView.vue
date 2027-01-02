<script setup lang="ts">
import {
  ref,
  inject,
  watchEffect,
  watch,
  onErrorCaptured,
  computed,
  defineAsyncComponent,
  onMounted,
  onScopeDispose,
  shallowRef,
} from 'vue';
import { useRoute } from 'vue-router';
import {
  useResizeObserver,
  useDebounceFn,
  useThrottleFn,
  useEventListener,
  useMediaQuery,
  defaultWindow,
} from '@vueuse/core';
import { useQuasar } from 'quasar';
import { useBasemapStore, mapProfileForTier } from '@stores/map/basemap-store';
import { useOverlayStore } from '@stores/map/overlay-store';
import { useMapCatalogStore } from '@stores/map/map-catalog-store';
import { startRevealLoop } from './reveal-scheduler';
import {
  createTileContentTracker,
  importantOverlaysSettled,
  splashRelease,
} from './boot-reveal-rule';
import { bootMark, bootDebug, bootRevealed } from '@services/boot-timeline';
import { createPoiPlate, namesFeature } from './poi-selection-plate';
import { raiseSelectedTwins, selectedTwinsFor, twinForMapLayer } from './selection-twins';
import { createFeatureHover } from './feature-hover';
import { createSelectionTileWatch } from './selection-tile-watch';
import { createSelectionBeacon, placeIsPlaced } from './selection-beacon';
import { warmTileUrls, warmupTileUrls, type WarmupSourceSpec } from './tile-warmup';
import type { LatLng, MapTarget } from '@selection/types';
import WdSelectionBeacon from './WdSelectionBeacon.vue';
import {
  cameraMotion,
  freeArea,
  freeAreaCenter,
  isRevealed,
  nudgedPoint,
  routeRevealDecision,
  revealShift,
  revealZoom,
  type Point as ScreenPoint,
  type RevealFrame,
} from './map-reveal';
import { SHEET_TOP_RESERVATION, useMapSurfaceStore } from '@stores/map/surface-store';

// Non-WebGL fallback (POC): Leaflet + clustered hut dots, async-loaded
// so the Leaflet chunk never downloads for WebGL users.
const WdFallbackMapView = defineAsyncComponent(() => import('./WdFallbackMapView.vue'));
import { useLocalPropertiesStore } from '@stores/local-properties-store';
import { showErrorDialogPersistent, ErrorCode } from '@components/error';
import type { Map } from 'maplibre-gl';
import {
  LngLatLike,
  MapGeoJSONFeature,
  MapLayerEventType,
  setMaxParallelImageRequests,
  setWorkerUrl,
} from 'maplibre-gl';
import maplibreWorkerUrl from 'maplibre-gl/dist/maplibre-gl-worker.mjs?worker&url';
import {
  MglMap,
  MglNavigationControl,
  MglScaleControl,
  MglEvent,
  MglGeolocateControl,
  MglAttributionControl,
  useMap,
} from '@indoorequal/vue-maplibre-gl';

import mapDraw from '@services/draw';
import { getEnv } from '@services/runtimeEnv';
import { storageGet } from '@services/storage';
import { fetchAccommodationLocation, seedPlaceFromMap } from '@composables/usePlace';
import { setMapBootPending } from '@composables/useRequestProgress';
import { forcedGpuTier, GPU_TIER_FALLBACK, rendererProfile } from '@services/gpu-override';
import { MAP_MIN_ZOOM } from '@stores/map/utils/map-constants';
import { isBasemapStyleGone } from '@stores/map/utils/basemap-fallback';
import {
  derivedClaimedLayers,
  interactiveLayerIsShown,
  tapTargetsInteractiveLayer,
} from '@stores/map/utils/interactive-layers';
import { createWhatsHereGesture } from '@stores/map/utils/whats-here-gesture';
import { registerProjector } from '@selection/projector';
import { targetsFromFeatures, type RenderedFeatureLike } from '@selection/props-from-feature';
import {
  CLUSTER_ZOOM_STEP,
  clusterClickAction,
  builtTileZoom,
  clusterCountOf,
  clusterParamsFromTilesUrl,
  clusterTargetFromFeature,
  isClusterLayerId,
  isClusterProps,
  memberRevealZoom,
  servedTileZoom,
  type ClusterClickContext,
} from '@selection/cluster-behavior';
import { amenityClusterEntry } from '@selection/entries/amenity-cluster';
import { fetchWhatsHere } from '@services/cluster-members';
import {
  entryForNearPlace,
  nearPlaceLayerIds,
  nearPlaceTarget,
  type NearOverlayLayer,
} from '@selection/near-places';
import type { NearPlace } from '@services/cluster-members';
import { useSelectionStore, resolveFromMapItems } from '@stores/map/selection-store';

// MapLibre v6 resolves its web worker via import.meta.url, which breaks under
// Vite's dependency optimization: the rewritten worker URL 404s and vector
// tile sources (like the huts layer) silently never render. Point the library
// at the worker chunk emitted by Vite instead.
setWorkerUrl(maplibreWorkerUrl);

// ============================================================================
// Constants
// ============================================================================

const MOBILE_DANGER_MARGIN = 100;
const DESKTOP_DANGER_MARGIN = 150;
// Disable map position hash sync in hash routing mode (previews):
// vue-maplibre-gl appends &map=zoom/lat/lng to the Vue Router hash,
// breaking route matching on refresh
const isHashMode = import.meta.env.QUASAR_VUE_ROUTER_MODE !== 'history';
const MIN_FLY_ZOOM = 9;
const FLY_DURATION = 600; // ms
const INITIAL_ZOOM = 12;
// Reveal: below this free height (or width) a reveal has nowhere to land
// — the mobile sheet expanded to its top snap leaves no map at all.
const MIN_FREE_EXTENT = 140;
// The sheet snapped up under a selected place: a short, calm re-reveal.
const SHEET_REVEAL_DURATION = 300; // ms

// DOM that is NOT the map for tap/gesture purposes: MapLibre controls,
// popups, markers, Quasar sticky chrome, the focus toggle and the
// fallback-map (Leaflet) equivalents. Both the mobile focus-tap guard and
// the what's-here contextmenu probe must ignore gestures on these.
const NON_MAP_TAP_SELECTOR =
  '.maplibregl-ctrl, .maplibregl-popup, .maplibregl-marker, .q-page-sticky, .wd-focus-toggle, .leaflet-control, .leaflet-marker-icon, .leaflet-marker-cluster, .wd-fb-bm';

// Mobile map chrome lives below Quasar's md boundary. Keep the media
// query in ONE place — it drives the attribution chip swap (see
// syncAttributionChip) and tap-to-focus.
const MOBILE_MAP_QUERY = '(max-width: 769px)';
const isMobileMap = useMediaQuery(MOBILE_MAP_QUERY);

// Map layer IDs
const HUT_SOURCE_ID = 'wd-huts';
const HUT_SOURCE_LAYER = 'huts';

// Debug flag
const DEBUG_MAP_POSITIONING = false;

// ============================================================================
// Helper Functions
// ============================================================================

/**
 * Helper: Platform detection
 * @returns true if on mobile platform (screen width <= small)
 */
function isMobileView(): boolean {
  return !$q.screen.gt.sm;
}

/**
 * Helper: Debug logging wrapper
 * Only logs if DEBUG_MAP_POSITIONING is enabled
 */
function debugLog(message: string, ...args: unknown[]) {
  if (DEBUG_MAP_POSITIONING) {
    console.debug(message, ...args);
  }
}

// ============================================================================
// Setup
// ============================================================================

const $q = useQuasar();
const route = useRoute();
const basemapStore = useBasemapStore();
const overlayStore = useOverlayStore();
const mapRef = useMap();
// Real geometry of the floating panels (sheet/card) — published by them.
const surfaces = useMapSurfaceStore();
const localPropertiesStore = useLocalPropertiesStore();
// Backend map catalog: swap catalog-compiled overlays in once the
// catalog answers (factory definitions render until then).
const mapCatalogStore = useMapCatalogStore();
void mapCatalogStore.initOverlays();

// ── Tier-adaptive render profile ────────────────────────────────────────
// Read the cached GPU tier synchronously (null on first visit).
// First visit: HIGH defaults — basemap tiles only load after gpuSpecReady
// resolves, so the high-spec window is ~nil. Subsequent visits: the
// cached tier gives correct constructor values immediately.
const _cachedGpuTier = storageGet('gpuTier') as { tier: number; gpu?: string | null } | null;
const initialMapProfile = mapProfileForTier(_cachedGpuTier);
// maxParallelImageRequests is a MapLibre GLOBAL setter, not a Map option —
// passing it as an <MglMap> attribute only raised Vue's extraneous-attrs warning.
setMaxParallelImageRequests(initialMapProfile.maxParallelImageRequests);

// validateStyle: schema validation only in non-production envs
const validateStyle = getEnv('WODORE_ENV') !== 'production';

// Use a static ref for initial map style to prevent vue-maplibre-gl's reactive watcher
// from overriding our transformStyle callback when basemap changes
// After initial load, style switching is handled by basemapStore.setBasemap()
// IMPORTANT: pass an EMPTY style to MglMap — not the real style URL,
// and not undefined. undefined → "no style" errors from overlay stores
// that query the map before setBasemap() completes. The real style URL
// → loaded by the constructor WITHOUT our transformStyle (relative
// glyph/sprite URLs → 404s on F5 reload, see previous fix). An empty
// style object is valid, needs no URL pinning, and lets setBasemap()
// apply the real style through setStyle() with transformStyle.
const initialMapStyle = ref<import('maplibre-gl').StyleSpecification>({
  version: 8 as const,
  sources: {},
  layers: [],
});

// Get initial location from store (handles URL hash, storage, defaults)
const initialLocation = localPropertiesStore.getInitialLocation();

// Reactive map center and zoom (initialized from store)
const mapCenter = ref<LngLatLike>([initialLocation.lng, initialLocation.lat]);
const mapZoom = ref<number>(initialLocation.zoom);

// Page visibility - only track location when tab is active
const isPageVisible = computed(() => !document.hidden);

type layoutType = {
  header: { size: number; offset: number; space: boolean };
  right: { size: number; offset: number; space: boolean };
  footer: { size: number; offset: number; space: boolean };
  left: { size: number; offset: number; space: boolean };
};
const $layout = inject<layoutType>('_q_l_');

const top = ref('0');
const right = ref('0');
const bottom = ref('0');
const left = ref('0');

if ($layout === undefined) {
  console.error('[WdMapView] MapView needs to be child of QLayout');
} else {
  watchEffect(() => {
    top.value = `${$layout.header.offset}px`;
    right.value = `${$layout.right.offset}px`;
    if (import.meta.env.QUASAR_CLIENT && $layout.footer.offset < window.innerHeight - 250) {
      bottom.value = `${$layout.footer.offset}px`;
    }
    // Left inset: the Quasar left-drawer offset (0 today — the menu docks
    // right). The floating content card needs NO inset: its max height
    // stops above the bottom-left chrome (scale + attribution), so those
    // stay visible in place (owner 2026-10).
    left.value = `${$layout.left.offset}px`;

    console.debug(
      '[WdMapView:watch] Layout offsets changed: (top, right, bottom, left): ',
      top.value,
      right.value,
      bottom.value,
      left.value
    );
  });
}

const mapDiv = ref<HTMLElement | null>(null);

// ── Loader reveal (owner spec, 2026-10) ─────────────────────────────────
// The branded loader (WdMapLoader) covers the map until the base
// basemap AND the overlays have rendered; then the map fades in.
// Signal: the first map 'idle' AFTER the overlay compile finished
// (catalog 'ready'; 'error' reveals too — the catalog row shows the
// error itself) AND with a real style applied (the initial style is
// empty — its idle must not reveal an empty map; a background-only
// style (<2 layers) is treated as not-yet). A safety timer never lets
// a never-settling map (slow/erroring tiles) hold the loader hostage.
const emit = defineEmits<{ (e: 'rendered'): void; (e: 'mapready'): void }>();
const mapRendered = ref(false);
/** Reveal timers (settled-class + chrome release) — tracked so a scope
 * dispose can cancel them (review N1: the dispose contract must hold
 * for EVERY reveal side effect, not just the scheduler's). */
const revealTimers: number[] = [];

function revealMap(_map?: Map, reason = 'fallback'): void {
  if (mapRendered.value) return;
  mapRendered.value = true;
  bootRevealed(reason);
  emit('rendered');
  // Blur-reveal cleanup: once the 900ms unblur transition has run,
  // drop the filter entirely (a standing blur(0) keeps the canvas
  // composited — see the reveal-choreography comment in the styles).
  revealTimers.push(
    window.setTimeout(() => mapDiv.value?.classList.add('wd-map-fill--settled'), 1000)
  );
  // Chrome entrance (owner brief): the page boots in map-focus mode
  // (index.html body class) so the topbar/controls stay hidden behind
  // the splash — releasing it here makes the chrome fly IN (existing
  // focus-mode transitions) staggered with the splash fade-out.
  // `wd-booting` must come off WITH the focus release, not before: an
  // overlay strip left open across a refresh must never flash the
  // zoom handle in (boot hides it via opacity 0; removing booting
  // while focus is still on would fade it in for 120ms only to tuck
  // it out again — owner report).
  document.documentElement.classList.remove('wd-map-focus', 'wd-booting');
  if (document.body.classList.contains('wd-map-focus')) {
    // Delay the release ~120ms so the 300ms chrome transitions LAND as
    // the splash surface clears — chrome settles onto the open stage,
    // not over a half-green one (design verdict fix #2).
    revealTimers.push(
      window.setTimeout(() => {
        document.body.classList.remove('wd-map-focus', 'wd-booting');
        mapFocus.value = false;
      }, 120)
    );
  } else {
    document.body.classList.remove('wd-booting');
  }
}

/** Fallback map ready (Leaflet initialized): same reveal ladder as
 * the MapLibre path — release the splash/chrome and pre-signal the
 * loader (words fade out). */
function onFallbackReady(): void {
  revealMap();
  emit('mapready');
}

/** Fallback reveal safety ladder: the MapLibre path has one (8s/20s in
 *  scheduleReveal), the fallback path did NOT — a chunk-load failure or a
 *  component error (observed with stale vite optimized-deps in a long-
 *  lived tab) left the splash on the mono logo FOREVER. If `ready` has
 *  not arrived within 8s, reveal anyway — a blank-but-usable app beats
 *  an infinite splash — and say so in the console. */
function scheduleFallbackReveal(): void {
  revealTimers.push(
    window.setTimeout(() => {
      if (!mapRendered.value) {
        console.error(
          '[WdMapView] fallback map did not signal ready within 8s — revealing anyway ' +
            '(check the browser console for chunk-load or component errors; a hard ' +
            'reload clears stale dev-server chunks)'
        );
        revealMap();
      }
    }, 8000)
  );
}

// Reveal scheduling (progressive, owner 2026-10-31): arm as soon as the
// MAP INSTANCE exists — NOT on MapLibre's `load` event, which is
// idle-gated and idle waits for glyph PBFs (measured: `load` fired at
// ~2s on slow-font boots while the basemap had painted at ~0.5s — the
// splash scheduler was armed 1.5s late for no reason). The splash gate
// itself (style applied + tile content + a painted frame) makes arming
// early safe; the 8s safety ladder still bounds it.
watch(
  () => mapRef.map,
  map => {
    if (map) scheduleReveal(map);
  },
  { immediate: true }
);

function scheduleReveal(map: Map): void {
  if (mapRendered.value) return;
  // Reveal logic lives in reveal-scheduler.ts (unit-tested for both
  // catalog-vs-idle orderings + the safety ladder; the original
  // inline version had a TDZ crash on the synchronous path — see
  // tests/unit/reveal-scheduler.spec.ts). Safety: at 8 s the splash
  // drops only if the map has PAINTED (style + visible tiles) — the
  // catalog-stuck case reveals a basemap-only map, while a cold start
  // with slow tiles keeps the branded splash instead of flashing a
  // white canvas. Absolute hard cap 20 s: a partial/empty map still
  // beats an infinite splash; overlays attach whenever they arrive.
  //
  // CRITICAL-set gating (perf/map-boot, 2026-10-31 profiling): the old
  // `painted()` used the GLOBAL `areTilesLoaded()` — it waited for every
  // source on the map, including deliberately staged-out terrain/contour
  // sources (outdoor-staging.ts attaches them only after the first
  // render), deep-zoom pattern sprites, and erroring stragglers (a 404
  // sprite), delaying the reveal by seconds after the map the user
  // actually sees was done. "Painted" now means: every source referenced
  // by a VISIBLE layer has loaded — generic across basemaps/overlays, no
  // layer-name knowledge. Glyphs (font stacks) are deliberately NOT
  // required (owner 2026-10: labels may stream in after the reveal —
  // MapLibre's `idle` waits for symbol glyph dependencies, so the
  // trigger below fires on a rendered frame instead of on idle).
  const glyphGraceFirstFalse = new globalThis.Map<string, number>();
  const SOURCE_LOAD_GRACE_MS = 1200;
  const invalidateVisibleSources = () => {
    visibleSetsCache = null;
    // Reset the grace clock too (review finding: a basemap switch that
    // reuses a source ID would see the stale first-false timestamp as
    // already past the grace — bypassing it for a source that may
    // still be loading, and releasing the topbar bar too early).
    glyphGraceFirstFalse.clear();
  };
  map.on('styledata', invalidateVisibleSources);
  /** Sources of every visible layer (visibility !== 'none'), split into
   *  the BASEMAP set and the overlay-owned set: the progressive reveal
   *  (owner 2026-10-31) drops the splash on the basemap set alone, while
   *  the full-ready milestone (topbar bar) waits for both. Memoized per
   *  styledata event; overlay ownership comes from the overlay store —
   *  no layer names hardcoded. */
  const overlayOwnedLayerIds = (): Set<string> => {
    const ids = new Set<string>();
    for (const o of overlayStore.overlays as unknown as Array<{
      active?: boolean;
      style?: { layers?: Array<{ id: string }> };
    }>) {
      for (const l of o.style?.layers ?? []) ids.add(l.id);
    }
    return ids;
  };
  /** Visible-layer source sets + the count of visible NON-overlay
   *  layers — baseLayerCount > 0 is the "a real basemap style is
   *  applied" signal (slow-4G investigation 2026-10-31: overlay layers
   * on the empty boot style satisfied the old `layers >= 2` check while
   * the basemap style was still fetching, an EMPTY base set made the
   * every-source-loaded check vacuously true, and the splash released
   * onto a map with no basemap at all — white). */
  interface VisibleSets {
    all: Set<string>;
    base: Set<string>;
    baseLayerCount: number;
  }
  let visibleSetsCache: VisibleSets | null = null;
  const visibleSourceSets = (): VisibleSets => {
    if (!visibleSetsCache) {
      const overlayIds = overlayOwnedLayerIds();
      const all = new Set<string>();
      const base = new Set<string>();
      let baseLayerCount = 0;
      for (const layer of map.getStyle()?.layers ?? []) {
        const layout = layer.layout as Record<string, unknown> | undefined;
        if (layout?.visibility === 'none') continue;
        const isOverlayLayer = overlayIds.has(layer.id);
        if (!isOverlayLayer) baseLayerCount++;
        if (!('source' in layer) || typeof layer.source !== 'string') continue;
        all.add(layer.source);
        if (!isOverlayLayer) base.add(layer.source);
      }
      visibleSetsCache = { all, base, baseLayerCount };
    }
    return visibleSetsCache;
  };
  const criticalLoaded = (
    sources: Set<string>,
    graceMs: number = SOURCE_LOAD_GRACE_MS
  ): boolean => {
    const now = Date.now();
    let allLoaded = true;
    for (const id of sources) {
      if (map.isSourceLoaded(id)) {
        glyphGraceFirstFalse.delete(id);
        continue;
      }
      // Not loaded: symbol-tile sources stay "loading" while their GLYPH
      // PBFs pend (fonts are explicitly NOT reveal-blocking — owner
      // 2026-10). Give every source a short grace from its first
      // not-loaded observation; past it, a glyph-pending (or genuinely
      // stuck) source stops holding the splash — the map renders, labels
      // stream in when the fonts land. Real tile slowness on the FIRST
      // observation still waits the full grace.
      const first = glyphGraceFirstFalse.get(id);
      if (first === undefined) {
        glyphGraceFirstFalse.set(id, now);
        allLoaded = false;
        continue;
      }
      if (now - first < graceMs) allLoaded = false;
    }
    return allLoaded;
  };
  /** One-shot "settled" arm: fires on the EARLIER of (a) a rendered
   *  frame after the given source set loaded — reveal without waiting
   *  for glyph-dependent `idle` — or (b) plain map `idle` (backstop;
   *  covers a map that already settled before arming). Both are guarded
   *  by one `fired` flag; the sourcedata listener unbinds itself. */
  const armSettledOnce = (cb: () => void, sources: () => Set<string>): void => {
    let fired = false;
    let graceTimer: number | undefined;
    const fire = () => {
      if (fired) return;
      fired = true;
      if (graceTimer !== undefined) window.clearTimeout(graceTimer);
      map.off('sourcedata', onSourceData);
      cb();
    };
    const evaluate = () => {
      if (fired) return;
      if (criticalLoaded(sources())) {
        map.once('render', fire);
        return;
      }
      // Not critical yet — re-check at the grace horizon: glyph-pending
      // sources go quiet (no sourcedata events once tiles are in), so
      // without a timer the grace would only be noticed by the idle
      // backstop seconds later.
      if (graceTimer === undefined) {
        graceTimer = window.setTimeout(evaluate, SOURCE_LOAD_GRACE_MS);
      }
    };
    const onSourceData = () => evaluate();
    map.once('idle', fire);
    map.on('sourcedata', onSourceData);
    evaluate();
  };
  /** The ACTIVE overlays' compiled layers must be MOUNTED before the
   *  style counts as reveal-ready (perf/map-boot, 2026-10-31): the
   *  render-based trigger below can fire while a catalog swap is still
   *  parked behind a busy style — revealing then would drop the splash
   *  onto a map whose overlay layers are not on it yet (the user must
   *  see the overlay, not a basemap-only view). No layer names are
   *  hardcoded: the required set is read from the overlay store's
   *  ACTIVE items (placeholders contribute no layers; dropped rows are
   *  already out of the list — neither can block).
   */
  const activeOverlayLayersMounted = (): boolean => {
    const overlays = overlayStore.overlays as unknown as Array<{
      active?: boolean;
      style?: { layers?: Array<{ id: string }> };
    }>;
    const required: string[] = [];
    for (const o of overlays) {
      if (!o.active) continue;
      for (const l of o.style?.layers ?? []) required.push(l.id);
    }
    if (required.length === 0) return true;
    const present = map.getStyle()?.layers;
    if (!present) return false;
    const ids = new Set(present.map(l => l.id));
    for (const id of required) {
      if (!ids.has(id)) return false;
    }
    return true;
  };
  /** PROGRESSIVE REVEAL (owner 2026-10-31): the splash drops on the
   *  FIRST PAINTED FRAME — style applied (≥2 layers), catalog settled
   *  (notifyOverlaysDone), at least one tile-content event seen, and a
   *  rendered frame after that. No per-source loading checks on this
   *  path at all: label fonts and straggler tiles no longer hold the
   *  splash (they held it through isSourceLoaded's glyph dependency —
   *  measured 1.1-2s). The old, stricter milestone (active overlays
   *  mounted + ALL visible sources loaded + a frame) stays as the
   *  FULL-ready signal: it no longer holds the splash, it releases the
   *  topbar loading bar instead (setMapBootPending — the bar rides the
   *  topbar pill, debounced in useRequestProgress, so an overlay wave
   *  that lands within 150 ms of the reveal never flashes it). */
  let layersFullyReady = false;
  const markLayersFullyReady = () => {
    layersFullyReady = true;
    setMapBootPending(false);
  };
  /** Splash gate as a POLL (perf/map-boot, 2026-10-31): the boot's event
   *  choreography defeated every once-listener formulation — the EMPTY
   * boot style fires `idle` unconditionally (~0.9s), style swaps orphan
   * armed listeners, and the busy catalog apply suppresses render
   * events for seconds. A 50 ms poll over two trivial checks (style
   * applied + tile content seen) is immune to all of it; the 8 s/20 s
   * ladder is just elapsed time in the same poll. */
  /** Sources that ERRORED (tile fetch failures do not retry — such a
   *  source will never load, and holding the splash for it forever is
   *  the infinite-splash hostage the original hard cap existed for).
   *  Loaded-or-errored is the gate: an errored source releases it. */
  const erroredSources = new globalThis.Set<string>();
  const onMapError = (e: unknown) => {
    // MapErrorEvent carries sourceId for tile/source failures (not in
    // the DOM ErrorEvent typings — narrow locally).
    const sid = (e as { sourceId?: unknown }).sourceId;
    if (typeof sid === 'string') erroredSources.add(sid);
  };
  map.on('error', onMapError);
  /** Basemap APPLIED + its sources settled. The baseLayerCount > 0
   *  guard is load-bearing (see VisibleSets): without it, overlay
   *  layers alone on the empty boot style made this vacuously true and
   *  released a basemap-less (white) map. */
  /** Per-tile state latch (boot-reveal-rule): a source is settled once
   *  its tiles delivered content and none is in its initial fetch —
   *  MapLibre's `isSourceLoaded` additionally waits for every glyph/icon
   *  dependency re-parse ('reloading'), which put the reveal behind the
   *  1.6 MB of label fonts on the desktop baseline (tiles parsed at
   *  5.4 s, splash gone at 11.8 s). `isSourceLoaded` stays in the OR for
   *  sources with nothing to load (unused, out of coverage). */
  const tileContent = createTileContentTracker();
  map.on('sourcedata', tileContent.observe);
  map.on('sourcedataloading', tileContent.observe);
  const sourceSettled = (id: string): boolean =>
    map.isSourceLoaded(id) ||
    erroredSources.has(id) ||
    (tileContent.hasContent(id) && !tileContent.anyLoading(id));
  const basemapSourcesLoaded = (): boolean => {
    const sets = visibleSourceSets();
    if (sets.baseLayerCount < 1) return false;
    for (const id of sets.base) {
      if (!sourceSettled(id)) return false;
    }
    return true;
  };
  /** The IMPORTANT overlays' sources: every ACTIVE overlay item's
   *  sources (post-compile — placeholders contribute nothing, dropped
   *  rows are out of the list). Read fresh per poll: the catalog swap
   *  replaces the items under us. */
  const activeOverlaySourceIds = (): string[] => {
    const ids: string[] = [];
    for (const o of overlayStore.overlays as unknown as Array<{
      active?: boolean;
      style?: { sources?: Record<string, unknown> };
    }>) {
      if (!o.active) continue;
      ids.push(...Object.keys(o.style?.sources ?? {}));
    }
    return ids;
  };
  let lastRenderAt = 0;
  const onSplashRender = () => {
    lastRenderAt = window.performance.now();
  };
  map.on('render', onSplashRender);
  const splashStartedAt = Date.now();
  let readySinceAt: number | undefined;
  const splashPoll = window.setInterval(() => {
    if (mapRendered.value) {
      window.clearInterval(splashPoll);
      return;
    }
    const layers = map.getStyle()?.layers?.length ?? 0;
    const elapsed = Date.now() - splashStartedAt;
    // NO-WHITE rule (owner 2026-10-31, Fast/Slow 4G + cold cache): no
    // release path below the cap may show an unloaded basemap — a
    // slow-but-working network keeps the animated splash for as long as
    // its tiles need; a base source that ERRORED counts as settled.
    // The 20s cap stays UNCONDITIONAL (review finding: gating it on
    // baseSettled meant a silently-empty basemap style → both ladder AND
    // cap permanently false → infinite splash).
    const baseSettled = basemapSourcesLoaded();
    const overlaysSettled = importantOverlaysSettled({
      catalogSettled: mapCatalogStore.mapStylesReady || mapCatalogStore.status === 'error',
      activeSourceIds: activeOverlaySourceIds(),
      mounted: id => map.getSource(id) !== undefined,
      settled: sourceSettled,
    });
    if (baseSettled) bootMark('base-settled');
    if (overlaysSettled) bootMark('overlays-settled');
    const ready = {
      styleApplied: layers >= 2,
      baseSettled,
      importantOverlaysSettled: overlaysSettled,
    };
    const allReady = ready.styleApplied && ready.baseSettled && ready.importantOverlaysSettled;
    if (allReady && readySinceAt === undefined) {
      readySinceAt = window.performance.now();
      // Ask for the frame the pixel-truth check waits for: a map whose last
      // frame predates this moment and then goes idle would render nothing
      // until something changes (staged attach, a late glyph) — the splash
      // then hung on `paintedAfterSettle` until the ladder.
      map.triggerRepaint();
    }
    if (!allReady) readySinceAt = undefined;
    const release = splashRelease(ready, {
      elapsedMs: elapsed,
      settledForMs:
        readySinceAt !== undefined ? window.performance.now() - readySinceAt : undefined,
      paintedAfterSettle: readySinceAt !== undefined && lastRenderAt > readySinceAt,
    });
    if (release !== 'none') {
      window.clearInterval(splashPoll);
      map.off('render', onSplashRender);
      bootDebug(`splash release: ${release}`);
      revealMap(map, release);
      // Bridge the bar from HERE (map visible, layers maybe not) to the
      // full-ready milestone. If full-ready already landed (fast boot)
      // the debounce swallows the flash and no bar shows at all.
      setMapBootPending(!layersFullyReady);
    }
  }, 50);
  const stopSplashPoll = () => window.clearInterval(splashPoll);
  const fullReadyScheduler = startRevealLoop(
    {
      styleReady: () => (map.getStyle()?.layers?.length ?? 0) >= 2 && activeOverlayLayersMounted(),
      painted: () =>
        (map.getStyle()?.layers?.length ?? 0) >= 2 && criticalLoaded(visibleSourceSets().all),
      onIdleOnce: cb => armSettledOnce(cb, () => visibleSourceSets().all),
    },
    markLayersFullyReady
  );
  revealDisposers.push(() => {
    map.off('styledata', invalidateVisibleSources);
    map.off('sourcedata', tileContent.observe);
    map.off('sourcedataloading', tileContent.observe);
    map.off('error', onMapError);
    map.off('render', onSplashRender);
    stopSplashPoll();
    fullReadyScheduler.dispose();
    setMapBootPending(false);
    for (const t of revealTimers) clearTimeout(t);
    revealTimers.length = 0;
  });
  // notifyOverlaysDone is idempotent — no need to stop this watcher
  // from inside its own callback (that exact pattern was the TDZ
  // regression); the scope dispose cleans it up.
  //
  // Reveal gate (perf/map-boot): `mapStylesReady` flips once every ACTIVE
  // overlay's boot bundle settled (resolved or skipped) — INACTIVE
  // overlays' styles are menu data fetched in the background and must
  // never hold the splash (owner decision 2026-10). A whole-catalog
  // failure still releases via `status === 'error'`.
  // The SPLASH gate is fully decoupled from the catalog: its poll
  // reveals the painted basemap immediately (owner 2026-10-31
  // progressive decision). The catalog-settled watcher below only feeds
  // the FULL-ready scheduler (the one that releases the topbar bar).
  let stopStatusWatch: (() => void) | undefined;
  stopStatusWatch = watch(
    () => mapCatalogStore.mapStylesReady || mapCatalogStore.status === 'error',
    overlaysDone => {
      if (!overlaysDone) return;
      fullReadyScheduler.notifyOverlaysDone();
      // One-shot: stop the watcher once it fired (idempotent anyway, but
      // no reason to keep tracking catalog changes — review N4).
      stopStatusWatch?.();
      stopStatusWatch = undefined;
    },
    { immediate: true }
  );
  revealDisposers.push(() => stopStatusWatch?.());
  revealDisposers.push(() => {
    unregisterMapProjector?.();
    applyFeatureHighlights([]); // engine teardown clears all highlights
    poiPlate.reset(); // … and the plate's map is gone with it
    featureHover.reset(); // … and nobody is hovered on a fresh engine
    selectionTiles.disarm(); // … and no tile listener outlives the engine
  });
}

const mapResize = useDebounceFn(() => {
  mapRef.map?.resize();
}, 50);

useResizeObserver(mapDiv, () => {
  mapResize();
});
//const hutjson = ref(
//  `${getEnv('WODORE_API_HOST')}/${getEnv('WODORE_API_VERSION')}/huts/huts.geojson?lang=de&limit=5000&embed_all=false&embed_type=true&embed_owner=false&embed_capacity=false&embed_sources=false&include_elevation=false&include_name=true&flat=true`,
//);

let unregisterMapProjector: (() => void) | null = null;

// scheduleReveal runs from a watch callback (async scheduler job,
// activeEffectScope === null) — its onScopeDispose calls would be
// DROPPED by Vue. Collect them here; the setup-level drain below runs
// reliably (GLM review F3 — this also restores the projector-unregister
// teardown contract and removes 3 boot console warnings).
const revealDisposers: Array<() => void> = [];
onScopeDispose(() => {
  for (const dispose of revealDisposers) dispose();
  revealDisposers.length = 0;
});

function onMapLoad(e: MglEvent<'load'>) {
  collapseAutoExpandedAttribution();
  console.debug(`[onMapLoad] Maplibre version ${e.map.version} loaded`);
  // MapLibre READY (style + first render done — the "painting" stage
  // begins): the splash ends its words immediately and blocks new
  // hills (owner stage spec).
  emit('mapready');

  // ── Projector registration (place-popup): the MapLibre adapter
  // returns VIEWPORT px (canvas rect folded in — the popup teleports to
  // body) and forwards CONTINUOUS move events (flyTo glue). The
  // unregister path clears this adapter's highlight (engine teardown).
  unregisterMapProjector?.();
  // GLM review F8: the canvas rect is pan-invariant — cache it at
  // registration and refresh on resize (per-frame getBoundingClientRect
  // forces a synchronous layout every anchored rAF frame).
  let canvasRect = e.map.getCanvas().getBoundingClientRect();
  const onResize = () => {
    canvasRect = e.map.getCanvas().getBoundingClientRect();
  };
  e.map.on('resize', onResize);
  unregisterMapProjector = registerProjector({
    engine: 'maplibre',
    project(lngLat) {
      const p = e.map.project([lngLat.lon, lngLat.lat]);
      return { x: canvasRect.left + p.x, y: canvasRect.top + p.y };
    },
    onMove(cb) {
      e.map.on('move', cb);
      return () => e.map.off('move', cb);
    },
  });
  revealDisposers.push(() => e.map.off('resize', onResize));

  // Country basemap restored from a previous session: the raw initial
  // style carries no world fallback (composing it needs an async style
  // fetch) — re-apply the active basemap once, which merges the default
  // beneath the country layers (see setBasemap / country-fallback.ts)
  const activeBasemap = basemapStore.getBasemap();
  if (activeBasemap?.countryOnly) {
    void basemapStore.setBasemap(activeBasemap, true);
  }

  // Dev-only handle for debugging and e2e tests (map.project for exact
  // marker tap positions). Stripped from production behavior by the guard.
  if (import.meta.env.QUASAR_DEV) {
    (window as unknown as Record<string, unknown>).__wodoreMap = e.map;
  }

  e.map.scrollZoom.setWheelZoomRate(0.003);
  onMapStyledata(e as unknown as MglEvent<'styledata'>);
  // Interactive layers: DERIVED from the presentation registry's layer
  // claims (see interactive-layers.ts). ONE global click handler queries
  // at click time — safe across catalog epoch bumps (per-layer bindings
  // would go stale when applyCatalogOverlays re-adds layers). The focus
  // tap guard consults the same derived list.
  e.map.on('click', onMapClick);
  // A new style (basemap switch) drops every feature-state: re-plate
  // the still-open selection onto it.
  e.map.on('style.load', onMapStyleLoad);
  // Hover likewise: ONE mousemove/mouseout pair (feature-hover.ts) over
  // the same derived list — per-layer mouseenter delegates used to race
  // each other on stacked spots and answered for hidden layers.
  e.map.on('mousemove', onMapHoverMove);
  e.map.on('mouseout', onMapHoverOut);
  // A camera move re-places the symbols: the hover is released when the
  // map starts moving and re-evaluated at the pointer's position once it
  // is idle — a plate never outlives the icon it belongs to.
  e.map.on('movestart', onMapMoveStart);
  e.map.on('idle', onMapIdle);
  // A picked member's beacon re-reads its placement when the camera
  // settles, when a source finishes loading and when the map is idle
  // (selection-beacon.ts): symbol placement follows tile parsing by a
  // frame, so the sourcedata check waits one.
  e.map.on('moveend', () => beacon.check());
  e.map.on('sourcedata', onMapSourceData);
  // WHAT'S HERE is a deliberate gesture (owner 2026-11): MapLibre fires
  // ONE `contextmenu` map event for mouse right-click AND touch
  // long-press — the only paths that probe for places the active layers
  // do not render. A plain click never probes.
  e.map.on('contextmenu', onMapContextMenu);

  // Track location changes with throttling (updates every 1s max)
  // Only when tab is active
  const updateLocation = useThrottleFn(() => {
    // Only update location if this tab/page is visible
    if (!isPageVisible.value) {
      return;
    }

    const center = e.map.getCenter();
    const zoom = e.map.getZoom();

    localPropertiesStore.updateLocation({
      lat: center.lat,
      lng: center.lng,
      zoom: zoom,
      bearing: e.map.getBearing(),
      pitch: e.map.getPitch(),
    });
  }, 1000); // Throttle to 1 second

  // Update location on map movements (only 'end' events to reduce redundant calls)
  e.map.on('moveend', updateLocation);
  e.map.on('zoomend', updateLocation);
  e.map.on('rotateend', updateLocation);
  e.map.on('pitchend', updateLocation);

  // Immediate update function (for visibility changes)
  const immediateUpdate = () => {
    if (!isPageVisible.value) return;

    const center = e.map.getCenter();
    const zoom = e.map.getZoom();

    localPropertiesStore.updateLocation({
      lat: center.lat,
      lng: center.lng,
      zoom: zoom,
      bearing: e.map.getBearing(),
      pitch: e.map.getPitch(),
    });
  };

  // Listen for visibility changes
  useEventListener(document, 'visibilitychange', () => {
    if (!document.hidden) {
      // Update location immediately when tab becomes visible
      immediateUpdate();
    } else {
      // Force save when tab becomes hidden
      localPropertiesStore.forceSave();
    }
  });

  console.debug('Map controls added.', route.query.draw);
  if ('draw' in route.query) {
    e.map.addControl(mapDraw);
    // TODO: Add button for routing mode
    if (route.query.draw == 'route') {
      // @ts-expect-error missing custom mode TODO
      mapDraw.changeMode('custom_route');
    }
    // TODO: improve styling of routing, points, drag, delete, etc.
  }

  // Apply tier-dependent setters once GPU detection has settled.
  // gpuSpecReady resolves after detect-gpu (fast from localStorage cache on
  // revisits); real basemap tiles only start loading after it, so the
  // first-visit window with HIGH defaults is effectively zero.
  void basemapStore.gpuSpecReady.then(() => {
    const detectedTier = storageGet('gpuTier') as { tier: number; gpu?: string | null } | null;
    const profile = mapProfileForTier(detectedTier);
    e.map.setPixelRatio(profile.pixelRatio);
    setMaxParallelImageRequests(profile.maxParallelImageRequests);
  });
}

function onMapError(e: unknown) {
  console.error('[onMapError] Map error occurred:', e);

  // vue-maplibre-gl wraps the native event: the MapLibre error lives at
  // e.event.error (bare e.error is undefined)
  const raw = e as { error?: unknown; event?: { error?: unknown } };
  const errorObj = (raw.error ?? raw.event?.error) as Record<string, unknown> | undefined;

  // Check if it's a WebGL error
  if (errorObj && typeof errorObj === 'object') {
    if (
      errorObj.type === 'webglcontextcreationerror' ||
      errorObj.message?.toString().includes('WebGL')
    ) {
      console.error('[onMapError] WebGL context creation failed:', errorObj);
      showErrorDialogPersistent(ErrorCode.WEBGL_NOT_SUPPORTED);
      return;
    }
  }

  // Basemap style 404/410: the ACTIVE basemap's own style document was
  // rejected definitively (e.g. the backend deactivated the layer while
  // the persisted layers snapshot still carried it — staging 2026-10:
  // "No active map layer with slug 'wd-outdoor-base-mtk'"). No style
  // means no tiles are ever requested, so the tile fallbacks below
  // cannot fire and the map would stay blank until a reload. Switch
  // once down the fallback chain: the active basemap's catalog
  // `fallback` field, then the legacy chain, ending at the catalog
  // default. The name guard keeps a dead-end chain (target === the
  // failing basemap itself) from looping.
  const styleFailureSource = basemapStore.getBasemap();
  if (
    styleFailureSource &&
    typeof styleFailureSource.style === 'string' &&
    isBasemapStyleGone(errorObj, styleFailureSource.style)
  ) {
    const fallback = basemapStore.resolveFallbackBasemap(styleFailureSource.name);
    if (fallback && fallback.name !== styleFailureSource.name) {
      console.warn(
        `[onMapError] Basemap style unavailable (HTTP ${String(errorObj?.status)}) - switching from '${styleFailureSource.name}' to '${fallback.name}'`
      );
      // Session-only (not persisted): the next session retries the
      // user's selection — the background catalog refresh rewrites the
      // persisted layers snapshot, so a removed layer resolves to the
      // default at boot anyway.
      void basemapStore.setBasemap(fallback, true, false);
    }
    return;
  }

  // Basemap fallback: an auth failure from the tile/style host (e.g. a
  // suspended or exhausted MapTiler key) would otherwise leave a blank,
  // broken map. Silently switch once to the keyless OpenFreeMap Liberty
  // vector style (labels included — OpenFreeMap also serves the glyphs).
  // No user notification — the map simply keeps working. Weak-GPU devices
  // never get here: their raster variant is the keyless OSM raster.
  // `activeBasemapUsesMapTiler()` is the re-trigger guard: after a switch
  // the active basemap is the keyless Liberty (or OSM raster) style, so its
  // errors cannot re-arm the fallback. A previously used one-shot flag made
  // every LATER selection of a MapTiler basemap fail silently into "no
  // change" — the user must always be able to re-select and get the
  // graceful keyless fallback again.
  if (isTileAuthFailure(errorObj) && activeBasemapUsesMapTiler()) {
    // Target: the active basemap's catalog `fallback` field first, legacy
    // default (keyless Liberty) when absent.
    const active = basemapStore.getBasemap();
    const fallback = active ? basemapStore.resolveFallbackBasemap(active.name) : undefined;
    if (fallback && fallback.name !== active?.name) {
      console.warn(
        '[onMapError] Tile host rejected requests - falling back to the keyless fallback basemap'
      );
      // Not persisted: the next session retries the user's chosen basemap
      void basemapStore.setBasemap(fallback, true, false);
    }
    return;
  }

  // Maptoolkit fallback: the default outdoor basemap rides on the
  // Community-License tile service (best effort, fair-use limits). If
  // its tiles are rejected or throttled, silently switch to our own
  // keyless OpenFreeMap outdoor style — visually as close as possible.
  // Same re-trigger guard idea as above: once on the ofm fallback, its
  // own errors cannot re-arm this path.
  if (isMtkTileFailure(errorObj) && activeBasemapIsMtkOutdoor()) {
    // Target: the active basemap's catalog `fallback` field (the seeded
    // mtk entries name their ofm twins), legacy chain otherwise.
    const active = basemapStore.getBasemap();
    const fallback = active ? basemapStore.resolveFallbackBasemap(active.name) : undefined;
    if (fallback && fallback.name !== active?.name) {
      console.warn(
        '[onMapError] Maptoolkit tiles unavailable - falling back to the keyless outdoor basemap'
      );
      void basemapStore.setBasemap(fallback, true, false);
    }
    return;
  }

  // For other errors, show generic map error
  //console.error('[onMapError] Generic map error:', event.error);
  //showErrorDialog({ errorCode: ErrorCode.MAP_ERROR });
}

function isTileAuthFailure(errorObj: Record<string, unknown> | undefined): boolean {
  const status = errorObj?.status as number | undefined;
  const message = (errorObj?.message?.toString() ?? '').toLowerCase();
  // Only match TILE source auth failures — glyph 403s are non-critical
  // (MapLibre falls back to local font rendering). Checking for
  // "tile" in the error message distinguishes the two.
  const isTileError = message.includes('tile') || !message;
  return (
    isTileError &&
    (status === 403 ||
      status === 401 ||
      message.includes('403') ||
      message.includes('forbidden') ||
      message.includes('unauthorized'))
  );
}

function activeBasemapUsesMapTiler(): boolean {
  const active = basemapStore.getBasemap();
  if (!active) return false;
  const style = active.style as string | { sources?: Record<string, { tiles?: string[] }> };
  if (typeof style === 'string') {
    return style.includes('api.maptiler.com');
  }
  return Object.values(style.sources ?? {}).some(source =>
    (source.tiles ?? []).some(url => url.includes('api.maptiler.com'))
  );
}

/** Maptoolkit Community-License failures: rejected (401/403) or throttled (429). */
function isMtkTileFailure(errorObj: Record<string, unknown> | undefined): boolean {
  const status = errorObj?.status as number | undefined;
  const message = (errorObj?.message?.toString() ?? '').toLowerCase();
  const isTileError = message.includes('tile') || !message;
  return (
    isTileError &&
    (status === 401 ||
      status === 403 ||
      status === 429 ||
      message.includes('too many requests') ||
      message.includes('rate limit'))
  );
}

function activeBasemapIsMtkOutdoor(): boolean {
  // Both Maptoolkit-based outdoor variants — the plain entry and the
  // client-relief hill twin (the default since backend PR #292).
  const name = basemapStore.getBasemap()?.name;
  return name === 'wd-outdoor-base-mtk' || name === 'wd-outdoor-base-mtk-hill';
}

/**
 * WebGL support pre-check. When WebGL is unavailable the map fails with a
 * GPUInitializationError that is only console-logged, and every subsequent
 * map interaction throws generic TypeErrors — which the error-based
 * detection above cannot recognize (the map just stays white). Detecting it
 * up front lets us skip mounting MglMap — the Leaflet fallback mounts
 * instead.
 *
 * `?gpuTier=-1` (services/gpu-override.ts) forces the same path on
 * capable machines — the test/QA knob for the fallback map.
 */
const webglSupported = rendererProfile() !== 'subset';

if (!webglSupported) {
  if (forcedGpuTier() === GPU_TIER_FALLBACK) {
    console.info('[WdMapView] ?gpuTier=-1 override — Leaflet fallback forced');
  } else {
    console.error('[WdMapView] WebGL is not supported by this browser/device');
  }
  // Reveal safety ladder — a failed fallback chunk/error must never hold
  // the splash hostage (see scheduleFallbackReveal).
  scheduleFallbackReveal();
  // POC fallback: no dead-end dialog — the Leaflet fallback map mounts
  // (v-else below) and reveals through the same choreography. The
  // persistent dialog stays wired for RUNTIME GL loss (onMapError /
  // onErrorCaptured), which only fires once MapLibre exists.
}

// Capture errors from child components (like MglMap)
onErrorCaptured((err, instance, info) => {
  console.error('[onErrorCaptured] Error caught from child component:', err, info);

  // Check if it's a WebGL error
  const errorMessage = err instanceof Error ? err.message : String(err);

  if (
    errorMessage.includes('WebGL') ||
    errorMessage.includes('disabled by enterprise policy') ||
    errorMessage.includes('webglcontextcreationerror')
  ) {
    console.error('[onErrorCaptured] WebGL error detected, showing error dialog');
    showErrorDialogPersistent(ErrorCode.WEBGL_NOT_SUPPORTED);
    return false; // Prevent error from propagating further
  }

  // For other map errors, show general map error
  //console.error('[onErrorCaptured] Non-WebGL map error detected, showing error dialog');
  //showErrorDialog({ errorCode: ErrorCode.MAP_ERROR });
  return false; // Prevent error from propagating
});

const selectedHutFeature = ref<undefined | MapGeoJSONFeature>(undefined);

// ── Generic click pipeline (OpenSpec place-interactions, PR2) ────────
// Claim-based resolution: features of claimed layers → deduplicated
// {target, entry} items → the selection store (surfaces, D12 toggle,
// candidates). Highlight is controller-owned: the store's highlightRef
// drives this adapter's feature-state via ONE writer.
const selectionStore = useSelectionStore();

/** What's-here gesture state: which clicks are the release tail of a
 *  touch long-press whose contextmenu already ran the probe (those get
 *  swallowed — see onMapContextMenu / whats-here-gesture.ts). */
const whatsHereGesture = createWhatsHereGesture();

/** The `hovered` feature-state writer (feature-hover.ts): mouse-only,
 *  one hover per pointer position, never on a selected feature. */
const featureHover = createFeatureHover();
// The pointer KIND is observed at window level, capture phase: a touch
// that starts on a panel or the sheet counts too — a "ghost tap" (its
// compatibility mouse events land on the canvas when that element
// vanishes under the finger) must find the hover gate already shut.
// Window-level listeners outlive the map div, hence VueUse's
// scope-disposed useEventListener (SSR-safe through defaultWindow).
useEventListener<PointerEvent>(
  defaultWindow,
  ['pointerdown', 'pointermove'],
  ev => featureHover.observePointer(ev.pointerType, mapRef.map),
  { capture: true, passive: true }
);

/** Single feature-state writer — also clears the legacy deep-link
 *  selection (selectHutBySlug) so the two paths never double-highlight. */
type FeatureHandle = { source?: string; sourceLayer?: string; id?: unknown };

let appliedHandles: FeatureHandle[] = [];

function applyFeatureHighlights(handles: FeatureHandle[]): void {
  const map = mapRef.map;
  if (!map) return;
  // Clear handles that are no longer active
  for (const prev of appliedHandles) {
    if (!prev.source) continue; // no source — nothing to clear
    if (!handles.some(h => h.id === prev.id && h.source === prev.source)) {
      try {
        map.setFeatureState(
          {
            source: prev.source,
            sourceLayer: prev.sourceLayer,
            id: prev.id as string | number, // SAFETY: numeric feature id
          },
          { selected: false, active: false }
        );
      } catch {
        // feature gone (tile unloaded)
      }
    }
  }
  // Clear the legacy deep-link selection
  if (selectedHutFeature.value !== undefined) {
    map.setFeatureState(
      { source: HUT_SOURCE_ID, sourceLayer: HUT_SOURCE_LAYER, id: selectedHutFeature.value.id },
      { selected: false }
    );
    selectedHutFeature.value = undefined;
  }
  // Apply new handles
  for (const handle of handles) {
    if (
      handle?.source &&
      handle.id !== undefined &&
      handle.id !== null &&
      // Empty-string ids are PLACEHOLDERS, not identities: cluster
      // features carry slug='' (promoteId), so ''-id state writes hit
      // EVERY cluster in the source at once (mass selection halos).
      handle.id !== ''
    ) {
      try {
        map.setFeatureState(
          {
            source: handle.source,
            sourceLayer: handle.sourceLayer,
            id: handle.id as string | number, // SAFETY: numeric feature id
          },
          { selected: true, active: true }
        );
      } catch {
        // source not ready
      }
    }
  }
  appliedHandles = handles;
  // Rule 2 of feature-hover.ts: a highlighted feature is never hovered.
  featureHover.reconcile(map, handles);
}

// The POI selection plate (poi-selection-plate.ts): its ring is
// feature-state, its icon twin a layer filter naming the selected slug.
// Declared BEFORE the watcher below that reconciles it — a watcher
// callback must never touch a `let` declared further down (TDZ the day
// it becomes `immediate`).
const poiPlate = createPoiPlate();
/** Re-applies the selection when the tiles of a highlighted source arrive
 *  late (selection-tile-watch.ts) — declared with the plate, before the
 *  watcher below that arms it. */
const selectionTiles = createSelectionTileWatch();
/** Bumped on every style load: feature-state lives in the style's sources,
 *  so a basemap switch (or any `setStyle`) drops the ring while the
 *  popup stays open — the highlights are re-applied onto the new style. */
const styleEpoch = shallowRef(0);

// Controller-owned highlights: the store exposes an ARRAY (detail +
// popup — the hut stays highlighted while its detail route is open,
// even when a popup opens on top). Apply/clear all handles, then align
// the plate with the SAME truth: it lives exactly as long as a
// highlight names the plated feature. This is the ONE clear path — a
// popup toggled closed by a re-tap on the icon, a detail sheet closed
// (✕ / back), a route left all change the highlights; the adapter never
// clears the plate on its own (the empty-map tap used to be the only
// path that reset the twin's filter, so the twin outlived the ring on
// every other deselect — owner report 2026-12-17: "after deselection I
// still see the larger and the smaller icon").
watch(
  // `highlightRef` identity changes with the highlights; `styleEpoch`
  // re-runs the same highlights onto a freshly loaded style
  () => [selectionStore.highlightRef, styleEpoch.value] as const,
  ([refs]) => {
    const handles = (refs as Array<{ engine?: string; handle?: FeatureHandle }>)
      .map(r => r?.handle ?? null)
      .filter(Boolean) as FeatureHandle[];
    applyFeatureHighlights(handles);
    const map = mapRef.map;
    if (map) {
      plateHighlights(map);
      replateWhenTilesArrive(map, handles);
    }
  }
);

/** The ring outlives tile loads (owner 2026-12-24: a picked cluster
 *  member showed none after its fly): a feature-state write that landed
 *  while its source was still loading tiles — or before the source was
 *  on the style — is only REPORTED by MapLibre, so the plate stays empty.
 *  Every highlight names its not-yet-loaded sources here; the selection
 *  is re-applied once when their tiles arrive (and the icon twins raised
 *  after that), and the watch is dropped on the next highlight change. */
function replateWhenTilesArrive(map: Map, handles: FeatureHandle[]): void {
  const sources = [...new Set(handles.map(h => h.source).filter((s): s is string => !!s))];
  selectionTiles.arm(
    map,
    sources.filter(source => !map.isSourceLoaded(source)),
    () => {
      const live = mapRef.map;
      if (!live) return;
      applyFeatureHighlights(appliedHandles);
      plateHighlights(live);
      raiseSelectedTwins(live, [...selectedTwinsFor(live)]);
    }
  );
}

/** The selection plate follows the highlights and NOTHING else: the
 *  first highlighted target that carries an engine handle is plated (ring
 *  + twin), no highlight means no plate. A stacked-places chooser thus
 *  rings nothing until a row is picked (owner 2026-12-19), a popup toggle-
 *  closed by a re-tap drops its ring with its highlight, and cycling
 *  candidates moves the ring — none of which a click-time write got
 *  right. The place's props come off the target (tile props: color; the
 *  canonical id is the twin's slug). */
function plateHighlights(map: Map): void {
  const target = selectionStore.highlightTargets.find(t => {
    const handle = t.featureRef?.handle as FeatureHandle | undefined;
    if (!handle || !handle.source) return false;
    return handle.id !== undefined && handle.id !== null && handle.id !== '';
  });
  if (!target) {
    poiPlate.set(map, null);
    return;
  }
  const handle = target.featureRef?.handle as FeatureHandle;
  const plated = poiPlate.current;
  if (plated && namesFeature(handle, plated)) return; // same place: nothing to rewrite
  const props = target.props as Record<string, unknown> | undefined;
  poiPlate.set(map, {
    source: handle.source,
    sourceLayer: handle.sourceLayer ?? undefined,
    id: handle.id as string | number,
    properties: { color: props?.color },
    // the style's manifest names the twin (and its id property) for the
    // layer the click built this target from; older styles fall back to
    // the `<source>-selected-icon` / `slug` convention. Whether the twin
    // is prepared (feature-state, no filter) the plate reads live.
    twin: (() => {
      const spec = twinForMapLayer(map, target.layerId);
      return spec ? { layer: spec.twin, idProp: spec.id } : null;
    })(),
  });
}

/** Every style load: the plate's feature-state died with the old style's
 *  sources — forget it and let the watcher re-apply the highlights (ring,
 *  twin, hover exclusion) onto the new one. The twins themselves are
 *  re-raised and re-prepared by the overlay control's own `style.load`. */
function onMapStyleLoad(): void {
  // First real style on the map (boot timeline; the empty boot style
  // never fires style.load through here — this binding is made on load).
  bootMark('style-applied');
  poiPlate.reset();
  styleEpoch.value++;
}

/** ONE global click handler — queries the derived claim layers at click
 *  time (safe across catalog epoch bumps; per-layer bindings go stale). */
function onMapClick(e: MapLayerEventType['click']): void {
  // Release tail of a touch long-press (its contextmenu already ran the
  // probe): drop it — it would close what the probe just opened.
  if (whatsHereGesture.consumeClick()) return;
  const map = e.target;
  const claims = derivedClaimedLayers();
  if (claims.length === 0) return;
  const claimsForPipeline = claims.map(c => ({
    layer: c.id,
    source: c.entry.match.source,
    idProp: c.idProp,
    minZoom: c.minZoom,
    entry: c.entry,
  }));
  // Query only claim layers that are SHOWN on the current style: they
  // must exist AND not be hidden — queryRenderedFeatures ignores
  // `visibility`, so a family's passive presence, hidden while its
  // overlay is on, would still answer and make invisible stops
  // tappable. Same guard class as the tap guard (style not loaded).
  const ids = claims.map(c => c.id).filter(id => interactiveLayerIsShown(map, id));
  if (ids.length === 0) return;
  let features: readonly RenderedFeatureLike[];
  try {
    // PRECISION-FIRST (owner 2026-10-31): an exact-point hit wins — a
    // click inside one dot must open exactly that stop, never a
    // disambiguation list. Only when the point misses does the ±10px
    // tolerance BOX rescue the tap (dots are ~5px circles; symbol
    // layers don't render on staging — sprite 404s). Both preserve
    // render order (topmost first).
    const t = 10;
    const box: [[number, number], [number, number]] = [
      [e.point.x - t, e.point.y - t],
      [e.point.x + t, e.point.y + t],
    ];
    // Only PLACED symbols answer: the `*-hover` plates are not claimed
    // (a circle answers a query with its geometry for every feature,
    // placed or culled — map-layer-ids.ts), so an unrendered place is
    // never tappable out of nothing (owner 2026-12-25); the box covers
    // the plate's margin around a placed icon.
    const pointHits = map.queryRenderedFeatures(e.point, { layers: ids });
    features = (
      pointHits.length > 0 ? pointHits : map.queryRenderedFeatures(box, { layers: ids })
    ) as readonly RenderedFeatureLike[];
  } catch {
    return; // style not loaded / mid-basemap-switch
  }
  if (features.length === 0) {
    // Click on empty map (NOT a drag — MapLibre's click event only fires
    // on genuine clicks): dismiss an open popup (owner 2026-10-31). The
    // selection plate follows the highlight watcher — no explicit clear
    // here, so a ROUTED detail keeps its plate on an empty tap (owner
    // 2026-11-01: the hut stays highlighted while its detail is open).
    // NO what's-here probe on a plain tap (owner 2026-11): details of
    // places whose layers are not active are the deliberate gesture —
    // right-click / long-press — and the tap falls through to focus mode
    // exactly as before the probe existed.
    if (selectionStore.popupTarget) selectionStore.closePopup();
    return;
  }
  // SERVER-SIDE CLUSTERS first (amenity overlays): a `count > 1` feature
  // on a claimed cluster layer has no slug — it can never produce an
  // individual target. Small clusters open the member-list popup
  // (members fetched from the near endpoint); big ones zoom in to break
  // apart. Features keep render order — an individual symbol drawn on
  // top of a cluster circle wins before this check sees the cluster.
  const clusterFeature = features.find(
    f => isClusterLayerId(f.layer?.id) && isClusterProps(f.properties)
  );
  if (clusterFeature && clusterFeature.layer) {
    // The tap guard's exact-point check may have missed the cluster
    // circle (the ±10px box rescued it) — cancel any pending focus-mode
    // timer, same as a resolved target below.
    cancelPendingTap();
    // Cluster features carry no slug/id — the plate cannot name one; a
    // popup the cluster opens changes the highlights, and the watcher
    // clears a plate those no longer name.
    handleClusterClick(map, clusterFeature);
    return;
  }
  const items = targetsFromFeatures(features, claimsForPipeline, map.getZoom());
  // Cancel any pending focus-mode timer from the tap guard — the
  // click found a target the exact-point guard missed (±10px box;
  // owner: "sometimes focus mode still changes on clicks of dots").
  if (items.length > 0) cancelPendingTap();
  if (items.length === 0) {
    // Features under the cursor but none produced a target (missing id,
    // zoom gate) — still dismiss the popup, the click "went somewhere".
    if (selectionStore.popupTarget) selectionStore.closePopup();
    return;
  }
  // The ONE resolution openFromMap opens too (resolveFromMapItems —
  // importance-sorted, one row per house): everything below is derived
  // from that same item, so the identity seed, the fly-to, the D12
  // prediction and the plate can never disagree with what opens. A
  // stack opens the CHOOSER — a popup, which never moves the map (owner
  // 2026-12-18): nothing is seeded or revealed until a row is picked
  // (routeRevealDecision reveals the picked place).
  const resolved = resolveFromMapItems(items);
  if (!resolved) return;
  if (resolved.kind === 'single') {
    const first = resolved.item;

    // Legacy identity-seed parity (owner 2026-10): tile props + click
    // geometry paint the panel header before the details request resolves.
    seedPlaceFromMap(first.target.id, first.target.props, first.target.location);

    // Reveal — only when a DETAIL will open (owner 2026-12-18: popups
    // don't move the map; not on the D12 toggle-close either).
    const caps = first.entry?.capabilities;
    const detailOnly = !caps || (caps.includes('detail') && !caps.includes('popup'));
    const willToggleClose =
      selectionStore.detailOpen && selectionStore.detailSlug === first.target.id;
    if (detailOnly && !willToggleClose && first.target.location) {
      revealPlace(map, [first.target.location.lon, first.target.location.lat], 'click');
      revealedByClick = first.target.id;
    }
  }

  // A click on the feature whose popup is already open TOGGLES it closed
  // (selection-store `open`, owner 2026-11-01), and so does the D12
  // re-tap on a routed detail. The selection plate is not written here:
  //  it follows the store's highlights (plateHighlights) — one place,
  //  one ring, picked or not.
  selectionStore.openFromMap(items);
}

/** WHAT'S HERE gesture (owner 2026-11): right-click / long-press —
 *  MapLibre synthesizes one `contextmenu` map event for both (a single
 *  touch held 500 ms fires it while the finger is still down). Pure
 *  proximity probe (no active-layer filter — results may include places
 *  whose layers ARE active), opened through the same framework as icon
 *  clicks. Empty/failed probe → silent no-op (never a focus-mode toggle:
 *  the gesture is deliberate, and no focus timer can be pending —
 *  touch: finger still down; mouse: no tap path). Registering the
 *  listener also suppresses the browser's native context menu over the
 *  canvas (MapLibre preventDefaults while a contextmenu listener
 *  exists) — right-click IS the map's what's-here affordance. */
function onMapContextMenu(e: MapLayerEventType['contextmenu']): void {
  // Keyboard contextmenus (Menu key / Shift+F10) arrive with button 0
  // and corner coordinates — not a place-probe gesture.
  if ((e.originalEvent as MouseEvent | undefined)?.button !== 2) return;
  // Right-click on controls, popups, markers or menu chrome: not a map
  // probe. Real DOM events only — MapLibre's synthetic touch long-press
  // event is never dispatched, so its target is null; chrome gestures
  // structurally never reach the map handler (its listeners live on the
  // canvas container, chrome sits outside it). Defense in depth for
  // anything ever appended INSIDE the canvas container.
  const target = e.originalEvent?.target as HTMLElement | null;
  if (target?.closest(NON_MAP_TAP_SELECTOR)) return;
  // A touch/pen long-press (a touch gesture is still pressed — any
  // viewport width) releases into a click: swallow exactly that
  // trailing click. Mouse right-clicks never produce one — a
  // left-click right after must stay live.
  whatsHereGesture.contextmenu(touchGestureActive);
  void whatsHereLookup(e.lngLat);
}

/**
 * Server-side cluster click (amenity overlays): small clusters
 * (count < 6) open the member-list popup — a synthetic `cluster`-source
 * target carrying count/subtree/colors + the served TILE zoom (the near
 * query snaps to that tile's grid); big ones zoom one notch in to break
 * the cluster apart. Re-clicking the same cluster toggles the popup
 * closed (the store's open() toggle, keyed by target key).
 */
function handleClusterClick(map: Map, feature: RenderedFeatureLike): void {
  const count = clusterCountOf(feature.properties);
  if (clusterClickAction(count) === 'zoom') {
    if (feature.geometry?.type === 'Point' && Array.isArray(feature.geometry.coordinates)) {
      const [lon, lat] = feature.geometry.coordinates as number[];
      if (Number.isFinite(lon) && Number.isFinite(lat)) {
        map.easeTo({ center: [lon, lat], zoom: map.getZoom() + CLUSTER_ZOOM_STEP });
      }
    }
    return;
  }
  const target = clusterTargetFromFeature(feature, clusterClickContext(map, feature));
  if (!target) return; // no usable anchor geometry — nothing to open
  void selectionStore.open(target, { via: 'map', entry: amenityClusterEntry });
}

/** Near-query context for a clicked cluster, read from the overlay's
 *  style source: the served TILE zoom (integer floor of the camera zoom,
 *  capped at the source's declared maxzoom — MapLibre overzoom; the grid
 *  snap needs the zoom the tile was BUILT for) and the forwardable
 *  cluster params off the tile URL (the same cluster configuration the
 *  tiles were built with). Defensive — mid-style-swap reads degrade to
 *  floor(zoom) + no forwarded params. */
function clusterClickContext(map: Map, feature: RenderedFeatureLike): ClusterClickContext {
  let sourceMaxZoom: number | undefined;
  let nearParams: ClusterClickContext['nearParams'] = {};
  const sourceId = feature.source;
  if (typeof sourceId === 'string') {
    try {
      const source = map.getStyle()?.sources?.[sourceId] as
        | { maxzoom?: number; tiles?: unknown }
        | undefined;
      const declared = source?.maxzoom;
      if (typeof declared === 'number' && Number.isFinite(declared)) sourceMaxZoom = declared;
      const tiles = source?.tiles;
      const tilesUrl = Array.isArray(tiles) && typeof tiles[0] === 'string' ? tiles[0] : null;
      nearParams = clusterParamsFromTilesUrl(tilesUrl);
    } catch {
      // style not readable (mid-swap) — floor(zoom) is still a sane grid
    }
  }
  // The grid the near endpoint must snap to is the one the clicked
  // feature's tile was BUILT for (an overzoomed ancestor), not the
  // camera's — see builtTileZoom.
  const cameraZoom = servedTileZoom(map.getZoom(), sourceMaxZoom);
  const built = builtTileZoom(feature);
  return { tileZoom: built === null ? cameraZoom : Math.min(built, cameraZoom), nearParams };
}

// ── What's here (2026-11): deliberate gesture → proximity lookup ─────
// Right-click / long-press (onMapContextMenu) probes the immediate
// surroundings (near, ~50 m, no category, pure proximity — no
// active-layer filter): results open through the place framework (one → its
// detail flow, several → the candidate list); an empty or failed probe
// is a silent no-op. The focus-mode deferral below is defensive only —
// the contextmenu gesture never has a pending focus timer (touch: the
// finger is still down; mouse: no tap path) — kept so any future call
// site stays coordinated through the SAME timer variable (double-tap /
// pan / wheel cancels keep working unchanged).
let whatsHereController: AbortController | null = null;

/** The layer drawing a near row, when one is on the map: its overlay's
 *  icon layer first, then its family's shown passive presence (the
 *  clickable `wd-basemap-<family>-icons` / `-minor-icons` — near-places.ts
 *  names the candidates). With the overlay OFF the presence is the
 *  family's POI layer; a row resolved against nothing carried no feature
 *  handle, so the popup opened without ring or plate. */
function nearOverlayLayer(place: NearPlace): NearOverlayLayer | null {
  const map = mapRef.map;
  if (!map) return null;
  for (const layerId of nearPlaceLayerIds(place)) {
    const layer = map.getLayer(layerId);
    if (layer?.source && interactiveLayerIsShown(map, layerId)) {
      return { layerId, source: layer.source, sourceLayer: layer.sourceLayer };
    }
  }
  return null;
}

async function whatsHereLookup(lngLat: { lat: number; lng: number }): Promise<void> {
  // Single flight, latest wins: a rapid second tap aborts the first probe.
  if (whatsHereController) whatsHereController.abort();
  // A focus toggle pending from this tap's pointerup: hold it while the
  // probe runs (results would open a popup on top of focus mode).
  const focusPending = focusTapTimer !== null;
  if (focusPending) cancelPendingTap();
  // Gesture guard for the re-arm: a pointerdown newer than this click
  // (rapid second tap) owns its own focus decision — never defer ours.
  const clickAt = Date.now();
  const mayDeferFocus = (): boolean => tapDown.t <= clickAt && !tapDown.active;
  const controller = new AbortController();
  whatsHereController = controller;
  try {
    const { places } = await fetchWhatsHere({
      lat: lngLat.lat,
      lon: lngLat.lng,
      signal: controller.signal,
    });
    if (controller.signal.aborted) return; // superseded by a newer tap
    if (places.length === 0) {
      if (focusPending && mayDeferFocus()) deferFocusToggle(); // focus mode, as before
      return;
    }
    // Results: open through the framework exactly like symbol clicks —
    // one row opens directly, several arm the candidate switcher.
    const anchor = { lat: lngLat.lat, lon: lngLat.lng };
    selectionStore.openFromMap(
      places.map(place => ({
        target: nearPlaceTarget(place, anchor, nearOverlayLayer(place)),
        entry: entryForNearPlace(place),
      }))
    );
  } catch {
    // Offline / endpoint hiccup: behave like an empty probe — focus
    // mode falls through, no error surface for a background lookup.
    if (!controller.signal.aborted && focusPending && mayDeferFocus()) deferFocusToggle();
  } finally {
    if (whatsHereController === controller) whatsHereController = null;
  }
}

/** Re-arm the focus-mode toggle the tap guard scheduled — same delayed
 *  toggle and same timer slot as onMapPointerUp, so cancelPendingTap
 *  (double-tap, pan, wheel, second finger) still defuses it. */
function deferFocusToggle(): void {
  if (focusTapTimer) clearTimeout(focusTapTimer);
  focusTapTimer = setTimeout(() => {
    focusTapTimer = null;
    setMapFocus(!mapFocus.value);
  }, 250);
}

// Clear the hut selection when the hut route is left (sheet dismissed by
// dragging, closed via the X button, or back navigation). Without this the
// marker stays selected and the next tap on the same hut is treated as a
// deselect-toggle (pushes back to the map) instead of re-opening its content.
watch(
  () => route.params.slug,
  slug => {
    if (slug === undefined && selectedHutFeature.value !== undefined) {
      const featureId = selectedHutFeature.value.id;
      selectedHutFeature.value = undefined;
      mapRef.map?.setFeatureState(
        { source: HUT_SOURCE_ID, sourceLayer: HUT_SOURCE_LAYER, id: featureId },
        { selected: false }
      );
    }
  }
);

// ── Reveal: where a selected place may sit ───────────────────────────────
// Geometry comes from the panels THEMSELVES (surface-store): the mobile
// sheet's measured height, the desktop card's measured rect, the
// topbar/footer insets. Until 2026-12-18 the map assumed them — a
// full-height 380/460px left column while the card defaults to minimized,
// "50 % of the window" for a sheet whose peek snap is 330px — and a legacy
// deep-link watcher re-centred the place in the plain viewport ~100ms
// after the click's own reveal, cancelling it (owner 2026-12-18: "when I
// click a POI it sometimes moves to center, but often not how I expect").
// ONE decision per selection now: the click, or the deep link, reveals —
// and nothing else moves the map.
//
// Desktop keeps the minimal nudge (owner: "keep the only move a bit"):
// only the axes that violate move — and a place in the card's column
// moves right of it, never down (maximizing the card would cover it).
// Mobile centres the place in the free area above the sheet —
// a sheet covers the lower half of a phone, so a nudge to its edge would
// leave the place under a thumb. Deep links centre on both platforms.

/** The selection target id of the last reveal a map CLICK performed —
 *  so a detail reached WITHOUT a click reveal (a popup expanded to the
 *  full sheet) still gets one, exactly once. */
let revealedByClick: string | null = null;

/** The reveal frame: the viewport, the insets that apply once the detail
 *  surface is open, the panels covering it, and the danger margin. While
 *  a panel is open its MEASURED geometry is used; a closed panel is
 *  predicted from what its next open will cover (`assumeOpen`). */
function revealFrame(map: Map, assumeOpen: boolean): RevealFrame {
  const bounds = map.getCanvas().getBoundingClientRect();
  const viewport = { width: bounds.width, height: bounds.height };
  const headerTop = parseInt(top.value) || 0;
  if (isMobileView()) {
    // Measured while open; a FRESH open covers the peek snap.
    const bottom =
      surfaces.sheetInset > 0 ? surfaces.sheetInset : assumeOpen ? surfaces.sheetPeekInset : 0;
    return {
      viewport,
      insets: { top: Math.max(headerTop, SHEET_TOP_RESERVATION), right: 0, bottom, left: 0 },
      surfaces: [],
      margin: MOBILE_DANGER_MARGIN,
    };
  }
  // Desktop: the card's WHOLE column is off limits, from the top of the
  // viewport to the bottom — measured (its right edge) but never its
  // minimized height. A place nudged below a minimized card would be
  // covered the moment the card is maximized, so places move RIGHT of
  // the column, never down into it (owner 2026-12-19).
  const card = surfaces.card ?? (assumeOpen ? surfaces.cardNextOpen : null);
  return {
    viewport,
    insets: {
      top: Math.max(headerTop, 50),
      right: parseInt(right.value) || 0,
      bottom: parseInt(bottom.value) || 31,
      left: Math.max(parseInt(left.value) || 0, card ? card.rect.right : 0),
    },
    surfaces: [],
    margin: DESKTOP_DANGER_MARGIN,
  };
}

/**
 * Reveal a place: move the map so the place is not under a surface nor
 * in an edge's danger zone — only when it is not already.
 *  - `click`: a map click that opens a detail (desktop nudge, mobile centre-if-needed);
 *  - `initial`: a deep link / search — centre in the free area;
 *  - `sheet`: the mobile sheet snapped up under the selected place — centre in what is left.
 */
function revealPlace(
  map: Map,
  lngLat: LngLatLike,
  mode: 'initial' | 'click' | 'sheet',
  /** `zoom`: also zoom IN to this level (a picked cluster member must land
   *  where its icon renders); `popup`: the surface that opens is a popup
   *  — no sheet/card is predicted, the free area is the bare viewport. */
  opts: { zoom?: number; popup?: boolean } = {}
): void {
  const frame = revealFrame(map, !opts.popup);
  const free = freeArea(frame);
  // A map not laid out yet (0×0 canvas) has no free area either — but it
  // can still be centred; only a real viewport without room stops us.
  const laidOut =
    frame.viewport.width >= MIN_FREE_EXTENT && frame.viewport.height >= MIN_FREE_EXTENT;
  if (
    laidOut &&
    (free.bottom - free.top < MIN_FREE_EXTENT || free.right - free.left < MIN_FREE_EXTENT)
  ) {
    debugLog('[reveal] no room to reveal into');
    return;
  }
  const point = map.project(lngLat);
  // A zoom-in the place needs to render is a move in itself: centre it.
  const zoomsIn = opts.zoom !== undefined && opts.zoom > map.getZoom() + 0.01;
  const centred = isMobileView() || mode !== 'click' || zoomsIn;
  // A CLICK that finds the place revealed already leaves the map alone —
  // on mobile too (deep links and the sheet re-reveal always centre).
  const target = centred
    ? mode === 'click' && !zoomsIn && isRevealed(point, frame)
      ? null
      : freeAreaCenter(frame)
    : nudgedPoint(point, frame); // null when revealed already
  if (!target) {
    debugLog('[reveal] nothing to do (place is revealed)');
    return;
  }
  moveToReveal(
    map,
    lngLat,
    target,
    centred,
    zoomsIn ? (opts.zoom as number) : revealZoom(map.getZoom(), MIN_FLY_ZOOM, INITIAL_ZOOM),
    mode === 'sheet' ? SHEET_REVEAL_DURATION : FLY_DURATION,
    frame
  );
}

/**
 * Move the map so `lngLat` lands on `target` (viewport px).
 *
 *  - CENTRING (mobile, deep links, the sheet re-reveal) and every move
 *    that changes the zoom go through MapLibre's `padding` option: the
 *    padding is interpolated over the move and the landing spot is
 *    zoom-independent. A pixel shift computed at the START zoom would be
 *    worth 2^Δzoom more at the end zoom (the deep-link reveal used to land
 *    the place ~600px off that way). MapLibre KEEPS that padding after the
 *    move — right while the detail is open (the map's centre is the free
 *    area), restored without moving the content once it closes (below).
 *  - The desktop nudge keeps the zoom and shifts the projected centre by
 *    `revealShift` (the sign lives in that one tested helper).
 *  - An EASE for short moves — a straight slide, no flight arc under a map
 *    the user is looking at; a FLIGHT for long ones and zoom changes.
 */
function moveToReveal(
  map: Map,
  lngLat: LngLatLike,
  target: ScreenPoint,
  centred: boolean,
  zoom: number,
  duration: number,
  frame: RevealFrame
): void {
  const point = map.project(lngLat);
  const zooms = zoom !== map.getZoom();
  const withPadding = centred || zooms;
  const bounds = map.getCanvas().getBoundingClientRect();
  const motion = zooms
    ? 'fly'
    : cameraMotion(point, target, { width: bounds.width, height: bounds.height });
  let center = lngLat;
  if (!withPadding) {
    const centre = map.project(map.getCenter());
    const shift = revealShift(point, target);
    center = map.unproject([centre.x + shift.x, centre.y + shift.y]);
  }
  debugLog(`[reveal] ${motion} ${centred ? 'centred' : 'nudged'} to (${target.x}, ${target.y})`);
  const options = {
    center,
    zoom,
    duration,
    essential: true,
    ...(withPadding ? { padding: frame.insets } : {}),
  };
  if (motion === 'fly') map.flyTo(options);
  else map.easeTo(options);
}

// Mobile: the sheet snapped UP and now covers the selected place →
// re-reveal into what is left above it. Only when the sheet GREW: a sheet
// dragged down reveals the place by itself, and a place merely near the
// topbar must not jump on every drag. The sheet publishes its SETTLED
// height only, so this never chases a moving sheet.
function recheckSheetReveal(): void {
  const map = mapRef.map;
  const target = selectionStore.routedTarget;
  if (!map || !isMobileView() || !target?.location) return;
  const lngLat: LngLatLike = [target.location.lon, target.location.lat];
  if (isRevealed(map.project(lngLat), revealFrame(map, true))) return;
  revealPlace(map, lngLat, 'sheet');
}

let lastSheetInset = surfaces.sheetInset;
let sheetRetryArmed = false;
watch(
  () => surfaces.sheetInset,
  inset => {
    const grew = inset > lastSheetInset;
    lastSheetInset = inset;
    const map = mapRef.map;
    if (!grew || !map || !isMobileView()) return;
    // Never while the map is moving: a reveal still in flight (the click's
    // own, aimed at the predicted sheet) or a user drag owns the camera —
    // re-check once it stops, so a snap-up during a flight is not lost.
    if (map.isMoving()) {
      if (sheetRetryArmed) return;
      sheetRetryArmed = true;
      map.once('moveend', () => {
        sheetRetryArmed = false;
        recheckSheetReveal();
      });
      return;
    }
    recheckSheetReveal();
  }
);

// A popup open that also wants the camera (a picked cluster member): the
// ONE reveal of that selection — the member's place, at the zoom where the
// overlay draws every place individually (so its icon + ring exist).
watch(
  () => selectionStore.revealIntent,
  intent => {
    const map = mapRef.map;
    if (!intent || !map) return;
    const rawLayer = map.getLayer(intent.layerId);
    const zoom = memberRevealZoom({
      current: map.getZoom(),
      rawMinzoom: rawLayer?.minzoom,
      rawFilter: rawLayer ? map.getFilter(intent.layerId) : undefined,
      clusterMaxZoom: clusterMaxZoomOfLayer(map, intent.layerId),
    });
    revealPlace(map, [intent.location.lon, intent.location.lat], 'click', {
      zoom,
      popup: true,
    });
    revealedByClick = intent.id;
    // The member's highlight at once (a DOM beacon until its tile symbol
    // is placed) and its family's tiles ahead of the camera.
    armMemberBeacon(map, intent, selectionStore.popupTarget);
    warmMemberTiles(map, intent, zoom);
  }
);

// ── Picked member: immediate beacon + tile warm-up ──────────────────────
/** What the beacon marker renders (WdSelectionBeacon) — non-null while it is up. */
interface BeaconView {
  location: LatLng;
  color: string | null;
  iconUrl: string | null;
}
const beaconView = shallowRef<BeaconView | null>(null);
let beaconRequest: BeaconView | null = null;
/** The picked member's highlight BEFORE its tile symbol exists
 *  (selection-beacon.ts): shown at the pick, dropped when the symbol is
 *  placed — the probe reads the live map — or after the safety timeout.
 *  Never a camera move: the reveal above is the selection's one. */
const beacon = createSelectionBeacon({
  isPlaced: place => {
    const map = mapRef.map;
    return !!map && placeIsPlaced(map, place);
  },
  show: () => {
    beaconView.value = beaconRequest;
  },
  hide: () => {
    beaconView.value = null;
  },
  setTimer: (fn, ms) => setTimeout(fn, ms),
  clearTimer: handle => clearTimeout(handle),
});
// The selection moved on (popup closed, another place opened): the beacon
// goes with it — read at flush time, so a re-arm in the same tick stands.
watch(
  () => selectionStore.popupTarget?.id,
  id => {
    if (beacon.current && id !== beacon.current.id) beacon.dismiss();
  }
);
revealDisposers.push(() => beacon.dismiss()); // engine teardown

/** The catalog glyph of the overlay family a layer belongs to (`wd-groceries`
 *  → the groceries row's `icon_url`). */
function overlayIconUrlOfLayer(layerId: string): string | null {
  const subtree = layerId.startsWith('wd-') ? layerId.slice('wd-'.length) : layerId;
  const overlays = overlayStore.overlays as Array<{
    name: string;
    catalogSlug?: string;
    iconUrl?: string;
  }>;
  return overlays.find(o => o.name === subtree || o.catalogSlug === subtree)?.iconUrl ?? null;
}

/** Show the beacon for a picked member unless its symbol is placed already:
 *  its raw icon layer + selected-icon twin are the placement probe, the
 *  popup target's colour and the family's glyph the look. */
function armMemberBeacon(
  map: Map,
  intent: { id: string; location: LatLng; layerId: string },
  target: MapTarget | null
): void {
  const twin = twinForMapLayer(map, intent.layerId);
  const props = target?.props as Record<string, unknown> | undefined;
  beaconRequest = {
    location: intent.location,
    color: typeof props?.color === 'string' && props.color ? props.color : null,
    iconUrl: overlayIconUrlOfLayer(intent.layerId),
  };
  beacon.arm({
    id: intent.id,
    idProp: twin?.id ?? 'slug',
    layerIds: twin ? [intent.layerId, twin.twin] : [intent.layerId],
  });
}

/** Warm the browser's HTTP cache for the picked family's tiles around the
 *  target (tile-warmup.ts): MapLibre's own requests at the target zoom are
 *  then cache hits. `?warmTiles=0` switches it off. */
function warmMemberTiles(
  map: Map,
  intent: { location: LatLng; layerId: string },
  zoom: number
): void {
  if (new URL(window.location.href).searchParams.get('warmTiles') === '0') return;
  try {
    const sourceId = (map.getLayer(intent.layerId) as { source?: string } | undefined)?.source;
    const spec = (sourceId ? map.getStyle()?.sources?.[sourceId] : undefined) as
      | WarmupSourceSpec
      | undefined;
    const urls = warmupTileUrls(
      spec,
      { lng: intent.location.lon, lat: intent.location.lat },
      zoom,
      map.getPixelRatio()
    );
    if (urls.length > 0) void warmTileUrls(urls, spec);
  } catch {
    // style not readable (mid-swap) — no warm-up, the fly loads as before
  }
}

/** `cluster_max_zoom` of the tile URL behind a layer's source (null unknown). */
function clusterMaxZoomOfLayer(map: Map, layerId: string): number | null {
  try {
    const sourceId = (map.getLayer(layerId) as { source?: string } | undefined)?.source;
    const tiles = (map.getStyle()?.sources?.[sourceId ?? ''] as { tiles?: unknown } | undefined)
      ?.tiles;
    const url = Array.isArray(tiles) && typeof tiles[0] === 'string' ? tiles[0] : null;
    const raw = clusterParamsFromTilesUrl(url).cluster_max_zoom;
    const n = raw === undefined ? NaN : Number(raw);
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

// The base padding returns when the detail closes — WITHOUT moving the
// content: ease to the location currently at the canvas centre with zero
// padding. (A bare setPadding would jump by half the padding; a leftover
// would offset every later flyTo, the saved location and the `#map=` hash.)
watch(
  () => selectionStore.mode,
  (mode, was) => {
    const map = mapRef.map;
    // (a popup reveal — picked cluster member — pads the same way)
    if (was === 'closed' || mode === 'detail' || (was === 'popup' && mode === 'popup') || !map)
      return;
    const padding = map.getPadding();
    if (!padding.top && !padding.right && !padding.bottom && !padding.left) return;
    const bounds = map.getCanvas().getBoundingClientRect();
    map.easeTo({
      center: map.unproject([bounds.width / 2, bounds.height / 2]),
      padding: { top: 0, right: 0, bottom: 0, left: 0 },
      duration: SHEET_REVEAL_DURATION,
      essential: true,
    });
  }
);

/**
 * Select a hut on the map by slug
 * @param slug - Hut slug to select
 * @param isInitialLoad - Whether this is the initial page load from URL
 */
async function selectHutBySlug(slug: string, isInitialLoad: boolean = false): Promise<void> {
  if (!mapRef.map) return;

  console.debug(`[selectHutBySlug] Selecting hut "${slug}" (initial: ${isInitialLoad})`);

  // Deselect previous hut
  if (selectedHutFeature.value) {
    mapRef.map.setFeatureState(
      { source: HUT_SOURCE_ID, sourceLayer: HUT_SOURCE_LAYER, id: selectedHutFeature.value.id },
      { selected: false }
    );
  }

  // On initial load, always look the location up (geoplace-first, the
  // same request the sheet uses) to get the accurate position
  // Set initial map center/zoom so map loads at correct position
  if (isInitialLoad) {
    console.debug(
      `[selectHutBySlug] Initial load, looking up location to set initial map position`
    );

    try {
      const location = await fetchAccommodationLocation(slug);

      if (location) {
        const lngLat: LngLatLike = [location.lon, location.lat];

        // Set reactive map center and zoom (for initial map render)
        mapCenter.value = lngLat;
        mapZoom.value = INITIAL_ZOOM;

        console.debug(`[selectHutBySlug] Set map center/zoom to`, lngLat, mapZoom.value);

        // If map is already loaded, jump to the position
        if (mapRef.map) {
          mapRef.map.jumpTo({
            center: lngLat,
            zoom: INITIAL_ZOOM,
          });
          console.debug(`[selectHutBySlug] Jumped to map position`);
        }

        // Wait for source data to be loaded, then select the hut
        const checkInterval = setInterval(() => {
          // Route moved on while polling - a newer hut selection takes over
          if (route.params.slug !== slug) {
            clearInterval(checkInterval);
            return;
          }
          const features = mapRef.map?.querySourceFeatures(HUT_SOURCE_ID, {
            sourceLayer: HUT_SOURCE_LAYER,
            filter: ['==', ['get', 'slug'], slug],
          });

          if (features && features.length > 0) {
            clearInterval(checkInterval);
            const feature = features[0];

            mapRef.map?.setFeatureState(
              { source: HUT_SOURCE_ID, sourceLayer: HUT_SOURCE_LAYER, id: feature.id },
              { selected: true }
            );
            selectedHutFeature.value = feature as MapGeoJSONFeature;
            console.debug(`[selectHutBySlug] Hut selected after initial load`);
          }
        }, 500); // Check every 500ms

        // Stop checking after 10 seconds
        setTimeout(() => clearInterval(checkInterval), 10000);
        return;
      }
    } catch (error) {
      console.error(`[selectHutBySlug] Error looking up the place location:`, error);
    }
  }

  // Try to find hut in map features (vector tiles)
  const features = mapRef.map.querySourceFeatures(HUT_SOURCE_ID, {
    sourceLayer: HUT_SOURCE_LAYER,
    filter: ['==', ['get', 'slug'], slug],
  });

  if (features.length > 0) {
    // Hut found in vector tiles
    const feature = features[0];

    // Select the hut
    mapRef.map.setFeatureState(
      { source: HUT_SOURCE_ID, sourceLayer: HUT_SOURCE_LAYER, id: feature.id },
      { selected: true }
    );
    selectedHutFeature.value = feature as MapGeoJSONFeature;

    // Instant identity seed (tile properties + geometry) — same as the
    // click path (owner 2026-10)
    if (feature.geometry.type === 'Point') {
      const [lon, lat] = feature.geometry.coordinates as [number, number];
      seedPlaceFromMap(slug, { ...feature.properties }, { lat, lon });
    } else {
      seedPlaceFromMap(slug, { ...feature.properties });
    }

    // Smart fly to hut location (only for user interactions, not initial load)
    if (!isInitialLoad && feature.geometry.type === 'Point') {
      const coordinates = feature.geometry.coordinates as [number, number];
      revealPlace(mapRef.map, coordinates, 'click');
    }

    console.debug(`[selectHutBySlug] Hut found in features, selected`);
  } else {
    // Place not in vector tiles, look its location up (geoplace-first,
    // shared with the sheet) and fly there
    console.debug(`[selectHutBySlug] Place not in features, looking up location`);

    try {
      const location = await fetchAccommodationLocation(slug);

      if (location) {
        const lngLat: LngLatLike = [location.lon, location.lat];

        // Fly to location (which will load tiles and feature)
        revealPlace(mapRef.map, lngLat, 'click');

        // Wait for tiles to load, then select the feature
        // We'll retry after a short delay
        setTimeout(async () => {
          const retryFeatures = mapRef.map?.querySourceFeatures(HUT_SOURCE_ID, {
            sourceLayer: HUT_SOURCE_LAYER,
            filter: ['==', ['get', 'slug'], slug],
          });

          if (retryFeatures && retryFeatures.length > 0) {
            const feature = retryFeatures[0];
            mapRef.map?.setFeatureState(
              { source: HUT_SOURCE_ID, sourceLayer: HUT_SOURCE_LAYER, id: feature.id },
              { selected: true }
            );
            selectedHutFeature.value = feature as MapGeoJSONFeature;
            console.debug(`[selectHutBySlug] Hut selected after API fallback`);
          } else {
            console.warn(`[selectHutBySlug] Hut "${slug}" still not found after API fetch`);
            selectedHutFeature.value = undefined;
          }
        }, 1500); // Wait for tiles to load
      }
    } catch (error) {
      console.error(`[selectHutBySlug] Error looking up the place location:`, error);
      selectedHutFeature.value = undefined;
    }
  }
}

// Watch route params for slug changes (e.g., direct URL navigation, back/forward)
watch(
  () => route.params.slug as string | undefined,
  (newSlug, oldSlug) => {
    if (newSlug) {
      // Opened FROM THE MAP — a click, or a popup expanded to the full
      // sheet: the selection framework owns camera and highlight. The
      // legacy deep-link handling below used to run here as well: its
      // `isInitialLoad` was true for every FIRST click coming from the
      // bare map route (the framework never sets `selectedHutFeature`),
      // and its re-centre landed ~100ms after the click's reveal and
      // cancelled it (owner 2026-12-18).
      // The selection store's own route watcher (created before this one)
      // has already adopted or cleared the routed target; the decision
      // still matches the slug, so a stale target can never pull the map.
      const decision = routeRevealDecision(selectionStore.routedTarget, newSlug, revealedByClick);
      if (decision !== 'legacy') {
        const routed = selectionStore.routedTarget;
        // (reached by a click on the map, so the map is up — guard anyway)
        if (decision === 'reveal' && mapRef.map && routed?.location) {
          revealPlace(mapRef.map, [routed.location.lon, routed.location.lat], 'click');
          revealedByClick = routed.id;
        }
        return;
      }
      // Determine if this is initial page load (no previous selection)
      const isInitialLoad = !oldSlug && !selectedHutFeature.value;

      // On initial load, look the location up BEFORE map loads — through
      // the accommodation entry (geoplace detail first, huts model only on
      // a 404), sharing the request with the sheet
      if (isInitialLoad) {
        console.debug(`[route watch] Initial load, looking up place location before map loads`);

        // Look up (non-blocking)
        fetchAccommodationLocation(newSlug)
          .then(location => {
            if (!location) return;

            const lngLat: LngLatLike = [location.lon, location.lat];

            if (mapRef.map) {
              // Map is already loaded: centre the deep-linked place in the free area
              revealPlace(mapRef.map, lngLat, 'initial');
              console.debug(`[route watch] Map loaded, flying to hut with padding`);
            } else {
              // Map not loaded yet, set reactive values
              mapCenter.value = lngLat;
              mapZoom.value = INITIAL_ZOOM;
              console.debug(`[route watch] Map not loaded, set center/zoom to`, lngLat);
            }

            // Start polling for the hut feature to select it
            let attempts = 0;
            const maxAttempts = 20; // 10 seconds (20 * 500ms)

            const checkInterval = setInterval(() => {
              attempts++;

              // Route moved on while polling - stop selecting the old hut
              if (route.params.slug !== newSlug) {
                clearInterval(checkInterval);
                return;
              }

              const features = mapRef.map?.querySourceFeatures(HUT_SOURCE_ID, {
                sourceLayer: HUT_SOURCE_LAYER,
                filter: ['==', ['get', 'slug'], newSlug],
              });

              if (features && features.length > 0) {
                clearInterval(checkInterval);
                const feature = features[0];

                // Deselect previous hut
                if (selectedHutFeature.value) {
                  mapRef.map?.setFeatureState(
                    {
                      source: HUT_SOURCE_ID,
                      sourceLayer: HUT_SOURCE_LAYER,
                      id: selectedHutFeature.value.id,
                    },
                    { selected: false }
                  );
                }

                // Select new hut
                mapRef.map?.setFeatureState(
                  { source: HUT_SOURCE_ID, sourceLayer: HUT_SOURCE_LAYER, id: feature.id },
                  { selected: true }
                );
                selectedHutFeature.value = feature as MapGeoJSONFeature;
                console.debug(`[route watch] Hut selected after initial load`);
              } else if (attempts >= maxAttempts) {
                clearInterval(checkInterval);
                console.warn(
                  `[route watch] Hut "${newSlug}" not found after ${maxAttempts} attempts`
                );
              }
            }, 500);
          })
          .catch(error => {
            console.error(`[route watch] Error looking up the place location:`, error);
          });

        // Don't call selectHutBySlug for initial load, we handle it above
        return;
      }

      selectHutBySlug(newSlug, isInitialLoad);
    } else if (oldSlug) {
      // The detail closed: a later open of the same place reveals again.
      revealedByClick = null;
    }
  },
  { immediate: true } // Run on component mount
);

/** The pointer's last position over the map (CSS px, canvas space) —
 *  where hover is re-evaluated once a camera move settles. Null once the
 *  pointer left the map. Recorded on EVERY mousemove, drags included: a
 *  drag pans the map under a pointer that hovers nothing meanwhile, and
 *  the position after the drag is where the re-evaluation must look. */
let hoverPoint: ScreenPoint | null = null;

/** Mouse moved over the map: hover the topmost interactive feature under
 *  the pointer (feature-hover.ts runs the pointer-kind gate, the shown /
 *  zoom-gated layer list and the selected-wins rule). `appliedHandles`
 *  are the controller's current selection highlights. */
function onMapHoverMove(e: MapLayerEventType['mousemove']): void {
  hoverPoint = { x: e.point.x, y: e.point.y };
  // A drag-pan fires mousemove with a button held: nothing under a moving
  // map is worth hovering (it only flickers); the next free move settles it.
  if ((e.originalEvent as MouseEvent).buttons !== 0) return;
  featureHover.move(e.target, e.point.x, e.point.y, appliedHandles);
}

/** Pointer left the map: clear cursor and hover — and the position a
 *  settling move would otherwise re-evaluate. */
function onMapHoverOut(e: MapLayerEventType['mouseout']): void {
  hoverPoint = null;
  featureHover.leave(e.target);
}

/** The camera starts moving (wheel, drag, a reveal fly): the icons the
 *  pointer saw are about to be re-placed — a plate left on a feature the
 *  zoom culls out stayed lit with nothing under it (advisor measurement
 *  2026-12-25). Released here, re-evaluated where the pointer is once
 *  the map is idle (placement is incremental — at `moveend` the new
 *  zoom's symbols are not placed yet). */
function onMapMoveStart(e: { target: Map }): void {
  featureHover.leave(e.target);
}

/** The map settled: hover whatever is under the pointer now (the same
 *  `move()` a pointer move runs — cursor, selected-wins and all). */
function onMapIdle(e: { target: Map }): void {
  beacon.check();
  if (!hoverPoint) return;
  featureHover.move(e.target, hoverPoint.x, hoverPoint.y, appliedHandles);
}

/** A source finished loading: the beacon's placement check runs next frame
 *  (the symbols of the new tiles place in the render that follows). */
function onMapSourceData(e: { isSourceLoaded: boolean }): void {
  if (!e.isSourceLoaded || !beacon.shown) return;
  requestAnimationFrame(() => beacon.check());
}

// ── Focus mode ─────────────────────────────────────────────────────────
// Mobile: tap empty map to hide floating chrome; desktop: button
const mapFocus = ref(false);
let focusTapTimer: ReturnType<typeof setTimeout> | null = null;
let lastFocusToggleAt = 0;
/** State before the current rapid-toggle pair — a double-tap reverts to it */
let focusPairOrigin: boolean | null = null;

function setMapFocus(on: boolean): void {
  if (focusTapTimer) {
    clearTimeout(focusTapTimer);
    focusTapTimer = null;
  }
  const now = Date.now();
  // Rapid pair (double-tap): the second toggle reverts to the ORIGINAL
  // state instead of flickering exit→enter (or enter→exit).
  if (now - lastFocusToggleAt < 700 && focusPairOrigin !== null && focusPairOrigin !== on) {
    mapFocus.value = focusPairOrigin;
    document.body.classList.toggle('wd-map-focus', focusPairOrigin);
    focusPairOrigin = null;
    lastFocusToggleAt = 0;
    return;
  }
  focusPairOrigin = mapFocus.value;
  mapFocus.value = on;
  document.body.classList.toggle('wd-map-focus', on);
  lastFocusToggleAt = now;
}

let lastMapTapAt = 0;

/** A touch gesture is currently pressed — ANY viewport width (unlike
 *  the focus-tap tracker `tapDown`, which arms only in mobile chrome).
 *  The long-press contextmenu reads it to know a trailing release
 *  click is coming (see onMapContextMenu). */
let touchGestureActive = false;

/**
 * Focus-mode activation: a DELIBERATE single tap on empty map only.
 *  - pan/drag: movement over 10px between down and up cancels
 *  - pinch-zoom: a second pointer or wheel cancels
 *  - taps on huts/markers/controls: ignored (cursor check + closest())
 *  - double-tap (zoom): the second tap inside 450ms cancels
 * The 500ms timer keeps the double-tap guard after a clean tap.
 */
const tapDown = { x: 0, y: 0, t: 0, active: false };

function cancelPendingTap(): void {
  // NOTE: does NOT clear `touchGestureActive` — this runs at pointerdown
  // on paths where the finger stays pressed (panel rail open, second
  // finger) and the 500 ms long-press can still fire. The flag is
  // re-evaluated on every pointerdown and cleared on pointerup (review
  // finding: clearing it here disarmed the swallow for long-presses
  // started while an overlay rail was open).
  tapDown.active = false;
  if (focusTapTimer) {
    clearTimeout(focusTapTimer);
    focusTapTimer = null;
  }
}

function onMapPointerDown(ev: MouseEvent): void {
  // Any new gesture expires a pending long-press click-swallow first,
  // on EVERY pointer type (desktop mouse included) — a long-press
  // cancelled into a drag never releases its click, and the next click
  // belongs to a new gesture.
  whatsHereGesture.pointerDown();
  const pointerType = (ev as unknown as { pointerType?: string }).pointerType;
  // Touch-alive tracking at ANY width (the swallow discriminator below)
  // comes before the mobile-only focus-tap tracking. Pens deliver touch
  // events too (MapLibre's long-press timer runs for them) — count them
  // as touch here so their release click is swallowed as well.
  touchGestureActive = pointerType === 'touch' || pointerType === 'pen';
  if (!isMobileMap.value) return;
  if (pointerType !== 'touch') return; // desktop has the explicit button
  if ((ev.target as HTMLElement).closest(NON_MAP_TAP_SELECTOR)) return;
  // A tap that CLOSES an open panel (expanded overlay / basemap rail) is
  // consumed — it must not also enter focus mode.
  if (document.querySelector('.wd-ovl__box--expanded, .wd-bm__rail')) {
    cancelPendingTap();
    lastMapTapAt = 0;
    return;
  }
  const canvas = mapDiv.value?.querySelector('canvas');
  if (canvas && canvas.style.cursor === 'pointer') return;

  // second finger = pinch, not a tap
  if (tapDown.active) {
    cancelPendingTap();
    return;
  }
  tapDown.x = ev.clientX;
  tapDown.y = ev.clientY;
  tapDown.t = Date.now();
  tapDown.active = true;
}

function onMapPointerMove(ev: MouseEvent): void {
  if (!tapDown.active) return;
  if (Math.hypot(ev.clientX - tapDown.x, ev.clientY - tapDown.y) > 10) {
    cancelPendingTap(); // it's a pan
  }
}

/** True when an INTERACTIVE layer claims the tap at the point (canvas
 *  features — the cursor check only helps mouse; touch never hovers).
 *  Consults the interactive-layer registry with the same per-layer zoom
 *  gates as the click handlers: a tap no layer will handle falls through
 *  and toggles focus mode instead (no dead taps, e.g. hitting a hut
 *  symbol zoomed out). */
function tapHitsInteractiveLayer(x: number, y: number): boolean {
  const map = mapRef.map;
  if (!map) return false;
  return tapTargetsInteractiveLayer(map, x, y);
}

function onMapPointerUp(): void {
  touchGestureActive = false;
  if (!tapDown.active) return;
  tapDown.active = false;
  const now = Date.now();
  // Taps an interactive layer will handle — never focus mode
  if (tapHitsInteractiveLayer(tapDown.x, tapDown.y)) {
    lastMapTapAt = 0;
    cancelPendingTap();
    return;
  }
  // Popup open: a non-interactive tap only closes the popup (owner
  // 2026-11-01: "when open and i click outside it should only close the
  // popup, not toggle the focus mode"). The click handler's ±10px
  // tolerance box can find a target the exact-point guard misses — so
  // ANY tap while a popup is open suppresses the focus-mode toggle.
  if (selectionStore.popupTarget) {
    lastMapTapAt = 0;
    cancelPendingTap();
    return; // the click handler will fire and close the popup
  }
  // too slow = long-press, not a tap
  if (now - tapDown.t > 400) {
    cancelPendingTap();
    return;
  }

  if (now - lastMapTapAt < 350) {
    // Second tap of a double-tap (zoom intent):
    lastMapTapAt = 0;
    cancelPendingTap();
    if (mapFocus.value && now - lastFocusToggleAt < 900) {
      setMapFocus(false);
    }
    return;
  }
  lastMapTapAt = now;
  if (focusTapTimer) {
    clearTimeout(focusTapTimer);
    focusTapTimer = null;
  }
  focusTapTimer = setTimeout(() => {
    focusTapTimer = null;
    setMapFocus(!mapFocus.value);
  }, 250);
}

onMounted(() => {
  const el = mapDiv.value;
  if (!el) return;
  el.addEventListener('pointerdown', onMapPointerDown);
  el.addEventListener('pointermove', onMapPointerMove);
  el.addEventListener('pointerup', onMapPointerUp);
  el.addEventListener('pointercancel', cancelPendingTap);
  el.addEventListener('wheel', cancelPendingTap, { passive: true });
  // Safety net: if a dblclick DOES arrive, treat it the same way
  el.addEventListener('dblclick', () => {
    lastMapTapAt = 0;
    cancelPendingTap();
    if (mapFocus.value && Date.now() - lastFocusToggleAt < 900) {
      setMapFocus(false);
    }
  });
});

/** Mobile uses an OWNED attribution chip (`.wd-attrib`, appended to
 *  <body>) because MapLibre's markup is unreachable there — the PE-none
 *  control container skips fixed children in hit-testing and its own CSS
 *  fights ours. Desktop shows MapLibre's native chip.
 *  Runs at map load AND on every crossing of the mobile boundary, so a
 *  landscape-loaded phone picks the chip up when rotating to portrait
 *  (and drops it again back on desktop). Idempotent in all four states. */
function syncAttributionChip(): void {
  const chip = document.querySelector('.wd-attrib');
  const original = document.querySelector('.maplibregl-ctrl-attrib');
  if (isMobileMap.value) {
    if (!original) return;
    if (chip) {
      // Refresh the copy: MapLibre populates/updates the inner text on
      // style changes, so a chip created before the first styledata (or
      // before a basemap switch) would otherwise show empty/stale text.
      const text = chip.querySelector('.wd-attrib__text');
      const source = original.querySelector('.maplibregl-ctrl-attrib-inner');
      if (text && source) text.innerHTML = source.innerHTML;
      return;
    }
    (original as HTMLElement).style.display = 'none';
    const newChip = document.createElement('button');
    newChip.type = 'button';
    newChip.className = 'wd-attrib';
    newChip.setAttribute('aria-label', 'Attribution');
    // Icon: a plain italic "i" — the circle is the chip itself (CSS)
    newChip.innerHTML =
      '<span class="wd-attrib__i"><span class="wd-attrib__info">i</span><svg class="wd-attrib__close" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg></span>' +
      '<span class="wd-attrib__text">' +
      (original.querySelector('.maplibregl-ctrl-attrib-inner')?.innerHTML ?? '') +
      '</span>';
    newChip.addEventListener('click', ev => {
      ev.stopPropagation();
      newChip.classList.toggle('wd-attrib--open');
    });
    document.body.appendChild(newChip);
  } else if (chip) {
    chip.remove();
    if (original) (original as HTMLElement).style.display = '';
  }
}

// Keep the swap in sync across the boundary after load (rotation, window
// resize). Initial state comes from the map-load path below.
watch(isMobileMap, () => syncAttributionChip());

/** MapLibre mixes the <details> `open` ATTRIBUTE with its
 *  `maplibregl-compact-show` class — they desync (starts expanded, close
 *  taps stop working). We own the state: sync BOTH on every toggle.
 *  Taps never reach focus mode (the .maplibregl-ctrl guard matches). */
function collapseAutoExpandedAttribution(): void {
  window.setTimeout(() => {
    document.querySelectorAll('.maplibregl-ctrl-attrib').forEach(el => {
      const details = el as unknown as {
        open: boolean;
        removeAttribute: (n: string) => void;
      };
      // collapsed start — clear BOTH signals
      details.open = false;
      details.removeAttribute('open');
      el.classList.remove('maplibregl-compact-show');
    });
    syncAttributionChip();
  }, 800);
}

function onMapStyledata(e: MglEvent<'styledata'>) {
  //$q.loadingBar.start();
  console.debug('[onMapStyledata] Style data changed event', e);
}
</script>
<style lang="scss">
//@import 'vue-maplibre-gl/dist/vue-maplibre-gl.css';

// Map wrapper backdrop: fills any area not covered by map tiles (e.g.
// while the first style loads) so the map never flashes transparent.
.wd-map-fill .maplibregl-map {
  background-color: #f6f9f7;
}

// Non-WebGL fallback: the Leaflet container (the fallback component's
// root div — Leaflet adds .leaflet-container to it) rides the same
// reveal choreography as the MapLibre canvas above.
.wd-map-fill .wd-fallback-map {
  background-color: #f6f9f7;
  opacity: 0;
  filter: blur(14px);
  transition:
    opacity 0.32s ease-out,
    filter 0.9s cubic-bezier(0.25, 1, 0.5, 1);
}

.wd-map-fill--rendered .wd-fallback-map {
  opacity: 1;
  filter: blur(0);
}

.wd-map-fill--settled .wd-fallback-map {
  filter: none;
  transition: none;
}

// Reveal choreography (owner spec, ~900ms total):
//   1. map fades in while BLURRED (opacity 0→1 over 320ms)
//   2. the blur resolves (blur(14px)→0 over 900ms)
//   3. the splash clears last (surface gone by ~900ms, see WdMapLoader)
// The map MUST reach opacity 1 BEFORE the splash starts fading
// (splash fade is delayed to match): two half-transparent layers
// stacked let the white page bleed through — visible behind the hut
// sheet's corner radius on mobile (owner-reported).
.wd-map-fill .maplibregl-map {
  opacity: 0;
  filter: blur(14px);
  transition:
    opacity 0.32s ease-out,
    filter 0.9s cubic-bezier(0.25, 1, 0.5, 1);
}

.wd-map-fill--rendered .maplibregl-map {
  opacity: 1;
  filter: blur(0);
}

.wd-map-fill--settled .maplibregl-map {
  filter: none;
  transition: none;
}

@media (prefers-reduced-motion: reduce) {
  .wd-map-fill .maplibregl-map {
    filter: none;
    transition: opacity 0.3s ease-out;
  }

  .wd-map-fill .wd-fallback-map {
    filter: none;
    transition: opacity 0.3s ease-out;
  }
}

.maplibregl-control-container {
  // from https://github.com/quasarframework/quasar/blob/dev/ui/src/components/layout/QLayout.sass .q-body--layout-animate .q-page-sticky
  //@extend .q-body--layout-animate, .q-page-sticky; // not found
  position: fixed;
  top: v-bind(top);
  left: v-bind(left);
  bottom: v-bind(bottom);
  right: v-bind(right);
  pointer-events: none;
  transition:
    transform $drawer-duration $drawer-transition,
    left $drawer-duration $drawer-transition,
    right $drawer-duration $drawer-transition,
    top $drawer-duration $drawer-transition,
    bottom $drawer-duration $drawer-transition !important;
}

//.maplibregl-ctrl-top-left {
//  pointer-events: all;
//}
</style>
<template>
  <!-- @map:render="onMapRender" -->
  <q-no-ssr>
    <div ref="mapDiv" class="wd-map-fill" :class="{ 'wd-map-fill--rendered': mapRendered }">
      <MglMap
        v-if="webglSupported"
        @map:load="onMapLoad"
        @map:error="onMapError"
        @map:styledata="onMapStyledata"
        :hash="isHashMode ? false : 'map'"
        :map-style="initialMapStyle"
        :zoom="mapZoom"
        :bearing-snap="15"
        :center="mapCenter"
        :attribution-control="false"
        :min-zoom="MAP_MIN_ZOOM"
        :render-world-copies="false"
        :max-pitch="0"
        :pitch-with-rotate="false"
        :touch-pitch="false"
        :validate-style="validateStyle"
        :pixel-ratio="initialMapProfile.pixelRatio"
        :fade-duration="initialMapProfile.fadeDuration"
        :max-tile-cache-size="initialMapProfile.maxTileCacheSize"
      >
        <!-- ── Map controls (v2 clean layout) ──────────────────────────── -->
        <!-- Overlay strip lives OUTSIDE the maplibre-only subtree (after
             the renderer branches below): BOTH maps share ONE overlay
             menu + basemap rail. See the shared <q-page-sticky> after
             WdFallbackMapView. -->

        <!-- Zoom slider: focus mode only on mobile (left edge) -->
        <WdZoomSlider />

        <!-- A picked cluster member's highlight before its tile symbol
             exists (selection-beacon.ts): blind to taps, never a camera
             move, dropped the moment the symbol is placed. -->
        <WdSelectionBeacon
          v-if="beaconView"
          :location="beaconView.location"
          :color="beaconView.color"
          :icon-url="beaconView.iconUrl"
        />

        <!-- Focus (fullscreen) toggle: desktop always visible below the
             top-right nav cluster; mobile only visible IN focus mode -->
        <button
          class="wd-focus-toggle"
          :class="{ 'wd-focus-toggle--active': mapFocus }"
          :aria-label="mapFocus ? 'Exit focus mode' : 'Focus mode'"
          @click.stop="setMapFocus(!mapFocus)"
        >
          <svg
            v-if="!mapFocus"
            width="18"
            height="18"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2"
            stroke-linecap="round"
          >
            <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
          </svg>
          <svg
            v-else
            width="20"
            height="20"
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            stroke-width="2.4"
            stroke-linecap="round"
          >
            <path d="M6 6l12 12M18 6L6 18" />
          </svg>
        </button>

        <!-- Top-right: GPS + compass (desktop zoom too) -->
        <MglGeolocateControl :position="isMobileView() ? 'bottom-left' : 'top-right'" />
        <MglNavigationControl
          :show-zoom="!isMobileView()"
          :position="isMobileView() ? 'bottom-left' : 'top-right'"
        />

        <!-- Scale: mobile top-center, desktop bottom-left -->
        <MglScaleControl :position="isMobileView() ? 'top-left' : 'bottom-left'" />

        <!-- Attribution: mobile compact ⓘ bottom-left above the GPS cluster;
             desktop full text bottom-left above the scale -->
        <MglAttributionControl v-if="isMobileView()" position="bottom-left" :compact="true" />
        <MglAttributionControl v-else position="bottom-left" :compact="false" />
        <!-- <MglGeoJsonSource
      source-id="wd-bookings"
      :data="hutStore.bookingsGeojson"
      :buffer="512"
      :tolerance="0.7"
      promote-id="slug"
    > -->
        <!-- <MglCircleLayer
        layer-id="wd-bookings-huts"
        :paint="hutsOccupationLayerPaint"
        before="wd-huts"
      ></MglCircleLayer> -->
        <!-- </MglGeoJsonSource> -->
        <!-- <MglGeoJsonSource
      source-id="wd-huts"
      :data="hutjson"
      :buffer="512"
      :tolerance="0.7"
      promote-id="slug"
    > -->
        <!-- <MglSymbolLayer
        @click.prevent="onHutLayerClick"
        @mouseenter="onLayerEnter"
        @mouseleave="onLayerLeave"
        :layout="hutsLayerLayout"
        :paint="hutsLayerPaint"
        layer-id="wd-huts"
        :before="basemapStore.getBasemap()?.layers.ways.before"
      ></MglSymbolLayer> -->
        <!-- </MglGeoJsonSource> -->
      </MglMap>
      <!-- Non-WebGL fallback (POC): Leaflet + clustered hut dots. Reveals
           through the same choreography (splash out, chrome in) once the
           fallback map is initialized. -->
      <WdFallbackMapView v-else @ready="onFallbackReady" />

      <!-- ── Shared control strip (hoisted out of the MglMap slot) ──────
           Renders in BOTH modes so the Leaflet fallback gets THE SAME
           overlay menu (one component, not a twin). The basemap control
           stays MapLibre-only — the fallback ships its own raster
           basemap switch (.wd-fb-bm, same corner). In fallback mode the
           strip is lifted above that chip (48px + 4px column gap),
           mirroring the maplibre column's overlay-above-basemap layout.
           Focus-mode CSS (body.wd-map-focus .wd-map-ctl-sticky) applies
           unchanged in both modes; the sticky is position:fixed, so its
           tree position only affects stacking — it follows the map
           containers in DOM order and wins ties. -->
      <q-page-sticky
        position="bottom-right"
        :offset="webglSupported ? [12, 14] : [12, 66]"
        class="wd-map-ctl-sticky"
      >
        <div class="wd-map-ctl-col">
          <WdOverlayControl :renderer-profile="webglSupported ? 'full' : 'subset'" />
          <WdBasemapControl v-if="webglSupported" />
        </div>
      </q-page-sticky>
      <!-- Translucent footer shade (native app): keeps the attribution
           zone readable over the map while the map stays visible
           through it. Rendered always, hidden outside capacitor via CSS. -->
      <div class="map-footer-shade" aria-hidden="true"></div>
    </div>
  </q-no-ssr>
</template>

<style lang="scss">
// Native app navigation bar zone overlay: a gradient that helps
// the nav bar icons read over map content. Uses BOTH the system
// theme media queries AND the app body classes as fallback (Samsung
// WebView doesn’t reliably support prefers-color-scheme).
body.capacitor .map-footer-shade {
  display: block;
  position: absolute;
  left: 0;
  right: 0;
  bottom: 0;
  z-index: 1;
  pointer-events: none;
  height: calc(var(--q-safe-area-inset-bottom, env(safe-area-inset-bottom, 0px)) + 12px);
  // Fallback: always show a dark gradient (works in both themes,
  // overridden by the media queries below when they match)
  background: linear-gradient(to top, rgba(0, 0, 0, 0.6), rgba(0, 0, 0, 0.2) 50%, transparent);
}

// System dark: dark gradient
@media (prefers-color-scheme: dark) {
  body.capacitor .map-footer-shade {
    background: linear-gradient(to top, rgba(0, 0, 0, 0.7), rgba(0, 0, 0, 0.3) 50%, transparent);
  }
}

// System light: light gradient
@media (prefers-color-scheme: light) {
  body.capacitor .map-footer-shade {
    background: linear-gradient(
      to top,
      rgba(255, 255, 255, 0.7),
      rgba(255, 255, 255, 0.3) 50%,
      transparent
    );
  }
}
</style>
