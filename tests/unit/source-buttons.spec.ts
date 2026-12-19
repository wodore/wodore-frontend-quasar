// @vitest-environment happy-dom
//
// WdSourceButtons — the sheet's source-logo buttons (Alpsonline, SAC,
// Refuges.info, OpenStreetMap, …). Hut-backed places always carry a
// logo per row; geoplace-backed places (backend #628) map the place's
// `sources[]` onto the same rows, where `logo`/`name` may be absent.
// The component must render the one set exactly like the other: one
// button per linked source, non-public rows for admins only, the
// tooltip naming the organization and its source id, and an accessible
// name on every button.
import { describe, it, expect, vi, beforeEach } from 'vitest';
import { createApp, h, nextTick, ref, type FunctionalComponent } from 'vue';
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
type Hut = { sources?: Row[] | null } | null;

/** Quasar stubs (functional components — no runtime template
 *  compiler): q-btn → an anchor carrying href/target/aria-label,
 *  q-tooltip → the tooltip text inline, q-icon → a marker with the
 *  glyph name. */
const QBtn: FunctionalComponent<{ href?: string; target?: string; 'aria-label'?: string }> = (
  props,
  { slots }
) =>
  h(
    'a',
    {
      class: 'q-btn',
      href: props.href,
      target: props.target,
      'aria-label': props['aria-label'],
    },
    slots.default?.()
  );
const QTooltip: FunctionalComponent = (_props, { slots }) =>
  h('span', { class: 'q-tooltip' }, slots.default?.());
const QIcon: FunctionalComponent<{ name?: string }> = props =>
  h('i', { class: 'q-icon', 'data-name': props.name });

/** Mount around a reactive payload (re-render on `hut.value = …`). */
function mount(hut: { value: Hut }) {
  const app = createApp({ render: () => h(WdSourceButtons, { hut: hut.value }) });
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
  return {
    html: () => el.innerHTML,
    unmount: () => {
      app.unmount();
      el.remove();
    },
  };
}

function render(hut: Hut): string {
  const mounted = mount(ref(hut));
  const html = mounted.html();
  mounted.unmount();
  return html;
}

type Anchor = { href: string; aria: string; img?: string; icon?: string; tip: string };

function anchors(html: string): Anchor[] {
  const doc = new DOMParser().parseFromString(html, 'text/html');
  return Array.from(doc.querySelectorAll('a.q-btn')).map(anchor => ({
    href: anchor.getAttribute('href') ?? '',
    aria: anchor.getAttribute('aria-label') ?? '',
    img: anchor.querySelector('img')?.getAttribute('src') ?? undefined,
    icon: anchor.querySelector('i.q-icon')?.getAttribute('data-name') ?? undefined,
    tip: anchor.querySelector('.q-tooltip')?.textContent ?? '',
  }));
}

const HRS_LINK = 'https://www.alpsonline.org/reservation/calendar?hut_id=349&lang=en';
const SAC_LINK = 'https://www.sac-cas.ch/en/huts/2712';
const OSM_LINK = 'https://www.openstreetmap.org/node/4812';

/** A geoplace-backed payload as the accommodation entry maps it
 *  (hutDetailsFromGeoPlace): rows with only real values — `logo`,
 *  `fullname`, `name`, `source_id` may be absent. */
const GEOPLACE_ROWS: Row[] = [
  {
    slug: 'hrs',
    name: 'Alpsonline',
    fullname: 'Alpsonline',
    link: HRS_LINK,
    logo: 'https://hub.test/media/orgs/hrs.png',
    public: true,
    source_id: '349',
  },
  {
    slug: 'sac',
    name: 'SAC',
    fullname: 'SAC',
    link: SAC_LINK,
    logo: 'https://hub.test/media/orgs/sac.png',
    public: false,
    source_id: '2712',
  },
  {
    slug: 'osm',
    name: 'OSM',
    fullname: 'OpenStreetMap',
    link: OSM_LINK,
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
  it('renders one logo button per public linked source, with the fullname/source_id tooltip and an accessible name', () => {
    const rows = anchors(render({ sources: GEOPLACE_ROWS }));

    expect(rows).toEqual([
      {
        href: HRS_LINK,
        aria: 'Alpsonline',
        img: 'https://img.test/https://hub.test/media/orgs/hrs.png',
        icon: undefined,
        tip: 'Alpsonline349',
      },
      {
        href: OSM_LINK,
        aria: 'OpenStreetMap',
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
      HRS_LINK,
      OSM_LINK,
    ]);

    state.admin = true;
    expect(anchors(render({ sources: GEOPLACE_ROWS })).map(row => row.href)).toEqual([
      HRS_LINK,
      SAC_LINK,
      OSM_LINK,
    ]);
  });

  it('falls back to a glyph when a row carries no logo (never a broken image request)', () => {
    const [osm] = anchors(render({ sources: [GEOPLACE_ROWS[2]] }));

    expect(osm.icon).toBe('wd-browser');
    expect(osm.img).toBeUndefined();
    expect(getImageUrl).not.toHaveBeenCalled();
  });

  it('names a button by fullname, else name, else slug — tooltip and accessible name alike, never blank', () => {
    const rows = anchors(
      render({
        sources: [
          {
            slug: 'refuges',
            name: 'Refuges',
            link: 'https://www.refuges.info/point/3',
            public: true,
          },
          { slug: 'bare', link: 'https://x.test/bare', public: true, source_id: '7' },
        ],
      })
    );

    expect(rows.map(row => [row.aria, row.tip])).toEqual([
      ['Refuges', 'Refuges'],
      ['bare', 'bare7'],
    ]);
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

describe('WdSourceButtons — row identity across re-renders', () => {
  it('keys rows by organization + source id: a listed-twice organization re-renders cleanly after a reorder', async () => {
    // Vue reports duplicate keys only in the keyed diff's middle step,
    // i.e. on an UPDATE that reorders (a plain mount never checks) —
    // so the payload is mutated after mount: reorder plus the same
    // organization again under another source id (same name!). Admin, so
    // the non-public row takes part in the reorder too.
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    state.admin = true;
    const hrs = GEOPLACE_ROWS[0];
    const sac = GEOPLACE_ROWS[1];
    const osm = GEOPLACE_ROWS[2];
    const hrsAgain = {
      ...hrs,
      source_id: '350',
      link: 'https://www.alpsonline.org/reservation/calendar?hut_id=350&lang=en',
    };
    const hut = ref<Hut>({ sources: [hrs, sac, osm] });
    const mounted = mount(hut);
    expect(anchors(mounted.html()).map(row => row.href)).toEqual([HRS_LINK, SAC_LINK, OSM_LINK]);

    hut.value = { sources: [osm, hrs, hrsAgain, sac] };
    await nextTick();

    // every row renders its own link and tooltip — nothing crossed over
    expect(anchors(mounted.html())).toEqual([
      {
        href: OSM_LINK,
        aria: 'OpenStreetMap',
        img: undefined,
        icon: 'wd-browser',
        tip: 'OpenStreetMap4812',
      },
      {
        href: HRS_LINK,
        aria: 'Alpsonline',
        img: 'https://img.test/https://hub.test/media/orgs/hrs.png',
        icon: undefined,
        tip: 'Alpsonline349',
      },
      {
        href: 'https://www.alpsonline.org/reservation/calendar?hut_id=350&lang=en',
        aria: 'Alpsonline',
        img: 'https://img.test/https://hub.test/media/orgs/hrs.png',
        icon: undefined,
        tip: 'Alpsonline350',
      },
      {
        href: SAC_LINK,
        aria: 'SAC',
        img: 'https://img.test/https://hub.test/media/orgs/sac.png',
        icon: undefined,
        tip: 'SAC2712',
      },
    ]);
    expect(consoleWarn.mock.calls.flat().join(' ')).not.toMatch(/duplicate key/i);
    consoleWarn.mockRestore();
    mounted.unmount();
  });
});

describe('WdSourceButtons — hut-backed rows (unchanged)', () => {
  it('renders every public row with its logo through the imagor URL builder', () => {
    const rows = anchors(render({ sources: HUT_ROWS }));

    expect(rows).toEqual([
      {
        href: 'https://www.openstreetmap.org/node/1',
        aria: 'Open Street Map',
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
});
