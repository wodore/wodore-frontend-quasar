/**
 * First-visit boot prefetch (perf/first-visit-boot).
 *
 * The first visit's critical path used to be strictly serial — app
 * mount → map chunk mount → GPU benchmark table (unpkg) → catalog
 * (`/v1/map/layers`) → basemap style document → TileJSON → tiles →
 * reveal — although most hops' inputs were known much earlier. This
 * service starts the hops whose inputs ARE known at APP boot, while the
 * map chunk is still mounting (MapPage calls it from its setup):
 *
 *  - the GPU decision: the hardware probe is synchronous (WebGL2,
 *    MAX_TEXTURE_SIZE, cores/memory). A capable machine's `spec` is
 *    `high` right away, a software rasterizer's `low` — the benchmark
 *    table only refines the cache later (basemap-store's probe-first
 *    path). Below the bar nothing is prefetched: detect-gpu decides.
 *  - the catalog: the SAME request the map-catalog store and the
 *    basemap store issue later (`fetchMapCatalog` dedupes onto the
 *    in-flight promise by lang/spec/profile), so their `await` resolves
 *    the moment the network answers instead of a round trip later.
 *  - the default basemap's style document (version-less URL): a cold
 *    first visit has no saved basemap, so the catalog's default applies;
 *    the server serves the current document for any `v` token and
 *    `fetchMapStyle` adopts the prefetch for the catalog's real URL
 *    once (services/map-catalog.ts).
 *  - the default-active overlays' style documents (the fresh-install
 *    group view — huts; tokenized variant): the catalog compile's active
 *    wave then settles before the map mounts.
 *
 * Skipped when a layers snapshot is persisted (every warm boot — the
 * snapshot renders synchronously and the caches hold the styles), a
 * basemap is saved (the default is not what applies) or a `?gpuTier=`
 * override decides the spec. Every fetch is
 * best-effort: a failure costs one request, the regular boot path takes
 * over. Crawlers never reach it (MapPage gates on the map mount).
 */
import {
  bootOverlayStylePath,
  bootStylePath,
  fetchMapCatalog,
  loadPersistedLayers,
  prefetchBootStyle,
  type MapSpecTier,
} from '@services/map-catalog';
import { defaultOverlayGroupSettings, getActiveGroup } from '@stores/map/utils/layer-groups';
import { bootMark } from '@services/boot-timeline';
import { currentLocale } from '@services/locale';
import { forcedGpuTier, rendererProfile } from '@services/gpu-override';
import { storageGet } from '@services/storage';
import {
  probeFirstVerdict,
  readGpuHardwareSignals,
  type ProbeFirstVerdict,
} from '@stores/map/utils/gpu-tier';

export interface BootPrefetchPlan {
  /** The device spec the probe decided (`high` vector / `low` raster). */
  spec: MapSpecTier;
  /** The probe's verdict the plan rests on. */
  verdict: Exclude<ProbeFirstVerdict, 'defer'>;
  /** Slugs of the overlays a fresh install activates (the default
   *  group's view — huts): their style documents prefetch too, so the
   *  catalog compile's active wave settles before the map mounts and
   *  the overlays attach ahead of the basemap (basemap-store
   *  waitForBootOverlays). */
  activeOverlaySlugs: string[];
}

/** Decide what a cold boot may prefetch — pure (unit-tested).
 *
 *  null when nothing should start early: a persisted layers snapshot
 *  (warm boot — the catalog is already in hand), a saved basemap (not
 *  the default that applies), or a probe verdict of 'defer' (detect-gpu
 *  decides the spec — prefetching a guess could waste the request).
 *  A capable probe prefetches for `spec=high`, a software rasterizer
 *  for `spec=low` (the raster variants). */
export function planBootPrefetch(args: {
  hasPersistedLayers: boolean;
  savedBasemap: string | null | undefined;
  verdict: ProbeFirstVerdict;
  /** Slugs of the default group's active overlays (fresh install). */
  defaultActiveOverlaySlugs: readonly string[];
}): BootPrefetchPlan | null {
  if (args.hasPersistedLayers || args.savedBasemap) return null;
  if (args.verdict === 'defer') return null;
  return {
    spec: args.verdict === 'probe-capable' ? 'high' : 'low',
    verdict: args.verdict,
    activeOverlaySlugs: [...args.defaultActiveOverlaySlugs],
  };
}

let ran = false;

/** Start the boot prefetch (idempotent per page). Returns the plan, or
 *  null when nothing was prefetched. */
export function runBootPrefetch(): BootPrefetchPlan | null {
  if (ran) return null;
  ran = true;
  // A ?gpuTier= override decides the spec in the store, not the probe —
  // a prefetched high-spec catalog/style would be wasted.
  if (forcedGpuTier() !== null) return null;
  let hasPersistedLayers: boolean;
  try {
    hasPersistedLayers = loadPersistedLayers(rendererProfile() ?? null) !== null;
  } catch {
    return null;
  }
  const verdict = probeFirstVerdict(readGpuHardwareSignals());
  const plan = planBootPrefetch({
    hasPersistedLayers,
    savedBasemap: storageGet('basemapName') as string | null | undefined,
    verdict,
    defaultActiveOverlaySlugs:
      getActiveGroup(defaultOverlayGroupSettings())?.activeLayerSlugs ?? [],
  });
  if (!plan) return null;
  bootMark('prefetch');
  // The catalog: same key the stores use (lang, spec, default view).
  void fetchMapCatalog(currentLocale(), plan.spec, undefined, rendererProfile()).catch(
    () => undefined
  );
  prefetchBootStyle(bootStylePath(plan.spec));
  for (const slug of plan.activeOverlaySlugs) prefetchBootStyle(bootOverlayStylePath(slug));
  return plan;
}

/** Test hook: allow another runBootPrefetch on this page. */
export function resetBootPrefetch(): void {
  ran = false;
}
