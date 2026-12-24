/**
 * Near-place → target mapping (what's-here). The DELIBERATE detail
 * gesture — right-click / touch long-press, one map `contextmenu`
 * event (owner 2026-11; a plain tap no longer probes: hidden-layer
 * places must not surface on every click) — probes
 * `/v1/geoplaces/near` (no zoom, no category, ~50 m radius); the rows
 * map onto place-framework targets and open
 * through the selection store exactly like symbol clicks:
 *
 * - one result: opens the row's entry surface directly (accommodation
 *   kinds → the hut details view; everything else → the amenity popup),
 * - several: the popup shell's candidate list (the disambiguation
 *   switcher built for stacked clicks — `openFromMap` sets candidates).
 *
 * Pure mapping — the adapter (WdMapView) owns the request lifecycle
 * (single-flight, latest wins) and the focus-mode fallthrough.
 */
import { targetKey, type MapTarget, type Presentation } from './types';
import type { NearPlace } from '@services/cluster-members';
import { accommodationEntry } from './entries/accommodation';
import { amenityEntry } from './entries/amenity';

/** Owning entry for a near row: accommodation kinds open the hut
 *  details view (the 404→geoplace wrap), everything else the amenity
 *  popup (generic content, geoplace-detail enrichment). */
export function entryForNearPlace(place: NearPlace): Presentation {
  const parent = place.identifier?.split('.')[0];
  return parent === 'accommodation' ? accommodationEntry : amenityEntry;
}

/** The overlay icon layer a near row would render in (`wd-<subtree>` —
 *  the category tree IS the overlay subtree, except accommodations), or
 *  null without a category. Whether that layer is on the map is the
 *  caller's question. */
export function overlayLayerIdOfNearPlace(place: NearPlace): string | null {
  const tree = place.identifier?.split('.')[0];
  if (!tree) return null;
  return `wd-${tree === 'accommodation' ? 'accommodations' : tree}`;
}

/** The map layer a near row is drawn by, resolved by the adapter
 *  (`source`/`sourceLayer` read off the live style). */
export interface NearOverlayLayer {
  layerId: string;
  source: string;
  sourceLayer?: string;
}

/** Map one near row to a place target anchored at the tap position
 *  (row positions are unknown client-side — the popup re-anchors once
 *  real tile data is available). With the row's overlay layer on the
 *  map the target carries its feature handle + layer: a chooser pick
 *  then rings the place and raises its selected-icon twin even where the
 *  raw icon is zoom-gated out (feature ids are slugs — promoteId). */
export function nearPlaceTarget(
  place: NearPlace,
  anchor: { lat: number; lon: number },
  overlayLayer?: NearOverlayLayer | null
): MapTarget {
  return {
    key: targetKey({ source: 'geoplace', id: place.slug }),
    source: 'geoplace',
    id: place.slug,
    location: { lat: anchor.lat, lon: anchor.lon },
    props: {
      slug: place.slug,
      name: place.name,
      color: place.color,
      parent_color: place.parentColor,
      category_identifier: place.identifier,
      elevation: place.elevation ?? undefined,
    },
    ...(overlayLayer
      ? {
          layerId: overlayLayer.layerId,
          featureRef: {
            engine: 'maplibre' as const,
            handle: {
              source: overlayLayer.source,
              sourceLayer: overlayLayer.sourceLayer,
              id: place.slug,
            },
          },
        }
      : {}),
  };
}
