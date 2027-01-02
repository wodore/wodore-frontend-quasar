# Agent Guide

Quick reference when working on `wodore-frontend-quasar` (short `wodore-frontend` or `wd-frontend`).

**Note**: This file should be updated whenever important development information, patterns, or infrastructure details are discovered during work on the project.

## Important Development Rules

**DO NOT revert changes made by the user**: When the user has explicitly configured values (constants, icons, styling, etc.), do NOT change them back to what you think they should be.

## Specifications

Feature specifications and design guidelines are located in `docs/specs/`:

- `wd_design.md` - Design system, colors, typography, components
- `wd_hut_search.md` - Hut search feature specification
- Other feature specs as they are added

### Design source of truth

The **authoritative design spec** lives in the separate `wodore-design` repo
(`/home/tobias/git/wodore/wodore-design/`), maintained with the impeccable
skill. Two files matter:

- `DESIGN.md` — design tokens (colors, type, spacing, motion), principles
  and component patterns. Covers BOTH lighting conditions (day/night themes).
- `PRODUCT.md` — product definition, personas and tone, owner-confirmed.

The frontend repo carries a **read-only copy** at `src/assets/wodore-design/`
(synced on design changes — never edit the copy, edit the source repo and
re-copy). When reviewing UI work, `DESIGN.md` is the reference the
implementation must match.

## Essential Commands

Use `pnpm run` for scripts (see `package.json`) or the `just` task façade
(cartoload-style, see `.justfile` + `tasks/*.just`): `just` shows the menu;
`just check` runs lint + format + types; `just tests cov=yes` runs unit tests
with coverage; `just lane status` inspects a workz lane. CI, Docker and workz
call pnpm directly — `just` is human/agent ergonomics only.

### Development

```bash
# Install dependencies (root + the v3 mode-scoped PWA deps)
pnpm install
pnpm --dir src-pwa install

# Generate assets (API client, icons, favicons)
pnpm gen:api          # OpenAPI client from backend (latest) + pins the API version
pnpm gen:api-local    # same, from the local backend (127.0.0.1:8000)
# staging: pnpm gen:api --base https://hub.stg.wodore.com   (or: just project gen-api staging)
pnpm gen:icons        # Custom wd icons from SVG files
pnpm gen:favs         # Favicons from icongenie
```

**API version pinning**: `gen:api` generates BOTH the typed client
(`src/clients/wodore_v1.d.ts`) and the pinned API contract version
(`src/clients/apiVersion.ts`, re-exported by `src/services/apiVersion.ts`)
from the same schema — types and pin cannot drift. Default = latest schema
(`info.version`); after the backend released a new API version this absorbs
it (pin + types bump together in the diff). To stay on / adopt a specific
contract: `pnpm gen:api-version 2026-10-01` (frozen snapshot for that date,
works only while the backend still supports it). The pin is sent as
`Api-Version` header on every API request; `WdApiVersionBanner` surfaces
deprecation/retirement to the user (web/PWA: reload button incl. service
worker activation; native: Play in-app update via
`@capawesome/capacitor-app-update`, store entry fallback — see
`src/services/appUpdate.ts`).

**Pin during an unreleased window (2026-10):** `gen:api` pins the
backend's CURRENT version — the schema's `info.version`, which the
backend serves as the literal `unreleased` while a breaking change is
unfrozen. Generating against staging
(`node scripts/gen-api.mjs --base https://hub.stg.wodore.com`) therefore
pins `unreleased` and carries the unreleased contract (e.g. the gallery
static-map fallback) without waiting for an api-release; the next
coordinated backend api-release re-pins via a routine `gen:api` — no
manual pin edits.

# Development server (default: PWA mode on port 9000)

pnpm dev # or pnpm dev:pwa
pnpm dev:spa # SPA mode
pnpm dev:ssr # SSR mode

# Build for production

pnpm build # or pnpm build:pwa
pnpm build:spa # SPA build
pnpm build:ssr # SSR build

# Serve production build locally

pnpm serve # or pnpm serve:pwa
pnpm serve:spa
pnpm serve:ssr

# Code quality

pnpm lint # Check code
pnpm lint:fix # Fix linting issues
pnpm format # Format with Prettier

# Component development (Storybook)

pnpm sb:dev # Start Storybook dev server (port 6006)
pnpm sb:build # Build static Storybook site
pnpm sb:preview # Preview built Storybook site

````

**Shell script formatting (shfmt):** all tracked `*.sh` files (docker/,
scripts/, tasks/) are formatted with shfmt's default style — the repo
`.editorconfig` supplies the 2-space indent, no extra config. Editors with
shfmt integration produce this on save; otherwise run `shfmt -w <file>`
(check: `shfmt -l .`). Keep new scripts conforming so saves don't dirty
the working tree.

### Testing

```bash
# Unit tests (Vitest) — run in CI on every PR (JUnit annotations on failures)
pnpm test:unit            # run once
pnpm test:unit:watch      # watch mode
pnpm test:unit:coverage   # with coverage

# E2E smoke suite (Playwright) — LOCAL ONLY, never in CI
pnpm dev                  # 1. start the dev server (required!)
pnpm test:e2e             # 2. run the suite (mobile-chrome project)

# Allure reports (LOCAL or the manual CI workflow — see allure-report.yml)
pnpm allure:generate      # merge unit + e2e results, generate report
pnpm allure:open          # open the generated report in a browser
pnpm allure:clean         # remove all results and reports
````

**Test structure**: `tests/unit/` (Vitest, node env; store specs use happy-dom via a
`// @vitest-environment happy-dom` docblock) and `tests/e2e/` (Playwright).

**Test structure**: `tests/unit/` (Vitest, node env; store specs use happy-dom via a
`// @vitest-environment happy-dom` docblock) and `tests/e2e/` (Playwright).

**Dev server ports & worktree testing**: Quasar's PWA mode defaults to port **9200**
when no port is passed — always pass one explicitly: `pnpm dev:pwa -p 9000`. When
working in git worktrees (parallel branches/PRs), use ports **9001-9010** so multiple
dev servers can run side by side. Note:
`.env.local` is gitignored and does not propagate to new worktrees — a plain
`git worktree add` needs it copied from the main checkout; workz/Paseo lanes
get theirs from workz plus an env profile (§ Worktrees / workz). The main
checkout itself needs none: the committed `.env` is complete (local backend,
placeholder auth). Also run
`git submodule update --init` in new worktrees — `src/assets/wodore-design`
(the map/overlay icon assets) is a submodule; without it the overlay and
map-picker icons 404.

**Capacitor (Android on-device dev)**: `pnpm quasar dev -m capacitor -T android` prompts
for the LAN IP, serves the dev server on it (port 9500), and opens Android Studio
(snap install — path set via `bin.linuxAndroidStudio` in `quasar.config.ts`); run the
app from the IDE onto a USB device (USB debugging enabled). The phone needs TCP access
to the dev machine — open firewall ports
(`sudo ufw allow from 192.168.1.0/24 to any port <port> proto tcp`) for **9500** (dev
server), **8000** (backend — start Django with `runserver 0.0.0.0:8000`, it binds
localhost-only by default), **8075** (tiles) and **8079** (imagor). `ping` working is
NOT enough — ufw allows ICMP but blocks TCP by default (symptom: black screen in the
app). Debug the WebView with
`~/Android/Sdk/platform-tools/adb logcat -s Capacitor chromium Console` or full
DevTools via `chrome://inspect` on desktop Chrome. App id: `com.wodore.app`
(`src-capacitor/capacitor.config.json`). Android variants (flavors `std`/`stg` × build types
`debug`/`dev`/`release`, all coexisting on one device): release `std+release` = `com.wodore.app`
("Wodore", Play Store, semver from tags via `release.sh`); CI staging preview `stg+dev` =
`com.wodore.stg.dev` ("Wodore Preview", `assembleStgDev`, built when a `BUILD:android`-labeled
PR merges); CI release candidate `std+dev` = `com.wodore.app.dev` ("Wodore RC", `assembleStdDev`,
production backend, built while a `BUILD:android`-labeled PR is still open and on version tags);
Android Studio `std+debug` = `com.wodore.app.local` ("Wodore Dev"). Dev/preview/RC versionNames
carry `yyyyMMddHHmmss-commit` (UTC timestamp + hash) instead of a semver guess. Launcher icons & splash screens are generated from the design
submodule via icongenie profiles (`src/assets/icongenie/icongenie-capacitor-*.json`), included in `pnpm gen:favs`.

**Local Android builds** (no CI round-trip): `scripts/build-android-local.sh stg --install`
(preview variant) or `std` (RC variant). Requirements: a full JDK 21 — **not** the Android Studio snap JBR
(since the 2026 refresh it is Java 25, which Gradle 8.11 cannot load — 'Unsupported class file
major version 69' / lint `25.0.3` failures); install Temurin 21 to `~/jdks/` (script default
`~/jdks/jdk-21.0.12.1+1`). New worktrees need `src-capacitor/android/local.properties`
(`sdk.dir=/home/tobias/Android/Sdk`) and a `pnpm install` inside `src-capacitor` (plus `src-pwa` since the @quasar/app-vite v3 migration). The script
stashes `.env.local` while baking the variant env (CI parity) and restores it after. CI signs
preview/RC builds with a stable dev keystore (`WODORE_ANDROID_DEV_*` secrets; local backup +
password in `/home/tobias/git/wodore/wodore-ci-dev-keystore.txt`) so devices update over
previous installs without uninstalling. Known env gaps: the staging API sends no CORS header
for the Capacitor origin (`https://localhost`) — preview builds stay data-less until the
backend allows it; `api.wodore.com` is IPv6-only, unreachable from IPv4 networks/emulators. Emulator testing:
`avdmanager create avd -n wd-test -k "system-images;android-35;google_apis;x86_64" -d pixel_6`,
headless boot `emulator -avd wd-test -no-window -gpu swiftshader_indirect`; MapLibre may freeze
the WebView render loop under software GL when the map style fails to load — prefer real devices
for map-state screenshots.
Note: OIDC (`auth.burgdev.local.gd` →
127.0.0.1) does not work on device — the hostname resolves to the phone itself.

**Status reporting convention**: when a dev server is running, always tell the
user where it is (full URL and which branch it serves). Always show active PRs
in the summary as markdown links (e.g. `[PR #138](…/pull/138)`).

**E2E preconditions**: dev server on `http://localhost:9000` (`pnpm dev`) and a reachable
backend (`E2E_API_HOST`, default `http://127.0.0.1:8000`). The hut deep-link test uses
`E2E_HUT_SLUG` (default `aarbiwak`) and skips when the hut is not found. E2E is
intentionally not part of CI (deterministic CI is handled by the unit suite).

**CI**: `.github/workflows/test.yml` runs the unit + interaction suites on every PR;
failed unit tests surface as inline JUnit check-run annotations (mikepenz/
action-junit-report — GitHub has no native GitLab-style test report view).
The full Allure report is **on demand**: every Tests run uploads its raw
`allure-results` artifact (14d retention), and `allure-report.yml`
(workflow_dispatch, optional `run_id`, empty = latest on main) generates and
publishes the report + history to gh-pages in a single commit — regular runs
no longer spend ~7 minutes per run publishing reports. Package
builds are label-gated on merged PRs: `BUILD:docker` triggers the Docker image build,
`BUILD:android` the Capacitor debug-APK build (`.github/workflows/android.yml`); both
also run on version tags and support manual dispatch.

**IMPORTANT**: Always run both `pnpm lint` and `npx vue-tsc --noEmit` after making code changes to verify there are no ESLint warnings or TypeScript errors before committing.

**CRITICAL**: Check ESLint for all modified files to catch:

- Unused imports (e.g., `Platform` imported but never used)
- Unused variables in catch blocks (use empty `catch {}` for silent error handling)
- Other code quality issues

Example ESLint check for specific files:

```bash
npx eslint src/stores/user-settings-store.ts src/stores/local-properties-store.ts
```

## Worktrees / workz

Agent worktrees are provisioned by [workz](https://github.com/rohansx/workz)
(see `.workz.toml`). Every worktree gets:

- **`.env*` copied** from the main checkout (workz default — quasar/vite
  read `.env.local`) plus a workz-managed block with its isolated `PORT`.
  That block is all a fresh lane's `.env.local` holds — backend hosts come
  from an env profile (below).
- **Its own `node_modules`** — built per lane by pnpm from the global
  content-addressable store (hardlinks, ~MB marginal disk — the uv model;
  `.workz.toml` sets `node_modules = "ignore"` so workz never symlinks
  main's). A symlink would make lanes silently run the main checkout's
  dependencies, any lane install would write through into main's
  `node_modules`, and vite's `node_modules/.vite` cache would collide
  across lanes. pnpm is the package manager (`pnpm-lock.yaml`);
  `package-lock.json` and `yarn.lock` were removed so workz's auto-install
  detection is deterministic.
- **A dev-server port range** from 3500 up — clear of the backend lanes
  (workz `base_port = 3400` in wodore-backend) and of the shared dev ports
  (9000s). workz is the ONLY port allocator; paseo's `runserver` service
  wraps the same script and uses no `$PASEO_PORT` of its own.

**Setup** is one idempotent script, shared by every host — `workz start`
(`post_start` hook), `paseo.json` `worktree.setup`, or the pi-agent lane
step 1 (the global pi hook runs `workz sync … --isolated`, which fires NO
hooks — run the script yourself after it):

```bash
scripts/lane-setup.sh    # pnpm install --frozen-lockfile on the copied node_modules
```

**Dev server:** `scripts/lane-web.sh fg|start|stop|status` — `fg` runs a
guarded foreground `quasar dev -m pwa` on the workz port (quasar ignores
the `$PORT` env, hence the `--port` flag); a second start on a live lane
port is a no-op, a foreign listener is refused. `start`/`stop` wrap
detached `workz run`/`workz run --stop`.

**Teardown:** `scripts/lane-teardown.sh` (design submodule deinit + dev server
stop + workz reap; idempotent) — fired by `workz done` (`pre_done`) and by
`paseo.json` `worktree.teardown` on workspace archive. The deinit matters:
`workz done` runs a plain `git worktree remove`, which refuses a worktree
with an initialised submodule — before this step every frontend lane left
dir + branch behind. The lane owns no database or
containers; the port allocation is reclaimed by `workz doctor --fix` once
the worktree is gone.

**Env profiles** (`scripts/lane-env.sh staging|local|show|clear`, just:
`just lane env …`): a lane's `.env.local` holds ONLY the workz block —
everything else goes OUTSIDE it, as a second marked block
`# >>> wd profile: <name> >>> … # <<< wd profile <<<` (workz rewrites its own
block on every sync; the committed `.env` is never touched). `staging`
applies `env/staging.env` — the public runtime values of
https://stg.wodore.com/env.js (live staging API + CDN, staging imagor,
staging Zitadel; no secrets) for lanes that need real data; `local` points
at the shared dev backend (`:8000`, local auth `wodore-local-dev`,
tile-router `:8075`, imagor `:8079`); `clear` returns to the bare `.env`. A
profile replaces the previous one and sets every key it owns (empty values
included — `WODORE_PUBLIC_API_URL` resets when leaving staging), so switching
and re-running are safe; restart the dev server after switching. Caveats:
whether Zitadel staging accepts lane-port redirect URIs
(`http://localhost:<PORT>/auth/signin-callback`) is unverified — login may
fail, anonymous use works; authenticated writes hit real staging data; lanes
stay telemetry-free (no Sentry/Umami keys in the profiles).

**Backend pairing** (`scripts/lane-pair.sh <backend-port> [--martin-port N]
[--gen-api] [--force]`, just: `just lane pair 3400`): pairs the lane with a
backend lane on the same machine by writing the `wd profile: paired` block
(API `http://127.0.0.1:<port>`, local OIDC
`http://localhost:<port>/oauth/local` + `wodore-local-dev`, tiles, imagor
`:8079`/`my_key`); refuses a port nothing listens on unless `--force`,
prints the backend-side steps with the real ports, and with `--gen-api`
regenerates `src/clients` from the lane's schema (`git checkout -- src/clients`
before committing unless the lane is about the contract). `--martin-port` =
the backend lane's `PORT_END` only if `scripts/lane-martin.sh start` was run
there, else the shared tile-router `:8075`; imagor is shared only. Backend
side — in the backend lane, outside its workz block:
`FRONTEND_DOMAIN=http://localhost:<FE PORT>` and
`LOCAL_AUTH_REDIRECT_URIS=http://localhost:<FE PORT>/auth/signin-callback
scripts/lane-run.sh .venv/bin/python manage.py local_auth_users` (redirect
URIs live in the lane DB — rerun after a re-clone). The local backend's CORS
accepts `localhost:*` and `dev-vm:*`, so a Tailscale visit
(`http://dev-vm:<PORT>`) loads too — register its callback the same way.
`pnpm gen:api --base https://hub.stg.wodore.com` (pnpm forwards the flag; =
`just project gen-api staging`, the default source) runs `gen:api` against
`https://hub.stg.wodore.com` — staging schema + pin; `gen:api-local`
still targets the shared `:8000`.

**Worktree placement pitfall (vitest/vite):** a lane checked out INSIDE
the repo tree (e.g. `.worktrees/<branch>`) sits below the main checkout's
`node_modules`; vite/vitest module resolution can walk up into it and load
a second vitest instance — every suite then fails with "Vitest failed to
find the runner". Paseo lanes (`~/.paseo/worktrees/…`) and workz's default
`../<repo>--<branch>` placement live outside the repo and are safe. Run
tests from nested worktrees only in a check-out outside the repo tree.

## Related Projects

The Wodore ecosystem consists of multiple repositories:

- **Frontend** (this repository): `wodore-frontend-quasar/` - Quasar/Vue.js frontend application
- **Backend**: `../wodore-backend/` - Django/Django-Ninja backend
- **Hut Services (Public)**: `../hut-services/` - Public library for hut information schemas and base services
- **Hut Services (Private)**: `../hut-services-private/` - Private implementations for external booking services (HRS, SAC, etc.)

All paths are relative to the repository root (`wodore-frontend-quasar/`).

## Project Structure

```
wodore-frontend-quasar/
├── docs/
│   └── specs/               # Feature specifications and design docs
├── stories/                 # Storybook component stories
│   ├── components/          # Component stories (mirrors src/components/)
│   └── README.md            # Stories documentation
├── src/
│   ├── assets/              # Static assets (images, icons, etc.)
│   ├── boot/                # Quasar boot files (loaded before app starts)
│   ├── clients/             # Generated API clients (openapi-ts)
│   ├── components/          # Vue components
│   ├── composables/         # Vue composition functions
│   ├── css/                 # Global styles
│   ├── extras/              # Extra resources
│   │   └── icons/           # Custom icon generation
│   ├── i18n/                # Internationalization
│   ├── layouts/             # Page layouts
│   ├── pages/               # Route pages
│   ├── router/              # Vue Router configuration
│   ├── selection/           # Place-interaction framework: registry, entries, taxonomy
│   ├── services/            # Business logic and services
│   ├── stores/              # Pinia stores (state management)
│   ├── types/               # TypeScript type definitions
│   ├── App.vue              # Root component
│   └── env.d.ts             # Environment type definitions
├── src-pwa/                 # PWA-specific files
├── scripts/                 # Build and deployment scripts
├── docker/                  # Docker-related files
├── .env                     # Environment variables (committed)
├── .env.local               # Local overrides (gitignored)
├── .env.[dev|prod]          # Environment-specific vars
├── quasar.config.ts         # Quasar framework configuration
├── Dockerfile               # Multi-stage Docker build
└── package.json             # Dependencies and scripts
```

## API Documentation

OpenAPI schema available at:

- **Local**: <http://localhost:8000/v1/openapi.json>
- **Production**: <https://hub.wodore.com> (may not be up-to-date during development)

Generate TypeScript types from OpenAPI schema:

```bash
pnpm gen:api        # Production API (latest; also updates the API version pin)
pnpm gen:api-local  # Local development API
pnpm gen:api --base https://hub.stg.wodore.com  # Staging API (or: just project gen-api staging)
```

## Tech Stack

### Core Framework

- **Framework**: [Vue 3](https://vuejs.org/) with [Quasar Framework](https://quasar.dev/)
- **Build Tool**: [Vite](https://vitejs.dev/)
- **Language**: TypeScript
- **State Management**: [Pinia](https://pinia.vuejs.org/)
- **Routing**: [Vue Router](https://router.vuejs.org/)
- **i18n**: [Vue I18n](https://vue-i18n.intlify.dev/)

**Specialized Skills Available:**

- **iconify skill** (`.agents/skills/iconify/SKILL.md`) - Icon selection and implementation
- **quasar skill** (`.agents/skills/quasar/SKILL.md`) - Quasar components, styling, theming
- **vueuse skill** (`.agents/skills/vueuse/SKILL.md`) - VueUse composables and utilities
- **maplibre skill** (`.agents/skills/maplibre/SKILL.md`) - MapLibre GL implementation
- **code-review skill** (`.agents/skills/code-review/SKILL.md`) - Code review checklist and best practices

**Specialized Agents Available** (`.claude/agents/`, subagent delegation targets):

- **impeccable agents** (`impeccable-asset-producer`, `impeccable-documenter`, `impeccable-finish-reviewer`, `impeccable-manual-edit-applier`) - Isolated subagents spawned by the impeccable skill
- **code-review agent** (`.claude/agents/code-review.md`) - Thin wrapper around the code-review skill for fresh-context delegated review

### Key Libraries

- **API Client**: [openapi-fetch](https://openapi-ts.pages.dev/) with auto-generated types
- **Maps**: [MapLibre GL](https://maplibre.org/) with [vue-maplibre-gl](https://github.com/indoorequal/vue-maplibre-gl)
- **Authentication**: [oidc-client-ts](https://github.com/authts/oidc-client-ts) (Zitadel)
- **Payments**: [Stripe](https://stripe.com/) with [@vue-stripe/vue-stripe](https://vuestripe.com/)
- **HTTP Client**: [Axios](https://axios-http.com/)
- **Utilities**: [@vueuse/core](https://vueuse.org/)

### Development Tools

- **Package Manager**: Yarn
- **Linting**: ESLint with TypeScript and Vue plugins
- **Formatting**: Prettier
- **Component Development**: [Storybook](https://storybook.js.org/) 10 - Component story/playground tool (`pnpm sb:dev`; Histoire retired 2026-11)
- **Icons**:
  - [Quasar Icons](https://quasar.dev/vue-components/icon) (Material Icons, etc.)
  - Custom `wd` icons via [Fantasticon](https://github.com/tancredi/fantasticon)
  - [Iconify](https://iconify.design/) via [unplugin-icons](https://github.com/unplugin/unplugin-icons)
- **Favicons**: [Icongenie](https://quasar.dev/icongenie/introduction/)

## Infrastructure

### Docker Compose Services

Services are defined in `../wodore-backend/docker-compose.yml`:

- Imagor (Image Processing)

### nginx runtime env (Docker/Kubernetes)

`docker/entrypoint.sh` substitutes the `__WODORE_*__` placeholders in
`docker/nginx-default.conf` at container start: `WODORE_API_HOST` (API
origin for the SEO proxies — sitemaps, llms.txt, hut `.md`, hut meta
subrequests — and, via replace_vars/env.js, the SPA's own API base URL),
`WODORE_PUBLIC_API_URL` (optional CDN base for PUBLIC traffic — when
set, the SPA routes all unauthenticated GETs through it, authenticated
requests keep `WODORE_API_HOST`, and the SEO proxies fetch via it too
unless `WODORE_API_UPSTREAM` is set; empty = single host everywhere —
see `src/services/apiBase.ts`), `WODORE_SEO_CACHE_TTL`,
`WODORE_SEO_PAGE_TTL`, `WODORE_DEFAULT_LANG`, `WODORE_LANG_PREFIXES`,
`WODORE_NGINX_CONFIG`.

**CDN CORS (resolved 2026-10, wodore-backend#426):** the CDN host
(`hub.cdn.stg.wodore.com`, BunnyCDN — URL-keyed cache, `Vary`
collapsed) could not serve django-cors-headers' per-origin
`Access-Control-Allow-Origin` (cache variants filled without an
`Origin` header reach browsers header-less → CORS failures; same
cache-variance class as PR #341). Fix lives in the BACKEND
(`ApiCdnCacheMiddleware`): anonymous `/v1` GETs get a wildcard ACAO +
explicit Cache-Control TTLs (`/v1/version` 300 s from the view, else
3600 s; errors and authenticated responses are `no-store`) — one
origin-independent variant, no CDN edge rules or vary settings needed
(both explicitly rejected: vary-on-Origin breaks selective purging).
The SPA routes ALL unauthenticated GETs through the CDN, including
`/v1/version` (a short-lived frontend exemption was reverted once the
backend shipped). After any backend CDN-header change: full Bunny zone
purge, then verify
`curl -sI -H 'Origin: https://stg.wodore.com' https://hub.cdn.stg.wodore.com/v1/version`
shows `access-control-allow-origin: *` + `max-age=300` on a cache HIT.

### Hidden CDN origin hosts (orig.\*)

The same server block (`server_name _`) also answers for the CDN pull
origins `orig.wodore.com` / `orig.wodo.re` (+ `orig.stg.*`) — publicly
resolvable via the `*.wodore.com` wildcard DNS, so they would be
crawlable duplicates of the real sites. Two `$host` maps in
`docker/nginx-default.conf` neutralize them per request:
`$robots_txt` serves the entrypoint-written deny-all
`robots-origin.txt` on `orig.*` (any environment) and
`$x_robots_tag` adds `X-Robots-Tag: noindex, nofollow` on `orig.*`
plus — via the `__WODORE_STAGING_X_ROBOTS__` placeholder the entrypoint
fills from `WODORE_ENV` — on the staging public host. Production public
hosts map to `""`, and nginx emits **no header** for an empty
`add_header` value. Because nginx drops server-level `add_header` in
any location declaring its own, the `X-Robots-Tag` line is repeated in
every content location. Assumption: the CDN fetches the origin with the
**public** Host header — if it ever forwarded `orig.*`, cached public
responses would carry noindex.

`WODORE_API_UPSTREAM` (host[:port], fully qualified — nginx's resolver
ignores resolv.conf search domains; e.g.
`wd-backend-api.staging.svc.cluster.local:8008`) redirects only nginx's
SEO proxy_pass targets to an in-cluster service, resolved at request
time via the cluster DNS. A static proxy_pass hostname is resolved at
config-load time, and a DNS outage then crash-loops the pod
(`[emerg] host not found in upstream` — staging incident 2026-10-25).
The backend still receives the public Host (`WODORE_API_HOST`'s
host[:port] — Django `ALLOWED_HOSTS` matches it) and
`X-Forwarded-Proto: https`. Browser-facing env.js is NOT redirected: the
SPA keeps calling the public hub. Note: Traefik's api-compress/CORS
middlewares do not apply to the bypassed path (accepted — compress moves
to the in-cluster hop, CORS is irrelevant for same-origin SEO paths).

`WODORE_SENTRY_DSN` additionally drives the first-party ingest tunnel:
entrypoint.sh parses it (`scheme://publicKey@host/projectId`) into the
`__WODORE_SENTRY_INGEST_{HOST,PROJECT,KEY}__` placeholders of nginx's
`location = /sentry-ingest` (see 'Error tracking' above). Missing,
unrewritten `@@…@@` or malformed DSNs → the location becomes `return
404;` (inert; the proxy target degrades to a literal 127.0.0.1 purely to
keep the config loadable — the return short-circuits first).

### SPA shell cache policy (private shell, edge-cached env)

The SPA shell (`= /index.html` AND the `@spa` try_files fallback) is
served `Cache-Control: private, max-age=300,
stale-while-revalidate=86400` — browsers hold it for 5 minutes, but
shared caches (the Bunny edge) must NEVER store it. Rationale (#355,
after the 2026-10 CDN incident): under Perma-Cache, exact-URL purges did
not invalidate all geo-replicas — stale shells survived purges across
rotating `cdn-storageserver` nodes — so an edge-cached shell could go
stale on deploys. `private` makes deploys trivially safe: a fresh visit
beyond the browser window always reaches the origin through the CDN
(which just proxies uncached responses); SWR lets supporting browsers
refresh stale shells in the background.

`/env.js` keeps a short PUBLIC edge window: `public, max-age=300,
s-maxage=120, stale-while-revalidate=3600` + `CDN-Tag: frontend-env` —
a renewed key reaches every client within ~5 minutes. Hashed
`/assets/*` stay `public, max-age=31536000, immutable` (edge-cached
~forever, never tagged, never purged). manifest.json + sw.js stay
no-store. Hut pages keep their own njs policy (seo.js),
llms/sitemap/hut `.md` proxies use backend Cache-Control.

**Bunny zone settings (verified 2026-10-27):** Cache expiration =
"Respect origin Cache-Control", Browser cache expiration = "Match
server cache expiration" — the zone passes origin headers through
verbatim.

**Deploy flow:** the shell needs NO purge (never shared-cached). After
a rollout that changes runtime env, purge tag `frontend-env` (Bunny
dashboard → Purge by tag, or Core API `POST /pullzone/{id}/purgeCache`
with `{"CacheTag": "frontend-env"}`) — skipping it costs at most 5 min
of stale env at the edge (s-maxage=120 usually bounds it tighter).

**Perma-Cache is OFF (2026-10)** — enabling it on the pull zone pins the
zone-wide cache settings to a ~1-year browser `Cache-Control` override
for EVERY URL (measured on staging: `public, max-age=31919000` on the
shell, env.js, manifest.json and sw.js alike — origin `no-store`
ignored), defeating the policies above and muting service-worker
updates; tag and wildcard purges are also inert under it, and even
single-URL purges lagged across its geo-replicas (the #355 stale-shell
finding). Chunk survival after deploys relies on the edge honoring the
immutable 1y asset TTLs; if cold-PoP misses on deleted chunks ever
become a problem, retain the previous release's `/assets/` on the
origin.
Guarded by `tests/unit/nginx-cache-headers.spec.ts`.

## Environment Variables

Environment files are loaded in this order (later files override earlier ones):

1. `.env` - Base configuration (committed to git)
2. `.env.local` - Local overrides (gitignored)
3. `.env.[dev|prod]` - Environment-specific (committed)
4. `.env.local.[dev|prod]` - Local environment overrides (gitignored)

### Key Variables

See `.env` file for all available variables

### Error tracking (Sentry protocol)

`@sentry/vue` initialized in `src/services/sentry.ts` via the `sentry` boot
file (FIRST in the boot list, client-only — hooks installed before later
boot files run). Mirrors the backend's setup (`server/settings/components/
sentry.py`). Rules:

- **DSN-gated**: no `WODORE_SENTRY_DSN` runtime env → `Sentry.init` is never
  called (dev/test/CI/PR previews are always telemetry-free). Values flow
  through `getEnv` (`services/runtimeEnv.ts`): docker swaps the DSN per
  environment at container start (`/env.js` + replace_vars, no rebuild),
  Capacitor builds bake it at build time (inline EJS in index.html).
- **Web ingest tunnel**: on web builds the SDK's `tunnel: '/sentry-ingest'`
  option (services/sentry.ts) POSTs envelopes same-origin; nginx
  (`location = /sentry-ingest`) proxies them to the ingest host — Brave and
  uBlock/EasyPrivacy-style blockers block cross-origin `*.ingest.*.sentry.io`
  (`net::ERR_BLOCKED_BY_CLIENT`, observed on staging), first-party URLs are
  never blocked. The proxy target (ingest host/project/key) is derived by
  `docker/entrypoint.sh` from the SAME `WODORE_SENTRY_DSN`, so the vendor
  swap stays DSN-change + container restart; no DSN → the location returns
  404 (inert). POST only, other methods 405. Capacitor keeps the direct DSN
  (no blockers in the WebView, no nginx on the Capacitor origin).
- **Vendor-neutral**: the DSN decides the destination — sentry.io or Better
  Stack (Sentry-SDK-compatible ingestion). Switching vendors = swap DSN,
  never a code change. Rollback = unset the DSN.
- **Release = `WODORE_GIT_HASH`** (baked at build) in every environment;
  package semver rides along as an `app_version` event tag, and every
  event carries a `platform` tag (`web`/`android`/`ios`, from
  `Capacitor.getPlatform()` via `initialScope`) — one frontend project
  for browser + Capacitor builds, distinguishable in Sentry queries.
- **`WODORE_SENTRY_TRACES_SAMPLE_RATE`** (default `0` = errors-only; e.g.
  `0.05` enables pageload/navigation tracing via the Vue Router) — docker
  can flip it at runtime, Android needs a rebuild.
- **PII stays off**: the SDK v11 `dataCollection` option is pinned to the
  v10 `sendDefaultPii=false` defaults (no user identities, cookies, HTTP
  bodies; IP-bearing headers/params filtered) — do not loosen without a
  privacy review, and never call `setUser`. Caveat: PII that app code
  writes _into_ error messages or URLs still flows into events.
- Unhandled Vue errors (app error handler), `window.onerror` and
  `unhandledrejection` are captured with component/route context. The
  service worker's own errors are NOT captured (separate JS context).
- **Sourcemaps are published** (repo is open source, GPL-3.0): external
  `.map` files with `sourceMappingURL` comments — Sentry symbolicates by
  fetching them from the deployed URLs (no upload step, no auth token).
  Vite-native maps are enabled via `extendViteConf` (NOT quasar's
  `build.sourcemap` — quasar translates `true` to inline base64 maps that
  bloat every chunk), and `**/*.map` is excluded from the SW precache
  (clients must not download maps). Android remains the exception: the
  APK's maps can't be scraped (device-internal origin) — upload-from-CI
  is the follow-up if WebView stacks need symbolication.

### Analytics (Umami)

Tracker `script.js` is injected client-only at browser idle by
`src/boot/analytics.ts`, gated on (1) `WODORE_UMAMI_WEBSITE_ID` +
`WODORE_UMAMI_WEBSITE_URL` env, (2) the user's `umami.disabled`
localStorage opt-out (WdUser/WdMapMenu toggle), (3) DNT
(`data-do-not-track`). Custom events go through the typed `track()` in
`src/services/analytics.ts`; events that fire at BOOT (before the
idle-injected tracker exists, e.g. the basemap store's `gpu-tier`
event) go through `trackWhenUmamiReady()` instead — a deferred
one-shot that polls for the tracker (500ms, 15s deadline, silent drop
on env-gated builds). The `gpu-tier` event reports the session's GPU
bucket (`classification`, `tier`, `type`, `spec`, `raster`, `webgl2`,
`source` cached/detected) — deliberately WITHOUT the raw renderer
string (review decision: `WEBGL_debug_renderer_info` is a
fingerprinting vector; the buckets answer the analytics questions).
`WdAnalytics.vue` was REMOVED (it
injected a second tracker per session) — never re-add a second
injection point.

- `data-performance="true"` collects real-user Core Web Vitals
  (Umami ≥3.1) — inside the ~2.3 KB tracker, no extra download.
- `WODORE_UMAMI_RECORDER=on` additionally loads `recorder.js` (replays
  ≥3.1 / heatmaps ≥3.2; rrweb, ~59 KB gzip + a config GET; then the
  SERVER-side per-website sample rate/mask level decides what records).
  recorder.js has NO own DNT/opt-out support — it must only ever load
  through the boot gates, never a pasted index.html tag. A mid-session
  opt-out stops custom events immediately, but a recorder.js that
  already loaded keeps recording the CURRENT visit — full stop needs
  the next visit (same as the tracker's auto pageviews). Session
  replays are individual recordings (30-day retention) — the data
  policy (DataPolicy.vue) must cover them before enabling in prod.
- Umami's heatmap view iframes the site from the dashboard: nginx ships
  `Content-Security-Policy: frame-ancestors 'self'
https://stats.wodore.com` (repeat it in any HTML location that adds
  its own add_header — nginx drops server-level headers there).

## Common Patterns

### Selection framework (place interactions)

- `src/selection/` owns the type-agnostic interaction system (OpenSpec
  `add-place-interactions`; full design in `_work/place-interactions.md`):
  a `MapTarget` (source/id/props/featureRef) from every origin (map click,
  search, deep link), a **Presentation registry** (declarative `MatchSpec`,
  first-wins array order, one `surfaces.ts` barrel chunk per entry) and the
  `selection-store` state machine (popup ephemeral / detail routed, ONE
  route watcher as the ephemeral-cleanup choke point, D12 map-toggle).
- **Entries are store-free data modules** — enforced by eslint
  (`no-restricted-imports` + an ImportExpression guard; see
  `eslint.config.js`): the store→registry→entry import cycle crashes at
  module-init. Adding a place type = one folder in
  `src/selection/entries/` + one array line; fetchers/seeds live in the
  entry (`usePlaceDetail` provides the framework: token supersession,
  never-abort-shared dedup keyed `entry:id:lang`, seed cache LRU +
  epoch clear).
- **Basemap presence ↔ overlays** (backend #506, `map-style-templates`
  D5): EVERY POI overlay family has a passive basemap presence
  (`wd-basemap-<family>-*` — the tier-A three since 2026-12-08, the other
  seven since 2026-12-27; deploy the frontend with or before the backend
  rows — a claim for a layer the style lacks is inert, but without the
  twin the no-fade rule has nothing to match). A family must join TWO
  lists — `PRESENCE_FAMILIES` (`stores/map/utils/basemap-presence.ts`:
  its overlay must not fade against the solid twin) and the click claims
  (`selection/map-layer-ids.ts`, derived from `AMENITY_SUBTREES`: a
  passive icon opens the same popup as the overlay, gated at the LOWEST
  floor ever served − 1 for the strict `zoom >` gate). Hiding itself is
  slug-derived (`presenceLayerPrefix`) and needs no entry;
  `tests/unit/basemap-presence.spec.ts` checks the two lists agree.
- Reactivity discipline is normative: targets are `markRaw` +
  `shallowRef` wire data — never cloned, never deep-proxied
  (`featureRef` holds LIVE engine objects).
- **A tap resolves ONCE** (`resolveFromMapItems`, selection-store):
  importance order (`importance` compared where both tiles carry it; a
  transit stop — its tiles carry none — outranks a scored place) → one
  row per house (a hut record + its geoplace twin by id or by name
  within 50 m; transport feed duplicates) → a single place or the
  **chooser**. The click handler and `openFromMap`
  both read it, so a stack tap (hut-first included) opens the chooser
  popup and never moves the map; nothing is seeded, revealed or rung
  until a row is picked (`selectCandidate` resolves to whether the row
  opened in the popup — the shell flips its card on that only).
- **Selection twins = layer order, not z-index** (backend #631):
  `metadata["wd:selected_twins"]` `{plate, twin, icons, id, filter}`
  names plate + `*-selected-icon` twin and the tile property that names
  a place (`slug`; `onestop_id` for Transitland); styles without it keep
  the `<source>-selected-icon` suffix rule. `selection-twins.ts` raises
  the twins to the top — EVERY plate first, then EVERY twin (a plate is
  an opaque disc; one drawn above another family's twin blanked that
  twin's selected icon) — and PREPARES each twin once (`icon-opacity`
  gated on feature-state `selected`) so selecting is one feature-state
  write — a `setFilter` on selection re-parses the whole source (seconds
  at Bern). The prepared twin's filter is the manifest's `filter`
  VERBATIM (backend #632 `41346b6e34`: the icon layer's without every
  zoom-dependent clause; `twinFilterFor`); manifests without one fall
  back to `twinMirrorFilter` (drops `step` gates and any clause reading
  `["zoom"]`). `map.getStyle()` carries the BASE document's metadata
  only — `WdOverlayControl.raiseSelectionPlates` merges every ADDED
  overlay's own manifest (`mergeSelectedTwins`; the transport overlay's
  two `onestop_id` twins were invisible before, and the suffix rule
  guessed a layer that does not exist), the suffix rule covers styles
  without a manifest. Rules that keep it true: the plate reads a twin's
  preparation LIVE (`twinIsGated`), every UI `setFilter` on a mirrored
  icon layer is mirrored onto the prepared twin (`mirrorTwinFilter`,
  `applyFilter` — the overlay type filter narrows the plates directly),
  the twins are remembered per style load (no `getStyle()` per raise;
  `moveLayer` only when not already top), and `style.load` re-plates the
  open selection (feature-state dies with the old sources). At-rest
  price: one icon-only symbol bucket per tile per twin family (~675
  instances at Bern z15).
- **Hover plates are never claimed** (`*-hover`, backend #632): a circle
  answers `queryRenderedFeatures` with its geometry for EVERY feature,
  a symbol layer only for the symbols it PLACED (Bern z15: 111
  restaurant plates vs 29 placed icons) — a claimed plate made
  collision-culled places hoverable (the plate lit up under nothing) and
  clickable out of nothing. Hover, cursor, the tap guard and the click
  read placed symbols only; the click's ±10 px box covers the plate's
  margin. Hover is released on `movestart` and re-evaluated at the
  pointer's last position on `idle` (`WdMapView` — placement is
  incremental, so not at `moveend`): a plate never outlives the icon the
  zoom culled. What's-here rows (`nearPlaceLayerIds`) resolve against the
  shown overlay icon layer first, then the family's shown passive
  presence, so a right-click on a presence icon carries a feature handle
  (ring + twin) with the overlay off too.

### Map reveal (selected places vs. the floating panels)

- The panels publish their **measured** geometry through
  `surface-store` (`src/stores/map/surface-store.ts`): the mobile sheet its
  settled visible height (its host's scroll position) and its peek height,
  the desktop card its rect while open and the predicted rect of its next
  open (the sticky minimized state decides the height). Map code never
  assumes panel sizes — the old "full-height left column" / "50 % of the
  window" math is what made clicked places jump.
- `src/components/map/map-reveal.ts` (pure, unit-tested) decides where a
  place may sit: desktop nudges minimally, with the card's whole column
  as a left inset (a place in it moves right, never down — maximizing the
  card would cover it); mobile centres in the free area above the REAL
  sheet and re-reveals when
  the sheet snaps up under the place; short moves ease, long moves and
  zoom changes fly. Centring goes through MapLibre's `padding` option
  (zoom-independent; MapLibre keeps it, so it is restored — without moving
  the content — when the detail closes).
- ONE camera decision per selection: the click (or the deep link) reveals;
  the legacy deep-link watchers defer to map-opened details
  (`routeRevealDecision`). Details only — popups never move the map, with
  ONE exception: a picked cluster member passes `reveal: { layerId }` to
  `selection.open`, the store publishes `revealIntent`, and `WdMapView`
  reveals once at `memberRevealZoom` (the overlay's all-raw zoom: the last
  stop of its importance gate, else raw floor + 3, clamp 17) — so the
  member's icon exists where the map lands. The member's position is the
  near row's `location` (backend #632 — `NEAR_FIELDS` requests
  `lat,lon,location`), so the fly starts AT ONCE; a backend without it
  opens the popup at the cluster anchor first, reveals when the detail
  names the position (`revealPopup` — same intent, still one move) and
  caps that wait at 400 ms (`MEMBER_LOCATION_WAIT_MS`), re-anchoring the
  popup in place (`retargetPopupLocation`, no camera) when the detail
  lands late. The ring is a feature-state write by slug on the overlay
  source; MapLibre carries committed state onto tiles that load later,
  and `selection-tile-watch.ts` re-applies the selection (ring, plate,
  twin raise) once a highlighted source reports its tiles loaded — a
  write that landed before the source existed is only an error EVENT.
  Staging caveat (2026-12-24): the overlay TILES' slugs (`delision-ut9zdh`)
  and the API's (`delision-5drvet`) disagreed — every tile slug 404'd on
  `/v1/geo/places/`, so no member pick could ever ring; verify with the
  slugs remapped (the Playwright harness) before blaming the frontend.
- The anchored popup (`WdMapPopup.vue`) is positioned through the CSS
  `translate` PROPERTY, never `transform`: the individual properties apply
  BEFORE `scale`, so the card scales/rises about its anchor at its place
  (through `transform` the enter scale dragged the position along and the
  card slid in from the screen's top-left). Its enter/leave rise 8 px from
  the pin (`transform-origin` = `--wd-stem-x` + the anchor gap), scale
  0.95→1, opacity; `prefers-reduced-motion` keeps the fade only. The
  cluster popup reserves its final height while loading (skeleton rows of
  the real rows' geometry — `clusterSkeletonRows`).
- `useActiveDetailEntry` feeds the panel shells' three zone slots
  (title/body/actions); never flatten the zones, never resolve async
  components inside a `computed`.

### First-visit boot (splash rule + critical path)

- **Splash rule** (`components/map/boot-reveal-rule.ts`, pure, unit-tested):
  the splash goes once a real basemap style is applied, every visible
  basemap source is CONTENT-settled and every ACTIVE overlay's sources are
  mounted and content-settled — then 150 ms + one rendered frame (pixel
  truth). Content-settled = the tile delivered and parsed once
  (`createTileContentTracker` latches per-tile states from `sourcedata`/
  `sourcedataloading`); MapLibre's `isSourceLoaded` is only the OR for
  sources with nothing to load — it flips back to false while tiles
  re-parse for glyph/icon dependencies ('reloading'), which put the
  desktop baseline's reveal 6 s behind the parsed tiles (1.6 MB of label
  fonts). Caps unchanged: 8 s ladder (basemap alone), 20 s unconditional.
  Nothing else may hold it: fonts, sprites, inactive overlay styles, the
  catalog refresh, analytics, the GPU benchmark table, the SW precache.
- **Critical path on a cold first visit** = JS → map mount → style →
  TileJSON → tiles. Everything whose input is known at APP boot starts
  there instead (`services/boot-prefetch.ts`, called from MapPage setup):
  the catalog (`fetchMapCatalog` dedupes onto the in-flight promise) and
  the default basemap's style document under its VERSION-LESS URL
  (`fetchMapStyle` adopts it once for the catalog's `&v=` URL — the
  server serves the same current document for any `v`; a NEW `v` later is
  still a new document, live refresh intact). Skipped on warm boots
  (persisted snapshot) and when a basemap is saved.
- **GPU tier is probe-first on a cold cache** (`probeFirstVerdict`,
  `basemap-store.runBasemapInit`): the synchronous hardware probe
  decides (capable → vector now; software rasterizer → raster now; below
  the bar → detect-gpu as before). detect-gpu's benchmark table (unpkg,
  28–155 kB, 3.5 s race) only refines the CACHE in the background — a
  measured tier wins the NEXT visit, never the live session. A withheld
  renderer string (Brave strict) gets the placeholder name
  `hardware-probe` (an empty one classifies `no-gpu-name` → raster).
- **Glyph prewarm** (`prewarmStyleGlyphs`) runs only after the reveal
  mark (`hasBootMark('revealed')`): before it, fonts would only compete
  with the tiles for bandwidth. **Service-worker registration** waits
  for `wd-boot:revealed` + 1 s (`src-pwa/register-sw.ts`, 12 s fallback):
  the workbox precache re-downloads every asset (`cache: 'reload'`) and
  brought nothing to a first visit.
- **Observability**: `services/boot-timeline.ts` writes `wd-boot:*`
  performance marks (map-page, prefetch, gpu-init, gpu-tier,
  style-fetched, style-applied, base-settled, overlays-settled,
  revealed) and one dev-only `console.debug('[wd-boot] revealed …')` hop
  table. **Harness**: `scripts/boot-timeline.mjs` (Playwright, fresh
  context per run, mobile 360×800@3 + desktop, none/Fast 4G/Slow 4G
  profiles, `--dump-chains`, `--shots`, `--block-sw`, `--gpu-tier N`,
  `--only profile/net`) — measure a production BUILD (the dev server's
  unminified modules distort JS cost) served statically, before AND
  after a change, PAIR-interleaved (one before run, one after run, per
  pair — the machine's load moves within minutes; every run records
  `hostLoad`). Known limits: CDP throttling does not reach the service
  worker's own fetches (the precache looks free — on a real slow link it
  competes), and on Slow 4G BOTH builds reveal at the 20 s hard cap
  (the cap is anchored to the map instance, so a later mount means a
  later cap — compare the last critical byte, not the splash mark).

### i18n / Language Switch

- Supported UI languages: `de`, `en`, `fr`, `it` (see `src/i18n/index.ts`; German is the master message schema, English is the fallback locale).
- First visit: the system/browser language is detected (`detectSystemLocale`, English fallback) and persisted; a manually selected language always wins. The active locale is persisted in the user settings store (`ui.language`, localStorage `wodore:userSettings`) — never in the URL.
- `src/services/locale.ts` owns the vue-i18n instance: `setLocale()` switches vue-i18n + Quasar lang pack + persists the setting; `currentLocale()` is the reactive read.
- Localized API calls pass `lang: currentLocale()` (the backend supports `lang` on data endpoints with fallback).
- Stores/components holding localized remote data watch `currentLocale` and refetch on language change.
- User-visible strings belong in `src/i18n/locales/*.json`; all four files must keep an identical key set (de.json is the master schema — vue-i18n typing flags drift).

### Best Practices

**IMPORTANT Development Guidelines:**

1. **Use VueUse composables whenever possible**: The project uses `@vueuse/core` extensively. Before implementing manual solutions (timers, watchers, event listeners, etc.), check if VueUse provides a composable for that use case.
   - Examples: `useDebounceFn`, `useThrottleFn`, `useLocalStorage`, `useIntersectionObserver`, `useEventListener`, etc.
   - See: <https://vueuse.org/>

2. **Prefer Quasar components without manual modifications**: Use Quasar's built-in components and props as much as possible. Avoid adding custom styles or HTML unless absolutely necessary for specific custom functionality.
   - Quasar provides extensive theming and styling options through props and CSS variables
   - Only add custom styles when implementing truly unique designs not covered by Quasar

3. **Minimize custom styling**: Keep custom CSS/SCSS to a minimum. Only add styles when:
   - Implementing custom brand-specific designs
   - Working with unique layouts not provided by Quasar
   - Fine-tuning specific edge cases

### Icons

The project uses a custom icon system based on `wd` prefixed icons.

**When you need to find or add an icon, use the iconify skill** (`.agents/skills/iconify/SKILL.md`).

The iconify skill will:

- Search existing custom `wd` icons first
- Download and integrate new icons from Iconify if needed
- Verify icon licenses (MIT, Apache 2.0, CC0 only)
- Provide implementation guidance

Quick syntax reference:

```vue
<q-icon name="wd-add-outline" />
<!-- Custom wd icon (preferred) -->
<q-icon name="add" />
<!-- Quasar built-in -->
```

See `.agents/skills/iconify/SKILL.md` for detailed workflow and usage examples.

### CSS and Styling

#### Quasar Color System

Quasar provides a comprehensive color system. The project extends it in `src/css/app.scss`:

```vue
<!-- Use Quasar color classes -->
<div class="text-primary bg-secondary">...</div>
<div class="text-positive bg-negative">...</div>

<!-- Custom shade classes (100-900) -->
<div class="text-primary-700 bg-accent-100">...</div>
<div class="bg-white text-black">...</div>

<!-- Custom effects -->
<div class="text-primary--halo">Text with halo effect</div>
```

### Components

#### Naming

Use PascalCase for component files and registration:

```
WdHutCard.vue
```

### State Management (Pinia)

Stores are located in `src/stores/`:

```typescript
// In a component
import { useAuthStore } from 'stores/auth-store';
import { useHutsStore } from 'stores/huts-store';

const authStore = useAuthStore();
const hutsStore = useHutsStore();
```

### API Calls

Use the auto-generated OpenAPI client:

```typescript
import createClient from 'openapi-fetch';
import type { paths } from 'clients/wodore_v1';

const client = createClient<paths>({ baseUrl: 'https://api.wodore.com' });

// Type-safe API calls
const { data, error } = await client.GET('/v1/huts/{id}', {
  params: { path: { id: '123' } },
});
```

### Routing

Router configuration in `src/router/`:

```typescript
// Use router in components
import { useRouter } from 'vue-router';

const router = useRouter();
router.push({ name: 'hut-detail', params: { id: '123' } });
```

## Troubleshooting

### Common Issues

1. **API Types Not Updating**: Run `pnpm gen:api-local` after backend changes
2. **Icons Not Showing**: Run `pnpm gen:icons` after adding SVG files
3. **Environment Variables Not Working**: Check `quasar.config.ts` env section and restart dev server
4. **Docker Build Fails**: Ensure `GIT_HASH` build arg is provided
5. **Authentication Issues**: Check OIDC configuration in `.env.local`

## Additional Resources

- [Wodore API Docs](https://hub.wodore.com/v1/docs)
- [Backend Repository](https://github.com/wodore/wodore-backend)
- [Quasar Documentation](https://quasar.dev/docs)
- [Vue 3 Documentation](https://vuejs.org/)
- [MapLibre GL Documentation](https://maplibre.org/maplibre-gl-js/docs/)
- [vue-maplibre-gl](https://indoorequal.github.io/vue-maplibre-gl/)
