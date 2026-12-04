import { md5Bytes } from '../crypto/md5';
import {
  DRIVE_FOLDER_MIME, createEmptySyncIndex,
  type ConflictRecord, type DirtyRenameRecord, type DriveChange, type DriveFileMetadata,
  type FileIndexEntry, type PendingOperation, type SignalDocument, type SyncActivityEntry,
  type SyncIndex, type SyncStatusState, type TriSyncSettings,
} from '../types';
import { AuthCircuitOpenError } from '../auth/googleAuth';
import type { IRemoteDriveClient } from '../drive/driveClient';
import { SIGNAL_RING_BUFFER_SIZE, type ISignalBus, type OutgoingSignalItem } from '../signal/firestoreSignal';
import { KeyedMutex, TaskPool, generateUuid } from '../utils/concurrency';
import { EchoSuppressor } from './echoSuppressor';
import {
  IgnoreMatcher, basename, buildCaseConflictPath, buildConflictPath, dirname,
  foldPath, guessMimeType, isJsonPath, isTextSyncPath, normalizePath,
} from './ignore';
import { merge3 } from './merge3';
import type { IVaultAdapter } from './vaultStore';

const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();
const utf8DecStrict = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
const NETWORK_ERR_RE = /offline|network|timeout|fetch|socket|econn|enotfound/i;
const RATE_LIMIT_RE = /rate ?limit|quota/i;

export interface SyncEngineCallbacks {
  onStatusChange?: (status: SyncStatusState) => void;
  onActivity?: (entry: SyncActivityEntry) => void;
  onConflict?: (record: ConflictRecord) => void;
  onVaultRootFolderResolved?: (rootFolderId: string) => Promise<void> | void;
}

export interface SyncEngineOptions {
  settings: TriSyncSettings;
  vault: IVaultAdapter;
  drive: IRemoteDriveClient;
  signalBus?: ISignalBus | null;
  callbacks?: SyncEngineCallbacks;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  activeEditorDeferMs?: number;
}

export function electCanonical<T extends { id: string; createdTime?: string }>(items: readonly T[]): { winner: T; losers: T[] } {
  if (items.length === 0) throw new Error('electCanonical requires at least one item');
  const sorted = [...items].sort((a, b) => {
    const tA = a.createdTime ?? '9999-12-31T23:59:59.999Z';
    const tB = b.createdTime ?? '9999-12-31T23:59:59.999Z';
    return tA < tB ? -1 : tA > tB ? 1 : a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
  });
  return { winner: sorted[0], losers: sorted.slice(1) };
}

const isNetworkError = (err: unknown): boolean => {
  if (err instanceof AuthCircuitOpenError || !err || typeof err !== 'object') return false;
  const e = err as { status?: number; message?: string };
  return typeof e.status === 'number' ? e.status === 0 || e.status === 429 || e.status >= 500 : NETWORK_ERR_RE.test(e.message ?? '');
};
const isValidJson = (s: string) => { try { JSON.parse(s); return true; } catch { return false; } };
const isGoogleAppFile = (mime?: string) => Boolean(mime?.startsWith('application/vnd.google-apps.') && mime !== DRIVE_FOLDER_MIME);
const isInaccessibleParent = (err: unknown) => {
  if (!err || typeof err !== 'object') return false;
  const e = err as { status?: number; message?: string };
  return e.status === 404 || (e.status === 403 && !RATE_LIMIT_RE.test(e.message ?? ''));
};
const byDepth = (a: string, b: string) => a.split('/').length - b.split('/').length;

function compareCaseOrder(caseInsensitive: boolean, aPath: string, bPath: string, aMeta?: DriveFileMetadata, bMeta?: DriveFileMetadata): number {
  if (caseInsensitive && foldPath(aPath) === foldPath(bPath) && aMeta && bMeta) {
    return electCanonical([aMeta, bMeta]).winner.id === aMeta.id ? -1 : 1;
  }
  return aPath.localeCompare(bPath);
}

async function walkAncestorPath(
  item: DriveFileMetadata, rootId: string,
  lookupParent: (id: string) => Promise<DriveFileMetadata | null> | DriveFileMetadata | null
): Promise<string | null> {
  if (item.id === rootId) return '';
  const segs = [item.name];
  let parents = item.parents ?? [];
  const visited = new Set([item.id]);
  while (parents.length > 0) {
    const pId = parents[0];
    if (pId === rootId) return normalizePath(segs.reverse().join('/'));
    if (visited.has(pId)) return null;
    visited.add(pId);
    const parent = await lookupParent(pId);
    if (!parent || parent.trashed) return null;
    segs.push(parent.name);
    parents = parent.parents ?? [];
  }
  return null;
}

export class SyncEngine {
  private settings: TriSyncSettings;
  private readonly vault: IVaultAdapter;
  private readonly drive: IRemoteDriveClient;
  private signalBus: ISignalBus | null;
  private readonly callbacks: SyncEngineCallbacks;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly activeEditorDeferMs: number;
  private ignoreMatcher: IgnoreMatcher;
  private readonly echoSuppressor: EchoSuppressor;
  private readonly pathMutex = new KeyedMutex();
  private readonly taskPool = new TaskPool(8);
  private readonly folderCreationInFlight = new Map<string, Promise<string>>();

  private index!: SyncIndex;
  private initialized = false;
  private paused = false;
  private status: SyncStatusState = 'idle';
  private activeOps = 0;
  private signalUnsub: (() => void) | null = null;
  private deltaSyncPromise: Promise<void> | null = null;
  private deltaSyncQueued = false;
  private reconcilePromise: Promise<void> | null = null;
  private readonly activityLog: SyncActivityEntry[] = [];
  private readonly conflicts: ConflictRecord[] = [];
  private lastSyncTime = 0;

  constructor(options: SyncEngineOptions) {
    this.settings = options.settings;
    this.vault = options.vault;
    this.drive = options.drive;
    this.signalBus = options.signalBus ?? null;
    this.callbacks = options.callbacks ?? {};
    this.now = options.now ?? Date.now;
    this.sleep = options.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.activeEditorDeferMs = options.activeEditorDeferMs ?? 1500;
    this.ignoreMatcher = new IgnoreMatcher(options.settings.ignorePatterns);
    this.echoSuppressor = new EchoSuppressor(10_000, options.vault.caseInsensitive, this.now);
  }

  async init(): Promise<void> {
    if (this.initialized) return;
    this.index = await this.vault.loadIndex();
    if (this.index.vaultRootFolderId && this.settings.vaultRootFolderId && this.index.vaultRootFolderId !== this.settings.vaultRootFolderId) {
      this.index = createEmptySyncIndex(this.settings.vaultRootFolderId);
      await this.vault.saveIndex(this.index);
    } else if (this.settings.vaultRootFolderId && !this.index.vaultRootFolderId) {
      this.index.vaultRootFolderId = this.settings.vaultRootFolderId;
      this.index.folderMap[''] = this.settings.vaultRootFolderId;
    } else if (this.index.vaultRootFolderId && !this.settings.vaultRootFolderId) {
      this.settings.vaultRootFolderId = this.index.vaultRootFolderId;
    }
    this.attachSignalBus(this.signalBus);
    this.initialized = true;
  }

  private async ensureInit(): Promise<void> { if (!this.initialized) await this.init(); }

  async resetForNewVaultRoot(newRootFolderId: string): Promise<void> {
    await this.ensureInit();
    const trimmed = newRootFolderId.trim();
    this.settings.vaultRootFolderId = trimmed;
    this.index = createEmptySyncIndex(trimmed || null);
    this.echoSuppressor.clear();
    await this.vault.saveIndex(this.index);
  }

  async resetChangeCursor(): Promise<void> {
    await this.ensureInit();
    if (this.index.startPageToken !== null) { this.index.startPageToken = null; await this.vault.saveIndex(this.index); }
  }

  updateSettings(settings: TriSyncSettings): void {
    this.settings = settings;
    this.ignoreMatcher = new IgnoreMatcher(settings.ignorePatterns);
    if (!this.initialized || !settings.vaultRootFolderId) return;
    if (this.index.vaultRootFolderId && this.index.vaultRootFolderId !== settings.vaultRootFolderId) {
      this.index = createEmptySyncIndex(settings.vaultRootFolderId);
      this.echoSuppressor.clear();
      void this.vault.saveIndex(this.index);
    } else {
      this.index.vaultRootFolderId = settings.vaultRootFolderId;
      this.index.folderMap[''] = settings.vaultRootFolderId;
    }
  }

  attachSignalBus(signalBus: ISignalBus | null): void {
    this.signalUnsub?.();
    this.signalUnsub = null;
    this.signalBus = signalBus;
    if (signalBus) this.signalUnsub = signalBus.subscribe((doc) => { void this.handleIncomingSignal(doc); });
  }

  setPaused(paused: boolean): void { this.paused = paused; this.setStatus(paused ? 'paused' : 'idle'); }
  isPaused(): boolean { return this.paused; }
  getStatus(): SyncStatusState { return this.status; }
  getLastSyncTime(): number { return this.lastSyncTime; }
  getActivityLog(): readonly SyncActivityEntry[] { return this.activityLog; }
  clearActivityLog(): void { this.activityLog.length = 0; }
  getConflicts(): readonly ConflictRecord[] { return this.conflicts; }
  getIndexSnapshot(): SyncIndex { return JSON.parse(JSON.stringify(this.index)) as SyncIndex; }
  getEchoSuppressor(): EchoSuppressor { return this.echoSuppressor; }
  dispose(): void { this.signalUnsub?.(); this.signalUnsub = null; this.echoSuppressor.clear(); }

  private setStatus(next: SyncStatusState): void {
    if (this.status !== next) { this.status = next; this.callbacks.onStatusChange?.(next); }
  }

  private async withSyncOp<T>(fn: () => Promise<T>, onError?: (err: unknown) => Promise<T | void> | T | void): Promise<T | void> {
    this.activeOps++;
    if (!this.paused && this.status !== 'auth-error') this.setStatus('syncing');
    let opErr: unknown;
    try {
      return await fn();
    } catch (err) {
      opErr = err;
      if (onError) return await onError(err);
      throw err;
    } finally {
      this.activeOps = Math.max(0, this.activeOps - 1);
      if (opErr instanceof AuthCircuitOpenError) this.setStatus('auth-error');
      else if (opErr && isNetworkError(opErr)) this.setStatus('offline');
      else if (this.activeOps === 0) {
        if (!opErr) this.lastSyncTime = this.now();
        if (!this.paused && this.status !== 'auth-error') this.setStatus('idle');
      }
    }
  }

  private log(level: SyncActivityEntry['level'], action: string, detail: string, path?: string, durationMs?: number): void {
    const entry: SyncActivityEntry = { timestamp: this.now(), level, action, path, detail, durationMs };
    this.activityLog.unshift(entry);
    if (this.activityLog.length > 250) this.activityLog.length = 250;
    this.callbacks.onActivity?.(entry);
  }

  private recordConflict(canonicalPath: string, conflictPath: string, reason: string): void {
    const rec: ConflictRecord = { timestamp: this.now(), canonicalPath, conflictPath, reason };
    this.conflicts.unshift(rec);
    if (this.conflicts.length > 100) this.conflicts.length = 100;
    this.log('conflict', 'conflict', `${reason} -> ${conflictPath}`, canonicalPath);
    this.callbacks.onConflict?.(rec);
  }

  private makeEntry(
    driveId: string, md5: string, size: number, isText: boolean,
    meta?: { createdTime?: string; modifiedTime?: string },
    extra?: { prevMd5?: string; localMtime?: number }
  ): FileIndexEntry {
    return {
      driveId, md5, mtime: this.now(), size, isText,
      createdTime: meta?.createdTime, modifiedTime: meta?.modifiedTime,
      ...(extra?.prevMd5 !== undefined ? { prevMd5: extra.prevMd5 } : {}),
      ...(extra?.localMtime !== undefined ? { localMtime: extra.localMtime } : {}),
    };
  }

  private clearFileBases(driveId: string): Promise<void[]> {
    return Promise.all([this.vault.deleteBase(driveId), this.vault.deletePrevBase(driveId)]);
  }

  private async removeTrackedFile(path: string, driveId: string): Promise<void> {
    delete this.index.files[path];
    await this.clearFileBases(driveId);
  }

  private pruneFolderMapPrefix(folderPath: string): void {
    const prefix = folderPath + '/';
    for (const fPath of Object.keys(this.index.folderMap)) {
      if (fPath === folderPath || fPath.startsWith(prefix)) delete this.index.folderMap[fPath];
    }
  }

  private async recordUploadMetadata(
    driveId: string, path: string, bytes: Uint8Array, md5: string, isText: boolean,
    meta: { createdTime?: string; modifiedTime?: string }, extra?: { prevMd5?: string; localMtime?: number }
  ): Promise<void> {
    await Promise.all([isText ? this.vault.writeBase(driveId, utf8Dec.decode(bytes)) : Promise.resolve(), this.vault.deletePrevBase(driveId)]);
    this.index.files[path] = this.makeEntry(driveId, md5, bytes.byteLength, isText, meta, extra);
  }

  private async applyRemoteRename(oldPath: string, newPath: string, driveId: string): Promise<boolean> {
    const entry = this.index.files[oldPath];
    if (!entry || entry.driveId !== driveId) return false;
    this.echoSuppressor.recordRename(oldPath, newPath);
    if (await this.vault.exists(oldPath)) await this.vault.renamePath(oldPath, newPath);
    delete this.index.files[oldPath];
    this.index.files[newPath] = entry;
    return true;
  }

  private async ensureLocalFolder(folderPath: string): Promise<void> {
    if (!(await this.vault.exists(folderPath))) {
      this.echoSuppressor.recordFolderCreate(folderPath);
      await this.vault.ensureFolder(folderPath);
    }
  }

  private reverseMap(record: Record<string, string | FileIndexEntry>): Map<string, string> {
    const map = new Map<string, string>();
    for (const [p, v] of Object.entries(record)) map.set(typeof v === 'string' ? v : v.driveId, p);
    return map;
  }

  private findIndexEntryByPath(rawPath: string): { path: string; entry: FileIndexEntry } | null {
    const norm = normalizePath(rawPath);
    if (Object.prototype.hasOwnProperty.call(this.index.files, norm)) return { path: norm, entry: this.index.files[norm] };
    if (this.vault.caseInsensitive) {
      const folded = foldPath(norm);
      for (const [p, entry] of Object.entries(this.index.files)) if (foldPath(p) === folded) return { path: p, entry };
    }
    return null;
  }

  private findCaseCollision(rawPath: string, incomingDriveId: string): { existingPath: string; existingEntry: FileIndexEntry } | null {
    if (!this.vault.caseInsensitive) return null;
    const norm = normalizePath(rawPath), folded = foldPath(norm);
    for (const [p, entry] of Object.entries(this.index.files)) {
      if (p !== norm && foldPath(p) === folded && entry.driveId !== incomingDriveId) return { existingPath: p, existingEntry: entry };
    }
    return null;
  }

  private async groupByPath(items: DriveFileMetadata[], resolve: (m: DriveFileMetadata) => Promise<string | null>, skipGoogleApps = false): Promise<Map<string, DriveFileMetadata[]>> {
    const map = new Map<string, DriveFileMetadata[]>();
    for (const item of items) {
      const rel = await resolve(item);
      if (!rel || this.ignoreMatcher.isIgnored(rel)) continue;
      if (skipGoogleApps && isGoogleAppFile(item.mimeType)) { this.log('warn', 'skip-google-doc', `Skipped Google Workspace file (${item.mimeType})`, rel); continue; }
      const arr = map.get(rel) ?? []; arr.push(item); map.set(rel, arr);
    }
    return map;
  }

  private groupByCaseBucket<T>(items: readonly T[], getPath: (item: T) => string): T[][] {
    if (!this.vault.caseInsensitive) return items.map((i) => [i]);
    const buckets = new Map<string, T[]>();
    for (const item of items) {
      const k = foldPath(getPath(item));
      const arr = buckets.get(k) ?? [];
      arr.push(item);
      buckets.set(k, arr);
    }
    return Array.from(buckets.values());
  }

  private async ensureRootFolder(): Promise<string> {
    const existingId = this.index.vaultRootFolderId || this.settings.vaultRootFolderId || undefined;
    if (existingId && this.index.folderMap[''] === existingId) return existingId;
    const resolved = await this.drive.ensureVaultRootFolder(this.settings.vaultName || 'ObsidianVault', existingId);
    this.index.vaultRootFolderId = resolved;
    this.index.folderMap[''] = resolved;
    if (this.settings.vaultRootFolderId !== resolved) {
      this.settings.vaultRootFolderId = resolved;
      await this.callbacks.onVaultRootFolderResolved?.(resolved);
    }
    return resolved;
  }

  private async ensureRemoteFolder(rawFolderPath: string): Promise<string> {
    const folderPath = normalizePath(rawFolderPath);
    if (!folderPath) return this.ensureRootFolder();
    if (this.index.folderMap[folderPath]) return this.index.folderMap[folderPath];
    const inflight = this.folderCreationInFlight.get(folderPath);
    if (inflight) return inflight;

    const task = (async () => {
      const parentId = await this.ensureRemoteFolder(dirname(folderPath));
      if (this.index.folderMap[folderPath]) return this.index.folderMap[folderPath];
      const name = basename(folderPath);
      const existing = await this.drive.findFolderByName(name, parentId);
      const id = existing && !existing.trashed ? existing.id : (await this.drive.createFolder(name, parentId)).id;
      this.index.folderMap[folderPath] = id;
      return id;
    })().finally(() => this.folderCreationInFlight.delete(folderPath));
    this.folderCreationInFlight.set(folderPath, task);
    return task;
  }

  private async emitSignals(items: OutgoingSignalItem[], options: { requiresDeltaSync?: boolean; immediate?: boolean } = {}): Promise<void> {
    if (!this.signalBus?.isConnected() || (items.length === 0 && !options.requiresDeltaSync)) return;
    try { await this.signalBus.publishChanges(items, options); }
    catch (err) { this.log('warn', 'signal-publish', `Signal publish skipped: ${String(err)}`); }
  }

  private isOversized(byteLength: number): boolean {
    return byteLength > (this.settings.maxAttachmentSizeMB || 50) * 1024 * 1024;
  }

  private enqueuePendingOp(op: Omit<PendingOperation, 'id' | 'createdAt'>): void {
    const path = normalizePath(op.path);
    this.index.pendingOps = this.index.pendingOps.filter((e) => !(e.path === path && e.kind === op.kind));
    this.index.pendingOps.push({ ...op, path, oldPath: op.oldPath ? normalizePath(op.oldPath) : undefined, id: generateUuid(), createdAt: this.now() });
  }

  private upsertDirtyRename(rec: DirtyRenameRecord): void {
    const idx = this.index.dirtyRenames.findIndex((r) => r.driveId === rec.driveId);
    if (idx !== -1) {
      if (this.index.dirtyRenames[idx].oldPath === rec.newPath) this.index.dirtyRenames.splice(idx, 1);
      else this.index.dirtyRenames[idx].newPath = rec.newPath;
      return;
    }
    this.index.dirtyRenames.push(rec);
  }

  async recoverDirtyRenames(): Promise<void> {
    await this.ensureInit();
    if (this.index.dirtyRenames.length === 0) return;

    const remaining: DirtyRenameRecord[] = [];
    for (const rec of [...this.index.dirtyRenames]) {
      try {
        const meta = await this.drive.getFileMetadata(rec.driveId);
        if (!meta || meta.trashed) continue;
        const targetParentId = await this.ensureRemoteFolder(dirname(rec.newPath));
        const targetName = basename(rec.newPath);
        const curParents = meta.parents ?? [];
        const moveParent = !curParents.includes(targetParentId);
        if (moveParent || meta.name !== targetName) {
          await this.drive.updateFileMetadata(rec.driveId, {
            name: meta.name !== targetName ? targetName : undefined,
            addParents: moveParent ? [targetParentId] : undefined,
            removeParents: moveParent && curParents.length > 0 ? curParents : undefined,
          });
        }
        if (rec.isFolder) {
          if (this.index.folderMap[rec.oldPath] === rec.driveId) this.remapIndexFolderPrefix(rec.oldPath, rec.newPath, rec.driveId);
          else this.index.folderMap[rec.newPath] = rec.driveId;
        } else {
          const entry = this.index.files[rec.oldPath];
          if (entry?.driveId === rec.driveId) { delete this.index.files[rec.oldPath]; this.index.files[rec.newPath] = entry; }
        }
        await this.emitSignals([{ id: rec.driveId, path: rec.newPath, oldPath: rec.oldPath, isFolder: rec.isFolder }]);
        this.log('info', 'recover-rename', `Recovered interrupted rename ${rec.oldPath} -> ${rec.newPath}`, rec.newPath);
      } catch (err) {
        if (isNetworkError(err)) remaining.push(rec);
        else this.log('warn', 'recover-rename', `Skipped dirty rename ${rec.oldPath}: ${String(err)}`);
      }
    }
    this.index.dirtyRenames = remaining;
    await this.vault.saveIndex(this.index);
  }

  private remapIndexFolderPrefix(oldFolderPath: string, newFolderPath: string, folderId: string): void {
    const oldNorm = normalizePath(oldFolderPath), newNorm = normalizePath(newFolderPath);
    const oldPref = oldNorm + '/', newPref = newNorm + '/';
    const remap = (p: string) => (p === oldNorm ? newNorm : p.startsWith(oldPref) ? newPref + p.slice(oldPref.length) : p);
    const nextFolders: Record<string, string> = {};
    for (const [k, v] of Object.entries(this.index.folderMap)) nextFolders[remap(k)] = v;
    nextFolders[newNorm] = folderId;
    this.index.folderMap = nextFolders;

    const nextFiles: Record<string, FileIndexEntry> = {};
    for (const [k, v] of Object.entries(this.index.files)) nextFiles[k.startsWith(oldPref) ? newPref + k.slice(oldPref.length) : k] = v;
    this.index.files = nextFiles;
  }

  async flushOfflineQueue(): Promise<void> {
    await this.ensureInit();
    await this.recoverDirtyRenames();
    if (this.index.pendingOps.length === 0) return;

    const ops = this.index.pendingOps.splice(0);
    await this.vault.saveIndex(this.index);
    for (let i = 0; i < ops.length; i++) {
      const op = ops[i];
      try {
        if (op.kind === 'upsert') { if (await this.vault.exists(op.path)) await this.handleLocalCreateOrModify(op.path); }
        else if (op.kind === 'delete') await this.executeRemoteTrashForLocalDelete(op.path, op.driveId, op.baseMd5);
        else if (op.oldPath) await this.handleLocalRename(op.oldPath, op.path, op.kind === 'folder-rename');
      } catch (err) {
        if (isNetworkError(err)) { this.index.pendingOps.unshift(...ops.slice(i)); await this.vault.saveIndex(this.index); throw err; }
        this.log('error', 'flush-queue', `Pending op ${op.kind} failed: ${String(err)}`, op.path);
      }
    }
  }

  async onResume(): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    try { await this.flushOfflineQueue(); await this.runDeltaSync(); }
    catch (err) { if (!(err instanceof AuthCircuitOpenError)) this.log('warn', 'resume-sync', `Resume sync deferred: ${String(err)}`); }
  }

  async handleLocalCreateOrModify(rawPath: string): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    const path = normalizePath(rawPath);
    if (!path || this.ignoreMatcher.isIgnored(path)) return;

    await this.pathMutex.runExclusive(path, async () => {
      if (!(await this.vault.exists(path))) return;
      const bytes = await this.vault.readBinary(path);
      const localMd5 = md5Bytes(bytes);
      if (this.echoSuppressor.consumeWrite(path, localMd5)) return;

      const existing = this.findIndexEntryByPath(path);
      if (existing && existing.path === path && existing.entry.md5 === localMd5) return;
      if (this.isOversized(bytes.byteLength)) {
        this.log('warn', 'skip-large', `Skipped file exceeding ${this.settings.maxAttachmentSizeMB} MB limit`, path);
        return;
      }

      const started = this.now();
      await this.withSyncOp(async () => {
        await this.uploadFileCore({ path, localBytes: bytes, localMd5, existingEntry: existing?.entry, existingPath: existing?.path, persistIndex: true });
        this.log('info', 'upload', `Uploaded (${bytes.byteLength} B)`, path, this.now() - started);
      }, async (err) => {
        if (isNetworkError(err)) {
          this.enqueuePendingOp({ kind: 'upsert', path });
          await this.vault.saveIndex(this.index);
          this.log('warn', 'offline-queue', 'Queued offline upload', path);
          return;
        }
        this.log('error', 'upload', `Upload failed: ${String(err)}`, path);
        throw err;
      });
    });
  }

  private async uploadFileCore(opts: {
    path: string; localBytes: Uint8Array; localMd5: string;
    existingEntry?: FileIndexEntry; existingPath?: string;
    deferSignal?: boolean; persistIndex?: boolean; localMtime?: number; skipPreflight?: boolean;
  }): Promise<OutgoingSignalItem | null> {
    const { path, localBytes, localMd5, existingEntry, existingPath, deferSignal, persistIndex, localMtime, skipPreflight } = opts;
    const isText = isTextSyncPath(path), mimeType = guessMimeType(path);
    const caseChanged = Boolean(existingPath && existingPath !== path);

    const finish = async (
      driveId: string, meta: { createdTime?: string; modifiedTime?: string },
      parentMd5: string, prevMd5?: string, oldPathForSignal?: string
    ): Promise<OutgoingSignalItem> => {
      if (isText) await this.vault.writeBase(driveId, utf8Dec.decode(localBytes));
      if (caseChanged && existingPath) delete this.index.files[existingPath];
      this.index.files[path] = this.makeEntry(driveId, localMd5, localBytes.byteLength, isText, meta, { prevMd5, localMtime });
      if (persistIndex) await this.vault.saveIndex(this.index);
      const sig: OutgoingSignalItem = { id: driveId, path, md5: localMd5, parentMd5, ...(oldPathForSignal ? { oldPath: oldPathForSignal } : {}) };
      if (!deferSignal) await this.emitSignals([sig]);
      return sig;
    };

    const createFresh = async (oldDriveId?: string): Promise<OutgoingSignalItem> => {
      const created = await this.drive.createFile({
        name: basename(path), parentId: await this.ensureRemoteFolder(dirname(path)), mimeType, content: localBytes,
        appProperties: { parentMd5: '', writer: this.settings.deviceId },
      });
      if (oldDriveId) await this.clearFileBases(oldDriveId);
      return finish(created.id, created, '');
    };

    if (!existingEntry) return createFresh();

    const remoteMeta = skipPreflight ? { id: existingEntry.driveId, trashed: true } as DriveFileMetadata : await this.drive.getFileMetadata(existingEntry.driveId);
    if (!remoteMeta) return createFresh(existingEntry.driveId);

    if (remoteMeta.trashed) {
      const updated = await this.drive.updateFileContent(existingEntry.driveId, {
        mimeType, content: localBytes, trashed: false, name: caseChanged ? basename(path) : undefined,
        appProperties: { parentMd5: existingEntry.md5, writer: this.settings.deviceId },
      });
      return finish(updated.id, { createdTime: existingEntry.createdTime, modifiedTime: updated.modifiedTime }, existingEntry.md5, existingEntry.md5);
    }

    if (remoteMeta.md5Checksum && remoteMeta.md5Checksum !== existingEntry.md5) {
      if (caseChanged && existingPath) { delete this.index.files[existingPath]; this.index.files[path] = existingEntry; }
      const [remoteBytes, baseText] = await Promise.all([
        this.drive.downloadFile(remoteMeta.id),
        isText ? this.vault.readBase(existingEntry.driveId) : Promise.resolve(null),
      ]);
      return this.resolveConflictOrMerge({ path, driveId: remoteMeta.id, baseText, localBytes, remoteBytes, remoteMeta, deferSignal });
    }

    const prevMd5 = existingEntry.md5;
    if (isText) {
      const oldBase = await this.vault.readBase(existingEntry.driveId);
      if (oldBase !== null) await this.vault.writePrevBase(existingEntry.driveId, oldBase);
    }
    const updated = await this.drive.updateFileContent(existingEntry.driveId, {
      mimeType, content: localBytes, name: caseChanged ? basename(path) : undefined,
      appProperties: { parentMd5: prevMd5, writer: this.settings.deviceId },
    });
    return finish(updated.id, { createdTime: existingEntry.createdTime, modifiedTime: updated.modifiedTime }, prevMd5, prevMd5, caseChanged ? existingPath : undefined);
  }

  async handleLocalDelete(rawPath: string): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    const path = normalizePath(rawPath);
    if (!path || this.ignoreMatcher.isIgnored(path) || this.echoSuppressor.consumeDelete(path)) return;

    await this.pathMutex.runExclusive(path, async () => {
      const match = this.findIndexEntryByPath(path);
      if (!match) return;
      await this.withSyncOp(
        () => this.executeRemoteTrashForLocalDelete(match.path, match.entry.driveId, match.entry.md5),
        async (err) => {
          if (isNetworkError(err)) {
            this.enqueuePendingOp({ kind: 'delete', path: match.path, driveId: match.entry.driveId, baseMd5: match.entry.md5 });
            await this.vault.saveIndex(this.index);
            this.log('warn', 'offline-queue', 'Queued offline delete', match.path);
            return;
          }
          this.log('error', 'delete', `Remote delete failed: ${String(err)}`, match.path);
          throw err;
        }
      );
    });
  }

  private async executeRemoteTrashForLocalDelete(path: string, driveId?: string, baseMd5?: string): Promise<void> {
    const entry = this.index.files[path];
    const targetId = driveId ?? entry?.driveId;
    const expectedMd5 = baseMd5 ?? entry?.md5;
    if (!targetId) return;

    const remoteMeta = await this.drive.getFileMetadata(targetId);
    if (remoteMeta && !remoteMeta.trashed && expectedMd5 && remoteMeta.md5Checksum && remoteMeta.md5Checksum !== expectedMd5) {
      const remoteBytes = await this.drive.downloadFile(targetId);
      await this.writeLocalEchoSuppressed(path, remoteBytes, remoteMeta.md5Checksum);
      await this.recordUploadMetadata(targetId, path, remoteBytes, remoteMeta.md5Checksum, isTextSyncPath(path), remoteMeta);
      await this.vault.saveIndex(this.index);
      this.log('info', 'edit-wins', 'Remote edit won over local delete — restored', path);
      return;
    }
    if (remoteMeta && !remoteMeta.trashed) await this.drive.trashFile(targetId);
    await this.removeTrackedFile(path, targetId);
    await this.vault.saveIndex(this.index);
    await this.emitSignals([{ id: targetId, path, trashed: true }]);
    this.log('info', 'delete', 'Trashed on Google Drive', path);
  }

  async handleLocalRename(rawOldPath: string, rawNewPath: string, isFolder: boolean): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    const oldPath = normalizePath(rawOldPath), newPath = normalizePath(rawNewPath);
    if (!oldPath || !newPath || oldPath === newPath || this.echoSuppressor.consumeRename(oldPath, newPath)) return;

    const oldIgn = this.ignoreMatcher.isIgnored(oldPath), newIgn = this.ignoreMatcher.isIgnored(newPath);
    if (oldIgn && newIgn) return;
    if (!oldIgn && newIgn) {
      if (isFolder) { this.echoSuppressor.recordFolderRename(oldPath, newPath); await this.handleLocalFolderDeletedOrIgnored(oldPath); }
      else await this.handleLocalDelete(oldPath);
      return;
    }
    if (oldIgn && !newIgn) {
      if (isFolder) { this.echoSuppressor.recordFolderRename(oldPath, newPath); await this.uploadFolderTree(newPath); }
      else await this.handleLocalCreateOrModify(newPath);
      return;
    }
    if (isFolder) this.echoSuppressor.recordFolderRename(oldPath, newPath);

    await this.pathMutex.runExclusive([oldPath, newPath], async () => {
      const driveId = isFolder ? this.index.folderMap[oldPath] : this.index.files[oldPath]?.driveId;
      const fileEntry = isFolder ? undefined : this.index.files[oldPath];
      if (!driveId) { await (isFolder ? this.uploadFolderTree(newPath) : this.handleLocalCreateOrModify(newPath)); return; }

      const applyRemap = () => {
        if (isFolder) this.remapIndexFolderPrefix(oldPath, newPath, driveId);
        else if (fileEntry) { delete this.index.files[oldPath]; this.index.files[newPath] = fileEntry; }
      };
      this.upsertDirtyRename({ oldPath, newPath, driveId, isFolder, startedAt: this.now() });
      await this.vault.saveIndex(this.index);

      await this.withSyncOp(async () => {
        const [oldParentId, newParentId] = await Promise.all([this.ensureRemoteFolder(dirname(oldPath)), this.ensureRemoteFolder(dirname(newPath))]);
        const moved = oldParentId !== newParentId;
        await this.drive.updateFileMetadata(driveId, {
          name: basename(newPath),
          addParents: moved ? [newParentId] : undefined,
          removeParents: moved ? [oldParentId] : undefined,
        });
        applyRemap();
        this.index.dirtyRenames = this.index.dirtyRenames.filter((r) => !(r.driveId === driveId && r.newPath === newPath));
        await this.vault.saveIndex(this.index);
        await this.emitSignals([isFolder ? { id: driveId, path: newPath, oldPath, isFolder: true } : { id: driveId, path: newPath, oldPath, md5: fileEntry?.md5 }]);
        this.log('info', isFolder ? 'folder-rename' : 'rename', `Renamed ${oldPath} -> ${newPath}`, newPath);
      }, async (err) => {
        if (isNetworkError(err)) {
          applyRemap();
          await this.vault.saveIndex(this.index);
          this.log('warn', 'offline-queue', `Recorded crash-safe rename ${oldPath} -> ${newPath}`, newPath);
          return;
        }
        this.log('error', isFolder ? 'folder-rename' : 'rename', `Rename failed: ${String(err)}`, newPath);
        throw err;
      });
    });
  }

  async handleLocalFolderCreate(rawFolderPath: string): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    const folderPath = normalizePath(rawFolderPath);
    if (!folderPath || this.ignoreMatcher.isIgnored(folderPath) || this.echoSuppressor.consumeFolderCreate(folderPath) || this.index.folderMap[folderPath]) return;

    await this.pathMutex.runExclusive(folderPath, async () => {
      if (this.index.folderMap[folderPath]) return;
      await this.withSyncOp(async () => {
        const folderId = await this.ensureRemoteFolder(folderPath);
        await this.vault.saveIndex(this.index);
        await this.emitSignals([{ id: folderId, path: folderPath, isFolder: true }]);
        this.log('info', 'folder-create', 'Created remote folder', folderPath);
      }, (err) => { if (!isNetworkError(err)) { this.log('error', 'folder-create', `Folder create failed: ${String(err)}`, folderPath); throw err; } });
    });
  }

  async handleLocalFolderDelete(rawFolderPath: string): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    const folderPath = normalizePath(rawFolderPath);
    if (!folderPath || this.ignoreMatcher.isIgnored(folderPath) || this.echoSuppressor.consumeDelete(folderPath)) return;

    await this.pathMutex.runExclusive(folderPath, () =>
      this.withSyncOp(
        () => this.handleLocalFolderDeletedOrIgnored(folderPath),
        (err) => { if (!isNetworkError(err)) { this.log('error', 'folder-delete', `Folder delete failed: ${String(err)}`, folderPath); throw err; } }
      )
    );
  }

  private async handleLocalFolderDeletedOrIgnored(oldFolderPath: string): Promise<void> {
    const folderId = this.index.folderMap[oldFolderPath];
    const descendants = Object.keys(this.index.files).filter((p) => p.startsWith(oldFolderPath + '/'));
    if (folderId) {
      try {
        await this.drive.trashFile(folderId);
        await this.emitSignals([{ id: folderId, path: oldFolderPath, trashed: true, isFolder: true }]);
      } catch (err) {
        if (isNetworkError(err)) {
          for (const p of descendants) { const e = this.index.files[p]; this.enqueuePendingOp({ kind: 'delete', path: p, driveId: e.driveId, baseMd5: e.md5 }); }
          await this.vault.saveIndex(this.index);
          return;
        }
        throw err;
      }
    }
    await this.taskPool.runAll(descendants, async (p) => { const e = this.index.files[p]; if (e) await this.removeTrackedFile(p, e.driveId); });
    this.pruneFolderMapPrefix(oldFolderPath);
    await this.vault.saveIndex(this.index);
  }

  private async uploadFolderTree(folderPath: string): Promise<void> {
    const prefix = folderPath + '/';
    const targets = (await this.vault.listFiles()).filter((f) => (f.path === folderPath || f.path.startsWith(prefix)) && !this.ignoreMatcher.isIgnored(f.path));
    await this.taskPool.runAll(targets, (f) => this.handleLocalCreateOrModify(f.path));
  }

  async handleIncomingSignal(doc: SignalDocument): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    if (doc.sender === this.settings.deviceId) return;

    const prevSeq = this.index.lastSeenSignalSeq;
    if (doc.pulseId) { if (this.index.lastSeenPulseId === doc.pulseId) return; }
    else if (doc.seq <= prevSeq) return;

    const commitCursor = async () => {
      if (doc.seq > this.index.lastSeenSignalSeq) this.index.lastSeenSignalSeq = doc.seq;
      if (doc.pulseId) this.index.lastSeenPulseId = doc.pulseId;
      await this.vault.saveIndex(this.index);
    };

    const newEntries = (doc.entries ?? []).filter((e) => e.seq > prevSeq).sort((a, b) => a.seq - b.seq);
    const overflowed = prevSeq > 0 && (doc.entries?.length ?? 0) >= SIGNAL_RING_BUFFER_SIZE && newEntries.length === (doc.entries?.length ?? 0);
    if (doc.seq <= prevSeq || doc.requiresDeltaSync || newEntries.length === 0 || overflowed || newEntries.some((e) => e.isFolder || e.oldPath || e.trashed)) {
      await this.runDeltaSync();
      await commitCursor();
      return;
    }

    const latestByPath = new Map<string, (typeof newEntries)[number]>();
    for (const e of newEntries) {
      const p = normalizePath(e.path);
      if (p && !this.ignoreMatcher.isIgnored(p)) latestByPath.set(p, e);
    }

    let needsImmediateDelta = false;
    await this.withSyncOp(async () => {
      const buckets = this.groupByCaseBucket(Array.from(latestByPath.entries()), ([p]) => p);
      await this.taskPool.runAll(buckets, async (bucket) => {
        for (const [normPath, entry] of bucket) {
          await this.pathMutex.runExclusive(normPath, async () => {
            const existing = this.index.files[normPath];
            if (existing && existing.driveId !== entry.id) { needsImmediateDelta = true; return; }
            if (existing?.driveId === entry.id && entry.md5 && existing.md5 === entry.md5) return;

            let bytes: Uint8Array;
            try { bytes = await this.drive.downloadFile(entry.id); } catch { needsImmediateDelta = true; return; }
            const downloadedMd5 = md5Bytes(bytes);
            if (entry.md5 && downloadedMd5 !== entry.md5) { needsImmediateDelta = true; return; }

            await this.applyRemoteFileLocked({
              id: entry.id, name: basename(normPath), mimeType: guessMimeType(normPath),
              md5Checksum: downloadedMd5, size: String(bytes.byteLength), trashed: false,
              modifiedTime: new Date(doc.updatedAt || this.now()).toISOString(),
              appProperties: { ...(entry.parentMd5 !== undefined ? { parentMd5: entry.parentMd5 } : {}), writer: doc.sender },
            }, normPath, bytes);
          });
        }
      });
      await this.vault.saveIndex(this.index);
    }, (err) => { this.log('warn', 'fast-path', `Fast-path pull fallback to delta sync: ${String(err)}`); needsImmediateDelta = true; });

    if (needsImmediateDelta || this.index.startPageToken) await this.runDeltaSync();
    await commitCursor();
  }

  async runDeltaSync(): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    if (this.deltaSyncPromise) { this.deltaSyncQueued = true; return this.deltaSyncPromise; }
    this.deltaSyncPromise = (async () => {
      do { this.deltaSyncQueued = false; await this.runDeltaSyncOnce(); } while (this.deltaSyncQueued && !this.paused);
    })().finally(() => { this.deltaSyncPromise = null; });
    return this.deltaSyncPromise;
  }

  private async runDeltaSyncOnce(): Promise<void> {
    await this.recoverDirtyRenames();
    if (this.index.pendingOps.length > 0) await this.flushOfflineQueue();
    if (!this.index.startPageToken) { await this.fullReconcile(); return; }

    await this.withSyncOp(async () => {
      const rootId = await this.ensureRootFolder();
      let pageToken: string | undefined = this.index.startPageToken!;
      let newStartPageToken: string | undefined;
      const latestByFileId = new Map<string, DriveChange>();
      while (pageToken) {
        const page = await this.drive.listChanges(pageToken);
        for (const ch of page.changes) latestByFileId.set(ch.fileId, ch);
        if (page.nextPageToken) pageToken = page.nextPageToken;
        else { newStartPageToken = page.newStartPageToken; pageToken = undefined; }
      }
      if (latestByFileId.size === 0) {
        if (newStartPageToken) { this.index.startPageToken = newStartPageToken; await this.vault.saveIndex(this.index); }
        return;
      }

      const folderMetaById = new Map<string, DriveFileMetadata>();
      const folderIdToOldPath = this.reverseMap(this.index.folderMap);
      for (const [fPath, fId] of Object.entries(this.index.folderMap)) {
        if (fPath) folderMetaById.set(fId, { id: fId, name: basename(fPath), mimeType: DRIVE_FOLDER_MIME, parents: [this.index.folderMap[dirname(fPath)] ?? rootId], trashed: false });
      }

      const folderChanges: DriveChange[] = [], fileChanges: DriveChange[] = [];
      for (const ch of latestByFileId.values()) {
        if (folderIdToOldPath.has(ch.fileId) || ch.file?.mimeType === DRIVE_FOLDER_MIME) {
          folderChanges.push(ch);
          if (ch.removed || ch.file?.trashed) folderMetaById.delete(ch.fileId);
          else if (ch.file) folderMetaById.set(ch.fileId, ch.file);
        } else fileChanges.push(ch);
      }

      const fetchedMissing = new Map<string, DriveFileMetadata | null>();
      const getFolderNode = async (id: string): Promise<DriveFileMetadata | null> => {
        if (folderMetaById.has(id)) return folderMetaById.get(id)!;
        if (fetchedMissing.has(id)) return fetchedMissing.get(id)!;
        let meta: DriveFileMetadata | null = null;
        try { meta = await this.drive.getFileMetadata(id); }
        catch (err) { if (isInaccessibleParent(err)) { fetchedMissing.set(id, null); return null; } throw err; }
        fetchedMissing.set(id, meta);
        if (meta && !meta.trashed && meta.mimeType === DRIVE_FOLDER_MIME) folderMetaById.set(meta.id, meta);
        return meta;
      };
      const resolvePath = (item: DriveFileMetadata) => walkAncestorPath(item, rootId, getFolderNode);

      // Pass 1: Folders
      const liveFoldersByPath = new Map<string, DriveFileMetadata[]>();
      const newlyDiscovered = new Set<string>();
      for (const ch of folderChanges) {
        if (ch.fileId === rootId) continue;
        const oldPath = folderIdToOldPath.get(ch.fileId);
        if (ch.removed || ch.file?.trashed) { if (oldPath) await this.handleRemoteFolderDeleted(oldPath, Boolean(ch.removed)); continue; }
        if (!ch.file) continue;
        const newPath = await resolvePath(ch.file);
        if (!newPath || this.ignoreMatcher.isIgnored(newPath)) { if (oldPath) await this.handleRemoteFolderDeleted(oldPath, false); continue; }

        const bucket = liveFoldersByPath.get(newPath) ?? [];
        bucket.push(ch.file);
        liveFoldersByPath.set(newPath, bucket);

        if (oldPath && oldPath !== newPath) {
          await this.pathMutex.runExclusive([oldPath, newPath], async () => {
            this.echoSuppressor.recordFolderRename(oldPath, newPath);
            if (await this.vault.exists(oldPath)) await this.vault.renamePath(oldPath, newPath);
            this.remapIndexFolderPrefix(oldPath, newPath, ch.file!.id);
            this.log('info', 'remote-folder-rename', `Remote folder renamed ${oldPath} -> ${newPath}`, newPath);
          });
        } else if (!oldPath) {
          newlyDiscovered.add(newPath);
          const exId = this.index.folderMap[newPath];
          if (exId && exId !== ch.file.id) {
            const exMeta = (await getFolderNode(exId)) ?? { id: exId, name: basename(newPath), mimeType: DRIVE_FOLDER_MIME };
            if (!exMeta.trashed) bucket.push(exMeta); else this.index.folderMap[newPath] = ch.file.id;
          } else this.index.folderMap[newPath] = ch.file.id;
        }
      }

      for (const fPath of Array.from(liveFoldersByPath.keys()).sort(byDepth)) {
        const unique = Array.from(new Map(liveFoldersByPath.get(fPath)!.map((c) => [c.id, c])).values());
        if (unique.length > 1) await this.deduplicateFolders(fPath, unique);
        else if (unique.length === 1) this.index.folderMap[fPath] = unique[0].id;
        await this.ensureLocalFolder(fPath);
      }

      if (newlyDiscovered.size > 0) {
        const scanned = new Set<string>();
        for (const fPath of Array.from(newlyDiscovered).sort(byDepth)) {
          const fId = this.index.folderMap[fPath];
          if (!fId || scanned.has(fId)) continue;
          scanned.add(fId);
          const subFolders: DriveFileMetadata[] = [];
          for (const item of await this.drive.listAllItems(fId)) {
            if (item.trashed) continue;
            if (item.mimeType === DRIVE_FOLDER_MIME) { scanned.add(item.id); folderMetaById.set(item.id, item); subFolders.push(item); }
            else if (!latestByFileId.has(item.id)) {
              const syn: DriveChange = { fileId: item.id, removed: false, file: item };
              latestByFileId.set(item.id, syn);
              fileChanges.push(syn);
            }
          }
          for (const sf of subFolders) {
            const sp = await resolvePath(sf);
            if (!sp || this.ignoreMatcher.isIgnored(sp)) continue;
            if (!this.index.folderMap[sp]) this.index.folderMap[sp] = sf.id;
            await this.ensureLocalFolder(sp);
          }
        }
      }

      // Pass 2: Files
      const driveIdToPath = this.reverseMap(this.index.files);
      const liveFilesByPath = new Map<string, DriveFileMetadata[]>();

      for (const ch of fileChanges) {
        const oldPath = driveIdToPath.get(ch.fileId);
        if (ch.removed) { if (oldPath) await this.pathMutex.runExclusive(oldPath, () => this.handleRemoteDeleteLocked(oldPath, ch.fileId, true)); continue; }
        if (!ch.file) continue;
        if (ch.file.trashed) {
          const target = oldPath ?? (await resolvePath(ch.file));
          if (target) await this.pathMutex.runExclusive(target, () => this.handleRemoteDeleteLocked(target, ch.fileId, false));
          continue;
        }
        const resolvedPath = await resolvePath(ch.file);
        if (!resolvedPath || this.ignoreMatcher.isIgnored(resolvedPath)) {
          if (oldPath) await this.pathMutex.runExclusive(oldPath, () => this.handleRemoteDeleteLocked(oldPath, ch.fileId, false));
          continue;
        }
        if (isGoogleAppFile(ch.file.mimeType)) { this.log('warn', 'skip-google-doc', `Skipped Google Workspace file (${ch.file.mimeType})`, resolvedPath); continue; }
        if (oldPath && oldPath !== resolvedPath && !(this.vault.caseInsensitive && oldPath === buildCaseConflictPath(resolvedPath, ch.fileId))) {
          await this.pathMutex.runExclusive([oldPath, resolvedPath], async () => {
            if (await this.applyRemoteRename(oldPath, resolvedPath, ch.fileId)) {
              driveIdToPath.set(ch.fileId, resolvedPath);
              this.log('info', 'remote-rename', `Remote renamed ${oldPath} -> ${resolvedPath}`, resolvedPath);
            }
          });
        }
        const list = liveFilesByPath.get(resolvedPath) ?? [];
        list.push(ch.file);
        liveFilesByPath.set(resolvedPath, list);
      }

      const sortedEntries = Array.from(liveFilesByPath.entries()).sort(([pA, cA], [pB, cB]) =>
        compareCaseOrder(this.vault.caseInsensitive, pA, pB, cA[0], cB[0])
      );
      await this.taskPool.runAll(this.groupByCaseBucket(sortedEntries, ([p]) => p), async (bucket) => {
        for (const [resolvedPath, incoming] of bucket) {
          await this.pathMutex.runExclusive(resolvedPath, async () => {
            const cands = [...incoming];
            const existing = this.index.files[resolvedPath];
            if (existing && !cands.some((f) => f.id === existing.driveId)) {
              const exMeta = await this.drive.getFileMetadata(existing.driveId);
              if (exMeta && !exMeta.trashed && (await resolvePath(exMeta)) === resolvedPath) cands.push(exMeta);
            }
            if (cands.length > 1) await this.deduplicateFilesAtPathLocked(resolvedPath, cands);
            else {
              const f = cands[0], cur = driveIdToPath.get(f.id);
              const eff = cur && this.vault.caseInsensitive && cur === buildCaseConflictPath(resolvedPath, f.id) ? cur : resolvedPath;
              await this.applyRemoteFileLocked(f, eff);
            }
          });
        }
      });

      if (newStartPageToken) this.index.startPageToken = newStartPageToken;
      await this.vault.saveIndex(this.index);
    }, (err) => { this.log('error', 'delta-sync', `Delta sync failed: ${String(err)}`); throw err; });
  }

  private async handleRemoteFolderDeleted(oldFolderPath: string, permanentlyRemoved: boolean): Promise<void> {
    const descendants = Object.keys(this.index.files).filter((p) => p.startsWith(oldFolderPath + '/'));
    await this.taskPool.runAll(descendants, (filePath) =>
      this.pathMutex.runExclusive(filePath, async () => {
        const e = this.index.files[filePath];
        if (e) await this.handleRemoteDeleteLocked(filePath, e.driveId, permanentlyRemoved);
      })
    );
    this.pruneFolderMapPrefix(oldFolderPath);
    this.echoSuppressor.recordDelete(oldFolderPath);
    await this.vault.removeEmptyFolder(oldFolderPath);
  }

  private async handleRemoteDeleteLocked(path: string, driveId: string, permanentlyRemoved: boolean): Promise<void> {
    const entry = this.index.files[path];
    if (!entry || entry.driveId !== driveId) return;
    if (!(await this.vault.exists(path))) { await this.removeTrackedFile(path, driveId); return; }

    const localBytes = await this.vault.readBinary(path);
    const localMd5 = md5Bytes(localBytes);
    if (localMd5 === entry.md5) {
      this.echoSuppressor.recordDelete(path);
      await this.vault.trashFile(path);
      await this.removeTrackedFile(path, driveId);
      this.log('info', 'remote-delete', 'Moved to .trash/ due to remote delete', path);
      return;
    }

    // Edit-Wins-Over-Delete: re-create (404/removed) or untrash+update (trashed)
    try {
      if (permanentlyRemoved) {
        await this.clearFileBases(driveId);
        await this.uploadFileCore({ path, localBytes, localMd5 });
        this.log('info', 'edit-wins', 'Re-created permanently removed file with local edits', path);
      } else {
        await this.uploadFileCore({ path, localBytes, localMd5, existingEntry: entry, skipPreflight: true });
        this.log('info', 'edit-wins', 'Untrashed and re-uploaded locally edited file', path);
      }
    } catch (err) {
      if (!permanentlyRemoved && (err as { status?: number })?.status === 404) {
        await this.handleRemoteDeleteLocked(path, driveId, true);
        return;
      }
      throw err;
    }
  }

  private async deduplicateFolders(folderPath: string, candidates: readonly DriveFileMetadata[]): Promise<DriveFileMetadata> {
    const { winner, losers } = electCanonical(candidates);
    this.index.folderMap[folderPath] = winner.id;
    if (losers.length === 0) return winner;

    const loserIds = new Set(losers.map((l) => l.id));
    const subtrees = await Promise.all(losers.map((l) => this.drive.listAllItems(l.id)));
    const children: Array<{ id: string; loserId: string }> = [];
    for (const items of subtrees) {
      for (const item of items) {
        const matched = !item.trashed ? item.parents?.find((p) => loserIds.has(p)) : undefined;
        if (matched) children.push({ id: item.id, loserId: matched });
      }
    }
    await this.taskPool.runAll(children, ({ id, loserId }) => this.drive.updateFileMetadata(id, { addParents: [winner.id], removeParents: [loserId] }));
    await this.taskPool.runAll(losers, async (loser) => {
      await this.drive.trashFile(loser.id);
      this.log('info', 'dedup-folder', `Deduplicated folder ${folderPath}: kept ${winner.id}, trashed ${loser.id}`, folderPath);
    });
    return winner;
  }

  private async deduplicateFilesAtPathLocked(path: string, candidates: readonly DriveFileMetadata[]): Promise<void> {
    const { winner, losers } = electCanonical(candidates);
    let winnerBytes = await this.drive.downloadFile(winner.id);
    let winnerMd5 = md5Bytes(winnerBytes);
    const isText = isTextSyncPath(path);

    for (const loser of losers) {
      const fresh = await this.drive.getFileMetadata(loser.id);
      if (!fresh || fresh.trashed) continue;
      if (fresh.md5Checksum === winnerMd5) { await this.drive.trashFile(fresh.id); continue; }
      const loserBytes = await this.drive.downloadFile(fresh.id);
      const loserMd5 = md5Bytes(loserBytes);
      if (loserMd5 === winnerMd5) { await this.drive.trashFile(fresh.id); continue; }

      const conflictPath = buildConflictPath(path, fresh.appProperties?.writer?.slice(0, 8) || fresh.id.slice(-6), fresh.createdTime ? new Date(fresh.createdTime) : new Date(0));
      let mergedCleanly = false;
      if (isText) {
        const res = merge3('', utf8Dec.decode(winnerBytes), utf8Dec.decode(loserBytes), { path, validateJson: isJsonPath(path) });
        if (res.status === 'clean' && res.merged !== undefined) {
          mergedCleanly = true;
          const mergedBytes = utf8Enc.encode(res.merged), mergedMd5 = md5Bytes(mergedBytes);
          if (mergedMd5 !== winnerMd5) {
            await this.drive.updateFileContent(winner.id, { mimeType: guessMimeType(path), content: mergedBytes, appProperties: { parentMd5: winnerMd5, writer: this.settings.deviceId } });
            winnerBytes = mergedBytes; winnerMd5 = mergedMd5;
          }
        }
      }
      if (!mergedCleanly && this.index.files[conflictPath]?.md5 !== loserMd5) {
        await this.emitSignals([await this.writeAndUploadConflictCopy(conflictPath, loserBytes)]);
        this.recordConflict(path, conflictPath, isText ? 'dual-create-collision' : 'binary-dual-create');
      }
      await this.drive.trashFile(fresh.id);
      this.log('info', 'dedup-file', `Deduplicated ${path}: kept ${winner.id}, trashed ${fresh.id}`, path);
    }
    await this.applyRemoteFileLocked({ ...winner, md5Checksum: winnerMd5, size: String(winnerBytes.byteLength) }, path, winnerBytes);
  }

  async fullReconcile(): Promise<void> {
    if (this.paused) return;
    await this.ensureInit();
    if (this.reconcilePromise) return this.reconcilePromise;

    this.reconcilePromise = (async () => {
      await this.recoverDirtyRenames();
      if (this.index.pendingOps.length > 0) await this.flushOfflineQueue();
      const started = this.now();
      const batchSignals: OutgoingSignalItem[] = [];

      await this.withSyncOp(async () => {
        const rootId = await this.ensureRootFolder();
        const tokenBefore = await this.drive.getStartPageToken();
        const [allRemoteItems, localFilesList, rawLocalFolders] = await Promise.all([
          this.drive.listAllItems(rootId), this.vault.listFiles(), this.vault.listFolders(),
        ]);

        const folderById = new Map<string, DriveFileMetadata>();
        const remoteFilesRaw: DriveFileMetadata[] = [];
        for (const item of allRemoteItems) {
          if (item.trashed) continue;
          if (item.mimeType === DRIVE_FOLDER_MIME) folderById.set(item.id, item);
          else remoteFilesRaw.push(item);
        }
        const resolvePath = (item: DriveFileMetadata) => walkAncestorPath(item, rootId, (id) => folderById.get(id) ?? null);
        const remoteFoldersByPath = await this.groupByPath(Array.from(folderById.values()).filter((f) => f.id !== rootId), resolvePath);
        this.index.folderMap = { '': rootId };
        for (const fPath of Array.from(remoteFoldersByPath.keys()).sort(byDepth)) {
          const cands = remoteFoldersByPath.get(fPath)!;
          if (cands.length > 1) {
            const winner = await this.deduplicateFolders(fPath, cands);
            const loserIds = new Set(cands.filter((c) => c.id !== winner.id).map((c) => c.id));
            for (const item of [...remoteFilesRaw, ...folderById.values()]) {
              if (item.parents) item.parents = item.parents.map((p) => (loserIds.has(p) ? winner.id : p));
            }
          } else this.index.folderMap[fPath] = cands[0].id;
          await this.ensureLocalFolder(fPath);
        }

        for (const lf of rawLocalFolders.map(normalizePath).filter((f) => f && !this.ignoreMatcher.isIgnored(f)).sort(byDepth)) {
          if (!this.index.folderMap[lf]) batchSignals.push({ id: await this.ensureRemoteFolder(lf), path: lf, isFolder: true });
        }

        const remoteFilesByPath = await this.groupByPath(remoteFilesRaw, resolvePath, true);

        const remoteCanonical = new Map<string, DriveFileMetadata>();
        for (const [fPath, cands] of remoteFilesByPath) {
          if (cands.length > 1) {
            await this.pathMutex.runExclusive(fPath, () => this.deduplicateFilesAtPathLocked(fPath, cands));
            const entry = this.index.files[fPath];
            if (entry) remoteCanonical.set(fPath, { ...electCanonical(cands).winner, md5Checksum: entry.md5 });
          } else remoteCanonical.set(fPath, cands[0]);
        }

        const localByPath = new Map<string, { path: string; size: number; mtime: number }>();
        for (const lf of localFilesList) if (!this.ignoreMatcher.isIgnored(lf.path) && !this.isOversized(lf.size)) localByPath.set(lf.path, lf);

        const driveIdToRemotePath = new Map<string, string>();
        for (const [rPath, rMeta] of remoteCanonical) driveIdToRemotePath.set(rMeta.id, rPath);
        for (const [idxPath, entry] of Object.entries({ ...this.index.files })) {
          const rPath = driveIdToRemotePath.get(entry.driveId);
          if (rPath && rPath !== idxPath && !(this.vault.caseInsensitive && idxPath === buildCaseConflictPath(rPath, entry.driveId)) && !localByPath.has(rPath) && localByPath.has(idxPath)) {
            await this.applyRemoteRename(idxPath, rPath, entry.driveId);
            const lf = localByPath.get(idxPath)!;
            localByPath.delete(idxPath); localByPath.set(rPath, { ...lf, path: rPath });
          }
        }

        const allPaths = Array.from(new Set([...Object.keys(this.index.files), ...localByPath.keys(), ...remoteCanonical.keys()])).sort((a, b) =>
          compareCaseOrder(this.vault.caseInsensitive, a, b, remoteCanonical.get(a), remoteCanonical.get(b))
        );

        await this.taskPool.runAll(this.groupByCaseBucket(allPaths, (p) => p), async (bucket) => {
          for (const path of bucket) {
            await this.pathMutex.runExclusive(path, async () => {
              const idx = this.index.files[path], localInfo = localByPath.get(path), remoteMeta = remoteCanonical.get(path);
              const inIndex = Boolean(idx), inLocal = Boolean(localInfo), inRemote = Boolean(remoteMeta);

              if (!inIndex && inLocal && !inRemote) {
                const bytes = await this.vault.readBinary(path);
                const sig = await this.uploadFileCore({ path, localBytes: bytes, localMd5: md5Bytes(bytes), deferSignal: true, localMtime: localInfo!.mtime });
                if (sig) batchSignals.push(sig);
              } else if (!inIndex && inRemote && remoteMeta) {
                await this.applyRemoteFileLocked(remoteMeta, path, undefined, batchSignals);
              } else if (inIndex && inLocal && inRemote && remoteMeta && localInfo) {
                if (localInfo.mtime > 0 && idx.localMtime === localInfo.mtime && localInfo.size === idx.size && idx.driveId === remoteMeta.id && remoteMeta.md5Checksum === idx.md5) return;
                const localBytes = await this.vault.readBinary(path), localMd5 = md5Bytes(localBytes), remoteMd5 = remoteMeta.md5Checksum ?? '';
                if (localMd5 === remoteMd5) {
                  const prevId = idx.driveId;
                  this.index.files[path] = { ...idx, driveId: remoteMeta.id, md5: localMd5, size: localBytes.byteLength, localMtime: localInfo.mtime, modifiedTime: remoteMeta.modifiedTime, createdTime: remoteMeta.createdTime };
                  if (prevId !== remoteMeta.id) await this.vault.deleteBase(prevId);
                  if (isTextSyncPath(path) && (await this.vault.readBase(remoteMeta.id)) === null) await this.vault.writeBase(remoteMeta.id, utf8Dec.decode(localBytes));
                } else if (localMd5 !== idx.md5 && remoteMd5 === idx.md5) {
                  const sig = await this.uploadFileCore({ path, localBytes, localMd5, existingEntry: { ...idx, driveId: remoteMeta.id }, deferSignal: true, localMtime: localInfo.mtime });
                  if (sig) batchSignals.push(sig);
                } else {
                  await this.applyRemoteFileLocked(remoteMeta, path, undefined, batchSignals);
                }
              } else if (inIndex && !inLocal && inRemote && remoteMeta) {
                if (remoteMeta.md5Checksum === idx.md5) {
                  await this.drive.trashFile(remoteMeta.id);
                  await this.removeTrackedFile(path, idx.driveId);
                  batchSignals.push({ id: remoteMeta.id, path, trashed: true });
                  this.log('info', 'reconcile-delete', 'Trashed remotely (deleted locally offline)', path);
                } else {
                  await this.applyRemoteFileLocked(remoteMeta, path, undefined, batchSignals);
                  this.log('info', 'edit-wins', 'Restored remotely edited file over local offline delete', path);
                }
              } else if (inIndex && inLocal && !inRemote) {
                if (this.vault.caseInsensitive && driveIdToRemotePath.has(idx.driveId)) {
                  const liveMeta = remoteCanonical.get(driveIdToRemotePath.get(idx.driveId)!);
                  if (liveMeta) { await this.applyRemoteFileLocked(liveMeta, path, undefined, batchSignals); return; }
                }
                const localBytes = await this.vault.readBinary(path), localMd5 = md5Bytes(localBytes);
                if (localMd5 === idx.md5) {
                  this.echoSuppressor.recordDelete(path);
                  await this.vault.trashFile(path);
                  await this.removeTrackedFile(path, idx.driveId);
                  this.log('info', 'reconcile-delete', 'Trashed locally (deleted remotely)', path);
                } else {
                  const sig = await this.uploadFileCore({ path, localBytes, localMd5, existingEntry: idx, deferSignal: true });
                  if (sig) batchSignals.push(sig);
                  this.log('info', 'edit-wins', 'Re-uploaded locally edited file over remote delete', path);
                }
              } else if (inIndex && !inLocal && !inRemote) {
                await this.removeTrackedFile(path, idx.driveId);
              }
            });
          }
        });

        if (!this.index.startPageToken) this.index.startPageToken = tokenBefore;
        await this.vault.saveIndex(this.index);
        if (batchSignals.length > 0) await this.emitSignals(batchSignals, { requiresDeltaSync: batchSignals.length > SIGNAL_RING_BUFFER_SIZE, immediate: true });
        this.log('info', 'reconcile', `Reconciled ${allPaths.length} paths (${batchSignals.length} changes)`, undefined, this.now() - started);
      }, (err) => { this.log('error', 'reconcile', `Full reconcile failed: ${String(err)}`); throw err; });
    })().finally(() => { this.reconcilePromise = null; });
    return this.reconcilePromise;
  }

  private async applyRemoteFileLocked(
    remoteMeta: DriveFileMetadata, targetPath: string, preDownloadedBytes?: Uint8Array, batchSignals?: OutgoingSignalItem[]
  ): Promise<void> {
    let localPath = normalizePath(targetPath);
    const collision = this.findCaseCollision(localPath, remoteMeta.id);
    if (collision) {
      const disambiguated = buildCaseConflictPath(localPath, remoteMeta.id);
      this.log('warn', 'case-collision', `APFS case collision with ${collision.existingPath}; storing as ${disambiguated}`, localPath);
      localPath = disambiguated;
    }

    if (this.vault.isActiveEditorFile(localPath) && this.activeEditorDeferMs > 0) {
      const lastEdit = this.vault.getLastActiveEditTime(localPath);
      const elapsed = this.now() - lastEdit;
      if (lastEdit > 0 && elapsed < this.activeEditorDeferMs) await this.sleep(this.activeEditorDeferMs - elapsed);
    }

    const existing = this.index.files[localPath];
    if (existing && existing.driveId !== remoteMeta.id) {
      const fresh = await this.drive.getFileMetadata(remoteMeta.id);
      if (!fresh || fresh.trashed) return;
    }

    const isText = isTextSyncPath(localPath);
    if (!(await this.vault.exists(localPath))) {
      if (existing?.driveId === remoteMeta.id && remoteMeta.md5Checksum && remoteMeta.md5Checksum === existing.md5) return;
      const remoteBytes = preDownloadedBytes ?? (await this.drive.downloadFile(remoteMeta.id));
      const remoteMd5 = remoteMeta.md5Checksum || md5Bytes(remoteBytes);
      await this.writeLocalEchoSuppressed(localPath, remoteBytes, remoteMd5);
      await this.recordUploadMetadata(remoteMeta.id, localPath, remoteBytes, remoteMd5, isText, remoteMeta);
      this.log('info', 'download', `Downloaded (${remoteBytes.byteLength} B)`, localPath);
      return;
    }

    const localBytes = await this.vault.readBinary(localPath), localMd5 = md5Bytes(localBytes), remoteMd5Hint = remoteMeta.md5Checksum;
    const adoptIdentical = async (md5: string) => {
      let chosenId = remoteMeta.id;
      let chosenMeta: { createdTime?: string; modifiedTime?: string } = { createdTime: remoteMeta.createdTime ?? existing?.createdTime, modifiedTime: remoteMeta.modifiedTime ?? existing?.modifiedTime };
      if (existing && existing.driveId !== remoteMeta.id) {
        const exMeta = await this.drive.getFileMetadata(existing.driveId);
        if (exMeta && !exMeta.trashed) {
          const inc = remoteMeta.createdTime ? remoteMeta : (await this.drive.getFileMetadata(remoteMeta.id)) ?? remoteMeta;
          const { winner, losers } = electCanonical([exMeta, inc]);
          chosenId = winner.id; chosenMeta = winner;
          await Promise.all(losers.map((l) => this.drive.trashFile(l.id)));
        }
      }
      this.index.files[localPath] = { ...existing, ...this.makeEntry(chosenId, md5, localBytes.byteLength, isText, chosenMeta) };
      if (isText && (await this.vault.readBase(chosenId)) === null) await this.vault.writeBase(chosenId, utf8Dec.decode(localBytes));
    };

    if (remoteMd5Hint && localMd5 === remoteMd5Hint) { await adoptIdentical(localMd5); return; }

    const remoteParentMd5 = remoteMeta.appProperties?.parentMd5;
    const isSiblingOverwrite = Boolean(
      existing?.prevMd5 && remoteParentMd5 && remoteParentMd5 === existing.prevMd5 &&
      remoteMd5Hint !== existing.md5 && remoteMeta.appProperties?.writer !== this.settings.deviceId
    );
    const remoteBytes = preDownloadedBytes ?? (await this.drive.downloadFile(remoteMeta.id));
    const remoteMd5 = remoteMd5Hint || md5Bytes(remoteBytes);
    if (localMd5 === remoteMd5) { await adoptIdentical(localMd5); return; }

    if (!isSiblingOverwrite && existing && localMd5 === existing.md5) {
      await this.writeLocalEchoSuppressed(localPath, remoteBytes, remoteMd5);
      await this.recordUploadMetadata(remoteMeta.id, localPath, remoteBytes, remoteMd5, isText, remoteMeta);
      this.log('info', 'download', `Updated from remote (${remoteBytes.byteLength} B)`, localPath);
      return;
    }

    let baseText: string | null = null;
    if (isText) {
      if (isSiblingOverwrite && existing) {
        baseText = await this.vault.readPrevBase(existing.driveId);
        this.log('warn', 'sibling-race', `Detected TOCTOU sibling overwrite (parentMd5=${remoteParentMd5}); merging with prevBase`, localPath);
      } else baseText = existing ? await this.vault.readBase(existing.driveId) : '';
    }

    const sig = await this.resolveConflictOrMerge({
      path: localPath, driveId: remoteMeta.id, baseText, localBytes, remoteBytes, remoteMeta, deferSignal: Boolean(batchSignals),
    });
    if (sig && batchSignals) batchSignals.push(sig);
  }

  private async resolveConflictOrMerge(params: {
    path: string; driveId: string; baseText: string | null;
    localBytes: Uint8Array; remoteBytes: Uint8Array; remoteMeta: DriveFileMetadata; deferSignal?: boolean;
  }): Promise<OutgoingSignalItem | null> {
    const { path, driveId, baseText, localBytes, remoteBytes, remoteMeta, deferSignal } = params;
    const isText = isTextSyncPath(path), isJson = isJsonPath(path);
    const remoteMd5 = remoteMeta.md5Checksum || md5Bytes(remoteBytes);
    let reason = 'binary-conflict', keepRemote = true;

    if (isText) {
      const localText = utf8Dec.decode(localBytes), remoteText = utf8Dec.decode(remoteBytes);
      const res = merge3(baseText, localText, remoteText, { path, validateJson: isJson });
      if (res.status === 'clean' && res.merged !== undefined) {
        const mergedBytes = utf8Enc.encode(res.merged), mergedMd5 = md5Bytes(mergedBytes);
        await this.writeLocalEchoSuppressed(path, mergedBytes, mergedMd5);
        let modifiedTime = remoteMeta.modifiedTime;
        if (mergedMd5 !== remoteMd5) {
          modifiedTime = (await this.drive.updateFileContent(driveId, {
            mimeType: guessMimeType(path), content: mergedBytes, appProperties: { parentMd5: remoteMd5, writer: this.settings.deviceId },
          })).modifiedTime;
        }
        await this.recordUploadMetadata(driveId, path, mergedBytes, mergedMd5, true, { createdTime: remoteMeta.createdTime, modifiedTime });
        await this.vault.saveIndex(this.index);
        const sig: OutgoingSignalItem = { id: driveId, path, md5: mergedMd5, parentMd5: remoteMd5 };
        if (!deferSignal && mergedMd5 !== remoteMd5) await this.emitSignals([sig]);
        this.log('info', 'auto-merge', 'Clean 3-way merge succeeded', path);
        return mergedMd5 !== remoteMd5 ? sig : null;
      }
      reason = res.reason ?? 'overlap';
      if (isJson && !isValidJson(remoteText) && isValidJson(localText)) keepRemote = false;
    }

    const conflictPath = buildConflictPath(path, this.settings.deviceName, new Date(this.now()));
    const canonicalBytes = keepRemote ? remoteBytes : localBytes;
    const conflictBytes = keepRemote ? localBytes : remoteBytes;
    const canonicalMd5 = keepRemote ? remoteMd5 : md5Bytes(localBytes);
    let modifiedTime = remoteMeta.modifiedTime;

    if (keepRemote) await this.writeLocalEchoSuppressed(path, canonicalBytes, canonicalMd5);
    else {
      modifiedTime = (await this.drive.updateFileContent(driveId, {
        mimeType: guessMimeType(path), content: canonicalBytes, appProperties: { parentMd5: remoteMd5, writer: this.settings.deviceId },
      })).modifiedTime;
    }
    await this.recordUploadMetadata(driveId, path, canonicalBytes, canonicalMd5, isText, { createdTime: remoteMeta.createdTime, modifiedTime });

    const conflictSig = await this.writeAndUploadConflictCopy(conflictPath, conflictBytes);
    await this.vault.saveIndex(this.index);
    this.recordConflict(path, conflictPath, reason);
    const sigs: OutgoingSignalItem[] = keepRemote ? [conflictSig] : [{ id: driveId, path, md5: canonicalMd5, parentMd5: remoteMd5 }, conflictSig];
    if (!deferSignal) await this.emitSignals(sigs);
    return sigs[0];
  }

  private async writeAndUploadConflictCopy(conflictPath: string, bytes: Uint8Array): Promise<OutgoingSignalItem> {
    const md5 = md5Bytes(bytes), isText = isTextSyncPath(conflictPath);
    await this.writeLocalEchoSuppressed(conflictPath, bytes, md5);
    const created = await this.drive.createFile({
      name: basename(conflictPath), parentId: await this.ensureRemoteFolder(dirname(conflictPath)),
      mimeType: guessMimeType(conflictPath), content: bytes, appProperties: { parentMd5: '', writer: this.settings.deviceId },
    });
    if (isText) await this.vault.writeBase(created.id, utf8Dec.decode(bytes));
    this.index.files[conflictPath] = this.makeEntry(created.id, md5, bytes.byteLength, isText, created);
    return { id: created.id, path: conflictPath, md5, parentMd5: '' };
  }

  private async writeLocalEchoSuppressed(path: string, bytes: Uint8Array, knownMd5?: string): Promise<void> {
    this.echoSuppressor.recordWrite(path, knownMd5 ?? md5Bytes(bytes));
    if (isTextSyncPath(path)) {
      try { await this.vault.writeText(path, utf8DecStrict.decode(bytes)); return; } catch { /* invalid UTF-8 -> binary */ }
    }
    await this.vault.writeBinary(path, bytes);
  }
}
