/**
 * Boot timeline marks (perf/first-visit-boot) — makes the first-visit
 * boot observable: every hop of the critical path (shell → app mount →
 * map chunk → GPU probe → catalog → style → style applied → first tiles
 * → reveal) writes a `performance.mark('wd-boot:<name>')` that the
 * Playwright harness (`scripts/boot-timeline.mjs`) reads back next to
 * its own network/DOM marks, and DevTools' Performance panel shows.
 *
 * Costs nothing where it does not matter: the marks are a few
 * microseconds each; the console summary is dev-only (one
 * `console.debug` table at the reveal). The `wd-boot:revealed` DOM
 * event tells late boot work (the service-worker registration) that the
 * user is looking at a map and the line is theirs.
 *
 * Mark names are free-form but the harness reads these:
 *   app-mounted, map-chunk-loaded, gpu-tier, catalog, style-fetched,
 *   style-applied, base-settled, overlays-settled, revealed.
 */

/** Marks are page-time (performance.now(), ms since navigation). */
export const BOOT_MARK_PREFIX = 'wd-boot:';

/** DOM event (document) dispatched once the splash revealed the map. */
export const BOOT_REVEALED_EVENT = 'wd-boot:revealed';

const marked = new Set<string>();

/** Write a boot mark once (first occurrence wins — a re-applied style
 *  must not move `style-applied` on the timeline). Returns the mark's
 *  page time, or undefined when the name was already marked. */
export function bootMark(name: string): number | undefined {
  if (marked.has(name)) return undefined;
  marked.add(name);
  const t = performance.now();
  try {
    performance.mark(`${BOOT_MARK_PREFIX}${name}`);
  } catch {
    /* performance.mark unavailable (odd contexts) — the set still dedupes */
  }
  return t;
}

/** Whether a boot mark was written this page (tests, gating). */
export function hasBootMark(name: string): boolean {
  return marked.has(name);
}

/** All boot marks so far: name (without prefix) → page-time ms. */
export function bootMarks(): Record<string, number> {
  const out: Record<string, number> = {};
  try {
    for (const entry of performance.getEntriesByType('mark')) {
      if (entry.name.startsWith(BOOT_MARK_PREFIX))
        out[entry.name.slice(BOOT_MARK_PREFIX.length)] = entry.startTime;
    }
  } catch {
    /* no entries */
  }
  return out;
}

/** The reveal: mark it, log the hop table (dev only) and announce it. */
export function bootRevealed(reason: string): void {
  if (hasBootMark('revealed')) return;
  bootMark('revealed');
  const marks = bootMarks();
  const names = Object.keys(marks).sort((a, b) => marks[a]! - marks[b]!);
  const hops: string[] = [];
  let prev = 0;
  for (const name of names) {
    const t = marks[name]!;
    hops.push(`${name} ${Math.round(t)} (+${Math.round(t - prev)})`);
    prev = t;
  }
  if (import.meta.env.MODE === 'development' || import.meta.env.DEV) {
    console.debug(`[wd-boot] revealed (${reason}): ${hops.join(' → ')}`);
  }
  try {
    document.dispatchEvent(new CustomEvent(BOOT_REVEALED_EVENT, { detail: { reason, marks } }));
  } catch {
    /* CustomEvent unavailable (tests without a DOM implementation) */
  }
}

/** Dev-only console line with the boot prefix (filtered by the harness). */
export function bootDebug(message: string, ...args: unknown[]): void {
  if (import.meta.env.MODE === 'development' || import.meta.env.DEV) {
    console.debug('[wd-boot]', message, ...args);
  }
}

/** Test hook: forget every mark of this page. */
export function resetBootMarks(): void {
  marked.clear();
  try {
    performance.clearMarks(BOOT_MARK_PREFIX);
  } catch {
    /* clearMarks with a prefix is unsupported in some engines */
  }
}
