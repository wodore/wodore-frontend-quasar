// @vitest-environment happy-dom
//
// GPU tier classification (stores/map/utils/gpu-tier) — the pure
// vocabulary behind the raster-vs-vector decision, MapLibre's render
// profile and the `gpu-tier` Umami event, plus the hardware probe for
// GPUs detect-gpu cannot identify.
//
// Root cause pinned here (owner's desktop Brave, 2026-12): detect-gpu
// answers { tier: 1, type: 'FALLBACK', gpu: 'brave (Brave)' } for a
// renderer string outside its vendor tables (Brave's fingerprint
// protection reports "Brave") — tier 1 is its conservative DEFAULT, not
// a measurement, and read as "weak" it put a capable machine on the
// raster path. The fixtures below are the real library's output shapes
// (verified against @pmndrs/detect-gpu 6.0.32 with the bundled
// benchmark files).
//
// happy-dom only for readGpuHardwareSignals (document/navigator); the
// classification itself is pure.
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  PROBE_ANONYMOUS_GPU,
  PROBED_CAPABLE_TIER,
  classifyGpuTier,
  isMeasuredTier,
  isUnidentifiedGpu,
  mapProfileForTier,
  probeFirstTier,
  probeFirstVerdict,
  probeHardwareCapable,
  readGpuHardwareSignals,
  resolveGpuTier,
  type GpuHardwareSignals,
} from '@stores/map/utils/gpu-tier';

// ── Fixtures: real detect-gpu 6.0.32 results ────────────────────────────

/** Brave's masked renderer — the owner's log line, verbatim shape. */
const BRAVE = { tier: 1, type: 'FALLBACK', gpu: 'brave (Brave)', isMobile: false } as const;
/** A measured weak mobile GPU (m-adreno.json: wileyfox swift 2 plus, 15 fps). */
const ADRENO_505 = {
  tier: 1,
  type: 'BENCHMARK',
  gpu: 'qualcomm adreno 505',
  fps: 15,
  isMobile: true,
  device: 'wileyfox swift 2 plus',
} as const;
/** Measured weak desktop iGPU (d-intel.json, 22 fps) — tier 1 is earned. */
const UHD_620 = {
  tier: 1,
  type: 'BENCHMARK',
  gpu: 'intel mesa dri intel uhd graphics 620',
  fps: 22,
  isMobile: false,
} as const;
/** The headless harness: headless Chromium renders through SwiftShader. */
const SWIFTSHADER = { tier: 0, type: 'BLOCKLISTED', gpu: 'swiftshader', isMobile: false } as const;
/** llvmpipe is NOT in detect-gpu's blocklist — it comes back unidentified. */
const LLVMPIPE = {
  tier: 1,
  type: 'FALLBACK',
  gpu: 'llvmpipe (llvmpipe (LLVM 12.0.0, 256 bits))',
  isMobile: false,
} as const;
/** unpkg unreachable: a known GPU, no benchmark data. */
const RTX_FETCH_FAILED = {
  tier: 1,
  type: 'BENCHMARK_FETCH_FAILED',
  gpu: 'nvidia geforce rtx 4080 (ANGLE (NVIDIA, NVIDIA GeForce RTX 4080))',
  isMobile: false,
} as const;
/** The store's GPU-detect timeout race (never cached). */
const TIMEOUT = { tier: -1, type: 'FALLBACK' } as const;

// ── Hardware signals ────────────────────────────────────────────────────

const DESKTOP = { webgl2: true, maxTextureSize: 16384, hardwareConcurrency: 8, deviceMemory: 8 };
/** Firefox: no navigator.deviceMemory at all. */
const FIREFOX = { webgl2: true, maxTextureSize: 8192, hardwareConcurrency: 8, deviceMemory: 0 };
/** Brave strict mode farbles hardwareConcurrency; deviceMemory carries it. */
const CORES_MASKED = {
  webgl2: true,
  maxTextureSize: 16384,
  hardwareConcurrency: 2,
  deviceMemory: 8,
};
/** No WebGL2 context (policy, old driver, no WebGL at all). */
const NO_WEBGL2 = { webgl2: false, maxTextureSize: 0, hardwareConcurrency: 8, deviceMemory: 8 };
/** 2016-era mobile GPU generation caps at 4096 — Adreno 5xx, Mali-T8xx. */
const ADRENO_5XX_PHONE = {
  webgl2: true,
  maxTextureSize: 4096,
  hardwareConcurrency: 8,
  deviceMemory: 3,
};
/** Low-end on BOTH CPU and RAM. */
const LOW_END = { webgl2: true, maxTextureSize: 8192, hardwareConcurrency: 2, deviceMemory: 2 };
/** SwiftShader passes every capability signal — the name must win. */
const SWIFTSHADER_SIGNALS = {
  webgl2: true,
  maxTextureSize: 8192,
  hardwareConcurrency: 8,
  deviceMemory: 8,
};

// ── isUnidentifiedGpu ───────────────────────────────────────────────────

describe('isUnidentifiedGpu — detect-gpu types whose tier is a default, not a measurement', () => {
  it('FALLBACK and BENCHMARK_FETCH_FAILED are unidentified', () => {
    expect(isUnidentifiedGpu('FALLBACK')).toBe(true);
    expect(isUnidentifiedGpu('BENCHMARK_FETCH_FAILED')).toBe(true);
  });

  it('measured, blocklisted, unsupported and probed results are statements', () => {
    for (const type of ['BENCHMARK', 'BLOCKLISTED', 'WEBGL_UNSUPPORTED', 'SSR', 'HARDWARE_PROBE']) {
      expect(isUnidentifiedGpu(type)).toBe(false);
    }
    // the trimmed cache shape has no type at all
    expect(isUnidentifiedGpu(undefined)).toBe(false);
  });
});

// ── probeHardwareCapable ────────────────────────────────────────────────

describe('probeHardwareCapable — the bar an unidentified GPU must clear', () => {
  it('a capable desktop clears it', () => {
    expect(probeHardwareCapable(DESKTOP)).toBe(true);
  });

  it('either CPU or RAM suffices (Firefox has no deviceMemory, Brave farbles cores)', () => {
    expect(probeHardwareCapable(FIREFOX)).toBe(true);
    expect(probeHardwareCapable(CORES_MASKED)).toBe(true);
  });

  it('no WebGL2 context → not capable', () => {
    expect(probeHardwareCapable(NO_WEBGL2)).toBe(false);
  });

  it('4096-texture GPU generation → not capable, whatever the cores say', () => {
    expect(probeHardwareCapable(ADRENO_5XX_PHONE)).toBe(false);
  });

  it('low-end on both CPU and RAM → not capable', () => {
    expect(probeHardwareCapable(LOW_END)).toBe(false);
  });

  it('absent signals (0/false) read as not capable', () => {
    expect(
      probeHardwareCapable({
        webgl2: false,
        maxTextureSize: 0,
        hardwareConcurrency: 0,
        deviceMemory: 0,
      })
    ).toBe(false);
  });
});

// ── resolveGpuTier ──────────────────────────────────────────────────────

describe('resolveGpuTier — unidentified GPUs are probed, everything else passes through', () => {
  it('Brave-masked renderer on capable hardware → PROBED_CAPABLE_TIER, type HARDWARE_PROBE', () => {
    const { gpuTier, probed } = resolveGpuTier(BRAVE, DESKTOP);
    expect(probed).toBe(true);
    expect(gpuTier).toEqual({ ...BRAVE, tier: PROBED_CAPABLE_TIER, type: 'HARDWARE_PROBE' });
    expect(PROBED_CAPABLE_TIER).toBe(2);
  });

  it('Brave-masked renderer on weak hardware → tier 1, type HARDWARE_PROBE (a decision, not a default)', () => {
    const { gpuTier, probed } = resolveGpuTier(BRAVE, NO_WEBGL2);
    expect(probed).toBe(true);
    expect(gpuTier).toEqual({ ...BRAVE, tier: 1, type: 'HARDWARE_PROBE' });
  });

  it('benchmark fetch failed (unpkg down) → probed like an unknown GPU', () => {
    const { gpuTier, probed } = resolveGpuTier(RTX_FETCH_FAILED, DESKTOP);
    expect(probed).toBe(true);
    expect(gpuTier).toMatchObject({ tier: 2, type: 'HARDWARE_PROBE' });
  });

  it('a measured weak tier is trusted — the probe never upgrades it', () => {
    expect(resolveGpuTier(ADRENO_505, DESKTOP)).toEqual({ gpuTier: ADRENO_505, probed: false });
    expect(resolveGpuTier(UHD_620, DESKTOP)).toEqual({ gpuTier: UHD_620, probed: false });
  });

  it('SwiftShader stays weak even though it clears every capability signal (headless harness)', () => {
    // BLOCKLISTED is a statement about the GPU → not probed at all
    expect(resolveGpuTier(SWIFTSHADER, SWIFTSHADER_SIGNALS)).toEqual({
      gpuTier: SWIFTSHADER,
      probed: false,
    });
    expect(classifyGpuTier(SWIFTSHADER)).toBe('software-renderer');
  });

  it('a software renderer detect-gpu does not know (llvmpipe) is never probed', () => {
    const result = resolveGpuTier(LLVMPIPE, SWIFTSHADER_SIGNALS);
    expect(result).toEqual({ gpuTier: LLVMPIPE, probed: false });
    expect(classifyGpuTier(result.gpuTier)).toBe('software-renderer');
  });

  it('the detection-failure path (tier < 0, the timeout race) is unchanged', () => {
    expect(resolveGpuTier(TIMEOUT, DESKTOP)).toEqual({ gpuTier: TIMEOUT, probed: false });
    expect(classifyGpuTier(TIMEOUT)).toBe('detection-failed');
  });

  it('no renderer string → nothing to probe (stays no-gpu-name)', () => {
    const result = resolveGpuTier({ tier: 1, type: 'FALLBACK' }, DESKTOP);
    expect(result).toEqual({ gpuTier: { tier: 1, type: 'FALLBACK' }, probed: false });
    expect(classifyGpuTier(result.gpuTier)).toBe('no-gpu-name');
  });

  it('idempotent: a probed verdict passes through unchanged (cache round trips)', () => {
    const once = resolveGpuTier(BRAVE, DESKTOP).gpuTier;
    // ...even when the hardware now reads as weak: the cached verdict
    // is consumed as-is until the 2-day window expires
    expect(resolveGpuTier(once, NO_WEBGL2)).toEqual({ gpuTier: once, probed: false });
  });
});

// ── classifyGpuTier / mapProfileForTier on the resolved and raw shapes ──

describe('classifyGpuTier — unidentified and probed shapes', () => {
  it('an UNRESOLVED unidentified GPU is not weak (same bucket as tier < 0)', () => {
    // a cache entry written before the probe existed, or a raw
    // detect-gpu result: detect-gpu's tier-1 default is no evidence
    expect(classifyGpuTier(BRAVE)).toBe('detection-failed');
    expect(classifyGpuTier(RTX_FETCH_FAILED)).toBe('detection-failed');
  });

  it('software names still win over the unidentified branch', () => {
    expect(classifyGpuTier(LLVMPIPE)).toBe('software-renderer');
  });

  it('a probed verdict classifies by its tier', () => {
    expect(classifyGpuTier({ ...BRAVE, tier: 2, type: 'HARDWARE_PROBE' })).toBe('medium');
    expect(classifyGpuTier({ ...BRAVE, tier: 1, type: 'HARDWARE_PROBE' })).toBe('weak');
  });

  it('measured tiers keep their meaning', () => {
    expect(classifyGpuTier(ADRENO_505)).toBe('weak');
    expect(classifyGpuTier(UHD_620)).toBe('weak');
  });
});

describe('mapProfileForTier — the Brave session', () => {
  const dpr = 3;

  it('raw Brave shape (stale cache) → the capable profile, never the weak one', () => {
    expect(mapProfileForTier(BRAVE, dpr)).toEqual(mapProfileForTier(TIMEOUT, dpr));
    expect(mapProfileForTier(BRAVE, dpr).fadeDuration).toBe(0);
  });

  it('probed capable → MEDIUM profile (vector, fades on, pixelRatio capped at 2)', () => {
    const { gpuTier } = resolveGpuTier(BRAVE, DESKTOP);
    expect(mapProfileForTier(gpuTier, dpr)).toEqual({
      pixelRatio: 2,
      fadeDuration: 300,
      maxTileCacheSize: 200,
      maxParallelImageRequests: 16,
    });
  });

  it('probed weak → the weak profile', () => {
    const { gpuTier } = resolveGpuTier(BRAVE, NO_WEBGL2);
    expect(mapProfileForTier(gpuTier, dpr)).toEqual({
      pixelRatio: 1.5,
      fadeDuration: 0,
      maxTileCacheSize: 100,
      maxParallelImageRequests: 8,
    });
  });
});

// ── readGpuHardwareSignals (DOM adapter) ────────────────────────────────

describe('readGpuHardwareSignals — the browser-side reader', () => {
  afterEach(() => {
    vi.restoreAllMocks();
    delete (navigator as { deviceMemory?: number }).deviceMemory;
  });

  /** A WebGL2 context stub that looks like Brave on a capable desktop.
   *  `renderer: null` = the debug extension is withheld (Brave's strict
   *  mode on a WebGL2 context). */
  function stubWebgl2(maxTextureSize: number, renderer: string | null) {
    const loseContext = vi.fn();
    const debug = renderer === null ? null : { UNMASKED_RENDERER_WEBGL: 37446 };
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () =>
        ({
          MAX_TEXTURE_SIZE: 3379,
          getParameter: (p: number) =>
            p === 3379 ? maxTextureSize : p === 37446 && debug ? renderer : null,
          getExtension: (name: string) =>
            name === 'WEBGL_debug_renderer_info'
              ? debug
              : name === 'WEBGL_lose_context'
                ? { loseContext }
                : null,
        }) as unknown as WebGL2RenderingContext
    );
    return { loseContext };
  }

  it('reads MAX_TEXTURE_SIZE, the unmasked renderer and releases the context', () => {
    const { loseContext } = stubWebgl2(16384, 'Brave');
    const signals = readGpuHardwareSignals();
    expect(signals).toMatchObject({
      webgl2: true,
      maxTextureSize: 16384,
      unmaskedRenderer: 'Brave',
    });
    expect(typeof signals.hardwareConcurrency).toBe('number');
    expect(loseContext).toHaveBeenCalledTimes(1);
    expect(probeHardwareCapable(signals)).toBe(true); // happy-dom: 8 cores
  });

  it("without the debug extension the renderer is null (the store falls back to detect-gpu's name)", () => {
    stubWebgl2(8192, null);
    expect(readGpuHardwareSignals().unmaskedRenderer).toBeNull();
  });

  it('no WebGL2 context (happy-dom default) → absent signals', () => {
    const signals = readGpuHardwareSignals();
    expect(signals).toEqual({
      webgl2: false,
      maxTextureSize: 0,
      hardwareConcurrency: expect.any(Number),
      deviceMemory: 0,
      unmaskedRenderer: null,
    });
    expect(probeHardwareCapable(signals)).toBe(false);
  });

  it('a refused context (policy) never throws — absent signals', () => {
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => {
      throw new Error('blocked by policy');
    });
    expect(readGpuHardwareSignals()).toMatchObject({
      webgl2: false,
      maxTextureSize: 0,
      unmaskedRenderer: null,
    });
  });

  it('navigator.deviceMemory is read when the browser exposes it', () => {
    Object.defineProperty(navigator, 'deviceMemory', { value: 4, configurable: true });
    expect(readGpuHardwareSignals().deviceMemory).toBe(4);
  });
});

// ── Probe-first boot decision (perf/first-visit-boot) ─────────────────────
// On a cold cache the synchronous hardware probe decides BEFORE detect-gpu's
// benchmark table downloads (unpkg — on the critical path of the catalog,
// the basemap style and the overlays; up to the 3.5 s race when the CDN is
// slow or blocked). The vocabulary above is unchanged; this section pins
// which verdicts the probe may decide alone.

describe('probeFirstVerdict — what the probe may decide without the benchmark table', () => {
  const capable: GpuHardwareSignals = {
    webgl2: true,
    maxTextureSize: 16384,
    hardwareConcurrency: 8,
    deviceMemory: 0,
  };

  it('a capable GPU (any renderer string) → probe-capable: boot on the vector path now', () => {
    expect(
      probeFirstVerdict({
        ...capable,
        unmaskedRenderer: 'ANGLE (Intel, Mesa Intel(R) Iris(R) Xe Graphics)',
      })
    ).toBe('probe-capable');
    expect(probeFirstVerdict({ ...capable, unmaskedRenderer: null })).toBe('probe-capable');
  });

  it('a known software rasterizer → software, even with capable-looking signals (SwiftShader reports 8192+ textures)', () => {
    for (const name of [
      'ANGLE (Google, Vulkan 1.3.0 (SwiftShader Device (Subzero)), SwiftShader driver)',
      'llvmpipe (LLVM 12.0.0, 256 bits)',
      'Mesa OffScreen',
    ]) {
      expect(probeFirstVerdict({ ...capable, unmaskedRenderer: name })).toBe('software');
    }
  });

  it('below the capable bar → defer: detect-gpu decides (the raster decision is the point there)', () => {
    expect(
      probeFirstVerdict({ ...capable, webgl2: false, unmaskedRenderer: 'Intel HD 3000' })
    ).toBe('defer');
    expect(
      probeFirstVerdict({
        ...capable,
        maxTextureSize: 4096,
        unmaskedRenderer: 'Qualcomm Adreno 505',
      })
    ).toBe('defer');
    expect(probeFirstVerdict({ ...capable, hardwareConcurrency: 2, unmaskedRenderer: null })).toBe(
      'defer'
    );
  });
});

describe('probeFirstTier + isMeasuredTier — the boot tier and what the background fetch may cache', () => {
  it('probe-capable boots on PROBED_CAPABLE_TIER (vector, MEDIUM profile) with the probe type', () => {
    const tier = probeFirstTier('probe-capable', 'ANGLE (Intel, Iris Xe)');
    expect(tier).toEqual({
      tier: PROBED_CAPABLE_TIER,
      type: 'HARDWARE_PROBE',
      gpu: 'ANGLE (Intel, Iris Xe)',
    });
    expect(classifyGpuTier(tier)).toBe('medium');
    expect(mapProfileForTier(tier).pixelRatio).toBeLessThanOrEqual(2);
  });

  it('software boots on tier 0 with the rasterizer name — classifyGpuTier reads software-renderer', () => {
    const tier = probeFirstTier('software', 'ANGLE (SwiftShader driver)');
    expect(tier.tier).toBe(0);
    expect(classifyGpuTier(tier)).toBe('software-renderer');
  });

  it('a withheld renderer string (Brave strict mode, resistFingerprinting) gets a placeholder name — an empty one would classify no-gpu-name → raster', () => {
    const tier = probeFirstTier('probe-capable', null);
    expect(tier).toEqual({
      tier: PROBED_CAPABLE_TIER,
      type: 'HARDWARE_PROBE',
      gpu: PROBE_ANONYMOUS_GPU,
    });
    expect(classifyGpuTier(tier)).toBe('medium');
  });

  it('only a measured result is worth caching for the next visit', () => {
    expect(isMeasuredTier('BENCHMARK')).toBe(true);
    expect(isMeasuredTier('BLOCKLISTED')).toBe(true);
    expect(isMeasuredTier('FALLBACK')).toBe(false);
    expect(isMeasuredTier('BENCHMARK_FETCH_FAILED')).toBe(false);
    expect(isMeasuredTier(undefined)).toBe(false);
  });
});
