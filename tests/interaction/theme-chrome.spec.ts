/**
 * Theme chrome tests — chip backgrounds, ink colors, icon filters.
 * Runs light AND dark, mobile AND desktop.
 */
import { test, expect } from '@playwright/test';
import { loadMap, pinTheme, tagTest, attachScreenshot, evalJSON, parseColor } from './helpers';

const CONFIGS = [
  { theme: 'light', mode: 'mobile' },
  { theme: 'dark', mode: 'mobile' },
  { theme: 'light', mode: 'desktop' },
  { theme: 'dark', mode: 'desktop' },
] as const;

/** A single-colour black silhouette as a data URL — the same shape as the
 *  backend's `/media/symbols/mono__….svg` category glyphs (`fill=
 *  "currentColor"` renders black inside an <img>). Source:
 *  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path
 *   fill="currentColor" d="M12 2a10 10 0 1 0 0 20 10 10 0 0 0 0-20z"/></svg>` */
const MONO_GLYPH_DATA_URL =
  'data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHZpZXdCb3g9IjAgMCAyNCAyNCI+PHBhdGggZmlsbD0iY3VycmVudENvbG9yIiBkPSJNMTIgMmExMCAxMCAwIDEgMCAwIDIwIDEwIDEwIDAgMCAwIDAtMjB6Ii8+PC9zdmc+';

test.describe('map chrome theming', () => {
  for (const { theme, mode } of CONFIGS) {
    test(`${theme}-${mode}: chip backgrounds and ink`, async ({ page }, testInfo) => {
      tagTest(theme, mode, 'theming');
      test.setTimeout(240_000);

      const vp = mode === 'mobile' ? { width: 390, height: 844 } : { width: 1440, height: 900 };
      await page.setViewportSize(vp);

      await loadMap(page);
      await pinTheme(page, theme);

      const _isDark = theme === 'dark';
      const chips = await evalJSON<Record<string, string>>(page, () => {
        const q = (s: string) => document.querySelector(s);
        const bg = (s: string) => (q(s) ? getComputedStyle(q(s)!).backgroundColor : 'MISSING');
        return {
          pill: bg('.wd-topbar__pill'),
          overlayBox: bg('.wd-ovl__box'),
          overlayToggle: bg('.wd-ovl__toggle'),
          basemapToggle: bg('.wd-bm__toggle'),
          focus: bg('.wd-focus-toggle'),
          attribution: bg('.wd-attrib'),
          dateSegment: bg('.wd-topbar__date'),
        };
      });

      await attachScreenshot(page, testInfo, `${theme}-${mode}-chrome`);

      for (const [name, value] of Object.entries(chips)) {
        if (value === 'MISSING') {
          if (name === 'attribution' && mode === 'desktop') continue; // desktop uses MapLibre's own
          test.fail(true, `${name} element missing`);
          continue;
        }
        const [r, g, b] = parseColor(value);
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        if (name === 'dateSegment') continue; // wash, not a chip
        if (theme === 'dark') {
          expect(lum, `${name} should be pine-dark in dark (${value})`).toBeLessThan(80);
        } else {
          expect(lum, `${name} should be white in light (${value})`).toBeGreaterThan(195);
        }
      }
    });

    test(`${theme}-${mode}: icon invert treatment`, async ({ page }, _testInfo) => {
      tagTest(theme, mode, 'theming');
      test.setTimeout(240_000);

      const vp = mode === 'mobile' ? { width: 390, height: 844 } : { width: 1440, height: 900 };
      await page.setViewportSize(vp);

      // Layer icons are the catalog's category glyphs (backend #576): a
      // backend without that change serves no `icon_url`, and every row
      // shows the neutral fallback glyph — which is never inverted. Stamp
      // a self-contained mono glyph onto the overlay rows so this check is
      // about the FRONTEND's invert treatment, whatever the backend's
      // rollout state (the suite replays staging responses).
      await page.route('**/v1/map/layers**', async route => {
        const resp = await route.fetch();
        const body = await resp.json();
        const rows = (body?.data ?? []).map((l: { role?: string }) =>
          l?.role === 'overlay' ? { ...l, icon_url: MONO_GLYPH_DATA_URL } : l
        );
        return route.fulfill({ response: resp, json: { ...body, data: rows } });
      });

      await loadMap(page);
      await pinTheme(page, theme);

      const filters = await evalJSON(
        page,
        `(() => {
        const g = (s) => { const el = document.querySelector(s); return el ? getComputedStyle(el).filter : 'MISSING'; };
        return {
          canvas: g('.maplibregl-canvas'),
          layerIcon: g('.wd-ovl__icon .wd-backend-icon, .wd-ovl__icon .q-icon'),
          overlayToggleIcon: g('.wd-ovl__toggle-icon'),
          basemapToggleIcon: g('.wd-bm__toggle-icon'),
        };
      })()`
      );

      // Map is NEVER darkened
      expect(filters.canvas).toBe('none');

      if (theme === 'dark') {
        // Layer icons: inverted (black silhouettes → white)
        expect(filters.layerIcon).toContain('invert');
        // Toggle icons: NOT inverted (colored graphics keep their colors)
        expect(filters.overlayToggleIcon).toBe('none');
        expect(filters.basemapToggleIcon).toBe('none');
      } else {
        expect(filters.layerIcon).toBe('none');
      }
    });
  }
});
