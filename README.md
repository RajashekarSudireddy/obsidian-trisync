# TriSync (`obsidian-trisync`)

Fast, tri-directional personal Obsidian vault sync across **macOS**, **iOS**, and **Android** (plus Windows/Linux), powered by **Google Drive API v3 (`drive` scope)** and optional **Firebase Firestore (Spark Free Tier)** real-time change signals.

## Features

- **Free Personal Google Backend:** Files live as normal browsable `.md` notes and attachments inside `My Drive/ObsidianSync/<VaultName>/`, accelerated by a single lightweight Firestore Spark signal document (with full Google Drive `changes.list` fallback during Firestore outages).
- **Direct Google Drive Sync:** Files and folders created, uploaded, or moved directly into `My Drive/ObsidianSync/<VaultName>/` sync into your local Obsidian vault alongside edits made in Obsidian (native Google Workspace files such as Google Docs/Sheets are safely skipped).
- **High-Throughput Parallel Sync & O(1) Reconcile:** Parallel single-`GET` fast-path pulls via Firestore `onSnapshot` signals, parallel 2-pass `changes.list` delta sync, concurrent 40-parent BFS Drive listing, O(1) `localMtime` stat fast-path on unchanged files during `fullReconcile`, immediate typing-debounce flush on backgrounding, and automatic mobile socket reconnect after background suspension.
- **Smart 3-Way Line Merge:** Auto-merges non-overlapping edits using per-`driveId` base snapshots (`bases/<driveId>.txt`), validates `.canvas`/`.json` merges, and writes Android/Windows-safe conflict copies (`YYYY-MM-DD HHmmss`) only when edits collide.
- **1-Command Setup & Mobile-First (`isDesktopOnly: false`):** Browser-clean ES2020 bundle with zero Node.js runtime dependencies on mobile, zero-dependency `npm run setup` CLI generating a 1-paste `TRISYNC_SETUP:` token (plus raw Firebase Console JS snippet paste support), and **Email + Password Cloud Sign-In** (PBKDF2 + AES-256-GCM over UID-locked Firestore).

## Requirements

- **Obsidian:** `1.5.0` or newer (macOS, iOS, Android, Windows, or Linux).
- **Google Cloud Project:** Google Drive API enabled + Desktop OAuth client (`https://www.googleapis.com/auth/drive` scope, Production mode recommended).
- **Firebase Project *(optional)*:** Spark (Free) plan with Firestore Database + Email/Password Authentication for ~1–2 s real-time push signals and zero-bundle Cloud Account Sign-In.
- **Local development & `npm run setup`:** Node.js `22+` (matches CI in [`.github/workflows/release.yml`](.github/workflows/release.yml)) and `npm`. Optional `gcloud` + `firebase` CLIs enable full cloud auto-provisioning in `npm run setup`.

## Install via BRAT (macOS, iOS & Android)

1. In Obsidian, go to **Settings → Community plugins → Browse**, install **BRAT**, and enable it.
2. Open **BRAT Settings → Add Beta plugin**.
3. Paste this repository URL:
   ```text
   https://github.com/RajashekarSudireddy/obsidian-trisync
   ```
4. Click **Add Plugin**, then enable **TriSync** in **Settings → Community plugins**.

## Configuration

- **Fastest (~45 s):** Run `npm run setup` to auto-provision Google Cloud + Firebase (or run guided mode without CLIs) and paste the generated 1-line `TRISYNC_SETUP:` token into **Settings → TriSync**.
- **Step-by-step & ADHD checklist:** Follow [SETUP.md](SETUP.md) for Google Drive OAuth (`drive` scope, Production mode), Firebase Firestore Spark setup, and zero-bundle **Email + Password Cloud Sign-In** for MacBook, iPhone, and Android.

## Quick Start (Build from Source)

```bash
npm install
npm run typecheck
npm test
npm run build
```

Copy the generated `main.js` (gitignored) together with [`manifest.json`](manifest.json) and [`styles.css`](styles.css) into `<YourVault>/.obsidian/plugins/obsidian-trisync/`, or run `npm run dev:install` with `OBSIDIAN_VAULT_PATH` set in `.env.local`.

## Development & Verification

Commands defined in [`package.json`](package.json):

| Command | Purpose |
| --- | --- |
| `npm run dev` | Run `esbuild` in watch mode with inline sourcemaps |
| `npm run typecheck` | Run strict TypeScript checking (`tsc --noEmit`) |
| `npm test` | Run Vitest unit and 3-device sync/race test suites (`vitest run`) |
| `npm run test:watch` | Run Vitest in watch mode |
| `npm run build` | Typecheck and emit minified production bundle `main.js` |
| `npm run dev:install` | Build and install into a local Obsidian vault from `.env.local` (`OBSIDIAN_VAULT_PATH`) |
| `npm run setup` | Zero-dependency interactive CLI (`scripts/setup.mjs`) to provision Google Cloud + Firebase and emit a 1-paste `TRISYNC_SETUP:` token |
| `npm run release -- patch` | Verify, bump all 4 version files, commit, tag, and push GitHub Release (CI in `.github/workflows/release.yml` also auto-releases on `release/prd` code pushes and via manual `workflow_dispatch`) |

## Repository Structure & Documentation

```text
obsidian-trisync/
├── src/
│   ├── main.ts                  # Obsidian Plugin entrypoint, lifecycle hooks & cloud sign-in
│   ├── types.ts                 # Settings, SyncIndex, Drive, Signal & Cloud Config schemas
│   ├── auth/googleAuth.ts       # Google OAuth 2.0 (drive scope) + PBKDF2/AES-GCM config crypto
│   ├── drive/driveClient.ts     # Google Drive API v3 client (multipart/resumable/parallel BFS)
│   ├── signal/firestoreSignal.ts # Firestore real-time signal bus & UID-scoped config channel
│   ├── sync/                    # SyncEngine, VaultStore, configSync, merge3, ignore, echoSuppressor
│   ├── crypto/md5.ts            # Pure TypeScript RFC 1321 MD5 (hoisted buffer + lookup table)
│   ├── utils/concurrency.ts     # TaskPool(8), KeyedMutex, withRetry, KeyedDebouncer
│   └── ui/                      # Quick-Setup/Cloud Sign-In Settings tab & Activity/Conflicts modal
├── scripts/
│   ├── setup.mjs                # 1-command Google Cloud + Firebase setup wizard (`TRISYNC_SETUP:`)
│   ├── release.mjs              # Verify, version bump, commit, tag & push helper
│   └── deploy-local.mjs         # Build & copy plugin files into a local Obsidian vault
├── tests/                       # Vitest unit, config-sync/setup-token & 3-device chaos/race suites
├── docs/                        # Self-contained Architecture & Sync Flow HTML diagrams
├── .github/workflows/           # Auto-release & manual workflow_dispatch BRAT release pipeline
├── .env.local.example           # Template for local OBSIDIAN_VAULT_PATH dev deploys
├── manifest.json                # Obsidian plugin manifest
├── styles.css                   # Plugin UI styles
├── versions.json                # Plugin-to-Obsidian minAppVersion map
└── main.js                      # Local build output (generated, gitignored)
```

- [ARCHITECTURE.md](ARCHITECTURE.md) — Runtime entrypoints, module ownership, sync/merge/concurrency invariants, persistence contracts, and test coverage boundaries.
- [AGENTS.md](AGENTS.md) — Model- and agent-agnostic repository rules, verification gates, and non-obvious invariants (with [CLAUDE.md](CLAUDE.md) delegating directly to `AGENTS.md`).
- [SETUP.md](SETUP.md) — ADHD quick-scan checklist, `npm run setup`, Google Cloud OAuth, Firebase Firestore, and multi-device onboarding guide.
- [docs/trisync-architecture.html](docs/trisync-architecture.html) & [docs/trisync-sync-flow.html](docs/trisync-sync-flow.html) — Visual system architecture and end-to-end tri-directional sync flow diagrams.

## License

Licensed under the [MIT License](LICENSE).
