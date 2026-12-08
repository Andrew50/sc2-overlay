# SC2 Overlay

[![CI](https://github.com/Andrew50/sc2-overlay/actions/workflows/ci.yml/badge.svg)](https://github.com/Andrew50/sc2-overlay/actions/workflows/ci.yml)

SC2 Overlay is a cross-platform Electron desktop app for following branching StarCraft II build orders while you play.

![SC2 Overlay running in-game](docs/media/overlay-ingame.jpg)

An always-on-top, optionally click-through Electron window shows a live game timer and the next few actions. When a build forks on a scout read, you pick a branch with global hotkeys and the overlay continues down that path.

## Highlights

- **Shared-prefix build graphs** — common openings stay as one path and branch only when build orders actually diverge.
- **Spawning Tool / SALT import** — parses linear build orders, finds the longest compatible path in the existing graph, and previews the resulting merge before modifying local data.
- **In-game overlay controls** — global hotkeys choose branches, scrub the timer, and jump steps while StarCraft II has focus, including Linux Wayland/X11 handling in the Electron main process.
- **Build viewer** — Cytoscape visualization of the full graph with path inspection, editable decision labels, branch enable/disable controls, and practice mode.
- **Packaged desktop app** — Vite and electron-builder produce Linux, macOS, and Windows artifacts, with GitHub Actions handling CI and release builds.

![Build order viewer with branching graph](docs/media/build-viewer.png)

## Architecture

```mermaid
flowchart LR
    A[Build JSON / Import] --> B[Graph Loader + Validation]
    B --> C[Build Graph]
    C --> D[Overlay]
    C --> E[Build Viewer]
    F[Global Hotkeys] --> D
    G[Timer / State Engine] --> D
```

Build data is authored as compact JSON trees under `builds/`: timed action steps and decision nodes with up to three options. Related builds share a common opening and only branch where the order actually diverges.

The loader validates files against JSON Schema, resolves cross-file references, and produces one graph per player race. The overlay and build viewer both consume that resolved graph; global hotkeys and the timer drive overlay state while you play. Authoring rules live in [BUILD_FORMAT.md](BUILD_FORMAT.md).

**Stack:** TypeScript · Electron · Vite · Cytoscape · AJV / JSON Schema

## Running locally

Requires Node.js 22+ (CI uses 22).

```bash
npm ci
npm run dev          # Electron overlay + Vite
```

Build JSON is local and gitignored. Packaged installs seed from `seeds/builds/`. With a `sync.json` file (see [Build sync](#build-sync)), the app keeps that directory aligned with the server. For local development you can start empty (the app launches with no races) or copy the seed:

```bash
mkdir -p builds && cp seeds/builds/starter.json builds/
```

Then import real builds from the viewer (F9) or:

```bash
npm run import-build -- --help
```

Other useful commands:

```bash
npm run view             # build viewer in the browser
npm run typecheck
npm test
npm run validate:data    # load config + resolve build graphs
npm run builds           # print every root→leaf path
npm run dist             # package for the current OS
```

## Tests

```bash
npm test
```

Covers action normalization, Spawning Tool/SALT parsing, merge/divergence behavior, graph rendering for race-root decisions, and decision-label updates. CI runs typecheck, tests, and data validation on pushes and pull requests to `main`.

## Project layout

- `electron/` — main process: windows, global shortcuts, IPC, packaged data bootstrap, build sync client
- `sync-server/` — build-file server deployed on the self-hosted runner
- `src/renderer.ts` — overlay UI and timer / decision flow
- `src/viewer/` — build-order graph UI
- `src/core/` — loader, graph traversal, import/merge, branch/label mutations
- `schemas/` — JSON Schema for config and compact build files
- `seeds/builds/` — bundled first-run scaffold
- `scripts/` — CLI import, validation, path dumping
- `tests/` — unit tests and fixtures

## Build sync

The overlay syncs the builds directory it already uses. Dev reads `<repo>/builds`. A packaged app reads its Electron user-data `builds/` folder (`%APPDATA%\sc2-overlay\data\builds` on Windows, `~/.config/sc2-overlay/data/builds` on Linux, `~/Library/Application Support/sc2-overlay/data/builds` on macOS). Missing `sync.json` leaves sync off.

The server is the shared copy. It runs on the Debian host and is reached through a Cloudflare tunnel. Cloudflare Access checks a per-computer service token before the request is forwarded. The server itself does not have a login. Pushes to `prod`, or a manual run of **Deploy sync server**, deploy it with the self-hosted runner. App installers still come from `v*` tags. One release is required to ship the client. Later build edits sync without a new installer.

One-time setup:

1. On the Debian machine, register a self-hosted GitHub Actions runner for `Andrew50/sc2-overlay` (the goals runner is registered to a different repo). Create `/var/lib/sc2-overlay/builds`.
2. In Zero Trust, create a tunnel separate from the goals tunnel. Point its public hostname at `http://sc2_overlay_sync:8080`. Store the tunnel token as the `SC2_CLOUDFLARED_TOKEN` GitHub secret.
3. Create a self-hosted Access application for that hostname, one service token per computer, and a policy that allows those tokens only. Revoke a lost computer by deleting its service token.
4. Run **Deploy sync server** on the `sync` branch for the first deploy. Later deploys are a push to `prod`.
5. On each computer, create `sync.json` next to the app's other runtime data (the repo root in dev, `data/sync.json` under Electron user data when packaged):

```json
{
  "baseUrl": "https://<hostname>",
  "accessClientId": "<service token client id>",
  "accessClientSecret": "<service token client secret>"
}
```

The app polls every 15 seconds, shortly after a local edit, and when a window gains focus. If this computer and the server both changed the same file, the local bytes are saved beside it as `<name>.conflict-<device>.json` and the working file becomes the server copy. `npm run view` without Electron writes the same folder; those edits upload the next time the Electron app is open.

## Releases

Tag `v*` (or run **Publish Release**) to build Linux/macOS/Windows installers and attach them to a GitHub Release. **Build Desktop Artifacts** produces the same packages without publishing.
