/**
 * Accommodation deep-link prefetch (perf/hut-fast-first-paint, owner
 * 2026-10).
 *
 * Visitors arriving on /hut/:slug (e.g. from a search engine) wait for
 * the whole boot chain before the detail request even starts. This
 * service fires the request at the EARLIEST boot moment — before i18n,
 * the map or any store exists — and hands the response to the
 * accommodation entry's fetch when it asks for the same slug+lang. On a
 * miss (different slug/lang) the fetch still warms the HTTP cache for
 * the real request.
 *
 * Geoplace-first (owner 2026-12, geoplaces become the only source for
 * accommodations): the boot request reads the unified place detail and
 * falls back to the huts model only on a 404 — the same order the entry
 * fetch applies, so a geoplace slug never spends a /v1/huts request and
 * a hut slug keeps its head start. The consumer branches on `source`.
 *
 * Purely additive: no consumer → the prefetched promise is simply never
 * awaited (a cached response costs nothing). Works identically on web
 * and Capacitor — no nginx/edge involvement.
 */

import { publicApiBase } from './apiBase';

/** Which API answered — mirrors the accommodation entry's discriminator. */
export type PrefetchedAccommodationSource = 'geoplace' | 'huts';

/** The prefetched detail: the raw JSON of the endpoint that resolved. */
export interface PrefetchedAccommodation {
  source: PrefetchedAccommodationSource;
  data: unknown;
}

interface PrefetchedEntry {
  slug: string;
  lang: string;
  /** Resolves to the detail of the endpoint that resolved (or rejects —
   * consumers treat a rejected prefetch as a miss and fetch normally). */
  promise: Promise<PrefetchedAccommodation>;
}

let prefetched: PrefetchedEntry | null = null;

const HUT_PATH_RE = /\/(?:m\/)?hut\/([a-z0-9-]+)/i;

/** Persisted UI language, read dependency-free at boot (mirrors the
 *  theme sniff in index.html — the locale service is not up yet).
 *  Fallback 'en' matches the app's fallback locale. */
function sniffLang(): string {
  try {
    const raw = localStorage.getItem('CapacitorStorage.wodore:userSettings');
    const lang = raw ? ((JSON.parse(raw) || {}).ui || {}).language : undefined;
    return typeof lang === 'string' && lang ? lang : 'en';
  } catch {
    return 'en';
  }
}

async function fetchJson(url: string, what: string): Promise<unknown> {
  const res = await fetch(url, { headers: { Accept: 'application/json' } });
  if (!res.ok) {
    // The status rides on the error so the chain can branch on a 404
    // ("not a geoplace") without parsing bodies.
    throw new PrefetchHttpError(what, res.status);
  }
  return res.json() as Promise<unknown>;
}

/** A non-2xx prefetch response. */
export class PrefetchHttpError extends Error {
  readonly status: number;
  constructor(what: string, status: number) {
    super(`${what} prefetch HTTP ${String(status)}`);
    this.name = 'PrefetchHttpError';
    this.status = status;
  }
}

/**
 * Load one accommodation's detail geoplace-first: the unified place
 * detail, and on a 404 the huts model (the legacy home of hut slugs
 * while it still exists). Any other failure rejects — the consumer then
 * fetches normally and surfaces the real error. Exported for tests;
 * boot goes through {@link startHutPrefetch}.
 */
export async function prefetchAccommodation(
  slug: string,
  lang: string
): Promise<PrefetchedAccommodation> {
  const base = publicApiBase();
  const query = `lang=${encodeURIComponent(lang)}`;
  try {
    return {
      source: 'geoplace',
      data: await fetchJson(`${base}/v1/geo/places/${slug}?${query}`, 'Place'),
    };
  } catch (err) {
    if (!(err instanceof PrefetchHttpError) || err.status !== 404) throw err;
  }
  return {
    source: 'huts',
    data: await fetchJson(`${base}/v1/huts/${slug}?${query}`, 'Hut'),
  };
}

/** Fire the deep-linked accommodation's request. Safe to call any
 *  number of times — only the first call prefetches. */
export function startHutPrefetch(): void {
  if (prefetched || typeof window === 'undefined' || import.meta.env.MODE === 'test') return;
  const match = HUT_PATH_RE.exec(window.location.pathname);
  if (!match) return;
  const slug = match[1]!.toLowerCase();
  const lang = sniffLang();
  // Same URL shape the entry fetch builds (clientWodore baseUrl + the
  // literal /v1 path): a miss still warms the shared HTTP cache entry.
  // The prefetch is an unauthenticated raw fetch, so it uses the public
  // base (CDN when WODORE_PUBLIC_API_URL is set) — the same origin the
  // anonymous clientWodore request would be rewritten to.
  prefetched = { slug, lang, promise: prefetchAccommodation(slug, lang) };
}

/** Consumer side (accommodation entry): returns the prefetched detail
 *  promise when it matches slug+lang, else null (treated as a miss). */
export function consumePrefetchedHut(
  slug: string,
  lang: string
): Promise<PrefetchedAccommodation> | null {
  if (!prefetched) return null;
  if (prefetched.slug !== slug.toLowerCase() || prefetched.lang !== lang) return null;
  const p = prefetched.promise;
  prefetched = null; // one-shot: a second navigation fetches normally
  return p;
}
