import { computed, type Ref } from 'vue';
import type { ImageThumbhashes, ImageUrls, ImageDimensions } from 'src/types/geo';
import type { AccommodationSource } from '@selection/entries/accommodation/seed';
import { useMediaImages } from './useMediaImages';

/**
 * Extended image type with ID for component compatibility
 * Uses Omit to remove conflicting fields, then makes them required
 */
export interface HutImage {
  id: string; // combination of provider slug and source_id
  provider: {
    name: string;
    slug: string;
    website?: string | null;
    icon?: string | null;
  };
  source_id: string;
  source_url?: string | null;
  attribution: {
    short?: string;
    full?: string;
  };
  license: {
    name: string;
    slug: string;
    url?: string | null;
  };
  author: {
    name?: string | null;
    url?: string | null;
  };
  /** URL variants grouped by aspect ratio (square/landscape/portrait), sized xs–xl. */
  urls: ImageUrls;
  /** Pixel dimensions per size key (raw, xs, sm, md, lg, xl) for the image's own orientation. */
  sizes?: Record<string, ImageDimensions>;
  /** ThumbHash placeholders (six variants, always filled — gray gradient when unassessed). */
  thumbhashes?: ImageThumbhashes;
  is_portrait?: boolean | null;
  captured_at?: string | null;
  distance_m?: number;
  image_type?: string;
  place?: Record<string, unknown> | null;
  score?: number;
}

/**
 * Composable for fetching images for a specific hut
 * This is now a thin wrapper around the generic useMediaImages composable
 * Uses the specialized /v1/geo/images/hut/{hut_slug} endpoint for optimal performance
 */
export function useHutImages(hutSlug?: Ref<string | undefined>) {
  // Convert hutSlug ref to the format expected by useMediaImages
  const options = computed(() => ({
    hutSlug: hutSlug?.value,
    radius: 50,
    limit: 20,
  }));

  // Use the generic composable
  const mediaImages = useMediaImages(options);

  return {
    images: mediaImages.images,
    loading: mediaImages.loading,
    error: mediaImages.error,
  };
}

/** What the accommodation sheet knows about its subject: the slug and
 *  which API feeds it (the entry's `source`, painted by the tile seed
 *  before the payload lands). */
export interface AccommodationImagesTarget {
  slug: string;
  source?: AccommodationSource;
}

/**
 * The accommodation sheet's gallery — endpoint follows the payload's
 * source: geoplace-backed places read the unified place images endpoint
 * (`/v1/geo/images/place/{slug}`, author credits included), hut-backed
 * ones keep the hut endpoint. Before the source is known (deep link with
 * no tile seed) nothing is fetched — the gallery's reserved slot shows
 * its skeleton until the payload says, then the request starts; the
 * seed paints `source` instantly for map clicks, so the common path is
 * as eager as before. No copyright or attribution line is derived for
 * geoplace-backed places (owner decision: render nothing, never invent).
 */
export function useAccommodationImages(target: Ref<AccommodationImagesTarget | null | undefined>) {
  const options = computed(() => {
    const { slug, source } = target.value ?? {};
    if (!slug || !source) return null;
    return source === 'geoplace'
      ? { placeSlug: slug, radius: 50, limit: 20 }
      : { hutSlug: slug, radius: 50, limit: 20 };
  });

  const mediaImages = useMediaImages(options);

  return {
    images: mediaImages.images,
    loading: mediaImages.loading,
    error: mediaImages.error,
  };
}
