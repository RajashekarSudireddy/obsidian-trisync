# Repository Agent Guide

Working contract for any developer or coding agent modifying `obsidian-trisync` (TriSync), a cross-platform (macOS, iOS, Android, Windows, Linux) Obsidian sync plugin backed by Google Drive API v3 and optional Firebase Firestore real-time signals.

## Verification & Build Gates

Run these commands from the repository root (`obsidian-trisync/`) after code changes:

- **Typecheck (strict TS, no emit):** `npm run typecheck` (`tsc --noEmit`)
- **Unit & sync simulation tests:** `npm test` (`vitest run`)
- **Production bundle check:** `npm run build` (`tsc --noEmit && node esbuild.config.mjs production`)
- **Watch build (local dev):** `npm run dev` (`node esbuild.config.mjs`)
- **Local vault deploy:** `npm run dev:install` (`node scripts/deploy-local.mjs`, reads `OBSIDIAN_VAULT_PATH` from `.env.local` or CLI arg)
- **One-command cloud setup:** `npm run setup` (`node scripts/setup.mjs`, auto-provisions GCP + Firebase via CLIs or guided mode and outputs a 1-paste `TRISYNC_SETUP:` token)
- **Automated release (CI or local):** Pushing code changes (`src/**`, `styles.css`, `package*.json`, `esbuild.config.mjs`) to `release/prd` automatically runs typecheck, tests, build, patch bump, tag, and BRAT GitHub Release via [`.github/workflows/release.yml`](.github/workflows/release.yml) (plus a manual `workflow_dispatch` button for `patch`/`minor`/`major`, or local `npm run release -- <patch|minor|major|X.Y.Z> [--dry-run] [--no-push]`).

`main.js` is a generated, gitignored bundle (listed in [`.gitignore`](.gitignore)) built by [`esbuild.config.mjs`](esbuild.config.mjs) and published by [`.github/workflows/release.yml`](.github/workflows/release.yml) on Git tag push alongside [`manifest.json`](manifest.json) and [`styles.css`](styles.css). Never hand-edit `main.js`.

## Conditional Context Pointers

Load deeper docs only when your task crosses their boundary:

- Changing sync reconciliation, delta sync, conflict/merge semantics, OAuth, Firestore signals, or vault persistence: read [ARCHITECTURE.md](ARCHITECTURE.md).
- Changing Google Cloud OAuth setup, Firebase rules, or multi-device onboarding instructions: read [SETUP.md](SETUP.md).
- Changing user-facing overview, BRAT installation, or top-level onboarding: read [README.md](README.md).
- Changing release packaging, local deploy tooling, or version metadata: inspect [`.github/workflows/release.yml`](.github/workflows/release.yml), [`scripts/release.mjs`](scripts/release.mjs), [`scripts/deploy-local.mjs`](scripts/deploy-local.mjs), [`manifest.json`](manifest.json), [`package.json`](package.json), and [`versions.json`](versions.json).

## Source Map

| Path | Ownership |
| --- | --- |
| [`src/main.ts`](src/main.ts) | Obsidian `Plugin` entrypoint, vault/workspace/visibility lifecycle hooks, commands, status bar, and service wiring |
| [`src/types.ts`](src/types.ts) | Shared settings schema, sync index types, Drive/Signal wire contracts, and constants |
| [`src/auth/googleAuth.ts`](src/auth/googleAuth.ts) | Google OAuth 2.0 (`drive` scope + granted scope tracking), single-flight refresh lock, `invalid_grant` circuit breaker, desktop loopback server, and password-derived Cloud Config crypto (`TRISYNC_CFG2:`) |
| [`src/drive/driveClient.ts`](src/drive/driveClient.ts) | Google Drive API v3 client over Obsidian `requestUrl`, manual `multipart/related` framing, resumable chunking, and BFS vault-root listing |
| [`src/signal/firestoreSignal.ts`](src/signal/firestoreSignal.ts) | Optional Firebase Firestore real-time signal bus (`sync_signals/{vaultId}`), UID-scoped cloud config channel (`sync_signals/uid_<uid>__config`), `fetchAccountEncryptedConfig`, peer version tracking, and `SignalBatcher` |
| [`src/sync/syncEngine.ts`](src/sync/syncEngine.ts) | Core 3-state reconciliation, 2-pass `changes.list` delta sync, optimistic concurrency, conflict resolution, and offline queue |
| [`src/sync/vaultStore.ts`](src/sync/vaultStore.ts) | `IVaultAdapter` interface and `ObsidianVaultAdapter` (editor-safe writes, NFC/NFD/case lookup, serialized index & base snapshots) |
| [`src/sync/merge3.ts`](src/sync/merge3.ts) | Pure Myers `O(ND)` 3-way line merge with CRLF preservation, 2 MB cap, and `.canvas`/`.json` validation |
| [`src/sync/ignore.ts`](src/sync/ignore.ts) | NFC path normalization, APFS case folding, glob ignore matching, MIME guessing, and Android-safe conflict naming |
| [`src/sync/echoSuppressor.ts`](src/sync/echoSuppressor.ts) | TTL-scoped suppression of watcher echoes for remote writes, deletes, renames, and `TFolder` rename cascades |
| [`src/crypto/md5.ts`](src/crypto/md5.ts) | Pure TypeScript RFC 1321 MD5 matching Drive `md5Checksum` without Node `crypto` |
| [`src/utils/concurrency.ts`](src/utils/concurrency.ts) | `TaskPool`, deadlock-free `KeyedMutex`, `withRetry`, `KeyedDebouncer`, and UUID helper |
| [`src/sync/configSync.ts`](src/sync/configSync.ts) | Pure password-encrypted cloud config publish/apply helpers (`sync_signals/uid_<uid>__config`) and peer semver comparison |
| [`src/ui/settingsTab.ts`](src/ui/settingsTab.ts) | Obsidian Settings tab with Email + Password Cloud Account Sign-In, OAuth scope/version banners, and Drive poll interval controls |
| [`src/ui/activityModal.ts`](src/ui/activityModal.ts) | Live Sync Activity and clickable Conflicts modal |
| [`tests/`](tests/) | Vitest unit, cloud-config sync, and 3-device chaos/race test suites (Node environment, zero live network) |
| [`scripts/`](scripts/) | Node setup wizard ([`setup.mjs`](scripts/setup.mjs)), release automation ([`release.mjs`](scripts/release.mjs)), and local vault install helper ([`deploy-local.mjs`](scripts/deploy-local.mjs)) |
| [`docs/`](docs/) | Self-contained HTML/SVG system architecture and sync-flow diagrams |

## Non-Obvious Invariants & Traps

### Mobile & Browser Bundle Purity (`isDesktopOnly: false`)
- [`esbuild.config.mjs`](esbuild.config.mjs) bundles for `platform: 'browser'` targeting ES2020. Do **not** add top-level Node built-in imports (`fs`, `http`, `path`, `crypto`, `buffer`).
- The desktop-only OAuth loopback server in [`src/auth/googleAuth.ts`](src/auth/googleAuth.ts) loads `http` dynamically inside a `this.isDesktop` guard so mobile bundles stay browser-clean.
- Keep [`src/sync/vaultStore.ts`](src/sync/vaultStore.ts) and all non-entrypoint sync/auth/drive modules free of runtime `obsidian` value imports (use `import type` + structural guards) so `vitest` runs without an Obsidian Electron runtime.

### Google Drive API & OAuth Contracts
- Keep OAuth scope at `https://www.googleapis.com/auth/drive` (`GOOGLE_DRIVE_SCOPE`) so files created or uploaded directly in Google Drive are visible alongside plugin-created files.
- Always pass `rootId` to `drive.listAllItems(rootId)` during reconcile and folder deduplication so full `drive` scope only traverses `vaultRootFolderId` via batched parent BFS instead of scanning the entire Google Drive.
- Always include explicit `?fields=...` query parameters on Drive API requests; never send `Content-Length`, `Content-Disposition`, or `Content-Transfer-Encoding` inside multipart/upload requests (`GoogleDriveClient.sendAuthorized` strips `Content-Length`).
- Always pass an exact-length `ArrayBuffer` slice (`buffer.slice(byteOffset, byteOffset + byteLength)`) to `requestUrl` and `vault.createBinary`/`modifyBinary` so pooled backing buffers never leak trailing bytes.
- Never overwrite a saved `refreshToken` when Google's token refresh response omits `refresh_token`.
- Skip non-folder Google Workspace native MIME types (`application/vnd.google-apps.*`) cleanly instead of calling `?alt=media` (which fails with HTTP 403 `fileNotDownloadable`).
- Reset only `startPageToken` via `syncEngine.resetChangeCursor()` after re-authentication or incoming cloud config OAuth token rotation so pre-existing Drive files are pulled via `fullReconcile()` without deleting tracked index entries.

### Sync Safety, Cross-Platform Paths & Echoes
- Gate vault watchers until `app.workspace.onLayoutReady` completes ([`src/main.ts`](src/main.ts)) to prevent startup `create` event storms.
- Always record writes, deletes, folder creates, and renames in `EchoSuppressor` *before* mutating the local vault, and serialize per-path mutations through `KeyedMutex`.
- Never pass `""` as the 3-way merge base when a tracked file's base snapshot is missing on disk; pass `null` so `merge3` falls back conservatively to a conflict copy.
- Keep conflict filenames Android/Windows-safe (`YYYY-MM-DD HHmmss`, no `: * ? " < > | \ /`) and always trash via `app.vault.trash(file, false)` (`.trash/`, never OS trash) for mobile safety.
- Persist plugin state (`sync-index.json`, `bases/<driveId>.txt`, `bases/<driveId>.prev.txt`) under `.obsidian/plugins/<pluginId>/` via `vault.adapter` (never IndexedDB, which iOS WKWebView evicts), and keep `saveIndex()` serialized through `ObsidianVaultAdapter`'s single-flight queue.
- Cloud Config encryption (`encryptSharedConfigWithPassword` / `createEncryptedConfigDocument`) must include `vaultId` and `vaultRootFolderId`, derive the AES-256-GCM key via PBKDF2 from `firebasePassword`, and **exclude** `deviceId`, `deviceName`, and `firebasePassword`.

### Firebase Firestore Mobile Safeguards
- Initialize Firebase Auth strictly with `inMemoryPersistence` and Firestore strictly with `memoryLocalCache()` and `experimentalAutoDetectLongPolling: true` (or `experimentalForceLongPolling: true`) to avoid iOS WKWebView IndexedDB deadlocks.
- Always create a unique `FirebaseApp` name per connection and tear down with `unsubscribeSnapshot()` + `unsubscribeConfigSnapshot()` → `terminate(db)` → `deleteApp(app)` in `disconnect()` (and in `fetchAccountEncryptedConfig` `finally` blocks).
- Firestore is an optional latency accelerator and encrypted config channel; every file-sync path must still converge solely via Google Drive `changes.list` / `fullReconcile()`.

### Release & Hygiene Rules
- Keep [`manifest.json`](manifest.json), [`package.json`](package.json), [`package-lock.json`](package-lock.json), and [`versions.json`](versions.json) versions aligned before tagging a release (`npm run release -- patch|minor|major` enforces clean tree, runs all checks, bumps all four files, commits, tags, and pushes).
- Keep releases 100% generic and open-source: never bake personal Firebase configs or credentials into `main.js`, and never log, commit, or embed OAuth client secrets, refresh/access tokens, Firebase passwords, `.env.local`, or `data.json` (gitignored; only [`.env.local.example`](.env.local.example) is tracked).
