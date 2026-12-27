//
// Tile warm-up (src/components/map/tile-warmup.ts): the picked member's
// family tiles (3×3 at the target tile zoom) fetched into the browser's
// HTTP cache ahead of the camera, with MapLibre's own request shape so
// its requests afterwards are cache hits.
import { describe, it, expect, vi } from 'vitest';
import {
  MLT_ACCEPT,
  coveringTileZoom,
  tileCoord,
  tileRequestHeaders,
  tileUrl,
  warmTileUrls,
  warmupTileCoords,
  warmupTileUrls,
} from '@components/map/tile-warmup';

/** The groceries overlay's source as the lane backend serves it. */
const GROCERIES = {
  tiles: [
    'http://tiles.test/geoplaces/{z}/{x}/{y}.mlt?category_tree=groceries&fields=slug&cluster_max_zoom=11&v=e872f800',
  ],
  maxzoom: 14,
  minzoom: 9,
  encoding: 'mlt',
  promoteId: 'slug',
};
/** A Valais cluster anchor (the probe's view). */
const VALAIS = { lng: 7.3585, lat: 46.23795 };

describe('coveringTileZoom', () => {
  it('is MapLibre’s covering zoom of a 512 px vector source: the ROUNDED camera zoom, never below 0', () => {
    expect(coveringTileZoom(15)).toBe(15);
    expect(coveringTileZoom(12.4)).toBe(12);
    expect(coveringTileZoom(12.5)).toBe(13);
    expect(coveringTileZoom(-1)).toBe(0);
    // a 256 px source is asked one zoom higher
    expect(coveringTileZoom(12, 256)).toBe(13);
  });

  it('caps at the source maxzoom — above it MapLibre overzooms the maxzoom tiles (the groceries source: maxzoom 14, camera 15 → z14)', () => {
    expect(coveringTileZoom(15, 512, 14)).toBe(14);
    expect(coveringTileZoom(17, 512, 14)).toBe(14);
    expect(coveringTileZoom(13.4, 512, 14)).toBe(13);
    expect(coveringTileZoom(15, 512, undefined)).toBe(15);
  });
});

describe('tileCoord / warmupTileCoords', () => {
  it('names the slippy tile holding a position', () => {
    expect(tileCoord(0, 0, 1)).toEqual({ z: 1, x: 1, y: 1 });
    expect(tileCoord(-180, 0, 1)).toEqual({ z: 1, x: 0, y: 1 });
    expect(tileCoord(179.9, 0, 1)).toEqual({ z: 1, x: 1, y: 1 });
    // the polar caps clamp to the last tile row
    expect(tileCoord(0, 89.9, 3)).toEqual({ z: 3, x: 4, y: 0 });
    expect(tileCoord(0, -89.9, 3)).toEqual({ z: 3, x: 4, y: 7 });
    expect(tileCoord(VALAIS.lng, VALAIS.lat, 12)).toEqual({ z: 12, x: 2131, y: 1453 });
  });

  it('is the 3×3 around the centre tile, and fewer — never duplicated — at the world’s edge', () => {
    const mid = warmupTileCoords({ lng: -90, lat: 0 }, 2); // tile (1,2) of 4×4
    expect(mid).toHaveLength(9);
    // the place's own tile leads the batch
    expect(mid[0]).toEqual({ z: 2, x: 1, y: 2 });
    expect(mid.map(t => `${t.x}/${t.y}`).sort()).toEqual(
      ['0/1', '1/1', '2/1', '0/2', '1/2', '2/2', '0/3', '1/3', '2/3'].sort()
    );
    // the north-west corner tile at z1 (1×1 world would be z0): clamped, deduped
    const edge = warmupTileCoords({ lng: -179.9, lat: 85 }, 1); // own tile (0,0)
    expect(edge[0]).toEqual({ z: 1, x: 0, y: 0 });
    expect(edge.map(t => `${t.x}/${t.y}`).sort()).toEqual(['0/0', '1/0', '0/1', '1/1'].sort());
    const z0 = warmupTileCoords(VALAIS, 0);
    expect(z0).toEqual([{ z: 0, x: 0, y: 0 }]);
  });
});

describe('tileUrl', () => {
  it('expands {z}/{x}/{y} like MapLibre (xyz scheme), with the template’s query verbatim', () => {
    expect(tileUrl(GROCERIES.tiles[0], { z: 13, x: 4262, y: 2896 }, undefined)).toBe(
      'http://tiles.test/geoplaces/13/4262/2896.mlt?category_tree=groceries&fields=slug&cluster_max_zoom=11&v=e872f800'
    );
    // tms flips y
    expect(tileUrl('http://t.test/{z}/{x}/{y}.pbf', { z: 2, x: 1, y: 0 }, 'tms')).toBe(
      'http://t.test/2/1/3.pbf'
    );
    // repeated placeholders all expand
    expect(tileUrl('{z}/{z}', { z: 5, x: 0, y: 0 }, undefined)).toBe('5/5');
  });

  it('expands {prefix}, {ratio} and {quadkey} the MapLibre way', () => {
    expect(tileUrl('http://t{prefix}.test/{z}/{x}/{y}', { z: 9, x: 17, y: 34 }, undefined)).toBe(
      'http://t12.test/9/17/34' // x % 16 = 1, y % 16 = 2
    );
    expect(
      tileUrl('http://t.test/{z}/{x}/{y}{ratio}.pbf', { z: 1, x: 0, y: 0 }, undefined, 2)
    ).toBe('http://t.test/1/0/0@2x.pbf');
    expect(tileUrl('http://t.test/{quadkey}.png', { z: 3, x: 5, y: 3 }, undefined)).toBe(
      'http://t.test/123.png'
    );
  });

  it('refuses a template it cannot build (WMS {bbox…}): null, never a wrong URL', () => {
    expect(
      tileUrl('http://w.test?bbox={bbox-epsg-3857}&z={z}', { z: 1, x: 0, y: 0 }, undefined)
    ).toBeNull();
  });
});

describe('warmupTileUrls', () => {
  it('names the 3×3 around the target at the target tile zoom, from the source’s first template', () => {
    const urls = warmupTileUrls({ ...GROCERIES, maxzoom: undefined }, VALAIS, 15);
    expect(urls).toHaveLength(9);
    const c = tileCoord(VALAIS.lng, VALAIS.lat, 15);
    expect(
      urls.every(
        u =>
          u.includes(`/15/${c.x - 1}/`) ||
          u.includes(`/15/${c.x}/`) ||
          u.includes(`/15/${c.x + 1}/`)
      )
    ).toBe(true);
    expect(urls.every(u => u.endsWith('&v=e872f800'))).toBe(true);
    expect(urls.every(u => u.includes('.mlt?category_tree=groceries'))).toBe(true);
    // the rounded camera zoom decides the tile zoom (a 12.5 camera asks z13)
    expect(warmupTileUrls(GROCERIES, VALAIS, 12.5).every(u => u.includes('/13/'))).toBe(true);
  });

  it('asks for the tiles MapLibre will ask for — the maxzoom tiles above the source’s maxzoom', () => {
    // GROCERIES has maxzoom 14: a camera at z15 (the reveal zoom) loads z14
    const urls = warmupTileUrls(GROCERIES, VALAIS, 15);
    const c = tileCoord(VALAIS.lng, VALAIS.lat, 14);
    expect(urls).toHaveLength(9);
    expect(
      urls.every(
        u =>
          u.includes(`/14/${c.x - 1}/`) ||
          u.includes(`/14/${c.x}/`) ||
          u.includes(`/14/${c.x + 1}/`)
      )
    ).toBe(true);
    expect(
      warmupTileUrls({ ...GROCERIES, maxzoom: undefined }, VALAIS, 15).every(u =>
        u.includes('/15/')
      )
    ).toBe(true);
  });

  it('is empty without a usable template', () => {
    expect(warmupTileUrls(undefined, VALAIS, 15)).toEqual([]);
    expect(warmupTileUrls({ tiles: [] }, VALAIS, 15)).toEqual([]);
    expect(warmupTileUrls({ tiles: [42] }, VALAIS, 15)).toEqual([]);
    expect(warmupTileUrls({ tiles: ['http://w.test/{bbox-epsg-3857}'] }, VALAIS, 15)).toEqual([]);
  });
});

describe('warmTileUrls — MapLibre’s request shape', () => {
  it('sends the Accept header of an mlt source, the Request defaults otherwise', () => {
    expect(tileRequestHeaders(GROCERIES)).toEqual({ Accept: MLT_ACCEPT });
    expect(MLT_ACCEPT).toBe('application/vnd.maplibre-tile');
    expect(tileRequestHeaders({ tiles: ['http://t.test/{z}/{x}/{y}.pbf'] })).toEqual({});
    expect(tileRequestHeaders(undefined)).toEqual({});
  });

  it('fetches every URL with that shape and consumes each body so the cache keeps it', async () => {
    const bodies: string[] = [];
    const consumed = vi.fn();
    const fetchMock = vi.fn(async (input: RequestInfo | URL, _init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/throws/')) throw new TypeError('network');
      const ok = !url.includes('/bad/');
      return {
        ok,
        status: ok ? 200 : 404,
        arrayBuffer: async () => {
          consumed();
          bodies.push('tile-bytes');
          return new ArrayBuffer(4);
        },
      } as Response;
    });
    const res = await warmTileUrls(
      ['http://t.test/a.mlt', 'http://t.test/bad/a.mlt', 'http://t.test/throws/a.mlt'],
      GROCERIES,
      fetchMock as unknown as typeof fetch
    );
    expect(res).toEqual({ requested: 3, cached: 1, failed: 2 });
    // only the good body is consumed (an error caches nothing)
    expect(consumed).toHaveBeenCalledTimes(1);
    expect(bodies).toEqual(['tile-bytes']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    for (const call of fetchMock.mock.calls as unknown as Array<[string, RequestInit]>) {
      expect(call[1]).toEqual({
        headers: { Accept: MLT_ACCEPT },
        mode: 'cors',
        credentials: 'same-origin',
      });
    }
  });

  it('counts a thrown fetch as a miss and never throws', async () => {
    const res = await warmTileUrls(['http://t.test/x'], undefined, async () => {
      throw new TypeError('offline');
    });
    expect(res).toEqual({ requested: 1, cached: 0, failed: 1 });
    expect(await warmTileUrls([], GROCERIES)).toEqual({ requested: 0, cached: 0, failed: 0 });
  });
});
