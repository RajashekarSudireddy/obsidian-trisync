/** Path normalization (NFC), APFS case-folding, Android-safe naming, MIME & glob ignore matching. */

const TEXT_EXTENSIONS = new Set([
  '.md', '.markdown', '.canvas', '.txt', '.json', '.css', '.js', '.mjs', '.cjs',
  '.ts', '.tsx', '.jsx', '.html', '.htm', '.xml', '.yaml', '.yml', '.csv',
  '.tsv', '.svg', '.tex', '.bib', '.org', '.ini', '.toml', '.conf', '.sh', '.py',
]);
const JSON_EXTENSIONS = new Set(['.canvas', '.json']);
const MIME_BY_EXT: Record<string, string> = {
  '.md': 'text/markdown', '.markdown': 'text/markdown',
  '.canvas': 'application/json', '.json': 'application/json',
  '.txt': 'text/plain', '.css': 'text/css', '.html': 'text/html', '.htm': 'text/html',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf',
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.wav': 'audio/wav', '.mp4': 'video/mp4',
};
// eslint-disable-next-line no-control-regex
const FORBIDDEN_FILENAME_CHARS = /[:*?"<>|\\/\\\x00-\x1f]/g;

export function normalizePath(rawPath: string): string {
  return rawPath.normalize('NFC').replace(/\\/g, '/').replace(/\/+/g, '/').replace(/^\/+|\/+$/g, '');
}

export function foldPath(rawPath: string): string {
  return normalizePath(rawPath).toLowerCase();
}

export function dirname(rawPath: string): string {
  const p = normalizePath(rawPath);
  const idx = p.lastIndexOf('/');
  return idx === -1 ? '' : p.slice(0, idx);
}

export function basename(rawPath: string): string {
  const p = normalizePath(rawPath);
  const idx = p.lastIndexOf('/');
  return idx === -1 ? p : p.slice(idx + 1);
}

export function joinPath(...parts: string[]): string {
  return normalizePath(parts.filter(Boolean).join('/'));
}

export function splitExt(fileName: string): { stem: string; ext: string } {
  const dot = fileName.lastIndexOf('.');
  return dot <= 0 ? { stem: fileName, ext: '' } : { stem: fileName.slice(0, dot), ext: fileName.slice(dot) };
}

export function isTextSyncPath(rawPath: string): boolean {
  return TEXT_EXTENSIONS.has(splitExt(basename(rawPath)).ext.toLowerCase());
}

export function isJsonPath(rawPath: string): boolean {
  return JSON_EXTENSIONS.has(splitExt(basename(rawPath)).ext.toLowerCase());
}

export function guessMimeType(rawPath: string): string {
  const ext = splitExt(basename(rawPath)).ext.toLowerCase();
  return MIME_BY_EXT[ext] ?? (TEXT_EXTENSIONS.has(ext) ? 'text/plain' : 'application/octet-stream');
}

export function sanitizePathSegment(raw: string, fallback = 'device'): string {
  const cleaned = raw
    .normalize('NFC')
    .replace(FORBIDDEN_FILENAME_CHARS, '-')
    .replace(/\s+/g, ' ')
    .replace(/^[.\s]+|[.\s]+$/g, '');
  return cleaned.length > 0 ? cleaned : fallback;
}

export function formatConflictTimestamp(date: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())} ${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}`;
}

function buildTaggedPath(originalPath: string, tag: string): string {
  const norm = normalizePath(originalPath);
  const dir = dirname(norm);
  const { stem, ext } = splitExt(basename(norm));
  const safeStem = sanitizePathSegment(stem, 'Untitled');
  const safeExt = ext ? '.' + sanitizePathSegment(ext.slice(1), 'bin') : '';
  const fileName = `${safeStem} (${tag})${safeExt}`;
  return dir ? `${dir}/${fileName}` : fileName;
}

export function buildConflictPath(originalPath: string, deviceName: string, date: Date = new Date()): string {
  return buildTaggedPath(originalPath, `conflict ${sanitizePathSegment(deviceName, 'Device')} ${formatConflictTimestamp(date)}`);
}

export function buildCaseConflictPath(originalPath: string, driveId: string): string {
  return buildTaggedPath(originalPath, `case-conflict ${sanitizePathSegment(driveId.slice(0, 6), 'id')}`);
}

export function isConflictPath(rawPath: string): boolean {
  return /\((?:case-)?conflict [^)]+\)/.test(basename(rawPath));
}

function globToRegExp(rawPattern: string): RegExp {
  const p = normalizePath(rawPattern.trim());
  let out = '^';
  for (let i = 0; i < p.length; ) {
    if (p.startsWith('**/', i)) { out += '(?:.*/)?'; i += 3; }
    else if (p.startsWith('**', i)) { out += '.*'; i += 2; }
    else if (p[i] === '*') { out += '[^/]*'; i += 1; }
    else if (p[i] === '?') { out += '[^/]'; i += 1; }
    else { out += p[i].replace(/[.+^${}()|[\]\\]/g, '\\$&'); i += 1; }
  }
  return new RegExp(out + '$');
}

export class IgnoreMatcher {
  private readonly matchers: Array<{ regex: RegExp; dirPrefix?: string }> = [];

  constructor(patterns: readonly string[]) {
    for (const raw of patterns) {
      const trimmed = raw.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const norm = normalizePath(trimmed);
      if (!norm) continue;
      this.matchers.push({
        regex: globToRegExp(norm),
        dirPrefix: norm.endsWith('/**') ? norm.slice(0, -3) : undefined,
      });
    }
  }

  isIgnored(rawPath: string): boolean {
    const norm = normalizePath(rawPath);
    if (!norm) return false;
    return this.matchers.some(
      (m) => (m.dirPrefix !== undefined && (norm === m.dirPrefix || norm.startsWith(m.dirPrefix + '/'))) || m.regex.test(norm)
    );
  }
}

export function findInPathMap<T>(
  map: Record<string, T>,
  rawPath: string,
  caseInsensitive: boolean
): { key: string; value: T } | null {
  const nfc = normalizePath(rawPath);
  if (Object.prototype.hasOwnProperty.call(map, nfc)) return { key: nfc, value: map[nfc] };
  if (caseInsensitive) {
    const folded = foldPath(nfc);
    for (const key of Object.keys(map)) {
      if (foldPath(key) === folded) return { key, value: map[key] };
    }
  }
  return null;
}
