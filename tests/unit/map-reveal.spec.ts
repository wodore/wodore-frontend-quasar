//
// Map reveal geometry (src/components/map/map-reveal.ts): where a selected
// place may sit so the floating surfaces leave it visible, and how the
// camera travels — the pure half of WdMapView's reveal. The surfaces are
// the panels' MEASURED geometry (surface-store), replacing the stale
// assumptions of the old padding math (owner 2026-12-18: "when I click a
// POI it sometimes moves to center, but often not how I expect").
import { describe, it, expect } from 'vitest';
import {
  LONG_MOVE_FRACTION,
  axisMargin,
  cameraMotion,
  freeArea,
  freeAreaCenter,
  isRevealed,
  nudgedPoint,
  routeRevealDecision,
  revealShift,
  revealZoom,
  type RevealFrame,
} from '@components/map/map-reveal';

/** Desktop, 1280×900 — the card's WHOLE column as a left inset (its right edge at 392), whatever the card's current height (owner 2026-12-19: places move right of the column, never down into it — maximizing the card would cover them). */
const DESKTOP: RevealFrame = {
  viewport: { width: 1280, height: 900 },
  insets: { top: 50, right: 0, bottom: 31, left: 392 },
  surfaces: [],
  margin: 150,
};

/** The same viewport with a card as a free-floating panel (the pure functions still model panels — used by neither platform today). */
const PANEL_FRAME: RevealFrame = {
  viewport: { width: 1280, height: 900 },
  insets: { top: 50, right: 0, bottom: 31, left: 0 },
  surfaces: [{ rect: { left: 12, top: 12, right: 472, bottom: 362 } }],
  margin: 150,
};

/** Mobile, 390×844, the sheet at its peek snap (330 px). */
const MOBILE_PEEK: RevealFrame = {
  viewport: { width: 390, height: 844 },
  insets: { top: 76, right: 0, bottom: 330, left: 0 },
  surfaces: [],
  margin: 100,
};

describe('freeArea', () => {
  it('is the viewport minus the insets', () => {
    expect(freeArea(MOBILE_PEEK)).toEqual({ left: 0, top: 76, right: 390, bottom: 514 });
    expect(freeArea(DESKTOP)).toEqual({ left: 392, top: 50, right: 1280, bottom: 869 });
  });

  it('collapses (never inverts) when an inset exceeds the viewport', () => {
    const frame: RevealFrame = {
      ...MOBILE_PEEK,
      insets: { top: 76, right: 0, bottom: 844, left: 0 }, // sheet expanded to the top snap
    };
    expect(freeArea(frame)).toEqual({ left: 0, top: 76, right: 390, bottom: 76 });
  });
});

describe('isRevealed', () => {
  it('desktop: the card’s whole column is off limits — minimized or not, top to bottom', () => {
    // below a minimized card the map is visible, but maximizing the card would cover it
    expect(isRevealed({ x: 300, y: 600 }, DESKTOP)).toBe(false);
    expect(isRevealed({ x: 300, y: 300 }, DESKTOP)).toBe(false);
    expect(isRevealed({ x: 500, y: 300 }, DESKTOP)).toBe(false); // within 150px right of the column
    expect(isRevealed({ x: 542, y: 300 }, DESKTOP)).toBe(true);
    expect(isRevealed({ x: 700, y: 500 }, DESKTOP)).toBe(true);
  });

  it('edges: a place inside the danger margin of an inset is not revealed', () => {
    expect(isRevealed({ x: 1200, y: 700 }, DESKTOP)).toBe(false); // x > 1280 − 150
    expect(isRevealed({ x: 700, y: 100 }, DESKTOP)).toBe(false); // y < 50 + 150
    expect(isRevealed({ x: 700, y: 800 }, DESKTOP)).toBe(false); // y > 869 − 150
    expect(isRevealed({ x: 700, y: 500 }, DESKTOP)).toBe(true);
  });

  it('mobile, peek snap: the band above the sheet, minus the thumb margin', () => {
    expect(isRevealed({ x: 195, y: 350 }, MOBILE_PEEK)).toBe(true);
    expect(isRevealed({ x: 195, y: 447 }, MOBILE_PEEK)).toBe(false); // 33px above the sheet — under a thumb
    expect(isRevealed({ x: 195, y: 120 }, MOBILE_PEEK)).toBe(false); // under the topbar pill's margin
  });

  it('mobile, the 70vh snap: a narrow band still has a revealed middle (the margin yields)', () => {
    // ~177px of map above the sheet: a 100px margin on each side would leave nothing
    const frame: RevealFrame = { ...MOBILE_PEEK, insets: { ...MOBILE_PEEK.insets, bottom: 591 } };
    expect(axisMargin(177, 100)).toBe(44);
    expect(isRevealed({ x: 195, y: 164.5 }, frame)).toBe(true); // the free-area centre
    expect(isRevealed({ x: 195, y: 100 }, frame)).toBe(false); // still too close to the topbar
    expect(isRevealed({ x: 195, y: 245 }, frame)).toBe(false); // still too close to the sheet
  });
});

describe('axisMargin', () => {
  it('is the full margin while the band can afford it, a quarter of the band otherwise', () => {
    expect(axisMargin(438, 100)).toBe(100);
    expect(axisMargin(390, 100)).toBe(97);
    expect(axisMargin(177, 100)).toBe(44);
    expect(axisMargin(50, 100)).toBe(12);
  });
});

describe('nudgedPoint — the desktop move, only as far as needed', () => {
  it('is null when the place is revealed already', () => {
    expect(nudgedPoint({ x: 700, y: 500 }, DESKTOP)).toBeNull();
  });

  it('a place in the card column moves RIGHT of it, never down — whatever its height', () => {
    // owner 2026-12-19: maximizing the card would cover anything below a minimized one
    expect(nudgedPoint({ x: 300, y: 300 }, DESKTOP)).toEqual({ x: 542, y: 300 });
    expect(nudgedPoint({ x: 300, y: 600 }, DESKTOP)).toEqual({ x: 542, y: 600 });
    expect(nudgedPoint({ x: 500, y: 300 }, DESKTOP)).toEqual({ x: 542, y: 300 }); // in the column's margin
  });

  it('moves only the axis that violates an edge', () => {
    expect(nudgedPoint({ x: 700, y: 100 }, DESKTOP)).toEqual({ x: 700, y: 200 });
    expect(nudgedPoint({ x: 1250, y: 500 }, DESKTOP)).toEqual({ x: 1130, y: 500 });
    // both axes when both violate
    expect(nudgedPoint({ x: 300, y: 80 }, DESKTOP)).toEqual({ x: 542, y: 200 });
  });

  it('a band narrower than twice the margin yields its margin instead of snapping to the middle', () => {
    // 200px of free width, 150px margin: the affordable margin is a quarter (50px)
    const frame: RevealFrame = {
      ...PANEL_FRAME,
      viewport: { width: 200, height: 900 },
      surfaces: [],
    };
    expect(nudgedPoint({ x: 20, y: 500 }, frame)).toEqual({ x: 50, y: 500 });
  });

  it('no free width at all (the column wider than the viewport): the middle of nothing', () => {
    const frame: RevealFrame = { ...DESKTOP, viewport: { width: 200, height: 900 } };
    expect(nudgedPoint({ x: 20, y: 500 }, frame)).toEqual({ x: 392, y: 500 });
  });
});

describe('nudgedPoint with free-floating panels (the pure model — not what the platforms feed today)', () => {
  it('is null when the place is revealed already', () => {
    expect(nudgedPoint({ x: 300, y: 600 }, PANEL_FRAME)).toBeNull();
  });

  it('takes the NEAREST way out of a panel — below it when that is closer, right of it otherwise', () => {
    expect(nudgedPoint({ x: 300, y: 300 }, PANEL_FRAME)).toEqual({ x: 300, y: 512 });
    expect(nudgedPoint({ x: 100, y: 500 }, PANEL_FRAME)).toEqual({ x: 150, y: 512 });
    expect(nudgedPoint({ x: 500, y: 300 }, PANEL_FRAME)).toEqual({ x: 622, y: 300 });
  });

  it('an EXPANDED panel leaves only the way to its right', () => {
    const frame: RevealFrame = {
      ...PANEL_FRAME,
      surfaces: [{ rect: { left: 12, top: 12, right: 472, bottom: 832 } }],
    };
    expect(nudgedPoint({ x: 300, y: 300 }, frame)).toEqual({ x: 622, y: 300 });
    expect(nudgedPoint({ x: 300, y: 600 }, frame)).toEqual({ x: 622, y: 600 });
  });

  it('a narrow viewport clamps the exit into the free area (best effort, inside the margin)', () => {
    const frame: RevealFrame = {
      ...PANEL_FRAME,
      viewport: { width: 1024, height: 900 },
      insets: { ...PANEL_FRAME.insets, right: 150 },
    };
    const exit = nudgedPoint({ x: 300, y: 100 }, frame);
    expect(exit).not.toBeNull();
    expect(exit!.x).toBeLessThanOrEqual(1024 - 150 - 150 + 0.001);
    expect(exit!.x).toBeGreaterThan(472); // clear of the card itself
  });
});

describe('freeAreaCenter — the mobile / deep-link landing spot', () => {
  it('is the centre of the area above the sheet', () => {
    expect(freeAreaCenter(MOBILE_PEEK)).toEqual({ x: 195, y: 295 });
  });

  it('follows the sheet up: the 70vh snap', () => {
    const frame: RevealFrame = { ...MOBILE_PEEK, insets: { ...MOBILE_PEEK.insets, bottom: 591 } };
    expect(freeAreaCenter(frame)).toEqual({ x: 195, y: 164.5 });
  });
});

describe('cameraMotion', () => {
  const viewport = { width: 390, height: 844 };

  it('eases short moves and flies long ones', () => {
    expect(cameraMotion({ x: 195, y: 447 }, { x: 195, y: 295 }, viewport)).toBe('ease'); // 152px
    expect(cameraMotion({ x: 0, y: 0 }, { x: 0, y: 400 }, viewport)).toBe('fly'); // 400 > 0.75 × 390
    expect(cameraMotion({ x: 10, y: 10 }, { x: 10, y: 10 }, viewport)).toBe('ease');
  });

  it('measures "long" against the viewport’s short side', () => {
    expect(LONG_MOVE_FRACTION).toBe(0.75);
    const wide = { width: 1280, height: 900 };
    expect(cameraMotion({ x: 0, y: 0 }, { x: 0, y: 600 }, wide)).toBe('ease'); // 600 < 675
    expect(cameraMotion({ x: 0, y: 0 }, { x: 0, y: 700 }, wide)).toBe('fly');
  });
});

describe('revealZoom', () => {
  it('keeps the user’s zoom unless it is below the floor', () => {
    expect(revealZoom(15, 9, 12)).toBe(15);
    expect(revealZoom(9, 9, 12)).toBe(9); // at the floor: kept
    expect(revealZoom(8.4, 9, 12)).toBe(12);
  });
});

describe('revealShift — the screen vector to add to the projected centre', () => {
  it('is the OPPOSITE of the place’s own move: the centre is what ends up in the middle', () => {
    // the place sits low and must rise 355px → the map rises → the centre (the
    // location that lands in the middle) is taken 355px further DOWN the screen
    expect(revealShift({ x: 195, y: 650 }, { x: 195, y: 295 })).toEqual({ x: 0, y: 355 });
    // the place must step right of the card → the centre is taken from the left
    expect(revealShift({ x: 300, y: 300 }, { x: 622, y: 300 })).toEqual({ x: -322, y: 0 });
    expect(revealShift({ x: 10, y: 10 }, { x: 10, y: 10 })).toEqual({ x: 0, y: 0 });
  });
});

describe('routeRevealDecision — who moves the map when the content slug changes', () => {
  const target = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    featureRef: { engine: 'maplibre' },
    location: { lon: 7.72, lat: 46.03 },
    ...extra,
  });

  it('a detail opened from the map that the click already revealed: nothing to do', () => {
    expect(routeRevealDecision(target('a'), 'a', 'a')).toBe('none');
  });

  it('reached without a click reveal (a popup expanded to the full sheet): reveal once', () => {
    expect(routeRevealDecision(target('a'), 'a', null)).toBe('reveal');
    expect(routeRevealDecision(target('a'), 'a', 'b')).toBe('reveal');
    // …but not without a location
    expect(routeRevealDecision(target('a', { location: undefined }), 'a', null)).toBe('none');
  });

  it('a stale target (another slug), or one without a highlight handle, is a deep link / history step', () => {
    expect(routeRevealDecision(target('a'), 'b', null)).toBe('legacy');
    expect(routeRevealDecision(target('a', { featureRef: undefined }), 'a', null)).toBe('legacy');
    expect(routeRevealDecision(null, 'a', null)).toBe('legacy');
    expect(routeRevealDecision(target('a'), undefined, null)).toBe('legacy');
  });
});
