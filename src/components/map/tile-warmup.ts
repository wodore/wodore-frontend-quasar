/**
 * Tile warm-up for the member-pick fly (owner 2026-12-27: "preload —
 * first the selected zoom-in layer, then all other tiles").
 *
 * A picked cluster member flies to the zoom where its overlay draws
 * every place, and MapLibre loads the new viewport's tiles only as the
 * camera gets there — every source's in parallel, no priority — so the
 * selected place's own tile queues behind the basemap's. The warm-up
 * asks the browser's HTTP cache for the ONE source that matters, the
 * picked family's, BEFORE the camera moves: the 3×3 of tiles around the
 * target at the target tile zoom (MapLibre's covering zoom of a 512 px
 * vector source is the rounded camera zoom). MapLibre's own requests
 * afterwards are then served from the cache entry instead of the network.
 *
 * The request must be MapLibre's, or the cache misses: for `encoding:
 * 'mlt'` sources its worker sends `Accept: application/vnd.maplibre-tile`
 * (VectorTileSource._setAcceptHeader); credentials and cache mode are
 * the Request defaults in both. Scoped on purpose — only the member-pick
 * fly, only the picked family's source, only the 3×3 at the target zoom:
 * a warm-up that preloaded more would compete with the tiles MapLibre
 * needs right now (HTTP/1.1 keeps six connections per host).
 *
 * Pure URL/tile maths plus one fetch helper — no map, no Vue; a `fetch`
 * stub covers the request shape in unit tests.
 */

/** `Accept` MapLibre sends for `encoding: "mlt"` sources — nothing for mvt. */
export const MLT_ACCEPT = 'application/vnd.maplibre-tile';

/** The style source fields the warm-up reads (MapLibre's serialized source spec). */
export interface WarmupSourceSpec {
  tiles?: unknown;
  scheme?: string;
  encoding?: string;
  /** The source's tile maxzoom: above it MapLibre overzooms the maxzoom
   *  tiles instead of requesting any (a `maxzoom: 14` source at camera
   *  zoom 15 loads z14) — the warm-up asks for exactly those. */
  maxzoom?: number;
}

/** The default tile grid of the vector sources (MapLibre's 512 px camera tiles). */
const SOURCE_TILE_SIZE = 512;
const CAMERA_TILE_SIZE = 512;

/** The tile zoom MapLibre loads for a camera zoom — its covering zoom
 *  (rounded for vector sources, 512 px tiles both sides), capped at the
 *  source's maxzoom: above it the maxzoom tiles are overzoomed, never
 *  higher ones requested (the canonical tile's z is what the URL carries). */
export function coveringTileZoom(
  cameraZoom: number,
  sourceTileSize = SOURCE_TILE_SIZE,
  sourceMaxZoom?: number
): number {
  const scale = Math.log2(CAMERA_TILE_SIZE / sourceTileSize);
  const z = Math.max(0, Math.round(cameraZoom + scale));
  return typeof sourceMaxZoom === 'number' && Number.isFinite(sourceMaxZoom)
    ? Math.min(z, Math.max(0, Math.floor(sourceMaxZoom)))
    : z;
}

/** The slippy tile holding (lng, lat) at zoom `z`. */
export function tileCoord(
  lng: number,
  lat: number,
  z: number
): { z: number; x: number; y: number } {
  const n = 2 ** z;
  const clamp = (v: number) => Math.min(n - 1, Math.max(0, v));
  const x = Math.floor(((lng + 180) / 360) * n);
  const latRad = (lat * Math.PI) / 180;
  const y = Math.floor(((1 - Math.asinh(Math.tan(latRad)) / Math.PI) / 2) * n);
  return { z, x: clamp(x), y: clamp(y) };
}

/** The 3×3 around the tile holding (lng, lat) at zoom `z`, clamped to the
 *  world (no duplicate edge tiles) — the place's OWN tile first, so it is
 *  in the first batch the connection limit lets through. */
export function warmupTileCoords(
  location: { lng: number; lat: number },
  z: number
): Array<{ z: number; x: number; y: number }> {
  const centre = tileCoord(location.lng, location.lat, z);
  const n = 2 ** z;
  const seen = new Set<string>();
  const out: Array<{ z: number; x: number; y: number }> = [];
  // centre first, then the ring in reading order
  const ring = [
    [0, 0],
    [-1, -1],
    [0, -1],
    [1, -1],
    [-1, 0],
    [1, 0],
    [-1, 1],
    [0, 1],
    [1, 1],
  ];
  for (const [dx, dy] of ring) {
    const x = centre.x + dx;
    const y = centre.y + dy;
    if (x < 0 || y < 0 || x >= n || y >= n) continue;
    const key = `${x}/${y}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ z, x, y });
  }
  return out;
}

/**
 * Expand a tile URL template the way MapLibre does for a canonical tile
 * (`{z}`, `{x}`, `{y}` — flipped for `tms` —, `{prefix}`, `{ratio}`,
 * `{quadkey}`); null for a template with a placeholder this cannot build
 * (`{bbox…}`: WMS) — no warm-up then, never a wrong URL.
 */
export function tileUrl(
  template: string,
  tile: { z: number; x: number; y: number },
  scheme: string | undefined,
  pixelRatio = 1
): string | null {
  if (/\{bbox/.test(template)) return null;
  let quadkey = '';
  for (let i = tile.z; i > 0; i--) {
    const mask = 1 << (i - 1);
    quadkey += (tile.x & mask ? 1 : 0) + (tile.y & mask ? 2 : 0);
  }
  const y = scheme === 'tms' ? 2 ** tile.z - tile.y - 1 : tile.y;
  return template
    .replace(/{prefix}/g, (tile.x % 16).toString(16) + (tile.y % 16).toString(16))
    .replace(/{z}/g, String(tile.z))
    .replace(/{x}/g, String(tile.x))
    .replace(/{y}/g, String(y))
    .replace(/{ratio}/g, pixelRatio > 1 ? '@2x' : '')
    .replace(/{quadkey}/g, quadkey);
}

/** The 3×3 tile URLs around `location` at the tile zoom of `cameraZoom`, from the source's FIRST tile template — empty when the source has none or a placeholder this cannot expand. */
export function warmupTileUrls(
  source: WarmupSourceSpec | null | undefined,
  location: { lng: number; lat: number },
  cameraZoom: number,
  pixelRatio = 1
): string[] {
  const tiles = source?.tiles;
  const template = Array.isArray(tiles) && typeof tiles[0] === 'string' ? tiles[0] : null;
  if (!template) return [];
  const z = coveringTileZoom(cameraZoom, SOURCE_TILE_SIZE, source?.maxzoom);
  const urls: string[] = [];
  for (const tile of warmupTileCoords(location, z)) {
    const url = tileUrl(template, tile, source?.scheme, pixelRatio);
    if (url) urls.push(url);
  }
  return urls;
}

/** MapLibre's own request headers for a tile of this source (its worker's `Accept`). */
export function tileRequestHeaders(
  source: WarmupSourceSpec | null | undefined
): Record<string, string> {
  return source?.encoding === 'mlt' ? { Accept: MLT_ACCEPT } : {};
}

export interface WarmupResult {
  requested: number;
  cached: number;
  failed: number;
}

/**
 * Fetch `urls` into the browser's HTTP cache — MapLibre's request shape
 * (`headers`, `mode`/`credentials` as a worker `Request` defaults them),
 * the body consumed so the cache keeps the entry. Failures are counted,
 * never thrown: a warm-up that misses changes nothing for the fly.
 */
export async function warmTileUrls(
  urls: readonly string[],
  source: WarmupSourceSpec | null | undefined,
  fetchImpl: typeof fetch = fetch
): Promise<WarmupResult> {
  const headers = tileRequestHeaders(source);
  const result: WarmupResult = { requested: urls.length, cached: 0, failed: 0 };
  await Promise.all(urls.map(url => warmOne(url)));
  return result;

  async function warmOne(url: string): Promise<void> {
    try {
      const res = await fetchImpl(url, { headers, mode: 'cors', credentials: 'same-origin' });
      if (!res.ok) {
        result.failed++;
        return;
      }
      await res.arrayBuffer(); // consumed → the cache entry is complete
      result.cached++;
    } catch {
      result.failed++;
    }
  }
}
