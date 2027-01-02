/**
 * GPU tier classification — the single vocabulary behind the basemap
 * store's raster-vs-vector decision (`shouldUseRaster`), MapLibre's
 * render profile (`mapProfileForTier`) and the `gpu-tier` Umami event,
 * so what analytics reports is exactly what the renderer did. Pure and
 * store-free: unit specs cover it without booting the map.
 *
 * Two inputs feed one decision:
 *  - detect-gpu's `TierResult` (`tier`, `type`, `gpu`), and
 *  - for a GPU the benchmark table could NOT identify, a cheap
 *    hardware probe (WebGL2, MAX_TEXTURE_SIZE, cores/memory).
 *
 * Why the probe exists (2026-12): detect-gpu answers `{ tier: 1, type:
 * 'FALLBACK', gpu: 'brave (Brave)' }` for any renderer string outside
 * its vendor tables — Brave's fingerprint protection reports the
 * renderer as "Brave" — and that tier 1 is a conservative DEFAULT, not
 * a measurement. Read as "weak hardware" it put a capable desktop
 * (real GPU, WebGL fine) on the raster basemap with the weak-GPU
 * optimizations dropped. The design doctrine throughout: a wrong weak
 * classification costs far more than a missed optimization.
 */
import type { TierType } from '@pmndrs/detect-gpu';

/** Known software rasterizers — never capable, whatever the tier or
 *  the probe says (SwiftShader reports WebGL2 + MAX_TEXTURE_SIZE 8192;
 *  the headless screenshot harness relies on it staying weak). */
export const SOFTWARE_GPU_NAMES = [
  'swiftshader',
  'llvmpipe',
  'software',
  'mesa offscreen',
  'softpipe',
];

/** detect-gpu's TierType plus this module's own outcome for an
 *  unidentified GPU that the hardware probe resolved. */
export type GpuTierType = TierType | 'HARDWARE_PROBE';

/** A detect-gpu TierResult, or its resolved / persisted form. `type`,
 *  `fps` and `isMobile` are optional exactly like the trimmed
 *  localStorage entry ({ tier, gpu }). */
export interface GpuTierResult {
  tier: number;
  type?: GpuTierType;
  gpu?: string | null;
  fps?: number;
  isMobile?: boolean;
}

/** detect-gpu outcomes whose tier is a DEFAULT rather than a statement
 *  about the GPU: `FALLBACK` — the renderer matched no vendor family
 *  (Brave's masked "Brave", off-table GPUs) and no blocklist entry;
 *  `BENCHMARK_FETCH_FAILED` — the benchmark data (unpkg) was
 *  unreachable. Both return tier 1 as a guess. A `BENCHMARK` tier is
 *  measured (Adreno 505 → 1 is genuinely weak) and `BLOCKLISTED` is a
 *  known-bad GPU — both are trusted as-is. */
export function isUnidentifiedGpu(type: string | undefined): boolean {
  return type === 'FALLBACK' || type === 'BENCHMARK_FETCH_FAILED';
}

/** The render-decision bucket a GPU result falls into. Order matters
 *  and mirrors the historical branch order of
 *  mapProfileForTier/shouldUseRaster. */
export type GpuTierClass =
  | 'non-webgl' // detect-gpu type WEBGL_UNSUPPORTED (tier -1) — no WebGL context at all
  | 'software-renderer' // known software rasterizer (SwiftShader, llvmpipe, …)
  | 'no-gpu-name' // detect-gpu couldn't identify the GPU (no renderer string)
  | 'detection-failed' // tier < 0 — detection failure or the GPU-detect timeout race; also an UNRESOLVED unidentified GPU
  | 'weak' // tier ≤ 1 — confirmed weak GPU hardware
  | 'medium' // tier 2
  | 'high'; // tier 3+

/** Classify a GPU result into its GpuTierClass. Pure — safe outside a
 *  component (analytics, unit tests). Accepts the trimmed cached shape
 *  ({ tier, gpu }) too: `type`/`fps`/`isMobile` are optional.
 *
 *  tier < 0 is checked FIRST (the capable-failure doctrine): every
 *  tier<0 outcome — blocklisted, benchmark fetch failed, and the
 *  store's own GPU-detect timeout fallback ({tier: -1, type:
 *  'FALLBACK'}, never cached) — is 'detection-failed' = treated as
 *  capable hardware (vector). An UNRESOLVED unidentified GPU (tier ≥ 0,
 *  see isUnidentifiedGpu) lands in the same bucket: detect-gpu's
 *  tier-1 default is not evidence of weak hardware. The store resolves
 *  it through `resolveGpuTier` before deciding, so only a cache entry
 *  written before the probe existed (or a raw detect-gpu result) ever
 *  reaches that branch. */
export function classifyGpuTier(gpuTier: {
  tier: number;
  type?: string;
  gpu?: string | null;
}): GpuTierClass {
  if (gpuTier.tier < 0) {
    return gpuTier.type === 'WEBGL_UNSUPPORTED' ? 'non-webgl' : 'detection-failed';
  }
  if (!gpuTier.gpu) return 'no-gpu-name';
  const gpuName = gpuTier.gpu.toLowerCase();
  if (SOFTWARE_GPU_NAMES.some(s => gpuName.includes(s))) return 'software-renderer';
  if (isUnidentifiedGpu(gpuTier.type)) return 'detection-failed';
  if (gpuTier.tier < 2) return 'weak';
  if (gpuTier.tier === 2) return 'medium';
  return 'high';
}

export interface MapRenderProfile {
  pixelRatio: number;
  fadeDuration: number;
  maxTileCacheSize: number;
  maxParallelImageRequests: number;
}

/**
 * Returns the MapLibre render profile for the detected GPU tier.
 * Pass null (first visit, no cached tier) to get HIGH defaults — real
 * basemap tiles only load after gpuSpecReady resolves, so the HIGH
 * window on first visit is effectively zero.
 */
export function mapProfileForTier(
  gpuTier: { tier: number; type?: string; gpu?: string | null } | null,
  dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1
): MapRenderProfile {
  if (!gpuTier) {
    return {
      pixelRatio: dpr,
      fadeDuration: 300,
      maxTileCacheSize: 400,
      maxParallelImageRequests: 32,
    };
  }

  switch (classifyGpuTier(gpuTier)) {
    // No GPU name (detect-gpu couldn't identify), a known software
    // renderer, or no WebGL at all — treat as lowest-spec
    case 'non-webgl':
    case 'no-gpu-name':
    case 'software-renderer':
      return { pixelRatio: 1, fadeDuration: 0, maxTileCacheSize: 100, maxParallelImageRequests: 8 };

    // Detection failure — capable hardware that detect-gpu couldn't classify
    case 'detection-failed':
      return {
        pixelRatio: Math.min(dpr, 2),
        fadeDuration: 0,
        maxTileCacheSize: 100,
        maxParallelImageRequests: 8,
      };

    // LOW: confirmed weak GPU hardware
    case 'weak':
      return {
        pixelRatio: Math.min(dpr, 1.5),
        fadeDuration: 0,
        maxTileCacheSize: 100,
        maxParallelImageRequests: 8,
      };

    // MEDIUM
    case 'medium':
      return {
        pixelRatio: Math.min(dpr, 2),
        fadeDuration: 300,
        maxTileCacheSize: 200,
        maxParallelImageRequests: 16,
      };

    // HIGH (tier 3+)
    case 'high':
      return {
        pixelRatio: dpr,
        fadeDuration: 300,
        maxTileCacheSize: 400,
        maxParallelImageRequests: 32,
      };
  }
}

// ── Hardware probe for unidentified GPUs ────────────────────────────────

/** The probe's inputs, read once per boot by `readGpuHardwareSignals`;
 *  the verdict itself (`probeHardwareCapable`, `resolveGpuTier`) is
 *  pure. Absent signals are 0/false — no WebGL2 context (policy, no
 *  hardware), Firefox has no `deviceMemory` — and read as "not
 *  capable" on their own. */
export interface GpuHardwareSignals {
  /** A WebGL2 context could be created. */
  webgl2: boolean;
  /** `gl.MAX_TEXTURE_SIZE` of that context (0 without one). */
  maxTextureSize: number;
  /** `navigator.hardwareConcurrency` (0 when undisclosed). */
  hardwareConcurrency: number;
  /** `navigator.deviceMemory` in GB (0 when undisclosed). */
  deviceMemory: number;
}

/** The bar an UNIDENTIFIED GPU must clear to count as capable:
 *  WebGL2 with ≥ 8192 px textures (2017+ GPU hardware; Adreno 5xx and
 *  Mali-T8xx generations cap at 4096) on a machine that is not low-end
 *  on BOTH CPU and RAM — either signal suffices, so a browser that
 *  masks one (Firefox: no deviceMemory; Brave's strict mode farbles
 *  hardwareConcurrency) does not sink a capable machine. Everything
 *  else keeps detect-gpu's weak default. */
export function probeHardwareCapable(signals: GpuHardwareSignals): boolean {
  return (
    signals.webgl2 &&
    signals.maxTextureSize >= 8192 &&
    (signals.hardwareConcurrency >= 4 || signals.deviceMemory >= 4)
  );
}

/** Tier for an unidentified GPU the probe found capable: MEDIUM —
 *  vector basemap, every optimization active — rather than HIGH,
 *  whose uncapped pixelRatio (= devicePixelRatio) an unmeasured GPU
 *  has not earned. */
export const PROBED_CAPABLE_TIER = 2;

/** Resolve a detect-gpu result into a decidable GpuTierResult. Pure.
 *
 *  Returns the input untouched (`probed: false`) for every result that
 *  is already a statement about the GPU: tier < 0 (detection failure
 *  and the store's timeout race — that semantics is unchanged), a
 *  measured BENCHMARK or BLOCKLISTED tier, an earlier probe's verdict
 *  (idempotent, cache round trips), no renderer string, and a known
 *  software rasterizer (probed never — see SOFTWARE_GPU_NAMES). Only
 *  an unidentified GPU (`isUnidentifiedGpu`) is probed: capable →
 *  `PROBED_CAPABLE_TIER`, otherwise tier 1 (weak); both carry type
 *  `HARDWARE_PROBE` so the cache, analytics and `classifyGpuTier` see
 *  a definite tier instead of detect-gpu's default. */
export function resolveGpuTier(
  gpuTier: GpuTierResult,
  signals: GpuHardwareSignals
): { gpuTier: GpuTierResult; probed: boolean } {
  if (gpuTier.tier < 0 || !isUnidentifiedGpu(gpuTier.type)) return { gpuTier, probed: false };
  const gpuName = gpuTier.gpu?.toLowerCase() ?? '';
  if (!gpuName || SOFTWARE_GPU_NAMES.some(s => gpuName.includes(s)))
    return { gpuTier, probed: false };
  return {
    gpuTier: {
      ...gpuTier,
      tier: probeHardwareCapable(signals) ? PROBED_CAPABLE_TIER : 1,
      type: 'HARDWARE_PROBE',
    },
    probed: true,
  };
}

/** Read the probe's signals from the live browser: ONE WebGL2 context
 *  (released again right after), which also yields the unmasked
 *  renderer name for the store's console diagnostic — the old
 *  `[perf]` line opened its own second context for that. Never throws:
 *  a refused context (policy, no WebGL) reads as absent signals. */
export function readGpuHardwareSignals(): GpuHardwareSignals & { unmaskedRenderer: string | null } {
  let webgl2 = false;
  let maxTextureSize = 0;
  let unmaskedRenderer: string | null = null;
  try {
    const gl = document.createElement('canvas').getContext('webgl2');
    if (gl) {
      webgl2 = true;
      maxTextureSize = Number(gl.getParameter(gl.MAX_TEXTURE_SIZE)) || 0;
      const debug = gl.getExtension('WEBGL_debug_renderer_info');
      if (debug) unmaskedRenderer = String(gl.getParameter(debug.UNMASKED_RENDERER_WEBGL));
      gl.getExtension('WEBGL_lose_context')?.loseContext();
    }
  } catch {
    // WebGL refused by policy / no context: absent signals → not capable
  }
  const nav = typeof navigator === 'undefined' ? undefined : navigator;
  const deviceMemory = (nav as (Navigator & { deviceMemory?: number }) | undefined)?.deviceMemory;
  return {
    webgl2,
    maxTextureSize,
    hardwareConcurrency: nav?.hardwareConcurrency ?? 0,
    deviceMemory: deviceMemory ?? 0,
    unmaskedRenderer,
  };
}

// ── Probe-first boot decision ─────────────────────────────────────────────

/** What the hardware probe alone decides on a cold cache, BEFORE
 *  detect-gpu's benchmark table has downloaded (perf/first-visit-boot):
 *  - `'probe-capable'`: the GPU clears the capable bar → boot on the
 *    vector path right now (`PROBED_CAPABLE_TIER`); the benchmark table
 *    refines the CACHE in the background for the next visit.
 *  - `'software'`: a known software rasterizer → the raster path right
 *    now (detect-gpu would say the same — llvmpipe via the probe, the
 *    rest via its blocklist — after the download).
 *  - `'defer'`: below the bar or nothing readable → decide as before
 *    (await detect-gpu, raced against its timeout). Here the weak-GPU
 *    raster decision is the point and the wait is justified. */
export type ProbeFirstVerdict = 'probe-capable' | 'software' | 'defer';

export function probeFirstVerdict(
  signals: GpuHardwareSignals & { unmaskedRenderer: string | null }
): ProbeFirstVerdict {
  const name = (signals.unmaskedRenderer ?? '').toLowerCase();
  if (name && SOFTWARE_GPU_NAMES.some(s => name.includes(s))) return 'software';
  return probeHardwareCapable(signals) ? 'probe-capable' : 'defer';
}

/** Name recorded for a probe-first GPU whose renderer string the browser
 *  withholds (Brave's strict mode, Firefox's resistFingerprinting).
 *  classifyGpuTier answers 'no-gpu-name' — the raster path — for an
 *  EMPTY name, so a capable verdict must carry one. */
export const PROBE_ANONYMOUS_GPU = 'hardware-probe';

/** The tier a probe-first boot starts on (both verdicts carry type
 *  HARDWARE_PROBE so the cache, analytics and classifyGpuTier see a
 *  definite tier; a software rasterizer keeps its tier at 0 —
 *  classifyGpuTier reads the name and answers 'software-renderer'). */
export function probeFirstTier(
  verdict: Exclude<ProbeFirstVerdict, 'defer'>,
  unmaskedRenderer: string | null
): GpuTierResult {
  return {
    tier: verdict === 'software' ? 0 : PROBED_CAPABLE_TIER,
    type: 'HARDWARE_PROBE',
    gpu: unmaskedRenderer || PROBE_ANONYMOUS_GPU,
  };
}

/** Whether a detect-gpu result is a MEASUREMENT worth caching for the
 *  next visit: a benchmarked or blocklisted GPU is; the unidentified
 *  (FALLBACK — the probe resolves those separately) and the failed
 *  table fetch (BENCHMARK_FETCH_FAILED — retry next visit, like the
 *  timeout) are not. Tier < 0 never reaches here. */
export function isMeasuredTier(type: string | undefined): boolean {
  return type === 'BENCHMARK' || type === 'BLOCKLISTED';
}
