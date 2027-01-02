import { defineStore } from 'pinia';
import { reactive, watch } from 'vue';
import { Notify } from 'quasar';
import { BasemapSwitchItem } from '@stores/map/utils/interfaces';
import { useMap } from '@indoorequal/vue-maplibre-gl';
//import type { Emitter } from 'mitt';
import { storageGet, storageSet } from '@services/storage';
import { trackWhenUmamiReady } from '@services/analytics';
import { bootMark, bootDebug } from '@services/boot-timeline';
import { getGPUTier } from '@pmndrs/detect-gpu';
import { useOverlayStore } from './overlay-store';
import { withOverlayMinZoom } from './utils/map-constants';
import {
  hideReplacedPresence,
  presenceFamilies,
  presenceVisibility,
  resolveOverlayAnchor,
  type PresenceOwner,
} from './utils/basemap-presence';
import {
  withCountryFallback,
  isCenterInBbox,
  COUNTRY_BASEMAP_MIN_ZOOM,
} from './utils/country-fallback';
import { StyleSpecification } from 'maplibre-gl';
import { i18n, currentLocale } from '@services/locale';
import { forcedGpuTier } from '@services/gpu-override';
import { isOutdoorStyle, setupOutdoorContours } from '@services/outdoorContours';
import {
  attachStagedEnhancements,
  attachStagedSprites,
  stageStyleEnhancements,
  type StagedEnhancements,
  type StagedStyle,
} from '@services/outdoor-staging';
import {
  absolutizeStyleUrl,
  clearMapCatalogCache,
  DEFAULT_BASEMAP_SLUG,
  fetchMapCatalog,
  fetchMapStyle,
  gpuSpec,
  loadPersistedLayers,
  persistLayers,
  type MapCatalogLayer,
  type MapSpecTier,
} from '@services/map-catalog';
import {
  prewarmCatalogStyles,
  prewarmStyleAssets,
  prewarmStyleGlyphs,
} from '@services/map-prewarm';
import {
  LEGACY_BASEMAP_FALLBACKS,
  RENAMED_BASEMAP_SLUGS,
  mapCatalogBasemap,
} from './utils/catalog-mapping';
import { whenMapIdle, type IdleMapLike } from './utils/idle-apply';
import {
  classifyGpuTier,
  isMeasuredTier,
  probeFirstTier,
  probeFirstVerdict,
  readGpuHardwareSignals,
  resolveGpuTier,
  type GpuTierResult,
} from './utils/gpu-tier';
// Re-exported for the existing importers (WdMapView, the specs) — the
// tier vocabulary moved to utils/gpu-tier.ts with the hardware probe.
export {
  classifyGpuTier,
  mapProfileForTier,
  type GpuTierClass,
  type MapRenderProfile,
} from './utils/gpu-tier';
// NOTE: whenIdle is no longer imported here — the catalog style wave
// fired at boot idle exactly when the map's first render runs and
// starved it (see the catalog warm-up comment in runBasemapInit).

/** detect-gpu's tier-list download has no built-in timeout; the
 *  deadline keeps a hung CDN from holding the boot. On timeout the
 *  race resolves the capable "detection failure" tier (tier < 0 — same
 *  precedent as mapProfileForTier's failure branch) and `onTimeout`
 *  lets the caller mark the outcome (never cached). */
const GPU_DETECT_TIMEOUT_MS = 3500;
async function detectGpuWithDeadline(onTimeout: (timedOut: true) => void): Promise<GpuTierResult> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const tier = await Promise.race([
    getGPUTier(),
    new Promise<GpuTierResult>(resolve => {
      timer = setTimeout(() => {
        onTimeout(true);
        resolve({ tier: -1, type: 'FALLBACK' });
      }, GPU_DETECT_TIMEOUT_MS);
    }),
  ]);
  clearTimeout(timer);
  return tier;
}

/** The benchmark table for a PROBE-FIRST boot, fetched off the critical
 *  path (perf/first-visit-boot). Only a MEASURED result is cached — a
 *  benchmarked or blocklisted GPU is a statement about the hardware the
 *  probe cannot make (tier 1 vs 3); an unidentified GPU keeps the probe
 *  verdict the boot already wrote, a failed table fetch retries next
 *  visit (like the timeout). Never touches the live session: the map
 *  booted on the probe's tier and stays there. */
async function detectGpuInBackground(
  hardware: ReturnType<typeof readGpuHardwareSignals>,
  now: number
): Promise<void> {
  let timedOut = false;
  const detected = await detectGpuWithDeadline(() => {
    timedOut = true;
  });
  if (timedOut) {
    bootDebug('background benchmark table timed out — probe verdict stays cached');
    return;
  }
  const resolved = resolveGpuTier(detected, hardware);
  if (!isMeasuredTier(resolved.gpuTier.type)) {
    bootDebug(`background benchmark table: GPU unidentified (${detected.type})`);
    return;
  }
  // Same as the old inline flow, which cached a fresh detection before
  // the ?gpuTier= override applied: the override shapes THIS session only.
  storageSet('gpuTier', resolved.gpuTier);
  storageSet('gpuTierTime', now);
  bootDebug(
    `background benchmark table: measured tier ${resolved.gpuTier.tier}` +
      ` (${resolved.gpuTier.type}) cached for the next visit — this session keeps the probe's tier`
  );
}

/** Compute absolute glyph/sprite URLs for a style, relative to the
 * style's own URL. With setStyle(..., { transformStyle }) MapLibre loses
 * the style-URL context — relative URLs then resolve against the PAGE
 * base and 404 under subpath deploys (PR previews), which silently
 * killed the settlement-dot sprite and left labels at the mercy of the
 * service-worker cache. Non-mutating: the parsed style object may be
 * frozen by MapLibre. */
function absoluteStyleAssets(
  style: { glyphs?: unknown; sprite?: unknown },
  styleUrl: string
): { glyphs?: unknown; sprite?: unknown } {
  let base: URL;
  try {
    base = new URL(styleUrl, document.baseURI);
  } catch {
    return {};
  }
  const abs = (url: string) => {
    try {
      // URL() percent-encodes the {fontstack}/{range} template tokens —
      // MapLibre's style validator requires them verbatim
      return new URL(url, base).href.replaceAll('%7B', '{').replaceAll('%7D', '}');
    } catch {
      return url;
    }
  };
  const out: { glyphs?: unknown; sprite?: unknown } = {};
  if (typeof style.glyphs === 'string') out.glyphs = abs(style.glyphs);
  if (typeof style.sprite === 'string') out.sprite = abs(style.sprite);
  else if (Array.isArray(style.sprite)) {
    out.sprite = style.sprite.map(entry =>
      typeof entry === 'string' ? abs(entry) : { ...entry, url: abs(entry.url) }
    );
  }
  return out;
}

/** Probe a style URL's reachability (e.g. a MapTiler-hosted style with
 *  a possibly suspended key). Returns the response, or null on network
 *  errors — callers keep the configured basemap in that case. */
async function probeStyleUrl(styleUrl: string): Promise<Response | null> {
  try {
    return await fetch(styleUrl);
  } catch {
    return null;
  }
}

/** Fetch a style URL into a staged (base-only) style object when it
 *  carries deferrable enhancements. Returns null when the fetch fails
 *  (callers then apply the URL as-is) or when the style has nothing
 *  worth staging (satellite/topo/raster styles). */
async function prepareStagedStyle(style: StyleSpecification | string): Promise<StagedStyle | null> {
  const styleObject = typeof style === 'string' ? await loadStyleObject(style) : style;
  if (!styleObject) return null;
  const staged = stageStyleEnhancements(styleObject);
  // Prewarm ONLY the staged-out assets (perf/map-boot, 2026-10-31
  // profiling): the base style's TileJSONs/sprites are fetched by
  // MapLibre the moment the style applies — warming them here just
  // raced those loads with duplicate in-flight requests. The DEFERRED
  // set (terrain DEM, contours, pattern sprites) attaches after the
  // first render; warming it now means the attach reads HTTP-cache
  // hits instead of adding a late network wave. */
  if (staged) {
    prewarmStyleAssets({
      version: 8,
      sources: staged.deferred.sources,
      layers: [],
      sprite: staged.deferred.sprites,
    });
  }
  // Font stacks: warm the INITIAL style's glyph PBFs (label layers) so
  // they load in parallel with the tile wave instead of after the first
  // symbol render — see prewarmStyleGlyphs for the measured motivation.
  // (perf/first-visit-boot re-measured this on Slow 4G: a symbol tile's
  // FIRST parse blocks on its glyph ranges inside the worker — the tile
  // is not 'loaded' until they arrive — so the ranges must be in cache
  // when the tiles parse; without the warm the late ranges (256-511 for
  // Barlow Italic/Regular) started only after the tiles landed and cost
  // 1.6 s. Keep the warm.)
  prewarmStyleGlyphs(staged ? staged.initial : styleObject);
  return staged;
}

/** Fetched default-basemap style object, shared by every country-basemap
 *  composition (cached for the session — the style changes at most when
 *  the backend bumps the layer's `modified`, which revalidates via ETag). */
let defaultStylePromise: Promise<StyleSpecification | null> | null = null;

/** Fetch a style URL into an object (assets resolved against the URL).
 *  Returns null on failure — callers degrade to the unmerged style.
 *  Freshness lives in the immutable `&v=` URLs (backend #434): a warm
 *  boot's fetch is a browser disk-cache hit, so the retired localStorage
 *  SWR cache added nothing (owner decision 2026-10 — dropped). */
async function loadStyleObject(styleUrl: string): Promise<StyleSpecification | null> {
  try {
    return await fetchStyleObject(styleUrl);
  } catch (error) {
    console.warn(`[basemap] Style fetch failed (${styleUrl}):`, error);
    return null;
  }
}

/** Fetch + absolutize one style document (no asset prewarm here —
 *  see prepareStagedStyle: warming the FULL style's TileJSONs/sprites
 *  raced MapLibre's own loads of the same URLs, and the base sources
 *  need no warming at all since the renderer fetches them the moment
 *  the style applies. Only the staged-OUT assets benefit from an early
 *  warm — they attach after the first render, off the critical path). */
async function fetchStyleObject(styleUrl: string): Promise<StyleSpecification> {
  // Through the shared style cache: the app-boot prefetch
  // (services/boot-prefetch) already holds the default basemap's
  //  document under its version-less URL — fetchMapStyle adopts it.
  const styleObj = await fetchMapStyle(styleUrl);
  bootMark('style-fetched');
  return resolveStyleForMap(styleObj, styleUrl);
}

function resolveStyleForMap(styleObj: StyleSpecification, styleUrl: string): StyleSpecification {
  const resolved = {
    ...styleObj,
    ...absoluteStyleAssets(styleObj, styleUrl),
  } as StyleSpecification;
  // Glyph prewarm on EVERY style application — boot AND basemap
  // switches (review finding: the boot-only placement inside
  // prepareStagedStyle left switches with the serial glyph-fetch delay
  // this prewarm was introduced to eliminate on cold glyph cache).
  prewarmStyleGlyphs(resolved);
  return resolved;
}

/** Late-bound accessor for the reactive basemap list (set by the store
 *  once the array exists — loadDefaultStyleObject below reads it). */
let activeBasemapList: () => BasemapSwitchItem[] = () => [];

/** The DEFAULT basemap's style object (wd-outdoor-base-mtk) — the world
 *  fallback merged beneath country basemaps (see country-fallback.ts).
 *  Prefers the active list's style URL (catalog-served after the backend
 *  cutover, Martin-served before it). */
function loadDefaultStyleObject(): Promise<StyleSpecification | null> {
  if (!defaultStylePromise) {
    const source = activeBasemapList().find(b => b.name === DEFAULT_BASEMAP_NAME)?.style;
    const url = typeof source === 'string' && source ? source : '';
    if (!url) return Promise.resolve(null);
    defaultStylePromise = loadStyleObject(url);
  }
  return defaultStylePromise;
}

const t = i18n.global.t;

/** The default world basemap — also the fallback composed beneath
 *  country basemaps (see country-fallback.ts). Backend PR #292 moved
 *  the default to the hill variant (client raster-dem relief, per
 *  user decision); the fallback is its OpenFreeMap twin. */
const DEFAULT_BASEMAP_NAME = DEFAULT_BASEMAP_SLUG;

// ── Tier-adaptive render profile ─────────────────────────────────────────
// The tier vocabulary (classifyGpuTier, mapProfileForTier, the software-
// renderer names) and the hardware probe for GPUs detect-gpu cannot
// identify live in utils/gpu-tier.ts (pure, store-free, unit-tested
// without booting the map) and are re-exported from the import block
// above for the existing importers (WdMapView, the specs).
// Keyless plain OSM raster (tile.openstreetmap.org) — style for the weak-GPU
// raster variant of "Switzerland Topo Light". Deliberately NOT MapTiler
// raster tiles: those are key-metered and exhausted the free quota —
// weak-GPU devices must never touch MapTiler.
function getImageUrl(name: string): string {
  return new URL(`/src/assets/wodore-design/map/switch/${name}`, import.meta.url).href;
}
export const useBasemapStore = defineStore('basemap', () => {
  const mapRef = useMap();
  const overlayStore = useOverlayStore(); // Import overlay store to get layer metadata

  function getBasemap(): BasemapSwitchItem | undefined {
    for (const basemapItem of basemaps) {
      if (basemapItem.active) {
        return <BasemapSwitchItem>(basemapItem as unknown);
      }
    }
    return undefined;
  }

  /** Resolve once the MglMap component has registered its MapLibre
   *  instance in the vue-maplibre-gl registry (mapRef.map). The store
   *  initializes during page setup — before MglMap mounts — so a startup
   *  setBasemap call would otherwise find no map and silently no-op:
   *  the default basemap stayed "selected" while the map kept the empty
   *  initial style (blank map until a manual basemap switch). */
  function waitForMap(timeoutMs = 15_000): Promise<boolean> {
    if (mapRef.map) return Promise.resolve(true);
    let timer: ReturnType<typeof setTimeout> | undefined;
    return new Promise(resolve => {
      const stop = watch(
        () => mapRef.map,
        map => {
          if (!map) return;
          if (timer !== undefined) clearTimeout(timer);
          stop();
          resolve(true);
        },
        { immediate: true }
      );
      timer = setTimeout(() => {
        stop();
        resolve(false);
      }, timeoutMs);
    });
  }

  // ── Country basemap bbox visibility ─────────────────────────────────
  // Layer ids of the ACTIVE merged country style; a moveend watcher flips
  // visibility between the country raster (inside the bbox at country
  // zoom) and the default world fallback (everything else). See
  // country-fallback.ts.
  let countryLayerIds: string[] = [];
  let fallbackLayerIds: string[] = [];
  let countryBbox: [number, number, number, number] | undefined;
  let countryMinZoom = COUNTRY_BASEMAP_MIN_ZOOM;
  let lastCountryVisible: boolean | undefined;
  let lastFallbackVisible: boolean | undefined;
  let countryWatcherRegistered = false;

  function registerCountryVisibilityWatcher(): void {
    if (countryWatcherRegistered) return;
    countryWatcherRegistered = true;
    mapRef.map?.on('moveend', syncCountryFallbackVisibility);
  }

  function syncCountryFallbackVisibility(): void {
    const map = mapRef.map;
    if (!map || countryBbox === undefined) return;
    if (countryLayerIds.length === 0 && fallbackLayerIds.length === 0) return;
    const center = map.getCenter();
    const inBbox = isCenterInBbox([center.lng, center.lat], countryBbox);
    const countryVisible = inBbox;
    const fallbackVisible = !inBbox || map.getZoom() < countryMinZoom;
    let changed = false;
    if (countryVisible !== lastCountryVisible) {
      for (const id of countryLayerIds) {
        if (map.getLayer(id)) {
          map.setLayoutProperty(id, 'visibility', countryVisible ? 'visible' : 'none');
        }
      }
      lastCountryVisible = countryVisible;
      changed = true;
    }
    if (fallbackVisible !== lastFallbackVisible) {
      for (const id of fallbackLayerIds) {
        if (map.getLayer(id)) {
          map.setLayoutProperty(id, 'visibility', fallbackVisible ? 'visible' : 'none');
        }
      }
      lastFallbackVisible = fallbackVisible;
      changed = true;
    }
    // The sweep sets EVERY default-basemap layer visible — the composed
    // presence layers included. Re-apply the always-replace contract so
    // an active overlay's family stays replaced across the transition.
    if (changed) syncPresenceVisibility();
  }

  /** Always-replace contract on the LIVE style (backend #506, see
   *  utils/basemap-presence.ts): every basemap-owned presence layer
   *  (`wd-basemap-<family>-*`) is hidden while an overlay of its family
   *  is active and visible otherwise. Idempotent — the overlay control
   *  runs it after every toggle/group switch, the country-fallback sweep
   *  after its own visibility pass. Basemap switches are covered by
   *  transformStyle baking the same state into the new document. */
  function syncPresenceVisibility(): void {
    const map = mapRef.map;
    if (!map) return;
    // SAFETY: overlays is the reactive OverlaySwitchItem[]; the widened
    // cast reads name/catalogSlug/active only (TS2589, same as the other
    // casts in this file).
    const families = presenceFamilies(overlayStore.overlays as unknown as PresenceOwner[]);
    if (families.length === 0) return;
    // Beneath a country raster the default basemap is switched off as a
    // whole (country-fallback.ts): presence layers the sweep keeps
    // hidden stay hidden — "restoring" them would only flash through
    // while the raster tiles load.
    const hiddenByCountry = lastFallbackVisible === false ? fallbackLayerIds : [];
    // a style swap MapLibre cannot diff rebuilds the style object:
    // getStyle() is undefined until the new one is loaded
    const style = map.getStyle();
    if (!style) return;
    for (const layer of style.layers) {
      const visibility = presenceVisibility(layer.id, families);
      if (visibility === undefined) continue;
      if (visibility === 'visible' && hiddenByCountry.includes(layer.id)) continue;
      // Only layers that actually change: an untouched style carries no
      // explicit visibility on its presence layers — keep it that way
      // (no layout write, no re-render) for families that are simply off.
      if ((map.getLayoutProperty(layer.id, 'visibility') ?? 'visible') === visibility) continue;
      map.setLayoutProperty(layer.id, 'visibility', visibility);
    }
  }

  /** Select a basemap. `persist=false` switches without saving the
   * selection — used by the automatic MapTiler-auth fallback so the next
   * session retries the user's chosen basemap instead of starting on the
   * fallback. */
  // Anchors of the basemap currently being applied — transformStyle runs
  // during setStyle, before the active flags flip, so getBasemap() would
  // still return the PREVIOUS basemap there (see setBasemap).
  let composingLayers: BasemapSwitchItem['layers'] | undefined;

  // One staging attempt per session (perf/staged-map-load): only the
  // FIRST basemap apply loads base-first; every later apply is complete.
  let stagingAttempted = false;

  /** Attach deferred style enhancements (terrain stack, pattern
   *  sprites) once the staged base style has rendered — the map goes
   *  idle after its first complete render, and THAT is when the DEM /
   *  contour / texture requests may start loading off the critical
   *  path. A safety timer also fires for never-idle maps (slow or
   *  erroring tiles). Idempotent at every level. */
  function scheduleStagedAttach(deferred: StagedEnhancements, basemapName: string): void {
    const map = mapRef.map;
    if (!map) return;
    map.once('style.load', () => {
      const attach = () => {
        // Basemap switched while the base rendered — the new basemap
        // owns the style now; the staged parts are stale.
        if (getBasemap()?.name !== basemapName) return;
        // The map may have been unmounted (route left) while the timer
        // waited — calls on a removed Map throw.
        try {
          attachStagedEnhancements(map, deferred);
        } catch {
          /* map gone — nothing to attach */
        }
        // Heavy sprite packs (nature/water, ~2.3 MB @2x): their icons
        // only draw at deep zoom — attach on demand at zoom ≥ 13, with
        // a long-settle fallback so a static deep-zoom view still gets
        // them eventually (owner, 2026-10: "not needed for a first view").
        const SPRITE_ATTACH_MIN_ZOOM = 13;
        const SPRITE_ATTACH_SETTLE_MS = 6_000;
        const trySprites = () => {
          if (getBasemap()?.name !== basemapName) return;
          if ((map.getZoom() ?? 0) >= SPRITE_ATTACH_MIN_ZOOM) {
            try {
              attachStagedSprites(map, deferred);
            } catch {
              /* map gone */
            }
          } else {
            map.once('zoomend', trySprites);
          }
        };
        map.once('zoomend', trySprites);
        setTimeout(() => {
          // Same staleness guard as trySprites: a basemap swapped within
          // the settle window must not get the OLD basemap's sprites
          // attached (review finding — the closure-captured deferred
          // belongs to this basemap load only).
          if (getBasemap()?.name !== basemapName) return;
          try {
            attachStagedSprites(map, deferred);
          } catch {
            /* map gone */
          }
        }, SPRITE_ATTACH_SETTLE_MS);
      };
      map.once('idle', attach);
      setTimeout(() => {
        map.off('idle', attach);
        attach();
      }, 10_000);
    });
  }

  async function setBasemap(s: BasemapSwitchItem, force = false, persist = true): Promise<boolean> {
    const basemapStyle = getBasemap();
    if (basemapStyle !== undefined && s.name == basemapStyle.name && !force) {
      console.debug('Active baselayer is already set.');
      return false;
    }
    // Startup path: the map may not be mounted yet (the store initializes
    // before MglMap) — wait for it, otherwise every mapRef.map? call below
    // silently no-ops and the selected basemap never loads.
    if (!(await waitForMap())) {
      console.warn('[basemap-store] No map instance registered — basemap not applied:', s.name);
      return false;
    }
    // The outdoor basemap needs the dem-contour:// protocol registered
    // before MapLibre starts requesting contour tiles.
    if (isOutdoorStyle(s.style)) {
      void setupOutdoorContours();
    }
    // Weak GPUs: hide the second ambient-occlusion pass after the style
    // loads, when the served style still has one (older styles shipped two
    // ao passes; maplibre 5+ throws on unknown layer ids, so guard — the
    // current backend style no longer contains these layers at all).
    if (s.name === DEFAULT_BASEMAP_NAME && weakGpu) {
      mapRef.map?.once('style.load', () => {
        const layerIds: string[] = mapRef.map?.getStyle().layers.map(l => l.id) ?? [];
        if (layerIds.includes('relief_hillshade_ao_med')) {
          mapRef.map?.setLayoutProperty('relief_hillshade_ao_med', 'visibility', 'none');
        }
      });
    }
    // Weak GPUs: eliminate raster tile crossfade on all raster basemap
    // layers (the map-level fadeDuration:0 covers symbol fades; this
    // covers the raster transition).
    if (weakGpu) {
      mapRef.map?.once('style.load', () => {
        const map = mapRef.map;
        if (!map) return;
        map.getStyle()?.layers.forEach(layer => {
          if (layer.type === 'raster') {
            map.setPaintProperty(layer.id, 'raster-fade-duration', 0);
          }
        });
      });
    }

    // Country basemaps (CH/AT raster): compose the DEFAULT world basemap
    // beneath the country layers and gate the country layers by zoom +
    // bounding box — zooming out past country scale or panning outside
    // the bbox shows the default world map instead of blank space / open
    // ocean (see country-fallback.ts)
    let styleForMap: StyleSpecification | string = s.style;
    if (s.countryOnly) {
      const country = typeof s.style === 'string' ? await loadStyleObject(s.style) : s.style;
      const fallback = await loadDefaultStyleObject();
      if (country && fallback) {
        styleForMap = withCountryFallback(country, fallback, s.countryMinZoom);
        countryLayerIds = country.layers.map(l => l.id);
        fallbackLayerIds = fallback.layers.map(l => l.id);
        countryBbox = s.bbox;
        countryMinZoom = s.countryMinZoom ?? COUNTRY_BASEMAP_MIN_ZOOM;
        lastCountryVisible = undefined; // force re-apply after the swap
        lastFallbackVisible = undefined;
        registerCountryVisibilityWatcher();
        if (mapRef.map) {
          mapRef.map.once('style.load', syncCountryFallbackVisibility);
        }
      } else if (country) {
        // Fallback style unavailable (fetch failed) — country tiles alone
        styleForMap = country;
        countryLayerIds = [];
        fallbackLayerIds = [];
        countryBbox = undefined;
        countryMinZoom = COUNTRY_BASEMAP_MIN_ZOOM;
      }
    } else {
      countryLayerIds = [];
      fallbackLayerIds = [];
      countryBbox = undefined;
      countryMinZoom = COUNTRY_BASEMAP_MIN_ZOOM;
    }
    // ── Staged enhancement load (perf/staged-map-load) ──────────────
    // The FIRST style application of the session strips the terrain
    // stack (raster-DEM sources, hillshade/contour/relief layers) and
    // pattern-only sprite sets (e.g. the 2.3 MB maptoolkit nature
    // sprite) from the initial style: the base map renders first, the
    // deferred parts attach once the map goes idle after that first
    // render (owner guidance 2026-10: the first render may start
    // minimal). Only the boot apply stages — later applies (menu
    // switches, catalog refreshes, fallbacks) run in full.
    if (!stagingAttempted) {
      stagingAttempted = true;
      const staged = await prepareStagedStyle(styleForMap);
      if (staged) {
        styleForMap = staged.initial;
        scheduleStagedAttach(staged.deferred, s.name);
      }
    }
    /*
     * Use transformStyle to preserve custom layers/sources when switching basemaps
     * @see https://github.com/maplibre/maplibre-gl-js/issues/2587
     * Solution from: https://github.com/maplibre/maplibre-gl-js/issues/2587#issuecomment-1996106037
     */
    // transformStyle runs DURING setStyle — before the active flags below
    // flip — so it must resolve anchors from the basemap being APPLIED,
    // not from getBasemap() (still the previous one at that moment).
    composingLayers = s.layers;
    //mapRef.map?.style.setState(s.style, {
    mapRef.map?.setStyle(styleForMap, {
      diff: true,
      transformStyle: (previousStyle, nextStyle) => {
        // The returned object loses MapLibre's style-URL context — pin
        // relative glyph/sprite URLs to the style's own URL on every
        // return path (spread: the parsed style object may be frozen)
        const pin = (
          styleObj: Record<string, unknown>
        ): import('maplibre-gl').StyleSpecification =>
          typeof s.style === 'string'
            ? ({
                ...styleObj,
                ...absoluteStyleAssets(styleObj, s.style),
              } as import('maplibre-gl').StyleSpecification)
            : (styleObj as import('maplibre-gl').StyleSpecification);
        // Debug input types
        console.debug('[transformStyle] Called with:', {
          previousStyleType: typeof previousStyle,
          nextStyleType: typeof nextStyle,
          previousStyleName: previousStyle?.name,
          nextStyleName: nextStyle?.name,
          nextStyleLayersType: typeof nextStyle?.layers,
          nextStyleLayersIsArray: Array.isArray(nextStyle?.layers),
          nextStyleLayers: Array.isArray(nextStyle?.layers) ? nextStyle.layers.length : 'not-array',
          nextStyleSources: Object.keys(nextStyle?.sources || {}).length,
        });

        // If no previous style, return as-is (first load)
        if (!previousStyle) {
          console.debug('[transformStyle] No previous style, returning nextStyle as-is');
          return pin(nextStyle as Record<string, unknown>);
        }

        // If nextStyle is a string (URL), we can't transform it - MapLibre should fetch it first
        // This shouldn't happen, but handle it gracefully
        if (typeof nextStyle === 'string') {
          console.error(
            '[transformStyle] nextStyle is a string URL, cannot transform. Returning as-is.'
          );
          return nextStyle;
        }

        console.debug(
          `[transformStyle] Transforming style for basemap from '${previousStyle?.name}' to '${nextStyle?.name}'`
        );

        // ========================================
        // STEP 1: Preserve custom sources from overlays
        // ========================================
        // Build lookup sets from overlay store to identify overlay layers and sources
        const overlayLayerIds = new Set<string>();
        const overlaySourceIds = new Set<string>();

        for (const overlay of overlayStore.overlays) {
          // Collect layer IDs
          for (const layer of overlay.style.layers) {
            overlayLayerIds.add(layer.id);
            // Also collect sources referenced by layers
            if ('source' in layer && layer.source) {
              overlaySourceIds.add(layer.source as string);
            }
          }
          // Collect source IDs from overlay sources
          for (const sourceId in overlay.style.sources) {
            overlaySourceIds.add(sourceId);
          }
        }

        const customSources = Object.fromEntries(
          Object.entries(previousStyle.sources || {}).filter(([key]) => {
            const isOverlaySource = overlaySourceIds.has(key);
            if (isOverlaySource) {
              console.debug(`[transformStyle] Preserving overlay source: ${key}`);
            }
            return isOverlaySource;
          })
        );
        console.debug(
          `[transformStyle] Preserved ${Object.keys(customSources).length} overlay sources`
        );

        // ========================================
        // STEP 2: Preserve overlay layers (identified from overlay store)
        // ========================================
        // Handle case where layers might not be an array
        const previousLayers = Array.isArray(previousStyle.layers) ? previousStyle.layers : [];
        const customLayers = previousLayers.filter(layer => {
          const isOverlay = overlayLayerIds.has(layer.id);
          if (isOverlay) {
            console.debug(
              `[transformStyle] Preserving overlay layer: ${layer.id} (type: ${layer.type})`
            );
          }
          return isOverlay;
        });

        // Build a simple layer-to-overlay lookup map to avoid type recursion issues
        const layerVisibilityMap: Record<string, 'visible' | 'none'> = {};
        for (const o of overlayStore.overlays) {
          const visibility = o.active ? 'visible' : 'none';
          for (const l of o.style.layers) {
            layerVisibilityMap[l.id] = visibility;
          }
        }

        // Set initial visibility based on overlay store state (deep clone to avoid mutations)
        const customLayersWithVisibility = customLayers.map(layer => {
          const visibility = layerVisibilityMap[layer.id];

          // Far zoomed-out view: clamp overlay layers to the zoom floor (see
          // map-constants.ts — same clamp as addOverlayLayer at runtime)
          layer = withOverlayMinZoom(layer) as typeof layer;

          if (visibility !== undefined) {
            console.debug(`[transformStyle] Layer '${layer.id}' visibility set to '${visibility}'`);
            return {
              ...layer,
              layout: {
                ...(layer.layout || {}),
                visibility: visibility as 'visible' | 'none',
              },
            } as import('maplibre-gl').LayerSpecification;
          } else {
            console.warn(
              `[transformStyle] Layer '${layer.id}' not found in any overlay, defaulting to visible`
            );
            return {
              ...layer,
              layout: {
                ...(layer.layout || {}),
                visibility: 'visible' as const,
              },
            } as import('maplibre-gl').LayerSpecification;
          }
        });

        console.debug(
          `[transformStyle] Preserved ${customLayersWithVisibility.length} custom layers`
        );

        // ========================================
        // STEP 3: Preserve sprites
        // ========================================
        // Normalize sprite format to array for easier handling
        type SpriteArrayItem = { id: string; url: string };
        const normalizeSprites = (
          style: import('maplibre-gl').StyleSpecification
        ): SpriteArrayItem[] => {
          if (!style.sprite) return [];
          if (Array.isArray(style.sprite)) {
            return style.sprite;
          }
          // Single string URL becomes default sprite
          return [{ id: 'default', url: style.sprite }];
        };

        const nextSprites = normalizeSprites(nextStyle);
        const previousSprites = normalizeSprites(previousStyle);

        // Filter out sprites that exist in next style (avoid duplicates)
        // — by ID, and by SHEET. MapLibre admits one sprite id per URL
        // (style-spec validateSprite: "all the sprites' URLs must be
        // unique") and rejects the WHOLE document otherwise: the basemap
        // never applied and the map stayed blank beneath its overlays
        // (boot race 2026-11-28 — an overlay that reached the empty
        // initial style before the first basemap, so its pack sat there
        // as a real sprite entry: huts' `wd-sdf` ‖ the accommodations
        // presence's `wd-sdf-accommodations`, one sheet). A preserved pack
        // whose sheet the incoming basemap already carries is dropped
        // exactly as the overlay control's addSprite guard drops it at
        // runtime: its layers keep their `<id>:` icon references, and the
        // control's sprite guard runs again for every active overlay on
        // style.load, registering the loaded sheet's images under the
        // overlay's id (utils/sprite-sheets.ts).
        const customSprites = previousSprites.filter(prevSprite => {
          if (nextSprites.some(nextSprite => nextSprite.id === prevSprite.id)) {
            return false;
          }
          const sheetHolder = nextSprites.find(nextSprite => nextSprite.url === prevSprite.url);
          if (sheetHolder) {
            console.debug(
              `[transformStyle] Sprite '${prevSprite.id}' shares the incoming sheet of ` +
                `'${sheetHolder.id}' — not carried over, shared live after style.load`
            );
            return false;
          }
          console.debug(
            `[transformStyle] Preserving custom sprite: ${prevSprite.id} from ${prevSprite.url}`
          );
          return true;
        });
        console.debug(`[transformStyle] Preserved ${customSprites.length} custom sprites`);

        // ========================================
        // STEP 4: Insert custom layers at correct positions
        // ========================================
        // Build ordered layer array based on basemap's layer configuration
        // Handle case where nextStyle.layers might not be iterable
        const nextLayers = Array.isArray(nextStyle.layers) ? nextStyle.layers : [];
        // Presence layers the backend composed into the INCOMING basemap
        // (wd-basemap-<family>-*): an active overlay of the family
        // replaces its presence, so the new style must arrive with those
        // layers hidden — the only hook before MapLibre applies the
        // document (a new style resets every runtime layout property,
        // hence on EVERY basemap switch; see utils/basemap-presence.ts).
        // SAFETY: overlays is the reactive OverlaySwitchItem[]; the widened
        // cast only narrows the read to name/catalogSlug/active — fields
        // every catalog item sets (TS2589 recursion break, same as the
        // other casts in this file).
        const presence = presenceFamilies(overlayStore.overlays as unknown as PresenceOwner[]);
        const baseLayers = presence.some(f => f.hidden)
          ? nextLayers.map(layer => hideReplacedPresence(layer, presence))
          : nextLayers;
        // The incoming basemap's own layer order — the overlay anchors
        // resolve against it by id, so layers inserted further down
        // never shift the result.
        const baseLayerIds = baseLayers.map(layer => layer.id);
        const orderedLayers = [...baseLayers];

        // Helper to insert layers before a specific layer ID
        function insertLayersBefore(
          layersToInsert: import('maplibre-gl').LayerSpecification[],
          beforeId: string | undefined,
          positionName: string
        ) {
          if (!beforeId) {
            // No insertion point → append at end
            console.debug(
              `[transformStyle] Inserting ${layersToInsert.length} '${positionName}' layers at end (no beforeId)`
            );
            orderedLayers.push(...layersToInsert);
            return;
          }

          const insertIndex = orderedLayers.findIndex(l => l.id === beforeId);
          if (insertIndex === -1) {
            // Layer not found → append at end with warning
            console.warn(
              `[transformStyle] WARNING: Layer '${beforeId}' not found in new style for '${positionName}', appending ${layersToInsert.length} layers at end`
            );
            orderedLayers.push(...layersToInsert);
          } else {
            // Insert at correct position
            console.debug(
              `[transformStyle] Inserting ${layersToInsert.length} '${positionName}' layers before '${beforeId}' (index ${insertIndex})`
            );
            orderedLayers.splice(insertIndex, 0, ...layersToInsert);
          }
        }

        // Get current basemap to find insertion points. transformStyle
        // runs during setStyle, before the active flags flip — use the
        // basemap being applied when set.
        const activeBasemap = getBasemap();
        const currentBasemap: BasemapSwitchItem | undefined = composingLayers
          ? ({ ...(activeBasemap ?? {}), layers: composingLayers } as BasemapSwitchItem)
          : activeBasemap;
        if (!currentBasemap) {
          console.warn(
            '[transformStyle] No current basemap found, appending all custom layers at end'
          );
          // Same composition as the main path below (pinned asset
          // URLs) — this branch is the
          // FIRST-apply path during startup (no active flags yet), so it
          // must not diverge from later basemap switches. The DEFAULT
          // outdoor basemap is the world fallback; no raster underlay.
          const fallbackComposed: StyleSpecification = {
            ...nextStyle,
            sources: { ...nextStyle.sources, ...customSources },
            layers: [...nextStyle.layers, ...customLayers],
            sprite: nextStyle.sprite
              ? [
                  ...(Array.isArray(nextStyle.sprite)
                    ? nextStyle.sprite
                    : [{ id: 'default', url: nextStyle.sprite }]),
                  ...customSprites,
                ]
              : undefined,
          };
          // SAFETY: fallbackComposed is our own StyleSpecification-typed
          // object built above; the unknown hop only widens it to pin's
          // record shape (same as the main path below).
          return pin(fallbackComposed as unknown as Record<string, unknown>);
        }

        // Group custom layers by their onLayer property using overlay store
        // This is generic - reads from overlay definitions instead of hard-coded patterns
        const backgroundLayers: import('maplibre-gl').LayerSpecification[] = [];
        const routesLayers: import('maplibre-gl').LayerSpecification[] = [];
        const waysLayers: import('maplibre-gl').LayerSpecification[] = [];
        const placesLayers: import('maplibre-gl').LayerSpecification[] = [];
        const otherLayers: import('maplibre-gl').LayerSpecification[] = [];

        // Build a simple layer-to-onLayer lookup map to avoid type recursion issues
        const layerOnLayerMap: Record<string, string> = {};
        for (const o of overlayStore.overlays) {
          for (const l of o.style.layers) {
            layerOnLayerMap[l.id] = o.onLayer || 'other';
          }
        }

        // Use customLayersWithVisibility (already deep-cloned) for layer grouping
        customLayersWithVisibility.forEach(layer => {
          const onLayer = layerOnLayerMap[layer.id];

          if (onLayer === 'background') {
            backgroundLayers.push(layer);
          } else if (onLayer === 'routes') {
            routesLayers.push(layer);
          } else if (onLayer === 'ways') {
            waysLayers.push(layer);
          } else if (onLayer === 'places') {
            placesLayers.push(layer);
          } else if (onLayer) {
            console.warn(
              `[transformStyle] Unknown onLayer '${onLayer}' for layer '${layer.id}', adding to 'other' group`
            );
            otherLayers.push(layer);
          } else {
            console.warn(
              `[transformStyle] Layer '${layer.id}' not found in any overlay, adding to 'other' group`
            );
            otherLayers.push(layer);
          }
        });

        console.debug(
          `[transformStyle] Layer groups: background=${backgroundLayers.length}, ways=${waysLayers.length}, other=${otherLayers.length}`
        );

        // Insert layers in correct order based on basemap configuration
        // Order: background layers → basemap layers → routes layers (under
        // ALL labels/POIs when the basemap declares an anchor) → ways
        // layers → places layers (under high-ranked town labels) → other
        // layers (always on top)
        insertLayersBefore(backgroundLayers, currentBasemap.layers.background.before, 'background');
        insertLayersBefore(routesLayers, currentBasemap.layers.routes?.before, 'routes');
        // Icon overlays (ways/places): the basemap's anchor, capped below
        // the keeper-label band — major city/peak labels render over the
        // icons. Unanchored ways overlays used to append on top.
        insertLayersBefore(
          waysLayers,
          resolveOverlayAnchor(currentBasemap.layers.ways.before, 'ways', baseLayerIds),
          'ways'
        );
        insertLayersBefore(
          placesLayers,
          resolveOverlayAnchor(currentBasemap.layers.places?.before, 'places', baseLayerIds),
          'places'
        );
        insertLayersBefore(otherLayers, undefined, 'other');

        // Combine sprites
        const combinedSprites = [...nextSprites, ...customSprites];
        const finalSprite =
          combinedSprites.length > 0
            ? combinedSprites.length === 1 && combinedSprites[0].id === 'default'
              ? combinedSprites[0].url // Single default sprite as string
              : combinedSprites // Multiple sprites as array
            : undefined;

        console.debug(
          `[transformStyle] Style transformation complete: ${orderedLayers.length} layers total, ${Object.keys(customSources).length} custom sources, ${customSprites.length} custom sprites`
        );

        // The DEFAULT outdoor basemap is the world fallback; country
        // basemaps compose it beneath their layers (country-fallback.ts).
        // No raster underlay — wd-outdoor is the single gap-filler.
        const transformedStyle: StyleSpecification = {
          ...nextStyle,
          sources: { ...nextStyle.sources, ...customSources },
          layers: orderedLayers,
          sprite: finalSprite,
        };
        console.debug(
          `[transformStyle] Returning transformed style with ${Object.keys(transformedStyle.sources).length} sources, ${transformedStyle.layers.length} layers`,
          transformedStyle
        );

        // SAFETY: transformedStyle is our own StyleSpecification-typed
        // object built above — the unknown hop only widens it to the
        // open record shape pin() spreads.
        return pin(transformedStyle as unknown as Record<string, unknown>);
      },
    });

    // Debug: After setStyle completes, verify the layers/sources are present
    setTimeout(() => {
      if (!mapRef.map) {
        console.warn('[setBasemap] Map not available for debugging');
        return;
      }
      const style = mapRef.map.getStyle();

      // Build lookup set from overlay store for debugging
      const expectedOverlayLayerIds = new Set<string>();
      for (const overlay of overlayStore.overlays) {
        for (const layer of overlay.style.layers) {
          expectedOverlayLayerIds.add(layer.id);
        }
      }

      const overlayLayers = style?.layers?.filter(l => expectedOverlayLayerIds.has(l.id)) || [];

      // Get sources used by overlay layers
      const overlaySourceIds = new Set<string>();
      for (const layer of overlayLayers) {
        if ('source' in layer && layer.source) {
          overlaySourceIds.add(layer.source as string);
        }
      }

      console.debug(
        `[setBasemap] After setStyle completed: ${overlayLayers.length} overlay layers, ${overlaySourceIds.size} overlay sources`
      );
      console.debug(
        `[setBasemap] Overlay layer IDs:`,
        overlayLayers.map(l => l.id)
      );
      console.debug(`[setBasemap] Overlay source IDs:`, Array.from(overlaySourceIds));
    }, 100);

    //const emitter = inject(emitterSymbol)!;
    for (const style of basemaps) {
      if (style.name == s.name) {
        style.active = true;
      } else {
        style.active = false;
      }
    }
    // Record the applied style source: refreshFromCatalog re-applies only
    // when it actually changes — a redundant setStyle at boot would
    // restart every tile load (mtk carries nine sources; on a slow link
    // that alone can exceed the interaction suite's map-idle budget).
    activeStyleUrl = s.style;
    if (persist) {
      storageSet('basemapName', s.name);
    }
    console.debug('[setBasemap] Map layer is set to ', s.label);
    return true;
  }

  // Initialize as empty reactive array
  const basemaps = reactive<Array<BasemapSwitchItem>>([]);
  // Bind the late-bound accessor (loadDefaultStyleObject reads the list).
  // SAFETY: basemaps is the reactive BasemapSwitchItem[] just declared;
  // the widened cast breaks the maplibre-style TS2589 recursion — reading
  // .name/.style only via the accessor.
  activeBasemapList = () => basemaps as unknown as BasemapSwitchItem[];

  // i18n keys per basemap name — labels are re-applied in place when the
  // UI language changes (styles depend on async GPU detection and are NOT
  // rebuilt, only the labels swap)
  const BASEMAP_LABEL_KEYS: Record<string, string> = {
    'ch-swisstopo-light': 'basemaps.swiss_light',
    'ch-swisstopo-full': 'basemaps.swiss_raster',
    'Satellite Hybrid': 'basemaps.satellite',
    'wd-outdoor-base-mtk': 'basemaps.outdoor',
    'outdoor-osm': 'basemaps.outdoor_ofm',
    // Catalog identities (renamed slugs — see RENAMED_BASEMAP_SLUGS)
    'wd-outdoor-base-ofm': 'basemaps.outdoor_ofm',
    'maptiler-hybrid': 'basemaps.satellite',
    'oe-raster': 'basemaps.austria_raster',
  };

  const applyBasemapLabels = () => {
    for (const basemap of basemaps) {
      const key = BASEMAP_LABEL_KEYS[basemap.name];
      if (key) {
        basemap.label = t(key);
      }
    }
  };

  watch(currentLocale, () => {
    applyBasemapLabels();
  });

  // Weak-GPU flag for style-level degradation (set during init)
  let weakGpu = false;

  /** Resolves once GPU detection settled, with the wanted catalog tier —
   *  the map-catalog store awaits it so overlays + basemaps share ONE
   *  layers fetch with the correct `?spec=` (no early high-spec fetch
   *  racing the detector on weak devices). */
  let resolveGpuSpec: (tier: MapSpecTier) => void = () => {};
  const gpuSpecReady = new Promise<MapSpecTier>(resolve => {
    resolveGpuSpec = resolve;
  });

  // Cached initialization promise - concurrent callers share one init run,
  // and a failed run resets the cache so the next call can retry
  let basemapInitPromise: Promise<void> | null = null;

  // Get saved basemap name from localStorage (not the full object),
  // normalized through the rename table (catalog identities: e.g. the
  // old 'outdoor-osm' selection is 'wd-outdoor-base-ofm' in the catalog).
  const savedBasemapName = (() => {
    const raw = storageGet('basemapName') as string | null;
    return raw ? (RENAMED_BASEMAP_SLUGS[raw] ?? raw) : null;
  })();

  /** Resolve a basemap by slug, accepting the pre-catalog alias names
   *  (factory 'outdoor-osm' vs catalog 'wd-outdoor-base-ofm'). */
  function findBasemapBySlug(slug: string): BasemapSwitchItem | undefined {
    const alias = RENAMED_BASEMAP_SLUGS[slug] ?? slug;
    // SAFETY: basemaps is the reactive BasemapSwitchItem[] populated during
    // init; the widened cast breaks the TS2589 recursion — reading .name only.
    return (
      (basemaps as unknown as BasemapSwitchItem[]).find(
        b => b.name === slug || b.name === alias || RENAMED_BASEMAP_SLUGS[b.name] === slug
      ) ?? undefined
    );
  }

  /** Resolve the auto-switch target for a failing basemap: its catalog
   *  `fallback` field first, then the legacy defaults — and when the
   *  target slug left the catalog (layer deactivated server-side), the
   *  catalog default as the terminal answer. Callers skip the switch
   *  when the resolved target IS the failing basemap itself (dead-end
   *  chain) — see the onMapError guards in WdMapView. */
  function resolveFallbackBasemap(failingSlug: string): BasemapSwitchItem | undefined {
    const active = getBasemap();
    const target =
      active?.fallback ??
      LEGACY_BASEMAP_FALLBACKS[failingSlug] ??
      LEGACY_BASEMAP_FALLBACKS.maptiler;
    return findBasemapBySlug(target) ?? findDefaultBasemap();
  }

  // Helper to determine if we should use raster basemaps based on GPU capabilities
  function shouldUseRaster(gpuTier: GpuTierResult): boolean {
    // Raster exactly for no-gpu-name / software-renderer / weak —
    // classifyGpuTier is the shared decision vocabulary. Detection
    // failures (tier < 0, incl. the GPU-detect timeout race below) are
    // NOT weak hardware: treat as capable (vector), never punish
    // unknown hardware with the raster path for a dead benchmark host.
    const gpuClass = classifyGpuTier(gpuTier);
    return gpuClass === 'no-gpu-name' || gpuClass === 'software-renderer' || gpuClass === 'weak';
  }

  // Async function to initialize basemaps based on GPU tier

  /**
   * Compile the RESOLVED layers response (backend #331 `/v1/map/layers`)
   * into switch items: one basemap layer per slug, style URL = the
   * entry's `style_url` (served spec already embedded) absolutized
   * against the API origin — root-relative URLs must never resolve
   * against the page origin (#285). Hidden fallbacks (show=false) stay
   * in the list — the picker filters them, the fallback chain resolves
   * them. Keeps the ACTIVE selection; re-applies only when its style
   * URL changed; labels re-localize via applyBasemapLabels.
   */
  function refreshFromLayers(layers: MapCatalogLayer[]): void {
    const entries = layers
      .filter(layer => layer.role === 'basemap')
      .sort((a, b) => a.order - b.order);
    catalogDefaultSlug = entries.find(l => l.is_default)?.slug ?? DEFAULT_BASEMAP_NAME;
    const items = entries.map(layer =>
      mapCatalogBasemap(layer, layer.style_url ? absolutizeStyleUrl(layer.style_url) : '', slug =>
        localBasemapThumb(slug)
      )
    );
    // Keep the ACTIVE selection across the refresh (same slug stays on).
    const activeName = getBasemap()?.name;
    // SAFETY: basemaps is the reactive BasemapSwitchItem[] above; splice
    // keeps the array identity — the TS2589-breaking widened cast matches
    // the other casts in this file.
    (basemaps as unknown as BasemapSwitchItem[]).splice(0, basemaps.length, ...items);
    if (activeName) {
      // SAFETY: basemaps is the reactive BasemapSwitchItem[] spliced above;
      // the widened cast breaks the TS2589 recursion — reading .name/.style only.
      const active = (basemaps as unknown as BasemapSwitchItem[]).find(b => b.name === activeName);
      if (active) {
        active.active = true;
        // Style URL change (spec/variant switch, or a version bump picked
        // up by the tab-focus revalidation) → re-apply so the map renders
        // the new document; metadata-only changes keep the map. The FIRST
        // apply (boot — activeStyleUrl unset) is immediate; a later swap
        // happens on a map the user may be interacting with, so it waits
        // for the app to go idle (idle-apply gate) instead of hard-
        // swapping mid-pan — same live-refresh contract as the overlay
        // catalog's tab-focus refresh (map-catalog-store).
        if (active.style !== activeStyleUrl) {
          if (activeStyleUrl === undefined) {
            activeStyleUrl = active.style;
            void setBasemap(active, true);
          } else {
            scheduleIdleBasemapSwap(active);
          }
        }
      } else {
        // The active basemap left the catalog (deactivated server-side
        // — e.g. staging 2026-10: a stale persisted layers snapshot had
        // booted onto wd-outdoor-base-mtk's style URL, which then 404'd
        // with "No active map layer with slug"). Without this, the
        // splice leaves NO active item while the map keeps the dead
        // style for the whole session — the map only recovered after a
        // reload rewrote the snapshot. Switch to the catalog default
        // (first remaining basemap when even that slug is gone — the
        // same terminal as the boot selection) so the next refresh
        // heals the map.
        // SAFETY: basemaps is the reactive BasemapSwitchItem[] spliced
        // above; the widened cast breaks the TS2589 recursion — reading
        // the order-sorted head only (same terminal as the boot selection).
        const listHead = (basemaps as unknown as BasemapSwitchItem[])[0];
        const revived = findDefaultBasemap() ?? listHead;
        if (revived) {
          console.warn(
            `[basemap-store] Active basemap '${activeName}' no longer in the catalog - switching to '${revived.name}'`
          );
          void setBasemap(revived);
        }
      }
    }
    applyBasemapLabels();
  }

  /** Style source of the currently applied basemap (refresh bookkeeping;
   *  catalog items carry URL strings — the union only matches
   *  BasemapSwitchItem['style']). */
  let activeStyleUrl: BasemapSwitchItem['style'] | undefined;

  /** One pending idle swap at a time: the fire-time handler re-resolves
   *  the CURRENT active item (name + URL), so a swap scheduled for an
   *  older refresh still applies the latest catalog (v1→v2→v3 collapses
   *  onto one setStyle of v3), and a user basemap switch while the gate
   *  waited wins untouched (name check). */
  let idleBasemapSwapPending = false;

  /** Apply a changed basemap style URL at the next idle moment — the
   *  tab-focus revalidation must not setStyle under an active user
   * interaction (full style swap = visible re-render). Safety net: the
   * idle-apply gate fires anyway after its deadline, so a map that
   * never idles still updates. Boot applies are immediate and never
   * route through here (see refreshFromLayers). */
  function scheduleIdleBasemapSwap(target: BasemapSwitchItem): void {
    if (idleBasemapSwapPending) return; // pending fire applies the latest
    idleBasemapSwapPending = true;
    // SAFETY: structural duck-type — only `.once`/`.off` are used (the
    // idle-apply gate); mapRef.map is the vue-maplibre-gl instance
    // (undefined on the Leaflet fallback → whenIdle path).
    whenMapIdle(mapRef.map as unknown as IdleMapLike, () => {
      idleBasemapSwapPending = false;
      // Staleness guards: a basemap switch or a later re-splice changed
      // the active item while the gate waited — only proceed when the
      // SAME selection still wants the swap.
      const current = getBasemap();
      if (!current || current.name !== target.name) return; // user choice stands
      if (current.style === activeStyleUrl) return; // already applied
      activeStyleUrl = current.style;
      void setBasemap(current, true);
    });
  }

  /** The catalog's `is_default` basemap slug (set by refreshFromCatalog;
   *  backend PR #292 seed: wd-outdoor-base-mtk-hill). */
  let catalogDefaultSlug: string | undefined;

  /** Resolve the default basemap: the catalog's is_default entry, else
   *  the compile-time DEFAULT_BASEMAP_NAME. */
  function findDefaultBasemap(): BasemapSwitchItem | undefined {
    return findBasemapBySlug(catalogDefaultSlug ?? DEFAULT_BASEMAP_NAME);
  }

  /** Local thumbnails by slug (the seed carries no preview URLs yet). */
  function localBasemapThumb(slug: string): string | undefined {
    const thumbs: Record<string, string> = {
      'ch-swisstopo-light': getImageUrl('swiss-vector.png'),
      'ch-swisstopo-full': getImageUrl('swiss-raster.png'),
      'maptiler-hybrid': getImageUrl('satellite.png'),
      'wd-outdoor-base-mtk': getImageUrl('outdoor-v2.png'),
      'wd-outdoor-base-mtk-hill': getImageUrl('outdoor-v2.png'),
      'wd-outdoor-base-ofm': getImageUrl('outdoor-v2.png'),
      'wd-outdoor-base-ofm-hill': getImageUrl('outdoor-v2.png'),
      'mtk-outdoor': getImageUrl('outdoor-v2.png'),
      'openfreemap-liberty': getImageUrl('outdoor-v2.png'),
      'oe-raster': getImageUrl('oe-raster.png'),
      'world-topo': getImageUrl('swiss-raster.png'),
      'world-satellite-hybrid': getImageUrl('satellite.png'),
    };
    return thumbs[slug];
  }

  /** Fetch the RESOLVED layers catalog and rebuild the basemap list.
   *  Keeps the active selection; re-applies only when the style URL
   *  changed. `revalidate` drops the in-session promise cache first so
   *  the fetch is a true conditional GET (the browser revalidates the
   *  server ETag — cheap when unchanged). Failures log and keep current
   *  state. The service dedupes concurrent callers (overlay compile +
   *  picker) onto ONE request per (lang, spec). */
  async function refreshLayers(options: { revalidate?: boolean } = {}): Promise<MapCatalogLayer[]> {
    try {
      if (options.revalidate) clearMapCatalogCache();
      const { data } = await fetchMapCatalog(currentLocale(), gpuSpec(weakGpu));
      // Basemaps ALWAYS consume (and now persist) the DEFAULT catalog
      // view — world-satellite-hybrid has no subset variant and must
      // stay in the fallback's basemap list. Persisting here keeps the
      // DEFAULT snapshot fresh on fallback-only devices, where the
      // overlay store writes just the subset view (separate slot —
      // loadPersistedLayers picks the view). On MapLibre sessions this
      // writes the same content the overlay store persists for its
      // identical deduped fetch — harmless double write.
      persistLayers(data, currentLocale(), null);
      refreshFromLayers(data);
      return data;
    } catch (error) {
      console.warn('[basemap-store] basemap catalog refresh failed:', error);
      return [];
    }
  }

  async function runBasemapInit() {
    bootMark('gpu-init');
    // Check if we have a cached GPU tier result (valid for 2 days)
    const cachedGpuTier = storageGet('gpuTier');
    const cachedGpuTierTime = storageGet('gpuTierTime') as number | null;
    const twoDaysInMs = 2 * 24 * 60 * 60 * 1000;
    const now = Date.now();

    let gpuTier: GpuTierResult;
    const usedCache = Boolean(
      cachedGpuTier && cachedGpuTierTime && now - cachedGpuTierTime < twoDaysInMs
    );
    // Set by the GPU-detect timeout race below (function scope: the
    // gpu-tier event reports it as source 'timeout').
    let gpuDetectTimedOut = false;
    // Probe-first boot (perf/first-visit-boot): the hardware probe alone
    // decided this session's tier — reported as source 'probe-first'.
    let probeFirst = false;

    // The hardware probe is synchronous (one throwaway WebGL2 context,
    // MAX_TEXTURE_SIZE, cores/memory) — read it up front: on a cold
    // cache it decides the boot when the GPU is capable (or a known
    // software rasterizer), and it still upgrades an UNIDENTIFIED cached
    // entry below (the pre-probe cache class). The unmasked renderer
    // also feeds the `[perf]` diagnostic further down.
    const hardware = readGpuHardwareSignals();
    const verdict = probeFirstVerdict(hardware);

    if (usedCache) {
      // Use cached result
      console.debug('Using cached GPU tier:', cachedGpuTier);
      gpuTier = cachedGpuTier as GpuTierResult;
    } else if (verdict !== 'defer') {
      // PROBE-FIRST (perf/first-visit-boot): detect-gpu's benchmark table
      // downloads from unpkg.com (28–155 kB, no built-in timeout) and
      // this await used to gate the WHOLE map boot — the catalog `?spec=`,
      // the basemap style, the overlays all waited behind it; a slow or
      // blocked CDN held the splash up to the 3.5 s race below (owner
      // report: "first visit loads sometimes very long"). A GPU that
      // clears the probe's capable bar boots on the vector path NOW;
      // the benchmark table is fetched in the background and only
      // refines the CACHE (a measured tier wins the next visit). A
      // software rasterizer takes the raster path now — detect-gpu
      // would answer the same after the download. Devices below the bar
      // ('defer') keep the measured path: there the raster decision is
      // the point and the wait is justified.
      gpuTier = probeFirstTier(verdict, hardware.unmaskedRenderer);
      probeFirst = true;
      storageSet('gpuTier', gpuTier);
      storageSet('gpuTierTime', now);
      bootMark('gpu-tier');
      bootDebug(
        `probe-first GPU verdict '${verdict}' → tier ${gpuTier.tier} ` +
          `(webgl2 ${hardware.webgl2}, max texture ${hardware.maxTextureSize}, ` +
          `${hardware.hardwareConcurrency} cores, ${hardware.deviceMemory} GB)`
      );
      void detectGpuInBackground(hardware, now);
    } else {
      // Run GPU detection, raced against a deadline: detect-gpu's
      // tier-list download (unpkg.com) has no built-in timeout, and this
      // await gates the WHOLE map boot — gpuSpecReady blocks the layers
      // fetch and the first basemap needs the tier. A hung fetch would
      // hold the splash until the 20s hard cap with no style at all
      // (observed 2026-10-27, map-boot profiling). On timeout fall back
      // to the capable "detection failure" tier (tier < 0 — same
      // precedent as mapProfileForTier's failure branch: never punish
      // capable hardware for a dead benchmark host) WITHOUT caching it,
      // so the next visit retries detection.
      gpuTier = await detectGpuWithDeadline(timedOut => {
        gpuDetectTimedOut = timedOut;
      });
      bootMark('gpu-tier');
      if (gpuDetectTimedOut) {
        console.warn(
          `[basemap] GPU detection timed out after ${GPU_DETECT_TIMEOUT_MS}ms — ` +
            'using the capable fallback tier (not cached; the next visit retries)'
        );
      }
    }

    // detect-gpu could not identify the GPU (type FALLBACK /
    // BENCHMARK_FETCH_FAILED — its tier 1 is a default, not a
    // measurement: Brave's fingerprint protection reports the renderer as
    // "Brave", off-table GPUs, or unpkg was unreachable) → probe the
    // hardware instead (WebGL2, MAX_TEXTURE_SIZE, cores/memory —
    // utils/gpu-tier.ts). Runs on the FRESH and the CACHED result alike,
    // so a cache entry written before the probe existed is upgraded in
    // place. Measured, blocklisted, software and failed (tier < 0,
    // the timeout race) results pass through untouched — the timeout
    // semantics is unchanged. (A probe-first boot already carries its
    // probe verdict with type HARDWARE_PROBE — a no-op there.)
    const resolved = resolveGpuTier(gpuTier, hardware);
    gpuTier = resolved.gpuTier;
    if (resolved.probed) {
      console.info(
        `[basemap] GPU "${gpuTier.gpu}" is not in detect-gpu's benchmark table — ` +
          `hardware probe (webgl2 ${hardware.webgl2}, max texture ${hardware.maxTextureSize}, ` +
          `${hardware.hardwareConcurrency} cores, ${hardware.deviceMemory} GB) → tier ${gpuTier.tier}`
      );
    }

    // Cache a fresh detection — never the timeout fallback — and a probe
    // verdict whenever one ran (also over a stale unidentified cache
    // entry). The probe reads deterministic hardware state, not a network
    // lookup, so BOTH verdicts (capable and weak) are cached: Brave must
    // not re-probe on every boot, and the 2-day window re-evaluates it
    // anyway (a browser update can change the signals). A probe-first
    // boot cached its verdict above already.
    if (!gpuDetectTimedOut && !probeFirst && (!usedCache || resolved.probed)) {
      storageSet('gpuTier', gpuTier);
      storageSet('gpuTierTime', now);
      console.debug('Detected and cached GPU tier:', gpuTier.tier);
    }

    // `?gpuTier=0..3` boot override (services/gpu-override.ts): force a
    // detect-gpu tier, bypassing the cache — the weak-GPU raster path
    // (`0`/`1`) and the high/vector path (`2`/`3`) both become testable
    // on any machine. `-1` never reaches here (WdMapView mounts the
    // Leaflet fallback instead — the catalog is never consumed).
    const tierOverride = forcedGpuTier();
    if (tierOverride !== null && tierOverride >= 0) {
      gpuTier = {
        ...gpuTier,
        tier: tierOverride,
        // Non-empty, not a SOFTWARE_GPU_NAMES match: `shouldUseRaster`
        // must decide on the TIER alone, not fall into its no-name /
        // software-renderer short-circuits.
        gpu: gpuTier.gpu || 'url-override',
      };
      console.info(`[basemap-store] ?gpuTier=${tierOverride} override active`);
    }

    const useRaster = shouldUseRaster(gpuTier);
    weakGpu = useRaster;
    // Unblocks the map-catalog store's layers fetch (one shared request
    // with the correct spec — see gpuSpecReady).
    resolveGpuSpec(gpuSpec(useRaster));

    // GPU + optimization status (user-facing console diagnostics). The
    // WebGL2 context was read by the hardware probe above — no second
    // one is opened here.
    const webgl2 = hardware.webgl2;
    const unmaskedGpuName = hardware.unmaskedRenderer || gpuTier.gpu || 'unknown';
    console.info(
      `[perf] GPU: ${unmaskedGpuName} | tier: ${gpuTier.tier} | fps: ${gpuTier.fps || 'n/a'} | ` +
        `weak: ${weakGpu} | ` +
        `optimizations: ${[
          'ao_max+dramatic removed (all)',
          weakGpu ? 'ao_med hidden (weak GPU)' : 'ao_med active',
          weakGpu ? 'raster basemap (weak GPU)' : 'vector basemap',
          'local glyphs/sprites (SW-cacheable)',
          'idle style prewarm (catalog-derived)',
        ].join(', ')}`
    );

    // Umami: one `gpu-tier` event per session, reporting the FULL tier
    // outcome — not just the tier number but every fallback bucket
    // (non-WebGL, software rasterizer, unidentifiable GPU, detection
    // failure) and what the renderer made of it (classification, spec,
    // raster). Deferred via trackWhenUmamiReady: this init usually
    // settles BEFORE the tracker script (injected at browser idle)
    // exists.
    //
    // Privacy: NO raw renderer string is sent (review decision — the
    // unmasked WEBGL_debug_renderer_info value is a fingerprinting
    // vector, and the bucket fields below already answer every
    // analytics question). The unmasked name stays in the console
    // diagnostic above, local-only. Optional fields are guarded so
    // stale caches predating them simply omit the key.
    const gpuEventData: { [key: string]: unknown } = {
      tier: gpuTier.tier,
      classification: classifyGpuTier(gpuTier),
      spec: gpuSpec(useRaster),
      raster: useRaster,
      // How the session's tier came to be: the ?gpuTier= URL override
      // wins (QA knob; -1 = forced Leaflet fallback), then the
      // GPU-detect timeout fallback, then a hardware probe that ran THIS
      // session (an unidentified GPU — fresh or a stale pre-probe cache
      // entry), then the 2-day cache (incl. an earlier probe's verdict,
      // told apart by type HARDWARE_PROBE), then a fresh detection.
      source:
        tierOverride !== null
          ? 'override'
          : gpuDetectTimedOut
            ? 'timeout'
            : probeFirst
              ? 'probe-first'
              : resolved.probed
                ? 'probe'
                : usedCache
                  ? 'cached'
                  : 'detected',
      webgl2,
    };
    if (tierOverride !== null) gpuEventData.override = tierOverride;
    if (gpuTier.type !== undefined) gpuEventData.type = gpuTier.type;
    if (gpuTier.fps !== undefined) gpuEventData.fps = gpuTier.fps;
    if (gpuTier.isMobile !== undefined) gpuEventData.isMobile = gpuTier.isMobile;
    trackWhenUmamiReady('gpu-tier', gpuEventData);

    console.debug(
      'GPU Tier detected:',
      gpuTier.tier,
      'GPU:',
      gpuTier.gpu || 'n/a',
      'Using raster:',
      useRaster
    );

    // ── Backend map layers (backend #331 — resolved `/v1/map/layers`) ─
    // Cache-first: the persisted layers snapshot renders instantly; a
    // cold first run awaits the network (explicit loading state
    // upstream) — there are NO bundled factory basemaps anymore.
    const cachedLayers = loadPersistedLayers();
    // Layers known at boot — persisted snapshot first; the cold path
    // replaces them with the fresh catalog (the idle prewarm below
    // reads them).
    let bootLayers: MapCatalogLayer[] = cachedLayers?.data ?? [];
    if (cachedLayers) {
      refreshFromLayers(cachedLayers.data);
      // Warm boot: refresh in the background — the server ETag makes it
      // a cheap conditional GET; metadata/style changes flow through
      // (the active selection is kept; a changed style URL re-applies
      // with force). Dedupes with the overlay store's fetch.
      void refreshLayers();
    } else {
      // Cold first run: await the network so the map has a style at all.
      // (The map-catalog store persists the shared snapshot.)
      const layers = await refreshLayers();
      bootLayers = layers;
      if (layers.length === 0) {
        console.error('[basemap-store] map layers unavailable — no basemaps');
        Notify.create({
          type: 'negative',
          position: 'bottom',
          message: t('basemaps.load_error'),
          timeout: 4000,
        });
        return;
      }
    }

    // Determine which basemap to use
    let basemapToSet: BasemapSwitchItem | undefined;

    if (savedBasemapName) {
      // Try to find the saved basemap by name (renames normalized above)
      basemapToSet = findBasemapBySlug(savedBasemapName);
      if (basemapToSet) {
        console.debug('Restoring saved basemap:', savedBasemapName);
      } else {
        console.debug('Saved basemap not found, using default');
        // Saved name unknown (e.g. renamed basemap) — use the catalog's
        // default flag, falling back to the compile-time default slug.
        basemapToSet = findDefaultBasemap();
      }
    } else {
      // No saved basemap: the catalog's is_default (backend PR #292 seed:
      // wd-outdoor-base-mtk-hill — client relief variant). The keyless
      // OpenFreeMap style is the hidden fallback for when Maptoolkit
      // tiles are unreachable.
      // SAFETY: basemaps is a reactive Pinia array of BasemapSwitchItem at
      // runtime; the `unknown` hop only sidesteps the reactive-proxy type
      // mismatch between the store's declaration and the switch API.
      basemapToSet = findDefaultBasemap() || (basemaps as unknown as Array<BasemapSwitchItem>)[0];
    }

    // A MapTiler-based basemap with a rejected key (suspended/exhausted)
    // would 403 during the FIRST style load — MapLibre then never fires its
    // 'load' event and the map stays blank; switching styles mid-load
    // dead-ends too. Probe the style URL up front and start directly on
    // the keyless fallback when the host rejects it.
    let sessionFallback = false;
    if (
      basemapToSet &&
      typeof basemapToSet.style === 'string' &&
      basemapToSet.style.includes('api.maptiler.com')
    ) {
      try {
        const probe = await probeStyleUrl(basemapToSet.style);
        if (probe && !probe.ok) {
          const fallback = findBasemapBySlug('openfreemap-liberty');
          if (fallback) {
            console.warn(
              `[basemap] Tile host rejected the style (HTTP ${probe.status}) - starting on OpenFreeMap Liberty`
            );
            basemapToSet = fallback;
            sessionFallback = true;
          }
        }
      } catch {
        // Network error: keep the configured basemap; the onMapError
        // fallback in WdMapView handles failures once the map is up
      }
    }

    // Set the active basemap. A startup fallback is session-only (not
    // persisted) so the next session retries the user's chosen basemap.
    if (basemapToSet) {
      void setBasemap(basemapToSet, false, !sessionFallback);
    }

    // Catalog warm-up (perf/fast-first-paint, RE-TIMED after staging
    // profiling): every OTHER layer's style document — basemaps and
    // overlays alike, straight from the catalog — warms the HTTP cache
    // for the switcher. This originally fired at boot idle, which is
    // exactly when the map's first render runs: the ~20 style fetches
    // starved the default style + first setStyle and DELAYED the first
    // map render by seconds. Warm only after the first render settles
    // (map 'idle', fired once), with a timeout fallback so a never-idle
    // session still warms eventually.
    const criticalStyle = typeof basemapToSet?.style === 'string' ? basemapToSet.style : undefined;
    let catalogWarmDone = false;
    const warmCatalogStyles = (): void => {
      if (catalogWarmDone) return;
      catalogWarmDone = true;
      prewarmCatalogStyles(bootLayers, criticalStyle);
    };
    void waitForMap().then(hasMap => {
      // Hermetic tests (services/idle.ts NODE_ENV precedent): the warm
      // fetches and the 20s fallback timer must not race the catalog
      // refresh assertions in the store specs — prewarm behavior is
      // covered by its own unit spec.
      if (import.meta.env.MODE === 'test') return;
      if (hasMap) mapRef.map?.once('idle', warmCatalogStyles);
      window.setTimeout(warmCatalogStyles, 20_000);
    });
  }

  // Share one initialization run across concurrent callers. The catch keeps
  // the returned promise from rejecting unhandled and resets the cache so a
  // failed initialization is retried on the next call.
  function initializeBasemaps(): Promise<void> {
    if (!basemapInitPromise) {
      basemapInitPromise = runBasemapInit().catch(error => {
        basemapInitPromise = null;
        console.error('[basemap-store] Basemap initialization failed:', error);
      });
    }
    return basemapInitPromise;
  }

  // Call initialization immediately
  void initializeBasemaps();

  // Arm the module-level tab-focus listener (see the singleton binding
  // after this store's definition): only an instance that EXISTS may
  // revalidate — a visibility change on a crawler route (no map view,
  // no store) must not create one and boot GPU detection.
  basemapFocusArmed = true;

  // Tab-focus revalidation entry — called by the module-level listener
  // (one conditional GET per focus; the ETag makes it a 304 when
  // nothing changed). Kept as a store method so the listener resolves
  // the ACTIVE pinia's instance — per-instance useEventListener
  // bindings pile up instead: pinia runs this setup in its own scope,
  // so an outer effectScope stop never disposes them (spec finding,
  // 2026-10: stale stores raced the fixtures across tests).
  function revalidateLayersOnFocus(): void {
    if (!basemapInitPromise) return; // still booting — the init fetch is fresh
    void refreshLayers({ revalidate: true });
  }

  return {
    basemaps,
    setBasemap,
    getBasemap,
    initializeBasemaps,
    revalidateLayersOnFocus,
    gpuSpecReady,
    findBasemapBySlug,
    resolveFallbackBasemap,
    syncPresenceVisibility,
    //setEmitter,
  };
});

// ── Tab-focus revalidation (singleton listener) ─────────────────────
// Long-lived tabs: the boot fetch's in-session promise would keep
// serving stale data — ONE conditional GET per tab focus (the server
// ETag makes it a 304 when nothing changed), resolved against the
// ACTIVE pinia's store instance so the fresh catalog feeds the live
// refresh (idle-gated style swap for a changed basemap URL, picker
// re-splice otherwise). Module-level and bound once, guarded by
// `basemapFocusArmed` (set by the first store instance): a visibility
// change on a crawler route — no map view, no store — must not CREATE
// one and boot GPU detection. Per-instance useEventListener bindings
// were the leak alternative: pinia runs the store setup in its own
// effect scope, so callers' scope stops never dispose them and one
// listener per instance piles onto the long-lived document (spec
// finding 2026-10: stale stores raced the fixtures across tests).
let basemapFocusArmed = false;
if (typeof document !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible' || !basemapFocusArmed) return;
    useBasemapStore().revalidateLayersOnFocus();
  });
}
