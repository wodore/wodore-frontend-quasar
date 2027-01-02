# Predefined group icon stand-ins

Bundled copies of the Fluent Emoji **flat** art the backend serves for the
predefined overlay groups (`stores/map/utils/layer-groups.ts`
`createDefaultGroups()`): the group switch glyph paints with the overlay
control's first render instead of after the `GET /v1/icons/` lookup + the
`/media/symbols/*.svg` fetch (perf/overlay-chip-icon — it painted after the
map on a phone's first visit).

- **First-paint stand-in only.** `WdBackendIcon` still resolves the ref
  through the icon library and swaps to the backend URL once that image is
  in the memory cache (`services/icons.ts` `bundledIconUrl` /
  `preloadIconImage`) — the backend stays authoritative.
- Vite inlines each file (< 4 KB) as a data URL: no request, no cache entry.
- License: [Microsoft Fluent Emoji](https://github.com/microsoft/fluentui-emoji)
  is MIT — compatible with this repo's GPL-3.0. Files are verbatim copies of
  the backend's processed assets (32×32 viewBox, one `<path>` per color).

## Refresh

Take the `primitive` URL of each slug from the icon library and copy the file:

```bash
for slug in hiking-boot bicycle snowflake pushpin; do
  url=$(curl -s "https://hub.stg.wodore.com/v1/icons/?slug=$slug&pack=fluent-emoji&limit=1" \
    | jq -r '.[0].urls.primitive')
  curl -s -o "src/assets/symbols/group/fluent-emoji-${slug}_simple.svg" "$url"
done
```

| Stored ref (`LayerGroup.icon`) | File                                  | Source (staging, 2026-01-02)                       |
| ------------------------------ | ------------------------------------- | -------------------------------------------------- |
| `fluent-emoji/hiking-boot`     | `fluent-emoji-hiking-boot_simple.svg` | `…/fluent-emoji-hiking-boot_simple_751b73d12b.svg` |
| `fluent-emoji/bicycle`         | `fluent-emoji-bicycle_simple.svg`     | `…/fluent-emoji-bicycle_simple_0241c712d2.svg`     |
| `fluent-emoji/snowflake`       | `fluent-emoji-snowflake_simple.svg`   | `…/fluent-emoji-snowflake_simple_bbe0ff7fbf.svg`   |
| `fluent-emoji/pushpin`         | `fluent-emoji-pushpin_simple.svg`     | `…/fluent-emoji-pushpin_simple_ed9e3591ed.svg`     |
