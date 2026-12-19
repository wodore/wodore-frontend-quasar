// @vitest-environment happy-dom
//
// WdSourceButtons — the sheet's source-logo buttons (Alpsonline, SAC,
// Refuges.info, OpenStreetMap, …). Hut-backed places always carry a
// logo per row; geoplace-backed places (backend #628) map the place's
// `sources[]` onto the same rows, where `logo`/`name` may be absent.
// The component must render the one set exactly like the other: one
// button per linked source, non-public rows for admins only, the
// tooltip naming the organization and its source id.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createApp, h, type FunctionalComponent } from 'vue';
import WdSourceButtons from '@components/huts/WdSourceButtons.vue';

const state = vi.hoisted(() => ({ admin: false }));
vi.mock('@stores/auth-store', () => ({
  useAuthStore: () => ({ isAdmin: () => state.admin }),
}));

// The imagor URL builder is irrelevant here — record the paths it is
// asked to sign (a row without a logo must never reach it).
const getImageUrl = vi.hoisted(() => vi.fn((path: string) => `https://img.test/${path}`));
vi.mock('@services/imageService', () => ({ default: getImageUrl }));

vi.mock('@services/analytics', () => ({ default: vi.fn() }));

type Row = Record<string, unknown>;

/** Mount with Quasar stubs (functional components — no runtime
 *  template compiler): q-btn → an anchor carrying href/target,
 *  q-tooltip → the tooltip text inline, q-icon → a marker with the
 *  glyph name. */
const QBtn: FunctionalComponent<{ href?: string; target?: string }> = (props, { slots }) =>
  h('a', { class: 'q-btn', href: props.href, target: props.target }, slots.default?.());
const QTooltip: FunctionalComponent = (_props, { slots }) =>
  h('span', { class: 'q-tooltip' }, slots.default?.());
const QIcon: FunctionalComponent<{ name?: string }> = props =>
  h('i', { class: 'q-icon', 'data-name': props.name });

function render(hut: { sources?: Row[] | null } | null): string {
  const app = createApp({ render: () => h(WdSourceButtons, { hut }) });
  // SAFETY: the component reads `$q.platform.is.mobile` only (img
  // height); the full Quasar `$q` object is irrelevant to the contract.
  app.config.globalProperties.$q = {
    platform: { is: { mobile: false } },
  } as unknown as typeof app.config.globalProperties.$q;
  app.component('q-btn', QBtn);
  app.component('q-tooltip', QTooltip);
  app.component('q-icon', QIcon);
  const el = document.createElement('div');
  document.body.appendChild(el);
  app.mount(el);
  const html = el.innerHTML;
  app.unmount();
  el.remove();
  return html;
}

const parser = () => new DOMParser();

function anchors(html: string): Array<{ href: string; img?: string; icon?: string; tip: string }> {
  const doc = parser().parseFromString(html, 'text/html');
  return Array.from(doc.querySelectorAll('a.q-btn')).map(anchor => ({
    href: anchor.getAttribute('href') ?? '',
    img: anchor.querySelector('img')?.getAttribute('src') ?? undefined,
    icon: anchor.querySelector('i.q-icon')?.getAttribute('data-name') ?? undefined,
    tip: anchor.querySelector('.q-tooltip')?.textContent ?? '',
  }));
}

/** A geoplace-backed payload as the accommodation entry maps it
 *  (hutDetailsFromGeoPlace): rows with only real values — `logo`,
 *  `fullname`, `name`, `source_id` may be absent. */
const GEOPLACE_ROWS: Row[] = [
  {
    slug: 'hrs',
    name: 'Alpsonline',
    fullname: 'Alpsonline',
    link: 'https://www.alpsonline.org/reservation/calendar?hut_id=349&lang=en',
    logo: 'https://hub.test/media/orgs/hrs.png',
    public: true,
    source_id: '349',
  },
  {
    slug: 'sac',
    name: 'SAC',
    fullname: 'SAC',
    link: 'https://www.sac-cas.ch/en/huts/2712',
    logo: 'https://hub.test/media/orgs/sac.png',
    public: false,
    source_id: '2712',
  },
  {
    slug: 'osm',
    name: 'OSM',
    fullname: 'OpenStreetMap',
    link: 'https://www.openstreetmap.org/node/4812',
    public: true,
    source_id: '4812',
  },
];

/** A hut-backed payload (the huts API rows — every member set). */
const HUT_ROWS: Row[] = [
  {
    slug: 'osm',
    name: 'OSM',
    fullname: 'Open Street Map',
    link: 'https://www.openstreetmap.org/node/1',
    logo: 'media/orgs/osm.png',
    public: true,
    source_id: '1',
  },
  {
    slug: 'refuges',
    name: 'Refuges.info',
    fullname: 'Refuges.info',
    link: 'https://www.refuges.info/point/2',
    logo: 'media/orgs/refuges.png',
    public: false,
    source_id: '2',
  },
];

beforeEach(() => {
  state.admin = false;
  getImageUrl.mockClear();
});

describe('WdSourceButtons — geoplace-backed rows', () => {
  it('renders one logo button per public linked source, with the fullname/source_id tooltip', () => {
    const rows = anchors(render({ sources: GEOPLACE_ROWS }));

    expect(rows).toEqual([
      {
        href: 'https://www.alpsonline.org/reservation/calendar?hut_id=349&lang=en',
        img: 'https://img.test/https://hub.test/media/orgs/hrs.png',
        icon: undefined,
        tip: 'Alpsonline349',
      },
      {
        href: 'https://www.openstreetmap.org/node/4812',
        img: undefined,
        icon: 'wd-browser',
        tip: 'OpenStreetMap4812',
      },
    ]);
    expect(getImageUrl).toHaveBeenCalledTimes(1);
    expect(getImageUrl).toHaveBeenCalledWith(
      'https://hub.test/media/orgs/hrs.png',
      expect.anything()
    );
  });

  it('keeps non-public sources out of sight for non-admins, shows them for admins', () => {
    expect(anchors(render({ sources: GEOPLACE_ROWS })).map(row => row.href)).toEqual([
      'https://www.alpsonline.org/reservation/calendar?hut_id=349&lang=en',
      'https://www.openstreetmap.org/node/4812',
    ]);

    state.admin = true;
    expect(anchors(render({ sources: GEOPLACE_ROWS })).map(row => row.href)).toEqual([
      'https://www.alpsonline.org/reservation/calendar?hut_id=349&lang=en',
      'https://www.sac-cas.ch/en/huts/2712',
      'https://www.openstreetmap.org/node/4812',
    ]);
  });

  it('falls back to a glyph when a row carries no logo (never a broken image request)', () => {
    const [osm] = anchors(render({ sources: [GEOPLACE_ROWS[2]] }));

    expect(osm.icon).toBe('wd-browser');
    expect(osm.img).toBeUndefined();
    expect(getImageUrl).not.toHaveBeenCalled();
  });

  it('renders nothing when the payload has no sources', () => {
    expect(anchors(render({ sources: undefined }))).toEqual([]);
    expect(anchors(render({ sources: null }))).toEqual([]);
    expect(anchors(render({ sources: [] }))).toEqual([]);
    // no hut → the root v-if renders its anchor only
    expect(anchors(render(null))).toEqual([]);
    expect(render(null)).not.toContain('a class="q-btn"');
  });
});

describe('WdSourceButtons — hut-backed rows (unchanged)', () => {
  it('renders every public row with its logo through the imagor URL builder', () => {
    const rows = anchors(render({ sources: HUT_ROWS }));

    expect(rows).toEqual([
      {
        href: 'https://www.openstreetmap.org/node/1',
        img: 'https://img.test/media/orgs/osm.png',
        icon: undefined,
        tip: 'Open Street Map1',
      },
    ]);
    expect(getImageUrl).toHaveBeenCalledWith('media/orgs/osm.png', expect.anything());
  });

  it('shows the non-public hut source to admins only', () => {
    state.admin = true;
    expect(anchors(render({ sources: HUT_ROWS })).map(row => row.href)).toEqual([
      'https://www.openstreetmap.org/node/1',
      'https://www.refuges.info/point/2',
    ]);
  });

  it('keys rows by slug — two nameless rows do not collide', () => {
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    render({
      sources: [
        { slug: 'a', link: 'https://a.test', public: true },
        { slug: 'b', link: 'https://b.test', public: true },
      ],
    });
    expect(consoleWarn.mock.calls.flat().join(' ')).not.toMatch(/duplicate key/i);
    consoleWarn.mockRestore();
  });
});
