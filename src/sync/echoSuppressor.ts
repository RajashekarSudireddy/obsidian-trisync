import { foldPath, normalizePath } from './ignore';

/** Suppresses vault watcher echoes across writes, deletes, folder creates, renames, and folder cascades. */
export class EchoSuppressor {
  private readonly writes = new Map<string, { md5: string; expiresAt: number }>();
  private readonly deletes = new Map<string, number>();
  private readonly folderCreates = new Map<string, number>();
  private readonly renames: Array<{ oldPath: string; newPath: string; expiresAt: number }> = [];
  private readonly folderRenames: Array<{ oldPrefix: string; newPrefix: string; expiresAt: number }> = [];

  constructor(
    private readonly defaultTtlMs = 10_000,
    private readonly caseInsensitive = false,
    private readonly now: () => number = () => Date.now()
  ) {}

  private key(rawPath: string): string {
    return this.caseInsensitive ? foldPath(rawPath) : normalizePath(rawPath);
  }

  recordWrite(rawPath: string, md5: string, ttlMs = this.defaultTtlMs): void {
    this.prune();
    this.writes.set(this.key(rawPath), { md5, expiresAt: this.now() + ttlMs });
  }

  consumeWrite(rawPath: string, currentMd5: string): boolean {
    this.prune();
    const k = this.key(rawPath);
    const entry = this.writes.get(k);
    if (!entry || entry.md5 !== currentMd5) return false;
    this.writes.delete(k);
    return true;
  }

  hasPendingWrite(rawPath: string): boolean {
    this.prune();
    return this.writes.has(this.key(rawPath));
  }

  recordDelete(rawPath: string, ttlMs = this.defaultTtlMs): void { this.prune(); this.deletes.set(this.key(rawPath), this.now() + ttlMs); }
  consumeDelete(rawPath: string): boolean { return this.consumeExpiryMap(this.deletes, rawPath); }
  recordFolderCreate(rawFolderPath: string, ttlMs = this.defaultTtlMs): void { this.prune(); this.folderCreates.set(this.key(rawFolderPath), this.now() + ttlMs); }
  consumeFolderCreate(rawFolderPath: string): boolean { return this.consumeExpiryMap(this.folderCreates, rawFolderPath); }
  recordRename(rawOldPath: string, rawNewPath: string, ttlMs = this.defaultTtlMs): void {
    this.prune();
    this.renames.push({ oldPath: this.key(rawOldPath), newPath: this.key(rawNewPath), expiresAt: this.now() + ttlMs });
  }

  recordFolderRename(rawOldFolder: string, rawNewFolder: string, ttlMs = this.defaultTtlMs): void {
    this.prune();
    const oldNorm = this.key(rawOldFolder);
    const newNorm = this.key(rawNewFolder);
    const expiresAt = this.now() + ttlMs;
    this.renames.push({ oldPath: oldNorm, newPath: newNorm, expiresAt });
    this.folderRenames.push({ oldPrefix: oldNorm + '/', newPrefix: newNorm + '/', expiresAt });
  }

  consumeRename(rawOldPath: string, rawNewPath: string): boolean {
    this.prune();
    const oldK = this.key(rawOldPath);
    const newK = this.key(rawNewPath);
    const idx = this.renames.findIndex((r) => r.oldPath === oldK && r.newPath === newK);
    if (idx !== -1) { this.renames.splice(idx, 1); return true; }
    return this.matchesFolderCascade(oldK, newK);
  }

  isSuppressedFolderChildRename(rawOldPath: string, rawNewPath: string): boolean {
    this.prune();
    return this.matchesFolderCascade(this.key(rawOldPath), this.key(rawNewPath));
  }

  clear(): void {
    this.writes.clear(); this.deletes.clear(); this.folderCreates.clear();
    this.renames.length = 0; this.folderRenames.length = 0;
  }

  private consumeExpiryMap(map: Map<string, number>, rawPath: string): boolean {
    this.prune();
    const k = this.key(rawPath);
    if (!map.has(k)) return false;
    map.delete(k);
    return true;
  }

  private matchesFolderCascade(oldK: string, newK: string): boolean {
    return this.folderRenames.some(
      (fr) => oldK.startsWith(fr.oldPrefix) && newK.startsWith(fr.newPrefix) &&
        oldK.slice(fr.oldPrefix.length) === newK.slice(fr.newPrefix.length)
    );
  }

  private prune(): void {
    const t = this.now();
    for (const [k, v] of this.writes) if (v.expiresAt <= t) this.writes.delete(k);
    for (const [k, exp] of this.deletes) if (exp <= t) this.deletes.delete(k);
    for (const [k, exp] of this.folderCreates) if (exp <= t) this.folderCreates.delete(k);
    for (let i = this.renames.length - 1; i >= 0; i--) if (this.renames[i].expiresAt <= t) this.renames.splice(i, 1);
    for (let i = this.folderRenames.length - 1; i >= 0; i--) if (this.folderRenames[i].expiresAt <= t) this.folderRenames.splice(i, 1);
  }
}
