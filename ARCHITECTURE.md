# Architecture

Implemented system specification for **TriSync (`obsidian-trisync`)**, an Obsidian plugin (`isDesktopOnly: false`, `minAppVersion: 1.5.0`) providing multi-device vault synchronization across macOS, iOS, Android, Windows, and Linux using **Google Drive API v3** as canonical storage and **Firebase Firestore** as an optional low-latency change signal bus.

## System Identity & Runtime Entrypoint

- **Entrypoint:** [`TriSyncPlugin`](src/main.ts) (`export default class TriSyncPlugin extends Plugin`) bundled into CommonJS (`main.js`) for Obsidian's Electron (desktop) and Capacitor/WKWebView/WebView (mobile) runtimes via [`esbuild.config.mjs`](esbuild.config.mjs).
- **External dependencies:** `obsidian` (host runtime API, externalized at bundle time) and `firebase` v11 (`firebase/app`, `firebase/auth`, `firebase/firestore`). All Drive HTTP requests route through Obsidian's `requestUrl` wrapper (`createObsidianHttpRequest` in [`src/main.ts`](src/main.ts)) to bypass browser CORS restrictions on mobile and desktop.
- **Startup sequence (`onload`):**
  1. Loads settings (`data.json`), assigning per-device `deviceId` and shared `vaultId` if absent.
  2. Detects OS case-insensitivity (`Platform.isMacOS || Platform.isIosApp || Platform.isWin`) and instantiates `ObsidianVaultAdapter`, `GoogleAuthManager`, `GoogleDriveClient`, and `SyncEngine`.
  3. Initializes `SyncEngine` (loads `sync-index.json`, reconciling root-folder switches) and registers Settings tab, ribbon icon, desktop status bar, commands, and lifecycle listeners (`editor-change`, `active-leaf-change`, `visibilitychange`, `online`, `focus`).
  4. Waits for `app.workspace.onLayoutReady` plus a 150 ms tick before setting `vaultReady = true` and attaching vault `create`/`modify`/`delete`/`rename` watchers (preventing startup `create` floods).
  5. Connects optional `FirestoreSignalBus` (subscribing to both `sync_signals/{vaultId}` pulses and `sync_signals/uid_<uid>__config` encrypted config updates, auto-seeding once on an already-configured desktop when `onCloudConfigMissing` fires), fires `syncEngine.onResume()`, and starts `restartPeriodicSyncTimer()` every `syncIntervalMinutes` (default `5` min, live-reloaded on settings change).

## High-Level Data & Control Flow

```mermaid
flowchart TD
    Obsidian["Obsidian Vault & Lifecycle Events (src/main.ts)"] --> Debouncer["KeyedDebouncer (src/utils/concurrency.ts)"]
    Obsidian --> VaultAdapter["ObsidianVaultAdapter (src/sync/vaultStore.ts)"]
    Debouncer --> Engine["SyncEngine (src/sync/syncEngine.ts)"]
    Engine <--> VaultAdapter
    Engine <--> Echo["EchoSuppressor (src/sync/echoSuppressor.ts)"]
    Engine --> Merge["merge3 / IgnoreMatcher (src/sync/merge3.ts, ignore.ts)"]
    Engine --> Drive["GoogleDriveClient (src/drive/driveClient.ts)"]
    Drive --> Auth["GoogleAuthManager (src/auth/googleAuth.ts)"]
    Auth -->|"OAuth 2.0 (drive scope)"| GoogleOAuth["Google OAuth Endpoints"]
    Drive -->|"Drive API v3 via requestUrl"| GoogleDrive["Google Drive (ObsidianSync/<VaultName>/)"]
    Engine <-->|"Optional real-time pulse"| Signal["FirestoreSignalBus (src/signal/firestoreSignal.ts)"]
    ConfigSync["configSync (src/sync/configSync.ts)"] <-->|"TRISYNC_CFG2 (PBKDF2/AES-GCM)"| Signal
    Signal <--> Firestore["Firestore (sync_signals/{vaultId} & uid_{uid}__config)"]
    UI["TriSyncSettingTab & ActivityModal (src/ui/)"] --> Obsidian
    UI --> Engine
    UI --> ConfigSync
```

Dependency direction is strictly inward toward pure domain modules: [`src/main.ts`](src/main.ts) and [`src/ui/`](src/ui/) depend on `SyncEngine` and adapters; `SyncEngine` depends only on interfaces (`IVaultAdapter`, `IRemoteDriveClient`, `ISignalBus`) and pure utilities (`merge3`, `ignore`, `echoSuppressor`, `md5`, `concurrency`).

## Subsystem Ownership

| Subsystem | Module(s) | Responsibilities |
| --- | --- | --- |
| Plugin lifecycle & UI | [`src/main.ts`](src/main.ts), [`src/ui/settingsTab.ts`](src/ui/settingsTab.ts), [`src/ui/activityModal.ts`](src/ui/activityModal.ts) | Obsidian event wiring, typing debounce flush on leaf change / backgrounding, mobile socket reconnect trigger, 1-paste `TRISYNC_SETUP:` / JS / JSON settings UI, Email + Password Cloud Sign-In, scope/version banners, live activity/conflict modal |
| Sync orchestration | [`src/sync/syncEngine.ts`](src/sync/syncEngine.ts) | Local mutation handlers, unified `uploadFileCore`, offline queue & dirty-rename recovery, parallel fast-path signal pull, parallel 2-pass `changes.list` delta sync, 3-state full reconcile with O(1) `localMtime` stat cache, APFS case-collision bucketing, duplicate folder/file canonical election, conflict resolution |
| Vault I/O & local state | [`src/sync/vaultStore.ts`](src/sync/vaultStore.ts) | `IVaultAdapter` contract, CM6 cursor-preserving `vault.process` text writes, dirty `MarkdownView.save()` flush for text files only, 250 ms NFC/folded lookup cache (`resolveAbstractFile`), APFS 2-step temp rename hop, cached private-dir checks, compact serialized `sync-index.json` and `bases/` storage |
| Diff/merge, paths & echoes | [`src/sync/merge3.ts`](src/sync/merge3.ts), [`src/sync/ignore.ts`](src/sync/ignore.ts), [`src/sync/echoSuppressor.ts`](src/sync/echoSuppressor.ts), [`src/crypto/md5.ts`](src/crypto/md5.ts) | Myers `O(ND)` 3-way line merge (2 MB cap, `.canvas`/`.json` JSON validation), NFC normalization, glob ignore matching, Android-safe conflict naming, TTL echo suppression, hoisted-buffer RFC 1321 MD5 |
| Google Drive transport | [`src/drive/driveClient.ts`](src/drive/driveClient.ts) | Drive v3 API calls with explicit `?fields=...`, manual `multipart/related` framing (`<= 4.5 MB`), 2-step single-allocation `resumable` 4 MB chunked upload (`> 4.5 MB`), parallel 40-parent BFS `listAllItems(rootFolderId)` (`TaskPool(6)`), `401` single-flight refresh retry + `429`/`5xx` exponential backoff |
| OAuth & Cloud Config | [`src/auth/googleAuth.ts`](src/auth/googleAuth.ts), [`src/sync/configSync.ts`](src/sync/configSync.ts) | `https://www.googleapis.com/auth/drive` OAuth 2.0 + granted scope detection, single-flight token refresh lock, `400 invalid_grant` circuit breaker, desktop `127.0.0.1:0` PKCE S256 loopback server (120 s timeout, dynamic Node `http` load), WebCrypto PBKDF2-AES-256-GCM Cloud Config sync (`TRISYNC_CFG2:`), `TRISYNC_SETUP:` & raw JS snippet config parsers |
| Real-time signaling & cloud config | [`src/signal/firestoreSignal.ts`](src/signal/firestoreSignal.ts) | Optional Firestore `onSnapshot` signal listener, `SignalBatcher` (`<= 1` write/sec, 10-item rolling ring buffer, HLC `seq` + `pulseId`, `pluginVersion`, `requiresDeltaSync`), shared `openFirebaseSession`/`closeFirebaseSession`, `fetchAccountEncryptedConfig`, and `sync_signals/uid_<uid>__config` encrypted config channel |
| Concurrency primitives | [`src/utils/concurrency.ts`](src/utils/concurrency.ts) | `TaskPool` (default concurrency `8`), sorted-key deadlock-free `KeyedMutex`, `withRetry`, flushable `KeyedDebouncer`, UUID generator |

## Sync & Data Flow Contracts

### Local-to-Remote Path
- **Create / Modify (`handleLocalCreateOrModify`):** `create` fires immediately; `modify` debounces (`debounceMs`, default `800` ms) and flushes immediately on `active-leaf-change` and `visibilitychange -> hidden`. Reads local bytes, checks `EchoSuppressor.consumeWrite(path, md5)` and index MD5 equality, skips oversized files (`maxAttachmentSizeMB`, default `50` MB), and uploads under `pathMutex` via unified `uploadFileCore`.
- **2-Layer Optimistic Concurrency (`uploadFileCore`):**
  - *Layer 1 (pre-flight):* Calls `getFileMetadata(driveId)` before updating. Handles 404 (re-creates via Edit-Wins-Over-Delete), `trashed: true` (untrashes + updates), and MD5 divergence (downloads remote and reads base in parallel, then runs 3-way merge/conflict resolution before overwriting).
  - *Layer 2 (TOCTOU sibling-overwrite guard):* Saves previous `md5` (`prevMd5`) and base snapshot (`bases/<driveId>.prev.txt`) before patching Drive with `appProperties: { parentMd5, writer }`. When a peer later receives a racing overwrite whose `parentMd5 === existingEntry.prevMd5`, `applyRemoteFileLocked` detects the sibling overwrite and 3-way merges against `prevBase`.
- **Delete (`handleLocalDelete`):** Honors Edit-Wins-Over-Delete by checking remote MD5 before trashing; if remote changed, downloads and restores locally instead of trashing.
- **Rename (`handleLocalRename`):** Handles all four ignore-status transitions (`ignored -> ignored`, `synced -> ignored` as remote trash, `ignored -> synced` as parallel upload, `synced -> synced` as metadata-only Drive PATCH with parallel parent folder resolution). Folder renames issue one Drive folder PATCH, suppress Obsidian's descendant `TFile` rename cascade via `EchoSuppressor.recordFolderRename`, and persist crash-safe `dirtyRenames` records before touching Drive (coalesced per `driveId` for chained offline renames).

### Remote-to-Local Paths
1. **Fast-Path Signal Pull (`handleIncomingSignal`):** Triggered by Firestore `onSnapshot`. Ignores own `deviceId`, deduplicates by `pulseId` (falling back to `seq`), and delegates immediately to `runDeltaSync()` on structural changes (`isFolder`, `oldPath`, `trashed`), ring-buffer overflow, `requiresDeltaSync`, or colliding `seq`. For pure content changes, coalesces duplicate path entries, downloads files in parallel via `TaskPool(8)` (bucketed by APFS `foldPath`), verifies `md5Bytes(bytes) === signal.md5`, applies locally with single-pass strict UTF-8 decoding, runs `runDeltaSync()`, and commits `lastSeenSignalSeq`/`lastSeenPulseId` **only after** pull and delta sync succeed.
2. **2-Pass `changes.list` Delta Sync (`runDeltaSync` / `runDeltaSyncOnce`):**
   - Recovers `dirtyRenames` and flushes `pendingOps`; delegates to `fullReconcile()` when `startPageToken` is `null`.
   - Paginates all `changes.list` pages from `startPageToken`, collapsing to the latest change per `fileId`.
   - **Pass 1 (Folders):** Resolves ancestor chains to `vaultRootFolderId` via `walkAncestorPath` (ignoring inaccessible `403`/`404` non-rate-limit external parents), handles remote folder deletes/renames/deduplication (`electCanonical`, scanning only loser subtrees), creates empty remote folders locally, and scans newly discovered folders once via `listAllItems(folderId)` so folders moved in from elsewhere in Google Drive pull their pre-existing nested files.
   - **Pass 2 (Files):** Handles `removed: true` via reverse `driveId -> path` map, trashed items (with Edit-Wins-Over-Delete), multi-vault isolation (items outside `vaultRootFolderId`), native Google Workspace files (`application/vnd.google-apps.*` skipped with warning), remote renames, then processes all live file paths in **parallel via `TaskPool(8)`** (bucketed by `groupByCaseBucket` so APFS case-collision winners apply before aliases).
   - Persists `newStartPageToken` **only after** both passes complete cleanly.
3. **Full Reconcile (`fullReconcile`):**
   - Captures `tokenBefore = await drive.getStartPageToken()` *before* inventory so concurrent remote edits are not missed.
   - Fetches remote items (`drive.listAllItems(rootId)`), local files (`vault.listFiles()`), and local folders (`vault.listFolders()`) **in parallel**.
   - Deduplicates remote folders/files, syncs local empty folders, skips native Google Workspace files, and evaluates the 3-state existence matrix (`inIndex × inLocal × inRemote`) across all 7 cases in parallel via `TaskPool(8)` + `groupByCaseBucket` + `pathMutex`.
   - **O(1) stat fast-path (Case 4):** Unchanged files whose `localInfo.mtime > 0` matches `indexEntry.localMtime` along with matching `size`, `driveId`, and remote `md5Checksum` skip `readBinary` and MD5 completely.
   - Emits a single batched Firestore signal (`requiresDeltaSync: batchSignals.length > 10`).

### Cloud Config Sync & 1-Command Onboarding
- **1-Command Cloud Setup (`npm run setup`, [`scripts/setup.mjs`](scripts/setup.mjs)):** Zero-dependency Node CLI supporting full automation via `gcloud` + `firebase` CLIs (project creation, API enablement, Firestore DB + UID-locked rules deployment, Auth user creation + public signup lockdown, Web App config fetch) or guided mode without CLIs. Writes `data.json` directly or outputs a single-line `TRISYNC_SETUP:<base64>` token accepted by [`TriSyncSettingTab`](src/ui/settingsTab.ts) alongside raw Firebase Console JS snippets (`parseFirebaseConfigInput`).
- **Brand-new device bootstrap (`signInAndSyncFromCloud` in [`src/main.ts`](src/main.ts)):** Authenticates via `fetchAccountEncryptedConfig` (isolated in-memory Firebase session), reads `sync_signals/uid_<uid>__config`, decrypts `TRISYNC_CFG2:` with `firebasePassword` (PBKDF2-SHA256 210k + AES-256-GCM) before mutating any settings, restores shared fields (`vaultId`, `vaultName`, `vaultRootFolderId`, Google OAuth credentials, ignore patterns, debounce, poll interval) via shared `commitAppliedConfig` while preserving local `deviceId`/`deviceName`, resets the Drive cursor or index, reconnects `FirestoreSignalBus`, and triggers `runDeltaSync()`.
- **Automatic multi-device propagation (`publishSharedConfigNow` / `handleIncomingEncryptedConfig`):** Re-authenticating Google Drive or changing shared preferences on one device encrypts and writes a strictly monotonic `version` to `sync_signals/uid_<uid>__config`. Peers ignore self-echoes (`sender === deviceId`) and stale versions (`version <= appliedConfigVersion`), suppress re-publishing via `applyingRemoteConfig`, clear stale access tokens/scopes on OAuth rotation, and live-reload timers/services automatically.
- **Upgrade auto-seeding (`onCloudConfigMissing`):** When a configured desktop device connects and `uid_<uid>__config` does not yet exist on the server, it seeds the encrypted config once automatically without risking overwriting an existing cloud revision.

### Conflict & Merge Contract
- Clean 3-way line merge via [`merge3`](src/sync/merge3.ts) when base exists, files are `<= 2 MB`, Myers edit distance `<= 4000`, hunks do not overlap/touch (or are identical), and `.canvas`/`.json` output passes `JSON.parse()`.
- On any conflict (overlapping text, missing base, oversized text, invalid JSON merge, binary collision), keeps remote at canonical path (or valid local JSON when remote JSON is invalid) and writes/uploads an Android-safe conflict copy (`<Name> (conflict <SafeDevice> YYYY-MM-DD HHmmss)<ext>`), preventing conflict-of-conflict loops.
- Deterministic canonical election (`electCanonical` in [`src/sync/syncEngine.ts`](src/sync/syncEngine.ts)) sorts duplicate Drive items by earliest `createdTime`, tie-broken by lexicographically smallest `id`.

## Concurrency, Lifecycle & Failure Contracts

- **Single-flight serialization:** `SyncEngine` coalesces concurrent `runDeltaSync()` calls (`deltaSyncPromise` + `deltaSyncQueued`), deduplicates concurrent `fullReconcile()` calls (`reconcilePromise`), deduplicates concurrent folder creation (`folderCreationInFlight`), and serializes per-path work via `KeyedMutex` (locking sorted multi-path keys to prevent deadlocks).
- **OAuth resilience:** `GoogleAuthManager` uses a single-flight refresh lock (`refreshInFlight`) so concurrent `401` callers share one token refresh, preserves saved `refreshToken` when omitted, and trips an `AuthCircuitOpenError` breaker on `400 invalid_grant` to prevent retry storms.
- **Active editor protection:** Before reading local text files, `ObsidianVaultAdapter` flushes dirty open `MarkdownView`s (`view.save()`). Before writing incoming remote updates to the currently active editor file, `SyncEngine` defers up to `1500` ms after the last `editor-change` event and writes via `vault.process` to preserve cursor and scroll position.
- **Mobile backgrounding:** On `visibilitychange -> hidden`, `main.ts` immediately flushes `KeyedDebouncer`. On return after `> 15` s (`SOCKET_RECONNECT_THRESHOLD_MS`), it cycles Firestore (`disableNetwork` → `enableNetwork`) and triggers `syncEngine.onResume()`.
- **Offline durability:** Network errors (`status === 0 | 429 | >= 500` or network/socket messages) enqueue deduplicated `pendingOps` (`upsert`, `delete`, `rename`, `folder-rename`) and `dirtyRenames` in `sync-index.json`, flushed on resume or next delta sync.

## Persistence & Compatibility Obligations

| Store | Location | Contents & Compatibility Constraints |
| --- | --- | --- |
| Plugin settings | `<Vault>/.obsidian/plugins/obsidian-trisync/data.json` (gitignored, managed by Obsidian `loadData`/`saveData`) | `TriSyncSettings` ([`src/types.ts`](src/types.ts)): `deviceId`, `vaultId`, `vaultName`, `vaultRootFolderId`, OAuth credentials/tokens/`googleGrantedScope`, `appliedConfigVersion`, `autoSyncConfig`, Firebase config/auth, ignore patterns, `syncIntervalMinutes`, limits |
| Sync index | `<Vault>/.obsidian/plugins/obsidian-trisync/sync-index.json` | Compact JSON `SyncIndex` (`version: 1`): `startPageToken`, `vaultRootFolderId`, `folderMap`, `files` (`driveId`, `md5`, `prevMd5`, `localMtime`, timestamps), `pendingOps`, `dirtyRenames`, `lastSeenSignalSeq`, `lastSeenPulseId`. Written strictly via serialized `saveIndexTail` queue |
| 3-way merge bases | `<Vault>/.obsidian/plugins/obsidian-trisync/bases/<sanitizedDriveId>.txt` and `.prev.txt` | UTF-8 text snapshots keyed by immutable `driveId` (survives folder/file renames untouched) |
| Encrypted Cloud Config | Firestore `sync_signals/uid_<uid>__config` (`TRISYNC_CFG2:<base64>`) | Envelope `{ v: 2, alg: 'PBKDF2-AES-256-GCM', iter: 210000, salt, iv, ct }` derived from Firebase password. Includes `vaultId` & `vaultRootFolderId`, **never** includes `deviceId` or `deviceName` |
| Firestore signal doc | Collection `sync_signals`, document `{vaultId}` | `SignalDocument` (`seq`, `pulseId`, `sender`, `pluginVersion`, `updatedAt`, `requiresDeltaSync`, `entries` capped at 10) |
| Google Drive layout | `My Drive/ObsidianSync/<VaultName>/` | Normal browsable vault hierarchy; synced files store `appProperties: { parentMd5, writer }` |

## Build, Packaging & Generated Artifacts

- **Tracked source:** `src/`, `scripts/`, `tests/`, `docs/`, `manifest.json`, `styles.css`, `versions.json`, `package.json`, `package-lock.json`, `tsconfig.json`, `esbuild.config.mjs`, `vitest.config.ts`, `.env.local.example`, `.github/workflows/release.yml`, root Markdown docs.
- **Gitignored local artifacts:** `main.js` (generated bundle), `node_modules/`, `data.json`, `coverage/`, `.env` and `.env.*` (except `.env.local.example`).
- **Production build:** `npm run build` runs `tsc --noEmit` followed by `node esbuild.config.mjs production` (`platform: 'browser'`, `format: 'cjs'`, `target: 'es2020'`, minified, tree-shaken, zero sourcemaps, 100% generic with no baked personal credentials).
- **Local dev install & automated CI releases:** `npm run dev:install` ([`scripts/deploy-local.mjs`](scripts/deploy-local.mjs)) builds and installs into `OBSIDIAN_VAULT_PATH`; `npm run setup` ([`scripts/setup.mjs`](scripts/setup.mjs)) provisions Google Cloud + Firebase and emits a `TRISYNC_SETUP:` token; [`.github/workflows/release.yml`](.github/workflows/release.yml) automatically verifies, builds, bumps all 4 manifests via [`scripts/release.mjs`](scripts/release.mjs), commits, tags, and publishes a GitHub Release (`main.js`, `manifest.json`, `styles.css` for Obsidian BRAT) on runtime-code pushes to `release/prd`, on manual `workflow_dispatch` (`patch`/`minor`/`major`), or on manual Git tag push.

## Verification & Unverified Boundaries

### Automated Coverage (Vitest, Node environment)
- [`tests/md5.test.ts`](tests/md5.test.ts): RFC 1321 MD5 test vectors, UTF-8, and binary buffers.
- [`tests/ignore.test.ts`](tests/ignore.test.ts): NFC path normalization, glob ignore rules, conflict path sanitization (no forbidden Windows/Android chars).
- [`tests/merge3.test.ts`](tests/merge3.test.ts): Myers diff/3-way merge, CRLF preservation, identical hunk dedup, adjacent/overlap conflicts, missing-base fallback, size cap, `.canvas`/`.json` validation.
- [`tests/driveMultipartAndAuth.test.ts`](tests/driveMultipartAndAuth.test.ts) & [`tests/configSyncAndVersion.test.ts`](tests/configSyncAndVersion.test.ts): Binary `multipart/related` framing & header invariants, `> 4.5 MB` and `0`-byte resumable uploads, single-flight `401` refresh + `refreshToken` preservation, `invalid_grant` circuit breaker, `drive` scope detection + BFS `listAllItems(rootFolderId)`, `TRISYNC_CFG2:` password-encrypted cloud config bootstrap & monotonic sync, peer semver comparison, and `parseFirebaseConfigInput` (raw JS snippet/JSON) + `parseQuickSetupToken` (`TRISYNC_SETUP:`) parsing.
- [`tests/triDirectionalSync.test.ts`](tests/triDirectionalSync.test.ts): End-to-end 3-device (`MacBook` APFS + `iPhone` APFS + `Android` case-sensitive) simulator covering fast-path signals, echo suppression, Layer 1 & Layer 2 TOCTOU races, dual-create dedup, `.md`/binary/`.canvas` conflicts, 100-file folder renames, offline deletes & Edit-Wins-Over-Delete (trash + 404 purge), ignore transitions, case-only renames & APFS case collisions, multi-vault isolation, Firestore outage fallback & signal throttling, `dirtyRenames` crash recovery, `saveIndex` serialization, externally created Drive files, moved Drive folders with children, Google Workspace file skipping, `resetChangeCursor()`, and the O(1) `fullReconcile` `localMtime` stat fast-path.

### Unverified by Automated Tests (Require Live / Manual Verification)
- Live Google OAuth 2.0 loopback flow (`127.0.0.1:<port>/callback`) and live Google Drive API v3 endpoints (`requestUrl` behavior inside Electron, iOS WKWebView, and Android WebView).
- Live Firebase Auth + Firestore WebChannel / long-polling connections, UID-locked Security Rules, live `fetchAccountEncryptedConfig` / `signInAndSyncFromCloud` onboarding across physical devices, and live `gcloud` + `firebase` provisioning in [`scripts/setup.mjs`](scripts/setup.mjs).
- Live GitHub Actions workflow execution ([`.github/workflows/release.yml`](.github/workflows/release.yml)) and Obsidian runtime UI rendering (`TriSyncSettingTab`, `ActivityModal`, status bar), real CM6 `vault.process` cursor preservation, and OS-level iOS/Android background suspension behavior.
