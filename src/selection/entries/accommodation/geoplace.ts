/**
 * Geoplace → accommodation-sheet mapping (owner 2026-12: geoplaces
 * become the only source for huts/accommodations — a place must render
 * the same sheet whether the geoplace or the huts API feeds it).
 *
 * Maps the unified place detail (`GeoPlaceDetailSchema`) onto the hut
 * details shape the WdPlace* surfaces consume. Everything the contract
 * carries is mapped:
 *
 * - types + bed counts ← `categories[]` (the operation-mode associations:
 *   `classifier` `mode.standard` / `mode.reduced`, capacity in `extra`,
 *   OpenSpec `geoplace-capacity-and-types-via-categories`); the anchoring
 *   `kind` is the standard type when no standard association is listed.
 * - operator ← `parties[]` with the `role.operator` role.
 * - year stripe ← `amenity.opening_months` (same month-status vocabulary
 *   as the hut `open_monthly`).
 * - external link ← `links[]` of the `uri.website` kind.
 * - source buttons ← `sources[]` (backend #628): one hut-shape row per
 *   organization that has a link to this place — the hut sheet's
 *   `WdSourceButtons` renders them unchanged.
 *
 * What the contract does NOT carry stays ABSENT — consumers guard every
 * block on data presence, so nothing renders empty or stale: no
 * availability (`has_availability: false` keeps the calendar and its
 * header request hidden), no source button for an organization without
 * a per-place link (the `wodore` identity source), no attribution or
 * copyright lines (owner decision: render nothing, never invent data).
 *
 * Pure module — no client, no stores (selection-entry boundary).
 */
import type { schemasWodore } from '@clients/index';
import type { HutDetails } from './seed';

type GeoPlaceDetail = schemasWodore['GeoPlaceDetailSchema'];
type CategoryPlaceType = schemasWodore['CategoryPlaceTypeSchema'];
type HutType = NonNullable<HutDetails['type_open']>;
/** The hut-shape source row (`OrganizationBaseSchema`) — every member is
 *  declared required there; the place mapping sets only real values. */
type HutSource = schemasWodore['OrganizationBaseSchema'];

/** Operation-mode classifiers on accommodation associations. */
const MODE_STANDARD = 'mode.standard';
const MODE_REDUCED = 'mode.reduced';

/** The party role the hut import writes the owner/operator under. */
const OPERATOR_ROLE = 'role.operator';

/** URI-kind identifier of website links (OpenSpec `external-link-uris`). */
const URI_WEBSITE = 'uri.website';

/** Month keys of `amenity.opening_months` in calendar order. */
const MONTH_KEYS = [
  'jan',
  'feb',
  'mar',
  'apr',
  'may',
  'jun',
  'jul',
  'aug',
  'sep',
  'oct',
  'nov',
  'dec',
] as const;

/** The hut `open_monthly` vocabulary (`AnswerEnum`) — the geoplace
 *  month statuses use the identical set. */
const ANSWERS: ReadonlySet<string> = new Set(['yes', 'yesish', 'maybe', 'noish', 'no', 'unknown']);

/** One category entry — the detail may also list bare slug strings
 *  (sparse fieldset); normalize to the object shape. */
interface CategoryEntry {
  slug: string;
  name?: string | null;
  symbol?: Record<string, string> | null;
  classifier?: string | null;
  extra?: Record<string, unknown> | null;
}

/** One place `sources[]` entry as the detail endpoint emits it (backend
 *  #628, `OrganizationSourceIdDetailSchema`): the organization under
 *  `source` — `slug` always, `name`/`public` possibly null, `fullname`
 *  and `logo` ABSENT when unset — plus `source_id` and the
 *  organization's `link` to this place, rendered in the request language
 *  and absent when the organization has no per-object link. Read
 *  structurally with every member validated at runtime: the generated
 *  union also admits the slug-only variant (`source: string`, list
 *  endpoints) and cannot express absent-vs-null optionals. */
interface PlaceSourceEntry {
  slug: string;
  name?: string;
  fullname?: string;
  logo?: string;
  public?: boolean;
  source_id?: string;
  link?: string;
}

function toAnswer(value: unknown): schemasWodore['AnswerEnum'] {
  return typeof value === 'string' && ANSWERS.has(value)
    ? (value as schemasWodore['AnswerEnum'])
    : 'unknown';
}

function isHttpUrl(url: string | null | undefined): url is string {
  return typeof url === 'string' && /^https?:\/\//i.test(url);
}

/** A `sources[]` member as the structural entry, or undefined when it is
 *  not one (the slug-only variant, a malformed row). Only strings and
 *  booleans of the right type are taken — anything else reads as unset. */
function toPlaceSourceEntry(raw: unknown): PlaceSourceEntry | undefined {
  if (typeof raw !== 'object' || raw === null) return undefined;
  const entry = raw as Record<string, unknown>;
  if (typeof entry.source !== 'object' || entry.source === null) return undefined;
  const organization = entry.source as Record<string, unknown>;
  const slug = organization.slug;
  if (typeof slug !== 'string' || !slug) return undefined;
  const text = (value: unknown): string | undefined =>
    typeof value === 'string' && value ? value : undefined;
  return {
    slug,
    name: text(organization.name),
    fullname: text(organization.fullname),
    logo: text(organization.logo),
    public: typeof organization.public === 'boolean' ? organization.public : undefined,
    source_id: text(entry.source_id),
    link: text(entry.link),
  };
}

/** Source buttons ← `sources[]`: one hut-shape row per organization that
 *  has a link to this place, in the API's order. Entries without an
 *  http(s) link are dropped (nothing to open — the `wodore` identity
 *  source, the slug-only variant); `public` passes through untouched so
 *  the sheet hides non-public sources from non-admins exactly as on
 *  huts — an absent `public` is fail-closed (hidden for non-admins: the
 *  buttons' `ref.public || isAdmin()` guard), matching the backend,
 *  which always sends the boolean when the organization row has
 *  `is_public`. Only real values are set: `fullname` falls back to
 *  `name`, a missing `logo`/`source_id` stays omitted. */
function sourcesFromPlaceSources(
  sources: GeoPlaceDetail['sources']
): HutDetails['sources'] | undefined {
  const rows: Partial<HutSource>[] = [];
  for (const raw of sources ?? []) {
    const entry = toPlaceSourceEntry(raw);
    if (!entry || !isHttpUrl(entry.link)) continue;
    const row: Partial<HutSource> = { slug: entry.slug, link: entry.link };
    if (entry.name) row.name = entry.name;
    const fullname = entry.fullname ?? entry.name;
    if (fullname) row.fullname = fullname;
    if (entry.logo) row.logo = entry.logo;
    if (entry.public !== undefined) row.public = entry.public;
    if (entry.source_id) row.source_id = entry.source_id;
    rows.push(row);
  }
  // SAFETY: absent members are omitted keys by design — the source
  // buttons guard on `logo` (a glyph stands in) and the tooltip prints
  // `fullname`/`source_id` as-is; the hut rows never omit them, so huts
  // render exactly as before.
  return rows.length ? (rows as HutSource[]) : undefined;
}

/** Bed capacity of one mode association (`extra.capacity`, a
 *  non-negative integer per the category schema; absent when the source
 *  does not publish one). */
function capacityOf(entry: CategoryEntry | undefined): number | undefined {
  const value = entry?.extra?.capacity;
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;
}

/**
 * One hut type from a category entry. `color` is the hex the badge and
 * year-stripe tint derive from — category entries carry symbol URLs but
 * no hex (contract gap: `kind` is the only hex carrier), so the caller
 * passes the kind's color; undefined keeps the badge component's own
 * default (the cast is that one optional member — the generated hut
 * type declares it required).
 */
function hutType(
  slug: string,
  name: string | null | undefined,
  symbol: Record<string, string> | null | undefined,
  color: string | undefined
): HutType {
  return {
    slug,
    name: name ?? null,
    symbol: symbol ?? null,
    color,
  } as HutType;
}

/** The mode-derived members of the sheet payload — only the present
 *  ones are set (absent data is omitted, never an undefined husk). */
type Modes = Partial<
  Pick<HutDetails, 'type_open' | 'type_closed' | 'capacity_open' | 'capacity_closed'>
>;

/** Types + capacities from the operation-mode associations. The
 *  standard mode is the anchoring kind (the hut import writes
 *  `hut_type_open` as both), so `kind` stands in when no standard
 *  association is listed; the reduced mode only exists when a
 *  `mode.reduced` association does (an `accommodation.unknown` reduced
 *  association still renders — the hut sheet does the same for
 *  `type_closed: unknown`). The kind's hue serves both: exact for the
 *  standard mode, a stand-in for the reduced one (see `hutType`). */
function modesFromCategories(geo: GeoPlaceDetail): Modes {
  let standard: CategoryEntry | undefined;
  let reduced: CategoryEntry | undefined;
  for (const entry of geo.categories ?? []) {
    const category: CategoryEntry =
      typeof entry === 'string' ? { slug: entry } : (entry as CategoryPlaceType);
    if (category.classifier === MODE_STANDARD && !standard) {
      standard = category;
    } else if (category.classifier === MODE_REDUCED && !reduced) {
      reduced = category;
    }
  }

  const kind = geo.kind;
  const color = kind?.color ?? undefined;
  // The standard association wins; the anchoring kind stands in.
  const openSource =
    standard ?? (kind ? { slug: kind.slug, name: kind.name, symbol: kind.symbol } : undefined);
  const typeOpen = openSource
    ? hutType(openSource.slug, openSource.name, openSource.symbol, color)
    : undefined;

  const modes: Modes = {};
  if (typeOpen) modes.type_open = typeOpen;
  if (reduced) {
    modes.type_closed = hutType(reduced.slug, reduced.name, reduced.symbol, color);
  }
  const capacityOpen = capacityOf(standard);
  if (capacityOpen !== undefined) modes.capacity_open = capacityOpen;
  const capacityClosed = capacityOf(reduced);
  if (capacityClosed !== undefined) modes.capacity_closed = capacityClosed;
  return modes;
}

/** Operator ← the `role.operator` party. Only a party that NAMES the
 *  operator yields an owner (an unnamed party would paint an empty
 *  subtitle row); the first party link is the owner URL, as on huts. */
function operatorFromParties(parties: GeoPlaceDetail['parties']): HutDetails['owner'] | undefined {
  const operator = parties?.find(party => party.role === OPERATOR_ROLE && party.name);
  if (!operator) return undefined;
  return {
    slug: operator.slug,
    name: operator.name ?? null,
    url: operator.links?.[0]?.url ?? null,
  };
}

/** External link ← the first website-kind link with an http(s) URL; a
 *  bare http(s) link qualifies too (the backend derives the kind from
 *  the scheme, so this only matters if the identifier ever drifts). */
function websiteFromLinks(links: GeoPlaceDetail['links']): string | undefined {
  const website = links?.find(link => link.uri === URI_WEBSITE && isHttpUrl(link.url));
  if (website) return website.url;
  return links?.find(link => isHttpUrl(link.url))?.url;
}

/** Year stripe ← `amenity.opening_months` (`{jan: 'yes', …}`, the hut
 *  `open_monthly` vocabulary). Absent when no month carries a known
 *  status — an all-unknown object would read as "data present". */
function openMonthlyFromAmenity(
  amenity: GeoPlaceDetail['amenity']
): NonNullable<HutDetails['open_monthly']> | undefined {
  const months = amenity?.opening_months;
  if (!months) return undefined;
  const lowered = new Map<string, string>();
  for (const [key, value] of Object.entries(months)) {
    lowered.set(key.toLowerCase(), value);
  }
  const openMonthly: Record<string, schemasWodore['AnswerEnum']> = {};
  let known = false;
  MONTH_KEYS.forEach((month, index) => {
    const answer = toAnswer(lowered.get(month));
    if (answer !== 'unknown') known = true;
    openMonthly[`month_${String(index + 1).padStart(2, '0')}`] = answer;
  });
  return known
    ? ({ url: '', ...openMonthly } as NonNullable<HutDetails['open_monthly']>)
    : undefined;
}

/** Map the unified place detail onto the accommodation-sheet payload.
 *  Only present data is assigned — absent blocks are omitted keys,
 *  never undefined husks. */
export function hutDetailsFromGeoPlace(geo: GeoPlaceDetail): HutDetails {
  const details: Partial<HutDetails> = {
    source: 'geoplace',
    slug: geo.slug,
    name: geo.name,
    elevation: geo.elevation,
    description: geo.description,
    location: geo.location,
    review_status: geo.review_status,
    // Geoplaces have no hut availability — the explicit false so
    // WdHutAvailabilities' strict `!== false` render guard and `===
    // false` fetch guard both take the hide path (undefined slips
    // through both and 404s /v1/huts/{slug}/availability).
    has_availability: false,
    ...modesFromCategories(geo),
  };
  const owner = operatorFromParties(geo.parties);
  if (owner) details.owner = owner;
  const url = websiteFromLinks(geo.links);
  if (url) details.url = url;
  const openMonthly = openMonthlyFromAmenity(geo.amenity);
  if (openMonthly) details.open_monthly = openMonthly;
  const sources = sourcesFromPlaceSources(geo.sources);
  if (sources) details.sources = sources;
  // SAFETY: partial by design — the hut view guards every optional
  // member; missing hut-only blocks (attribution lines, availability)
  // render nothing instead of stale/empty data.
  return details as HutDetails;
}
