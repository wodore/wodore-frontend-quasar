/**
 * Map layer catalog — the client side of the backend-defined layer
 * registry (wodore-backend `apps/basemaps`, PR #331 + #313 + #292).
 *
 * * `GET /v1/map/layers?lang=…&spec=…` — the RESOLVED catalog: one
 *   layer per slug (the backend applies the spec fallback chain and
 *   answers with the served `spec` + spec-resolved `style_url`),
 *   `{data: [...], count: N}` envelope, ETag + revalidate-always
 *   caching (one online reload is always fresh — no cache-busting
 *   params, the browser revalidates via If-None-Match).
 * * `GET /v1/map/styles/{slug}.json?spec=&mode=` — the style itself:
 *   resolved by default (a plain MapLibre style any client can use),
 *   `?mode=tokenized` keeps `{{param}}` tokens for customizing
 *   clients.
 */
import type { StyleSpecification } from 'maplibre-gl';
import { clientWodore } from '@clients/index';
import { publicApiBase } from '@services/apiBase';
import { currentLocale } from '@services/locale';

// ── DTO types (narrowed views of the generated client shapes) ────────────

export type MapSpecTier = 'low' | 'medium' | 'high';

/** Parameter schema entry — drives the settings-tab controls. */
export interface MapLayerParameter {
  slug: string;
  kind: 'number' | 'color' | 'boolean' | 'enum' | 'string' | 'date' | 'opacity-curve';
  label: string;
  description: string;
  /** Default value — a whole MapLibre expression subtree for widget
   *  kinds (`opacity-curve`), a scalar otherwise, null for runtime-only
   *  parameters (`date`). */
  default: unknown;
  constraints?: Record<string, unknown> | null;
}

/** Catalog entry for ONE resolved layer (backend #331): no
 *  `variants[]` — the backend resolved the wanted `spec` and serves
 *  the winning row's fields directly. */
export interface MapCatalogLayer {
  slug: string;
  role: 'basemap' | 'overlay' | string;
  name: string;
  description: string;
  /** Menu icon (backend #576): the mono SVG glyph of the layer's
   *  category — its `primary`, else first `legend`, else first `filter`
   *  category — or an icon-library override set on the layer. A
   *  ROOT-RELATIVE media path for owned symbols (`/media/symbols/
   *  mono__….svg`): absolutize against the API origin like `style_url`
   *  (`absolutizeCatalogUrl` — the #285 bug class), absolute URLs pass
   *  through. Null when the layer has neither a category nor an
   *  override (the overlay control shows a neutral generic glyph). */
  icon_url: string | null;
  /** Hex color of the icon's category — a tint HINT only. Owner
   *  decision 2026-12-07: icons render black by default (an `<img>`
   *  cannot be tinted; a mask-image treatment would be needed). Null
   *  for icon-library overrides. */
  icon_color: string | null;
  /** Country code on the country-scoped layers (e.g. `ch`), ''
   *  otherwise. Carried in the DTO only — no UI renders it yet. */
  icon_badge: string;
  slot: string | null;
  order: number;
  show: boolean;
  is_default: boolean;
  /** The SERVED device tier (after the backend's fallback chain
   *  resolved the wanted `?spec=`). */
  spec: MapSpecTier;
  /** The served variant's capability profile (backend #440): 'full' —
   *  a complete MapLibre style; 'subset' — restricted to the subset
   *  whitelist, renderable by Leaflet-class engines (valid as a full
   *  style by construction). Absent on pre-profile cached snapshots. */
  profile?: 'full' | 'subset' | null;
  /** Layer content version — the style-spec release for full rows
   *  ('26.4.4'), the subset revision for subset rows, empty for
   *  externally authored style_url rows (backend #440). */
  version?: string | null;
  /** Spec-resolved style URL — root-relative for owned styles
   *  (absolutize against WODORE_API_HOST, see `absolutizeStyleUrl` —
   *  the #285 bug class), absolute for external styles. */
  style_url: string | null;
  /** Layer content version (ISO timestamp = layer.modified) — the
   *  client's style-cache comparison key (replaces the old `version`
   *  field name, backend #331). */
  modified?: string | null;
  min_zoom: number | null;
  max_zoom: number | null;
  coverage_bbox: number[] | null;
  fallback_min_zoom: number | null;
  fallback: string | null;
  anchors: Record<string, { before: string | null } | undefined> | null;
  preview_url: string | null;
  config: Record<string, unknown> | null;
  interaction: Record<string, unknown> | null;
  parameters: MapLayerParameter[];
  categories: Array<Record<string, unknown>>;
  attributions: Array<{ name?: string; attribution?: string; url?: string }>;
  license: { name?: string; url?: string } | null;
  legend: {
    sections: Array<{
      title: string;
      description?: string;
      type?: string;
      category?: Record<string, unknown>;
      items?: Array<{
        label: string;
        description?: string;
        color?: string;
        width?: number;
        icon?: string;
      }>;
    }>;
    links?: Array<{ name: string; url: string }>;
  } | null;
}

/** `GET /v1/map/layers` response — the generic collection envelope
 *  (one resolved layer per slug; `count` mirrors `data.length`). */
export interface MapLayersResponse {
  data: MapCatalogLayer[];
  count: number;
}

// ── Fetching ─────────────────────────────────────────────────────────────────────

/** In-session catalog cache per (lang, spec, role) — concurrent callers
 *  (overlay compile + basemap picker) share ONE request; a failed fetch
 *  clears the slot so the next call retries. Server ETags own freshness
 *  (revalidate-always) — no cache-busting params, ever. */
const catalogCache = new Map<string, Promise<MapLayersResponse>>();

export class MapCatalogUnavailableError extends Error {
  constructor(cause: unknown) {
    super(`Map catalog unavailable: ${String(cause)}`);
    this.name = 'MapCatalogUnavailableError';
  }
}

/** Normalize a served layer into the narrow DTO (defensive: the
 *  generated envelope types entries as loose dicts — the backend
 *  serializes config/legend/categories that way). */
function toCatalogLayer(raw: Record<string, unknown>): MapCatalogLayer {
  // SAFETY: the served entries carry the scalar/array fields the DTO
  // describes (backend #331 contract); the cast only narrows the loose
  // dicts into the typed shape — no runtime transform.
  return {
    ...(raw as unknown as MapCatalogLayer),
    parameters: (raw.parameters ?? []) as unknown as MapLayerParameter[],
  };
}

/**
 * Upper bound for one catalog fetch attempt (two attempts total, 1.5 s
 * backoff between). A hung/blackholed catalog endpoint must not leave
 * the boot in 'loading' forever with no error surfaced — the abort
 * rejects and map-catalog-store logs + shows the error state, exactly
 * like the style fetches (STYLE_FETCH_TIMEOUT_MS).
 */
const CATALOG_FETCH_TIMEOUT_MS = 30_000;

/** One retrying `GET /v1/map/layers` attempt pair — shared by the layers
 *  fetch below. Returns the normalized envelope. */
async function fetchLayersOnce(query: MapLayersQuery): Promise<MapLayersResponse> {
  let lastError: unknown = 'empty response';
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const { data, error } = await clientWodore.GET('/v1/map/layers', {
        params: { query },
        signal: AbortSignal.timeout(CATALOG_FETCH_TIMEOUT_MS),
      });
      if (!error && data && Array.isArray(data.data)) {
        return {
          data: data.data.map(toCatalogLayer),
          count: data.count ?? data.data.length,
        };
      }
      lastError = error ?? 'empty response';
    } catch (e) {
      // Network throw or CATALOG_FETCH_TIMEOUT_MS abort — retry, then
      // reject loudly (the store's catch logs + shows the error row).
      lastError = e;
    }
    if (attempt === 0) await new Promise(resolve => setTimeout(resolve, 1500));
  }
  throw new MapCatalogUnavailableError(lastError);
}

/** Query params for the layers collection — a typed subset of the
 *  generated operation's query (lang/spec/profile/role/show/fields). */
interface MapLayersQuery {
  lang: string;
  spec?: MapSpecTier;
  profile?: MapLayerProfile;
  role?: 'basemap' | 'overlay';
}

/** Renderer capability the client DECLARES on catalog requests
 *  (backend #440): 'subset' clients never receive full variants —
 *  slugs without a subset variant drop out of the resolved view. */
export type MapLayerProfile = 'full' | 'subset';

/**
 * Fetch the resolved map layer catalog in the given language (default:
 * the active UI locale). The backend resolves `spec` server-side and
 * serves ONE layer per slug (`spec` + `style_url` embedded per entry).
 * `profile` (backend #440) declares the renderer capability: pass
 * 'subset' to receive only Leaflet-class renderable variants (slugs
 * without a subset variant are omitted). Rejects with
 * MapCatalogUnavailableError on failure — callers fall back to their
 * persisted caches.
 *
 * WIRED for OVERLAYS (the #362 leniency gap, live since #440 deployed:
 * the default catalog resolves transport-stops `profile: full`, the
 * fallback's client-side filter hid it, and the fallback never asked
 * for the subset view): the map-catalog store passes
 * `rendererProfile()` — 'subset' on no-WebGL/fallback sessions,
 * undefined (default) on MapLibre sessions. Basemap consumers keep
 * the DEFAULT view deliberately: world-satellite-hybrid has no subset
 * variant and would drop out of the fallback's basemap list — the
 * fallback's raster extraction already gates which default-catalog
 * basemaps render there. WdOverlayControl's client-side profile
 * filter stays as transition + double safety (pre-#440 cached
 * snapshots carry no profile — those rows stay visible-but-inert).
 * The generated client does not carry the param yet (unreleased
 * schema); the query object passes through structurally and
 * openapi-fetch serializes every key, so the param reaches the
 * backend (e2e-asserted on the request URL).
 */
export function fetchMapCatalog(
  lang?: string,
  spec?: MapSpecTier,
  role?: 'basemap' | 'overlay',
  profile?: MapLayerProfile
): Promise<MapLayersResponse> {
  const locale = lang ?? currentLocale();
  const key = `${locale}:${spec ?? '*'}:${role ?? '*'}:${profile ?? '*'}`;
  const cached = catalogCache.get(key);
  if (cached) return cached;
  const promise = fetchLayersOnce({
    lang: locale,
    ...(spec ? { spec } : {}),
    ...(role ? { role } : {}),
    ...(profile ? { profile } : {}),
  });
  catalogCache.set(key, promise);
  promise.catch(() => catalogCache.delete(key));
  return promise;
}

/** Drop cached catalogs (e.g. before a tab-focus revalidation or a
 *  locale round trip) so the next fetch issues a conditional GET (the
 *  browser revalidates the ETag — cheap when unchanged). */
export function clearMapCatalogCache(): void {
  catalogCache.clear();
}

// ── Style endpoint ───────────────────────────────────────────────────────

/** Public origin for root-relative style URLs (catalog `style_url`s
 *  are root-relative paths like `/v1/map/styles/x.json?spec=high`)
 *  — CDN base when one is configured: styles are unauthenticated raw
 *  fetches (services/apiBase.ts). */
function apiBase(): string {
  return publicApiBase() || '';
}

export interface StyleVariantOptions {
  /** Fetch the tokenized sibling ({{param}} tokens kept for client-side
   *  resolution) instead of the resolved document. */
  tokenized?: boolean;
}

/**
 * Absolute URL for a layer's style VARIANT, derived from the catalog's
 * canonical `style_url` — which already embeds the backend's SERVED
 * `spec` and the immutable version token (`&v=<style_version>`, backend
 * #434). Parameterized layers append `mode=tokenized`; the version
 * token rides along, so BOTH variants cache immutable — a client-built
 * URL (the old `styleEndpointUrl`) guessed the spec and lost the token.
 * External style URLs (env-resolved by the backend, e.g. MapTiler) pass
 * through untouched — they carry no parameters.
 */
export function styleVariantUrl(styleUrl: string, opts: StyleVariantOptions = {}): string {
  const url = absolutizeStyleUrl(styleUrl);
  if (!opts.tokenized) return url;
  // URLSearchParams (not a substring test) so a future query param like
  // `x-mode=` can never suppress the append. The query slice keeps this
  // valid for root-relative URLs (no URL base needed).
  const queryAt = url.indexOf('?');
  const params = new URLSearchParams(queryAt === -1 ? '' : url.slice(queryAt + 1));
  if (params.has('mode')) return url;
  return `${url}${queryAt === -1 ? '?' : '&'}mode=tokenized`;
}

/** Absolutize a catalog variant's style URL (root-relative → API origin). */
export function absolutizeStyleUrl(url: string): string {
  return absolutizeCatalogUrl(url);
}

/** Absolutize a root-relative catalog asset URL — a style document OR a
 *  media asset such as a layer's `icon_url`: both are served by the API
 *  origin (CDN base when configured), never the page origin. Absolute
 *  URLs (external styles) pass through untouched. */
export function absolutizeCatalogUrl(url: string): string {
  if (/^https?:\/\//i.test(url)) return url;
  const base = apiBase();
  if (!base) return url;
  return new URL(url, base).href;
}

/** Style fetch cache keyed by URL — tokenized/resolved distinction and
 *  the spec are part of the URL, so one entry per concrete document. */
const styleCache = new Map<string, Promise<StyleSpecification>>();

/** A style URL without its immutable version token (`&v=<hash>`): the
 *  server serves the SAME current document for any `v` (a stale token
 *  answers 200 + the current ETag, just without `immutable` caching —
 *  verified on staging 2027-01), so two URLs differing only in `v` name
 *  the same document for the purpose of the one-shot boot prefetch. */
export function styleUrlKey(url: string): string {
  const at = url.indexOf('?');
  if (at === -1) return url;
  const params = new URLSearchParams(url.slice(at + 1));
  if (!params.has('v')) return url;
  params.delete('v');
  const rest = params.toString();
  return rest ? `${url.slice(0, at)}?${rest}` : url.slice(0, at);
}

/** The boot prefetch slots (perf/first-visit-boot): the default basemap's
 *  and the default-active overlays' style documents, requested at APP
 *  BOOT — in parallel with the map chunk download and the catalog fetch
 *  — under their version-less URLs (the `v` token is only known once the
 *  catalog answers), keyed by `styleUrlKey`. One-shot per document: the
 *  first `fetchMapStyle` whose URL differs from the key only in `v`
 *  adopts the download (and caches the document under its own URL);
 *  every later fetch goes to the network as usual, so the live-refresh
 *  contract (a new `v` is a new document) is untouched. The slots hold
 *  the RESPONSE, not the parsed document: the 378 kB default style's
 *  JSON parse (~0.3 s under a 4× CPU throttle) must run when the map
 *  store consumes it — after the canvas exists — not the moment the
 *  prefetch lands in the middle of the map mount (measured Slow 4G: the
 *  canvas, and with it the splash scheduler's cap timer, moved late). */
const bootStylePrefetches = new Map<string, Promise<Response>>();

/** Start the boot prefetch for a style document (no-op when one is
 *  already pending for that document). Failures are swallowed (the
 *  regular fetch follows). */
export function prefetchBootStyle(styleUrl: string): void {
  const url = styleUrlKey(absolutizeStyleUrl(styleUrl));
  if (bootStylePrefetches.has(url)) return;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STYLE_FETCH_TIMEOUT_MS);
  const promise = fetch(url, {
    headers: { Accept: 'application/json' },
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
  bootStylePrefetches.set(url, promise);
  // Boot timeline: the document's arrival is the slow-link signal the
  // basemap store reads (first mark wins — the basemap's own
  // fetchStyleObject marks the same name for non-prefetched applies).
  if (url.includes(`/${DEFAULT_BASEMAP_SLUG}.json`)) {
    void promise.then(
      () => bootMark('style-fetched'),
      () => undefined
    );
  }
}

/** Whether a pending boot prefetch covers this style URL (tests). */
export function bootStylePrefetchCovers(url: string): boolean {
  return bootStylePrefetches.has(styleUrlKey(url));
}

/** Test hook: forget every pending boot prefetch and cached style
 *  document (the in-session cache is module state). */
export function resetBootStylePrefetch(): void {
  bootStylePrefetches.clear();
  styleCache.clear();
}

/** Upper bound for one style document fetch. A hung/gateway-timeouting
 *  style endpoint must not block the overlay list forever — the fetch
 *  aborts and the layer skips loudly (map-catalog-store). */
const STYLE_FETCH_TIMEOUT_MS = 30_000;

export class MapStyleUnavailableError extends Error {
  constructor(
    public readonly slug: string,
    cause: unknown
  ) {
    super(`Map style '${slug}' unavailable: ${String(cause)}`);
    this.name = 'MapStyleUnavailableError';
  }
}

/** Fetch a style document from the style endpoint (or an absolute URL).
 *  Aborts after STYLE_FETCH_TIMEOUT_MS — see map-catalog-store for the
 *  skip-with-notice handling of failed fetches. */
export function fetchMapStyle(url: string, slug = url): Promise<StyleSpecification> {
  const cached = styleCache.get(url);
  if (cached) return cached;
  // Adopt the boot prefetch (same document, version-less URL) — once.
  const key = styleUrlKey(url);
  const prefetched = bootStylePrefetches.get(key);
  if (prefetched) {
    bootStylePrefetches.delete(key);
    const adopted = prefetched
      .then(res => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return res.json() as Promise<StyleSpecification>;
      })
      .catch(cause => {
        styleCache.delete(url);
        throw new MapStyleUnavailableError(slug, cause);
      });
    styleCache.set(url, adopted);
    return adopted;
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), STYLE_FETCH_TIMEOUT_MS);
  const promise = fetch(url, { headers: { Accept: 'application/json' }, signal: controller.signal })
    .then(res => {
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      return res.json() as Promise<StyleSpecification>;
    })
    .catch(cause => {
      styleCache.delete(url);
      throw new MapStyleUnavailableError(slug, cause);
    })
    .finally(() => clearTimeout(timer));
  styleCache.set(url, promise);
  return promise;
}

// ── Persistence (boot cache + version sync, design.md D1) ────────────────

import { storageGet, storageRemove, storageSet } from '@services/storage';
import { bootMark } from '@services/boot-timeline';

const LAYERS_CACHE_KEY = 'mapLayersCache';
/** The SUBSET view's snapshot key (fallback sessions, profile=subset
 *  fetches): a separate slot so a fallback session's persisted subset
 *  rows (full-only layers absent) never leak into a MapLibre session's
 *  warm boot — and vice versa (the basemap stores read the DEFAULT
 *  view; world-satellite-hybrid has no subset variant). */
const LAYERS_CACHE_SUBSET_KEY = 'mapLayersCache:subset';

/** Pre-#331 cache keys (config-catalog split) — removed on first read
 *  so stale shapes never shadow the new layers cache. */
const LEGACY_CACHE_KEYS = ['mapCatalogCache', 'mapBasemapCatalogCache'];

/** Persisted layers snapshot (last successful fetch, any locale):
 *  `{savedAt, lang, profile, data}` — renders instantly on warm boot,
 *  the background refresh revalidates after (server ETags own
 *  freshness). `profile` selects the view's storage slot: 'subset'
 *  (fallback-session fetch) or null (default catalog). */
export interface PersistedLayers {
  savedAt: string;
  lang: string;
  profile?: 'subset' | null;
  data: MapCatalogLayer[];
}
export function persistLayers(
  layers: MapCatalogLayer[],
  lang: string,
  profile: 'subset' | null = null
): void {
  storageSet(profile === 'subset' ? LAYERS_CACHE_SUBSET_KEY : LAYERS_CACHE_KEY, {
    savedAt: new Date().toISOString(),
    lang,
    profile,
    data: layers,
  } satisfies PersistedLayers);
}

/** Last persisted layers snapshot for ONE view (synchronous — the
 *  storage service preloads its cache at boot). Null on a cold first
 *  run or when the snapshot is from the OTHER view (a fallback
 *  session must not warm-boot the default rows — the #362 gap class —
 *  nor a MapLibre session the subset ones); migrates away the legacy
 *  pre-#331 cache keys when present. Pre-profile snapshots (no
 *  `profile` field) read as the default view; pre-#576 snapshots (rows
 *  without `icon_url`) are DISCARDED — see `isCurrentLayerShape`. */
export function loadPersistedLayers(profile: 'subset' | null = null): PersistedLayers | null {
  for (const legacy of LEGACY_CACHE_KEYS) {
    if (storageGet(legacy) !== null) storageRemove(legacy);
  }
  const key = profile === 'subset' ? LAYERS_CACHE_SUBSET_KEY : LAYERS_CACHE_KEY;
  const cached = storageGet(key) as PersistedLayers | null;
  if (!cached || !Array.isArray(cached.data)) return null;
  if ((cached.profile ?? null) !== profile) return null; // other view's snapshot
  if (!cached.data.every(isCurrentLayerShape)) {
    // A snapshot from before the category icons (backend #576) would
    // compile into the neutral fallback glyph for EVERY layer until the
    // refresh settles — the "all icons are generic" symptom. Treat it
    // as stale: drop it, so the stores cold-boot (explicit loading
    // state, then the fresh catalog) — once per client, the next
    // persist writes the current shape.
    storageRemove(key);
    return null;
  }
  return cached;
}

/** Persisted-row shape guard: every catalog entry since backend #576
 *  carries `icon_url` (null when the layer has no icon). A row without
 *  the member is a pre-#576 row — it holds the retired icon-library
 *  `icon`, which nothing renders any more. */
export function isCurrentLayerShape(row: MapCatalogLayer): boolean {
  // Persisted rows are untrusted JSON at runtime — hasOwn asks for the
  // member itself, whatever the static type claims.
  return Object.hasOwn(row, 'icon_url');
}

/** Persisted-basemap cache (pre-#434) — purged once; freshness now
 *  lives in the immutable versioned URLs + the browser/SW cache. */
const LEGACY_STYLE_CACHE_KEYS = ['mapCatalogStyleCache', 'basemapStyleCache'];

/** One-time cleanup of the retired localStorage style caches (the
 *  immutable `&v=` URLs made them redundant — owner decision 2026-10).
 *  Idempotent and cheap; called from the map-catalog store's boot. */
export function purgeLegacyStyleCaches(): void {
  for (const key of LEGACY_STYLE_CACHE_KEYS) storageRemove(key);
}

/** GPU tier → style `spec` param. `shouldUseRaster` (basemap-store) stays
 *  the single detector; this maps its boolean onto the catalog tiers. */
export function gpuSpec(useRaster: boolean): MapSpecTier {
  return useRaster ? 'low' : 'high';
}

/** Compile-time default basemap slug (backend PR #292 seed: the client
 *  relief variant) — the catalog's `is_default` normally names it. The
 *  cold-first-visit boot prefetch (`prefetchBoot`) requests THIS
 *  style document speculatively; a catalog that defaults elsewhere
 *  simply wastes that one download. */
export const DEFAULT_BASEMAP_SLUG = 'wd-outdoor-base-mtk-hill';

/** Version-less style URL of the default basemap for a device spec —
 *  the boot prefetch target. Root-relative, like the catalog's own
 *  `style_url`s (absolutized by `prefetchBootStyle`). */
export function bootStylePath(spec: MapSpecTier): string {
  return `/v1/map/styles/${DEFAULT_BASEMAP_SLUG}.json?spec=${spec}`;
}

/** The spec the backend serves OVERLAY variants at regardless of the
 *  device tier (the catalog answers `spec: medium` for every overlay row
 *  under a `?spec=high` request — no high overlay variants exist). The
 *  boot prefetch of the default-active overlays' documents builds its
 *  URLs with it; parameterized layers compile from their tokenized
 *  sibling (`mode=tokenized`), so that is the variant requested. */
export const OVERLAY_STYLE_SPEC: MapSpecTier = 'medium';

/** Version-less, tokenized style URL of an overlay for the boot prefetch
 *  (what `loadStyleBundle` asks for once the catalog is in). */
export function bootOverlayStylePath(slug: string): string {
  return `/v1/map/styles/${slug}.json?spec=${OVERLAY_STYLE_SPEC}&mode=tokenized`;
}

// ── Client-side token resolution (mirrors backend resolution.py) ─────────

const TOKEN_WHOLE = /^\{\{([a-z0-9][a-z0-9_.-]*)\}\}$/;
const TOKEN_INLINE = /\{\{([a-z0-9][a-z0-9_.-]*)\}\}/g;

/** A JSON-style tree node after token substitution. */
export type TokenTree =
  | string
  | number
  | boolean
  | null
  | TokenTree[]
  | { [key: string]: TokenTree };

/** Whether a parameter value is substitutable into a style tree. */
function isTokenTree(value: unknown): value is TokenTree {
  if (value === null || ['string', 'number', 'boolean'].includes(typeof value)) return true;
  if (Array.isArray(value)) return value.every(isTokenTree);
  if (typeof value === 'object') return Object.values(value).every(isTokenTree);
  return false;
}

/**
 * Recursively replace `"{{slug}}"` nodes with resolved values.
 *
 * Whole-node tokens may be replaced by scalars OR entire expression
 * subtrees (opacity curves); tokens embedded inside longer strings (URL
 * templates like `…/{{date}}.geojson`) substitute scalar values only.
 * Unknown tokens pass through untouched; `null` values never substitute
 * (runtime params without a current value stay tokenized).
 *
 * The returned tree has the caller's type: resolution only substitutes
 * JSON nodes inside the tree (values are scalars or subtrees from the
 * same style document family).
 */
export function resolveTokens<T>(value: T, values: Record<string, unknown>): T {
  const usable: Record<string, TokenTree> = {};
  for (const [slug, v] of Object.entries(values)) {
    if (v !== undefined && v !== null && isTokenTree(v)) usable[slug] = v;
  }
  // SAFETY: resolveNode preserves the node kinds (strings, arrays,
  // objects, scalars) — the walk returns the same shape it received,
  // only with token strings substituted.
  return resolveNode(value as unknown as TokenTree, usable) as unknown as T;
}

function resolveNode(value: TokenTree, values: Record<string, TokenTree>): TokenTree {
  if (typeof value === 'string') {
    const whole = TOKEN_WHOLE.exec(value);
    if (whole && whole[1]! in values) return values[whole[1]!];
    if (value.includes('{{')) {
      return value.replace(TOKEN_INLINE, (match, slug: string) =>
        slug in values ? String(values[slug]) : match
      );
    }
    return value;
  }
  if (Array.isArray(value)) return value.map(item => resolveNode(item, values));
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, TokenTree>).map(([k, v]) => [
        k,
        resolveNode(v, values),
      ])
    );
  }
  return value;
}

/** Collect the slugs of every `{{token}}` occurring in a value tree. */
export function collectTokens(value: unknown, into = new Set<string>()): Set<string> {
  if (typeof value === 'string') {
    const re = /\{\{([a-z0-9][a-z0-9_.-]*)\}\}/g;
    let m: RegExpExecArray | null;
    while ((m = re.exec(value)) !== null) into.add(m[1]!);
  } else if (Array.isArray(value)) {
    for (const item of value) collectTokens(item, into);
  } else if (value !== null && typeof value === 'object') {
    for (const v of Object.values(value as Record<string, unknown>)) collectTokens(v, into);
  }
  return into;
}

// ── Opacity curve helpers ────────────────────────────────────────────────

/** A parsed `["interpolate",["linear"],["zoom"],z1,v1,…]` expression. */
export interface OpacityCurve {
  /** Zoom stops, strictly ascending. */
  stops: Array<{ zoom: number; opacity: number }>;
}

/** Structural check for an opacity-curve expression (persisted-value guard). */
export function isOpacityCurve(value: unknown): value is OpacityCurve {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const stops = (value as OpacityCurve).stops;
  if (!Array.isArray(stops) || stops.length < 2) return false;
  let prev = -Infinity;
  return stops.every(s => {
    const zoom = (s as { zoom?: unknown }).zoom;
    const opacity = (s as { opacity?: unknown }).opacity;
    if (typeof zoom !== 'number' || typeof opacity !== 'number') return false;
    if (!Number.isFinite(zoom) || !Number.isFinite(opacity) || opacity < 0 || opacity > 1) {
      return false;
    }
    if (zoom <= prev) return false;
    prev = zoom;
    return true;
  });
}

/** Parse the interpolate expression into editable stops (zoom kept read-only). */
export function parseOpacityCurve(expr: unknown): OpacityCurve | undefined {
  if (!Array.isArray(expr) || expr[0] !== 'interpolate') return undefined;
  const rest = expr.slice(3); // [z1, v1, z2, v2, …]
  const stops: OpacityCurve['stops'] = [];
  for (let i = 0; i + 1 < rest.length; i += 2) {
    const zoom = rest[i];
    const opacity = rest[i + 1];
    if (typeof zoom !== 'number' || typeof opacity !== 'number') return undefined;
    stops.push({ zoom, opacity });
  }
  return stops.length >= 2 ? { stops } : undefined;
}

/** Serialize editable stops back into the interpolate expression. */
export function serializeOpacityCurve(curve: OpacityCurve): unknown[] {
  return ['interpolate', ['linear'], ['zoom'], ...curve.stops.flatMap(s => [s.zoom, s.opacity])];
}
