import type { App, TAbstractFile, TFile, TFolder } from 'obsidian';
import { createEmptySyncIndex, type SyncIndex } from '../types';
import { dirname, foldPath, isTextSyncPath, normalizePath } from './ignore';

export interface VaultFileInfo {
  path: string;
  rawPath: string;
  mtime: number;
  size: number;
}

export interface IVaultAdapter {
  readonly caseInsensitive: boolean;
  listFiles(): Promise<VaultFileInfo[]>;
  listFolders(): Promise<string[]>;
  exists(path: string): Promise<boolean>;
  findExistingPath(path: string): Promise<string | null>;
  readBinary(path: string): Promise<Uint8Array>;
  readText(path: string): Promise<string>;
  writeBinary(path: string, data: Uint8Array): Promise<void>;
  writeText(path: string, content: string): Promise<void>;
  trashFile(path: string): Promise<void>;
  renamePath(oldPath: string, newPath: string): Promise<void>;
  ensureFolder(folderPath: string): Promise<void>;
  removeEmptyFolder(folderPath: string): Promise<void>;
  isActiveEditorFile(path: string): boolean;
  getLastActiveEditTime(path: string): number;
  loadIndex(): Promise<SyncIndex>;
  saveIndex(index: SyncIndex): Promise<void>;
  readBase(driveId: string): Promise<string | null>;
  writeBase(driveId: string, content: string): Promise<void>;
  deleteBase(driveId: string): Promise<void>;
  readPrevBase(driveId: string): Promise<string | null>;
  writePrevBase(driveId: string, content: string): Promise<void>;
  deletePrevBase(driveId: string): Promise<void>;
}

const isTFile = (f: TAbstractFile | null | undefined): f is TFile => Boolean(f && typeof (f as TFile).extension === 'string');
const isTFolder = (f: TAbstractFile | null | undefined): f is TFolder => Boolean(f && Array.isArray((f as TFolder).children));
const sanitizeBaseId = (driveId: string) => driveId.replace(/[^a-zA-Z0-9_-]/g, '_');

interface MarkdownViewLike { file?: TFile | null; save?: () => Promise<void>; }

export class ObsidianVaultAdapter implements IVaultAdapter {
  readonly caseInsensitive: boolean;
  private readonly pluginDir: string;
  private readonly indexPath: string;
  private readonly basesDir: string;
  private readonly lastActiveEditByPath = new Map<string, number>();
  private saveIndexTail: Promise<void> = Promise.resolve();
  private privateDirsReady = false;
  private lookupCache: { at: number; count: number; nfc: Map<string, TAbstractFile>; folded: Map<string, TAbstractFile> } | null = null;
  private onTempRenameHop?: (oldPath: string, tempPath: string, newPath: string) => void;

  constructor(
    private readonly app: App,
    options: { pluginId?: string; caseInsensitive?: boolean; onTempRenameHop?: (o: string, t: string, n: string) => void } = {}
  ) {
    const configDir = normalizePath(this.app.vault.configDir || '.obsidian');
    this.pluginDir = `${configDir}/plugins/${options.pluginId ?? 'obsidian-trisync'}`;
    this.indexPath = `${this.pluginDir}/sync-index.json`;
    this.basesDir = `${this.pluginDir}/bases`;
    this.caseInsensitive = options.caseInsensitive ?? true;
    this.onTempRenameHop = options.onTempRenameHop;
  }

  private key(p: string): string { return this.caseInsensitive ? foldPath(p) : normalizePath(p); }
  private invalidateLookup(): void { this.lookupCache = null; }

  setTempRenameHopCallback(cb: (oldPath: string, tempPath: string, newPath: string) => void): void {
    this.onTempRenameHop = cb;
  }

  recordActiveEditorEdit(rawPath: string, timestamp = Date.now()): void {
    this.lastActiveEditByPath.set(this.key(rawPath), timestamp);
  }

  isActiveEditorFile(rawPath: string): boolean {
    const active = this.app.workspace.getActiveFile();
    return Boolean(active && this.key(active.path) === this.key(rawPath));
  }

  getLastActiveEditTime(rawPath: string): number {
    return this.lastActiveEditByPath.get(this.key(rawPath)) ?? 0;
  }

  /** Fast O(1) exact/NFD lookup with short-lived indexed fallback (avoids O(N^2) on large vaults). */
  private resolveAbstractFile(rawPath: string): TAbstractFile | null {
    const nfc = normalizePath(rawPath);
    if (!nfc) return null;
    const exact = this.app.vault.getAbstractFileByPath(nfc);
    if (exact) return exact;
    const nfd = nfc.normalize('NFD');
    if (nfd !== nfc) {
      const nfdHit = this.app.vault.getAbstractFileByPath(nfd);
      if (nfdHit) return nfdHit;
    }
    const all = this.app.vault.getAllLoadedFiles();
    const now = Date.now();
    if (!this.lookupCache || this.lookupCache.count !== all.length || now - this.lookupCache.at > 250) {
      const nfcMap = new Map<string, TAbstractFile>();
      const foldedMap = new Map<string, TAbstractFile>();
      for (const f of all) {
        const norm = normalizePath(f.path);
        nfcMap.set(norm, f);
        if (this.caseInsensitive) foldedMap.set(foldPath(norm), f);
      }
      this.lookupCache = { at: now, count: all.length, nfc: nfcMap, folded: foldedMap };
    }
    return this.lookupCache.nfc.get(nfc) ?? (this.caseInsensitive ? this.lookupCache.folded.get(foldPath(nfc)) ?? null : null);
  }

  private async flushOpenEditorForPath(rawPath: string): Promise<void> {
    if (!isTextSyncPath(rawPath)) return;
    const target = this.key(rawPath);
    for (const leaf of this.app.workspace.getLeavesOfType('markdown')) {
      const view = leaf.view as unknown as MarkdownViewLike;
      if (view?.file && typeof view.save === 'function' && this.key(view.file.path) === target) {
        try { await view.save(); } catch { /* best-effort flush */ }
      }
    }
  }

  async listFiles(): Promise<VaultFileInfo[]> {
    return this.app.vault.getFiles().map((f) => ({
      path: normalizePath(f.path),
      rawPath: f.path,
      mtime: f.stat.mtime,
      size: f.stat.size,
    }));
  }

  async listFolders(): Promise<string[]> {
    const folders: string[] = [];
    for (const f of this.app.vault.getAllLoadedFiles()) {
      if (isTFolder(f) && f.path && f.path !== '/') folders.push(normalizePath(f.path));
    }
    return folders;
  }

  async exists(rawPath: string): Promise<boolean> {
    return Boolean(this.resolveAbstractFile(rawPath)) || this.app.vault.adapter.exists(normalizePath(rawPath));
  }

  async findExistingPath(rawPath: string): Promise<string | null> {
    const found = this.resolveAbstractFile(rawPath);
    return found ? normalizePath(found.path) : null;
  }

  async readBinary(rawPath: string): Promise<Uint8Array> {
    await this.flushOpenEditorForPath(rawPath);
    const abs = this.resolveAbstractFile(rawPath);
    const buf = isTFile(abs)
      ? await this.app.vault.readBinary(abs)
      : await this.app.vault.adapter.readBinary(normalizePath(rawPath));
    return new Uint8Array(buf);
  }

  async readText(rawPath: string): Promise<string> {
    await this.flushOpenEditorForPath(rawPath);
    const abs = this.resolveAbstractFile(rawPath);
    return isTFile(abs) ? this.app.vault.read(abs) : this.app.vault.adapter.read(normalizePath(rawPath));
  }

  async ensureFolder(folderPath: string): Promise<void> {
    const norm = normalizePath(folderPath);
    if (!norm) return;
    let cur = '';
    for (const part of norm.split('/')) {
      cur = cur ? `${cur}/${part}` : part;
      if (!this.resolveAbstractFile(cur)) {
        try { await this.app.vault.createFolder(cur); this.invalidateLookup(); } catch { /* exists */ }
      }
    }
  }

  private async prepareWrite(rawPath: string): Promise<{ norm: string; abs: TAbstractFile | null }> {
    const norm = normalizePath(rawPath);
    const parent = dirname(norm);
    if (parent) await this.ensureFolder(parent);
    return { norm, abs: this.resolveAbstractFile(norm) };
  }

  async writeBinary(rawPath: string, data: Uint8Array): Promise<void> {
    const { norm, abs } = await this.prepareWrite(rawPath);
    const exactBuf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength) as ArrayBuffer;
    if (isTFile(abs)) await this.app.vault.modifyBinary(abs, exactBuf);
    else { await this.app.vault.createBinary(norm, exactBuf); this.invalidateLookup(); }
  }

  async writeText(rawPath: string, content: string): Promise<void> {
    const { norm, abs } = await this.prepareWrite(rawPath);
    if (isTFile(abs)) await this.app.vault.process(abs, () => content);
    else { await this.app.vault.create(norm, content); this.invalidateLookup(); }
  }

  async trashFile(rawPath: string): Promise<void> {
    const abs = this.resolveAbstractFile(rawPath);
    if (abs) { await this.app.vault.trash(abs, false); this.invalidateLookup(); }
  }

  async renamePath(rawOldPath: string, rawNewPath: string): Promise<void> {
    const oldNorm = normalizePath(rawOldPath);
    const newNorm = normalizePath(rawNewPath);
    if (oldNorm === newNorm) return;
    const abs = this.resolveAbstractFile(oldNorm);
    if (!abs) return;
    const newParent = dirname(newNorm);
    if (newParent) await this.ensureFolder(newParent);
    try {
      await this.app.vault.rename(abs, newNorm);
      this.invalidateLookup();
    } catch (err) {
      if (foldPath(oldNorm) === foldPath(newNorm)) {
        const tempPath = `${newNorm}.trisync-case-${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
        this.onTempRenameHop?.(oldNorm, tempPath, newNorm);
        await this.app.vault.rename(abs, tempPath);
        this.invalidateLookup();
        await this.app.vault.rename(this.resolveAbstractFile(tempPath) ?? abs, newNorm);
        this.invalidateLookup();
        return;
      }
      throw err;
    }
  }

  async removeEmptyFolder(folderPath: string): Promise<void> {
    const abs = this.resolveAbstractFile(folderPath);
    if (isTFolder(abs) && abs.children.length === 0) {
      try { await this.app.vault.trash(abs, false); this.invalidateLookup(); } catch { /* best-effort */ }
    }
  }

  private async ensurePrivateDirs(): Promise<void> {
    if (this.privateDirsReady) return;
    const adapter = this.app.vault.adapter;
    if (!(await adapter.exists(this.pluginDir))) await adapter.mkdir(this.pluginDir);
    if (!(await adapter.exists(this.basesDir))) await adapter.mkdir(this.basesDir);
    this.privateDirsReady = true;
  }

  async loadIndex(): Promise<SyncIndex> {
    const adapter = this.app.vault.adapter;
    try {
      if (await adapter.exists(this.indexPath)) {
        const p = JSON.parse(await adapter.read(this.indexPath)) as Partial<SyncIndex>;
        return {
          ...createEmptySyncIndex(p.vaultRootFolderId ?? null),
          ...p,
          folderMap: p.folderMap ?? {},
          files: p.files ?? {},
          pendingOps: Array.isArray(p.pendingOps) ? p.pendingOps : [],
          dirtyRenames: Array.isArray(p.dirtyRenames) ? p.dirtyRenames : [],
          lastSeenSignalSeq: typeof p.lastSeenSignalSeq === 'number' ? p.lastSeenSignalSeq : 0,
          lastSeenPulseId: typeof p.lastSeenPulseId === 'string' ? p.lastSeenPulseId : undefined,
        };
      }
    } catch { /* corrupted index -> start fresh */ }
    return createEmptySyncIndex();
  }

  async saveIndex(index: SyncIndex): Promise<void> {
    const serialized = JSON.stringify(index);
    const next = this.saveIndexTail
      .catch(() => {})
      .then(async () => {
        await this.ensurePrivateDirs();
        await this.app.vault.adapter.write(this.indexPath, serialized);
      });
    this.saveIndexTail = next;
    await next;
  }

  private baseFilePath(driveId: string, prev: boolean): string {
    return `${this.basesDir}/${sanitizeBaseId(driveId)}${prev ? '.prev' : ''}.txt`;
  }

  private async readBaseFile(id: string, prev: boolean): Promise<string | null> {
    const p = this.baseFilePath(id, prev);
    return (await this.app.vault.adapter.exists(p)) ? this.app.vault.adapter.read(p) : null;
  }
  private async writeBaseFile(id: string, c: string, prev: boolean): Promise<void> { await this.ensurePrivateDirs(); await this.app.vault.adapter.write(this.baseFilePath(id, prev), c); }
  private async deleteBaseFile(id: string, prev: boolean): Promise<void> { const p = this.baseFilePath(id, prev); if (await this.app.vault.adapter.exists(p)) await this.app.vault.adapter.remove(p); }
  readBase = (id: string) => this.readBaseFile(id, false);
  writeBase = (id: string, c: string) => this.writeBaseFile(id, c, false);
  deleteBase = (id: string) => this.deleteBaseFile(id, false);
  readPrevBase = (id: string) => this.readBaseFile(id, true);
  writePrevBase = (id: string, c: string) => this.writeBaseFile(id, c, true);
  deletePrevBase = (id: string) => this.deleteBaseFile(id, true);
}
