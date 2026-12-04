import { DRIVE_FOLDER_MIME, ROOT_SYNC_PARENT_NAME, type DriveChangesPage, type DriveFileMetadata } from '../types';
import type { GoogleAuthManager, HttpRequestFn, HttpResponseData } from '../auth/googleAuth';
import { TaskPool, withRetry } from '../utils/concurrency';

const DRIVE_API_BASE = 'https://www.googleapis.com/drive/v3';
const DRIVE_UPLOAD_BASE = 'https://www.googleapis.com/upload/drive/v3';
export const MULTIPART_LIMIT_BYTES = Math.floor(4.5 * 1024 * 1024);
export const RESUMABLE_CHUNK_BYTES = 4 * 1024 * 1024;
export const FILE_FIELDS = 'id,name,mimeType,parents,md5Checksum,size,trashed,createdTime,modifiedTime,appProperties';
export const LIST_FIELDS = `nextPageToken,files(${FILE_FIELDS})`;
export const CHANGES_FIELDS = `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`;

export interface CreateFileParams { name: string; parentId: string; mimeType: string; content: Uint8Array; appProperties?: Record<string, string>; }
export interface UpdateFileContentParams { mimeType: string; content: Uint8Array; appProperties?: Record<string, string>; trashed?: boolean; name?: string; }
export interface UpdateFileMetadataParams { name?: string; addParents?: string[]; removeParents?: string[]; trashed?: boolean; appProperties?: Record<string, string>; }

export interface IRemoteDriveClient {
  ensureVaultRootFolder(vaultName: string, existingRootId?: string): Promise<string>;
  listAllItems(rootFolderId?: string): Promise<DriveFileMetadata[]>;
  getStartPageToken(): Promise<string>;
  listChanges(pageToken: string): Promise<DriveChangesPage>;
  getFileMetadata(fileId: string): Promise<DriveFileMetadata | null>;
  downloadFile(fileId: string): Promise<Uint8Array>;
  findFolderByName(name: string, parentId: string): Promise<DriveFileMetadata | null>;
  createFolder(name: string, parentId: string): Promise<DriveFileMetadata>;
  createFile(params: CreateFileParams): Promise<DriveFileMetadata>;
  updateFileContent(fileId: string, params: UpdateFileContentParams): Promise<DriveFileMetadata>;
  updateFileMetadata(fileId: string, params: UpdateFileMetadataParams): Promise<DriveFileMetadata>;
  trashFile(fileId: string): Promise<DriveFileMetadata | null>;
}

export class DriveApiError extends Error {
  readonly nonRetryable: boolean;
  constructor(message: string, readonly status: number, readonly retryAfterMs?: number) {
    super(message);
    this.name = 'DriveApiError';
    this.nonRetryable = status === 400 || status === 401 || status === 404 || status === 409;
  }
}

const utf8Enc = new TextEncoder();
const escapeQ = (v: string) => v.replace(/\\/g, '\\\\').replace(/'/g, "\\'");
const parseJson = <T>(res: HttpResponseData): T => (res.json !== undefined && res.json !== null ? (res.json as T) : (JSON.parse(res.text) as T));

export function generateRandomBoundary(): string {
  const b = new Uint8Array(24);
  globalThis.crypto.getRandomValues(b);
  return `trisync_${Array.from(b, (x) => x.toString(16).padStart(2, '0')).join('')}`;
}

export function buildMultipartRelatedBody(
  metadata: Record<string, unknown>,
  content: Uint8Array,
  contentType: string,
  boundary = generateRandomBoundary()
): { body: ArrayBuffer; contentTypeHeader: string; boundary: string } {
  const parts = [
    utf8Enc.encode(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n`),
    utf8Enc.encode(JSON.stringify(metadata)),
    utf8Enc.encode(`\r\n--${boundary}\r\nContent-Type: ${contentType || 'application/octet-stream'}\r\n\r\n`),
    content,
    utf8Enc.encode(`\r\n--${boundary}--\r\n`),
  ];
  const combined = new Uint8Array(parts.reduce((s, p) => s + p.byteLength, 0));
  let offset = 0;
  for (const p of parts) { combined.set(p, offset); offset += p.byteLength; }
  return {
    body: combined.buffer.slice(combined.byteOffset, combined.byteOffset + combined.byteLength),
    contentTypeHeader: `multipart/related; boundary=${boundary}`,
    boundary,
  };
}

function getHeader(headers: Record<string, string>, name: string): string | undefined {
  const target = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === target) return v;
  return undefined;
}

function parseRetryAfterMs(headers: Record<string, string>): number | undefined {
  const raw = getHeader(headers, 'retry-after');
  if (!raw) return undefined;
  const secs = Number(raw);
  if (!Number.isNaN(secs) && secs >= 0) return secs * 1000;
  const ms = Date.parse(raw);
  return Number.isNaN(ms) ? undefined : Math.max(0, ms - Date.now());
}

export class GoogleDriveClient implements IRemoteDriveClient {
  private readonly auth: GoogleAuthManager;
  private readonly httpRequest: HttpRequestFn;
  private readonly multipartLimitBytes: number;
  private readonly resumableChunkBytes: number;

  constructor(options: { auth: GoogleAuthManager; httpRequest: HttpRequestFn; multipartLimitBytes?: number; resumableChunkBytes?: number }) {
    this.auth = options.auth;
    this.httpRequest = options.httpRequest;
    this.multipartLimitBytes = options.multipartLimitBytes ?? MULTIPART_LIMIT_BYTES;
    this.resumableChunkBytes = options.resumableChunkBytes ?? RESUMABLE_CHUNK_BYTES;
  }

  private async requestWithAuth(params: {
    url: string; method?: string; headers?: Record<string, string>; body?: string | ArrayBuffer; acceptStatuses?: number[];
  }): Promise<HttpResponseData> {
    const accept = params.acceptStatuses ?? [];
    return withRetry(async () => {
      let token = await this.auth.getAccessToken(false);
      let res = await this.sendAuthorized(params, token);
      if (res.status === 401) {
        token = await this.auth.getAccessToken(true);
        res = await this.sendAuthorized(params, token);
      }
      if ((res.status >= 200 && res.status < 300) || accept.includes(res.status)) return res;
      throw new DriveApiError(
        `Google Drive API error (${res.status}) on ${params.method ?? 'GET'} ${params.url}: ${res.text.slice(0, 400)}`,
        res.status,
        parseRetryAfterMs(res.headers)
      );
    });
  }

  private sendAuthorized(
    params: { url: string; method?: string; headers?: Record<string, string>; body?: string | ArrayBuffer },
    accessToken: string
  ): Promise<HttpResponseData> {
    const headers: Record<string, string> = {};
    if (params.headers) {
      for (const [k, v] of Object.entries(params.headers)) if (k.toLowerCase() !== 'content-length') headers[k] = v;
    }
    headers['Authorization'] = `Bearer ${accessToken}`;
    return this.httpRequest({ url: params.url, method: params.method ?? 'GET', headers, body: params.body, throw: false });
  }

  private async listFilesByQuery(query: string): Promise<DriveFileMetadata[]> {
    const out: DriveFileMetadata[] = [];
    let pageToken: string | undefined;
    do {
      const url = new URL(`${DRIVE_API_BASE}/files`);
      url.searchParams.set('q', query);
      url.searchParams.set('pageSize', '1000');
      url.searchParams.set('spaces', 'drive');
      url.searchParams.set('fields', LIST_FIELDS);
      if (pageToken) url.searchParams.set('pageToken', pageToken);
      const data = parseJson<{ files?: DriveFileMetadata[]; nextPageToken?: string }>(await this.requestWithAuth({ url: url.toString() }));
      if (data.files) out.push(...data.files);
      pageToken = data.nextPageToken;
    } while (pageToken);
    return out;
  }

  async ensureVaultRootFolder(vaultName: string, existingRootId?: string): Promise<string> {
    if (existingRootId) {
      const meta = await this.getFileMetadata(existingRootId);
      if (meta && !meta.trashed && meta.mimeType === DRIVE_FOLDER_MIME) return meta.id;
    }
    const syncParent = (await this.findFolderByName(ROOT_SYNC_PARENT_NAME, 'root')) ?? (await this.createFolder(ROOT_SYNC_PARENT_NAME, 'root'));
    const vaultFolder = (await this.findFolderByName(vaultName, syncParent.id)) ?? (await this.createFolder(vaultName, syncParent.id));
    return vaultFolder.id;
  }

  /** Scoped parallel BFS traversal under `rootFolderId` (batch size 40, concurrent level queries). */
  async listAllItems(rootFolderId?: string): Promise<DriveFileMetadata[]> {
    if (!rootFolderId) return this.listFilesByQuery('trashed = false');
    const items: DriveFileMetadata[] = [];
    const seen = new Set<string>();
    const visitedFolders = new Set<string>([rootFolderId]);
    let frontier: string[] = [rootFolderId];
    const pool = new TaskPool(6);

    while (frontier.length > 0) {
      const batches: string[][] = [];
      for (let i = 0; i < frontier.length; i += 40) batches.push(frontier.slice(i, i + 40));
      const results = await pool.runAll(batches, (batch) =>
        this.listFilesByQuery(`(${batch.map((id) => `'${escapeQ(id)}' in parents`).join(' or ')}) and trashed = false`)
      );
      const nextFrontier: string[] = [];
      for (const files of results) {
        for (const f of files) {
          if (seen.has(f.id)) continue;
          seen.add(f.id);
          items.push(f);
          if (f.mimeType === DRIVE_FOLDER_MIME && !visitedFolders.has(f.id)) {
            visitedFolders.add(f.id);
            nextFrontier.push(f.id);
          }
        }
      }
      frontier = nextFrontier;
    }
    return items;
  }

  async getStartPageToken(): Promise<string> {
    const res = await this.requestWithAuth({ url: `${DRIVE_API_BASE}/changes/startPageToken?fields=startPageToken` });
    return parseJson<{ startPageToken: string }>(res).startPageToken;
  }

  async listChanges(pageToken: string): Promise<DriveChangesPage> {
    const url = new URL(`${DRIVE_API_BASE}/changes`);
    for (const [k, v] of Object.entries({ pageToken, pageSize: '1000', includeRemoved: 'true', spaces: 'drive', fields: CHANGES_FIELDS })) {
      url.searchParams.set(k, v);
    }
    const data = parseJson<Partial<DriveChangesPage>>(await this.requestWithAuth({ url: url.toString() }));
    return { changes: data.changes ?? [], nextPageToken: data.nextPageToken, newStartPageToken: data.newStartPageToken };
  }

  async getFileMetadata(fileId: string): Promise<DriveFileMetadata | null> {
    const res = await this.requestWithAuth({
      url: `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(FILE_FIELDS)}`,
      acceptStatuses: [404],
    });
    return res.status === 404 ? null : parseJson<DriveFileMetadata>(res);
  }

  async downloadFile(fileId: string): Promise<Uint8Array> {
    const res = await this.requestWithAuth({ url: `${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?alt=media` });
    return new Uint8Array(res.arrayBuffer);
  }

  async findFolderByName(name: string, parentId: string): Promise<DriveFileMetadata | null> {
    const q = `name = '${escapeQ(name)}' and mimeType = '${DRIVE_FOLDER_MIME}' and '${escapeQ(parentId)}' in parents and trashed = false`;
    const res = await this.requestWithAuth({
      url: `${DRIVE_API_BASE}/files?q=${encodeURIComponent(q)}&pageSize=1&orderBy=createdTime&fields=${encodeURIComponent(LIST_FIELDS)}`,
    });
    return parseJson<{ files?: DriveFileMetadata[] }>(res).files?.[0] ?? null;
  }

  private async sendJson<T>(url: string, method: 'POST' | 'PATCH', body: unknown, acceptStatuses?: number[]): Promise<{ status: number; data: T | null }> {
    const res = await this.requestWithAuth({ url, method, headers: { 'Content-Type': 'application/json; charset=UTF-8' }, body: JSON.stringify(body), acceptStatuses });
    return { status: res.status, data: res.status === 404 ? null : parseJson<T>(res) };
  }

  async createFolder(name: string, parentId: string): Promise<DriveFileMetadata> {
    const { data } = await this.sendJson<DriveFileMetadata>(`${DRIVE_API_BASE}/files?fields=${encodeURIComponent(FILE_FIELDS)}`, 'POST', { name, mimeType: DRIVE_FOLDER_MIME, parents: [parentId] });
    return data!;
  }

  private async uploadFile(method: 'POST' | 'PATCH', pathSuffix: string, metadata: Record<string, unknown>, mimeType: string, content: Uint8Array): Promise<DriveFileMetadata> {
    if (content.byteLength <= this.multipartLimitBytes) {
      const { body, contentTypeHeader } = buildMultipartRelatedBody(metadata, content, mimeType);
      const res = await this.requestWithAuth({
        url: `${DRIVE_UPLOAD_BASE}${pathSuffix}?uploadType=multipart&fields=${encodeURIComponent(FILE_FIELDS)}`,
        method,
        headers: { 'Content-Type': contentTypeHeader },
        body,
      });
      return parseJson<DriveFileMetadata>(res);
    }
    return this.uploadResumable(method, `${DRIVE_UPLOAD_BASE}${pathSuffix}?uploadType=resumable&fields=${encodeURIComponent(FILE_FIELDS)}`, metadata, mimeType, content);
  }

  createFile(params: CreateFileParams): Promise<DriveFileMetadata> {
    const meta: Record<string, unknown> = { name: params.name, parents: [params.parentId], mimeType: params.mimeType };
    if (params.appProperties) meta.appProperties = params.appProperties;
    return this.uploadFile('POST', '/files', meta, params.mimeType, params.content);
  }

  updateFileContent(fileId: string, params: UpdateFileContentParams): Promise<DriveFileMetadata> {
    const meta: Record<string, unknown> = {};
    if (params.appProperties) meta.appProperties = params.appProperties;
    if (typeof params.trashed === 'boolean') meta.trashed = params.trashed;
    if (params.name) meta.name = params.name;
    return this.uploadFile('PATCH', `/files/${encodeURIComponent(fileId)}`, meta, params.mimeType, params.content);
  }

  private async uploadResumable(
    method: 'POST' | 'PATCH', url: string, metadata: Record<string, unknown>, mimeType: string, content: Uint8Array
  ): Promise<DriveFileMetadata> {
    const total = content.byteLength;
    const ct = mimeType || 'application/octet-stream';
    const initRes = await this.requestWithAuth({
      url, method,
      headers: { 'Content-Type': 'application/json; charset=UTF-8', 'X-Upload-Content-Type': ct, 'X-Upload-Content-Length': String(total) },
      body: JSON.stringify(metadata),
    });
    const uploadUrl = getHeader(initRes.headers, 'location');
    if (!uploadUrl) throw new DriveApiError('Google Drive resumable upload initiation response missing Location header', 500);

    if (total === 0) {
      return parseJson<DriveFileMetadata>(await this.requestWithAuth({
        url: uploadUrl, method: 'PUT',
        headers: { 'Content-Type': ct, 'Content-Range': 'bytes */0' },
        body: new ArrayBuffer(0),
      }));
    }

    for (let offset = 0; offset < total; ) {
      const end = Math.min(offset + this.resumableChunkBytes, total);
      const chunkRes = await this.requestWithAuth({
        url: uploadUrl, method: 'PUT',
        headers: { 'Content-Type': ct, 'Content-Range': `bytes ${offset}-${end - 1}/${total}` },
        body: content.buffer.slice(content.byteOffset + offset, content.byteOffset + end) as ArrayBuffer,
        acceptStatuses: [308],
      });
      if (chunkRes.status === 200 || chunkRes.status === 201) return parseJson<DriveFileMetadata>(chunkRes);
      if (chunkRes.status === 308) {
        const m = /bytes=0-(\d+)/.exec(getHeader(chunkRes.headers, 'range') ?? '');
        offset = m ? Number(m[1]) + 1 : end;
        continue;
      }
      throw new DriveApiError(`Unexpected resumable chunk status ${chunkRes.status}`, chunkRes.status);
    }
    throw new DriveApiError('Resumable upload finished without receiving file metadata', 500);
  }

  async updateFileMetadata(fileId: string, params: UpdateFileMetadataParams): Promise<DriveFileMetadata> {
    const url = new URL(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}`);
    url.searchParams.set('fields', FILE_FIELDS);
    if (params.addParents?.length) url.searchParams.set('addParents', params.addParents.join(','));
    if (params.removeParents?.length) url.searchParams.set('removeParents', params.removeParents.join(','));
    const bodyObj: Record<string, unknown> = {};
    if (params.name !== undefined) bodyObj.name = params.name;
    if (params.trashed !== undefined) bodyObj.trashed = params.trashed;
    if (params.appProperties !== undefined) bodyObj.appProperties = params.appProperties;
    return (await this.sendJson<DriveFileMetadata>(url.toString(), 'PATCH', bodyObj)).data!;
  }

  async trashFile(fileId: string): Promise<DriveFileMetadata | null> {
    return (await this.sendJson<DriveFileMetadata>(`${DRIVE_API_BASE}/files/${encodeURIComponent(fileId)}?fields=${encodeURIComponent(FILE_FIELDS)}`, 'PATCH', { trashed: true }, [404])).data;
  }
}
