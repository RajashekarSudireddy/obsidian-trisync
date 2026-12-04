import type { SharedConfigPayload } from '../types';

export const GOOGLE_DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive';
/** @deprecated Use GOOGLE_DRIVE_SCOPE. */
export const GOOGLE_DRIVE_FILE_SCOPE = GOOGLE_DRIVE_SCOPE;
const GOOGLE_AUTH_ENDPOINT = 'https://accounts.google.com/o/oauth2/v2/auth';
const GOOGLE_TOKEN_ENDPOINT = 'https://oauth2.googleapis.com/token';
const SHARED_CONFIG_PREFIX = 'TRISYNC_CFG2:';
const PBKDF2_ITERATIONS = 210_000;
const TOKEN_EXPIRY_BUFFER_MS = 60_000;
const utf8Enc = new TextEncoder();
const utf8Dec = new TextDecoder();

export function hasFullDriveScope(scope?: string): boolean {
  return Boolean(scope && scope.trim().split(/\s+/).includes(GOOGLE_DRIVE_SCOPE));
}

export interface HttpRequestParams {
  url: string;
  method?: string;
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  throw?: boolean;
}

export interface HttpResponseData {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
  arrayBuffer: ArrayBuffer;
}

export type HttpRequestFn = (params: HttpRequestParams) => Promise<HttpResponseData>;

export class AuthCircuitOpenError extends Error {
  readonly nonRetryable = true;
  readonly code = 'AUTH_CIRCUIT_OPEN';
  constructor(message: string) { super(message); this.name = 'AuthCircuitOpenError'; }
}

export class OAuthHttpError extends Error {
  readonly nonRetryable: boolean;
  constructor(message: string, readonly status: number, readonly oauthError?: string) {
    super(message);
    this.name = 'OAuthHttpError';
    this.nonRetryable = status >= 400 && status < 500 && status !== 429;
  }
}

export interface GoogleTokenState {
  clientId: string;
  clientSecret: string;
  refreshToken: string;
  accessToken: string;
  tokenExpiresAt: number;
  grantedScope?: string;
}

export interface GoogleAuthOptions {
  tokens: GoogleTokenState;
  httpRequest: HttpRequestFn;
  isDesktop: boolean;
  now?: () => number;
  onTokensUpdated?: (tokens: GoogleTokenState) => Promise<void> | void;
  onAuthCircuitTripped?: (reason: string) => void;
}

interface NodeHttpServerLike {
  listen(port: number, host: string, cb: () => void): void;
  address(): { port: number } | string | null;
  close(cb?: () => void): void;
  on(event: string, listener: (...args: unknown[]) => void): void;
}

interface NodeHttpModuleLike {
  createServer(
    handler: (
      req: { url?: string },
      res: { writeHead(status: number, headers: Record<string, string>): void; end(body?: string): void }
    ) => void
  ): NodeHttpServerLike;
}

const toExactBuf = (b: Uint8Array): ArrayBuffer => b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength) as ArrayBuffer;

function getSubtle(): SubtleCrypto {
  if (!globalThis.crypto?.subtle) throw new Error('WebCrypto subtle API is unavailable in this environment');
  return globalThis.crypto.subtle;
}

function randomBytes(len: number): Uint8Array {
  const out = new Uint8Array(len);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== 'undefined') return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('base64');
  let s = '';
  for (let i = 0; i < bytes.byteLength; i++) s += String.fromCharCode(bytes[i]);
  return btoa(s);
}

function base64ToBytes(b64: string): Uint8Array {
  if (typeof Buffer !== 'undefined') {
    const b = Buffer.from(b64, 'base64');
    return new Uint8Array(b.buffer, b.byteOffset, b.byteLength);
  }
  const bin = atob(b64);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

const bytesToBase64Url = (b: Uint8Array) => bytesToBase64(b).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
const encodeForm = (p: Record<string, string>) => Object.entries(p).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');

function parseJsonSafe(text: string, fallback: unknown): Record<string, unknown> {
  if (fallback && typeof fallback === 'object') return fallback as Record<string, unknown>;
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch { return {}; }
}

export class GoogleAuthManager {
  private tokens: GoogleTokenState;
  private readonly now: () => number;
  private refreshInFlight: Promise<string> | null = null;
  private circuitOpen = false;
  private circuitReason = '';
  private activeLoopbackServer: NodeHttpServerLike | null = null;
  private activeLoopbackTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly options: GoogleAuthOptions) {
    this.tokens = { ...options.tokens };
    this.now = options.now ?? Date.now;
  }

  updateCredentials(tokens: Partial<GoogleTokenState>): void {
    const refreshChanged = typeof tokens.refreshToken === 'string' && tokens.refreshToken !== this.tokens.refreshToken;
    this.tokens = { ...this.tokens, ...tokens };
    if (refreshChanged && this.tokens.refreshToken) this.resetCircuit();
  }

  getTokenState(): GoogleTokenState { return { ...this.tokens }; }
  isConfigured(): boolean { return Boolean(this.tokens.clientId && this.tokens.clientSecret && this.tokens.refreshToken); }
  isCircuitOpen(): boolean { return this.circuitOpen; }
  getCircuitReason(): string { return this.circuitReason; }
  resetCircuit(): void { this.circuitOpen = false; this.circuitReason = ''; }

  private assertCircuitClosed(): void {
    if (this.circuitOpen) {
      throw new AuthCircuitOpenError(`Google Drive authentication paused: ${this.circuitReason}. Please re-authenticate in Settings.`);
    }
  }

  async getAccessToken(forceRefresh = false): Promise<string> {
    this.assertCircuitClosed();
    if (!forceRefresh && this.tokens.accessToken && this.tokens.tokenExpiresAt > this.now() + TOKEN_EXPIRY_BUFFER_MS) {
      return this.tokens.accessToken;
    }
    return this.refreshAccessToken();
  }

  async refreshAccessToken(): Promise<string> {
    this.assertCircuitClosed();
    if (this.refreshInFlight) return this.refreshInFlight;
    this.refreshInFlight = this.doRefreshToken().finally(() => { this.refreshInFlight = null; });
    return this.refreshInFlight;
  }

  private async postTokenForm(params: Record<string, string>): Promise<{ res: HttpResponseData; data: Record<string, unknown> }> {
    const res = await this.options.httpRequest({
      url: GOOGLE_TOKEN_ENDPOINT,
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: encodeForm(params),
      throw: false,
    });
    return { res, data: parseJsonSafe(res.text, res.json) };
  }

  private async doRefreshToken(): Promise<string> {
    if (!this.isConfigured()) {
      throw new OAuthHttpError('Google OAuth credentials are incomplete (clientId, clientSecret, refreshToken required)', 400, 'missing_credentials');
    }
    const { res, data } = await this.postTokenForm({
      client_id: this.tokens.clientId,
      client_secret: this.tokens.clientSecret,
      refresh_token: this.tokens.refreshToken,
      grant_type: 'refresh_token',
    });

    if (res.status < 200 || res.status >= 300) {
      const oauthError = typeof data.error === 'string' ? data.error : '';
      const oauthDesc = typeof data.error_description === 'string' ? data.error_description : res.text;
      if (res.status === 400 && (oauthError === 'invalid_grant' || res.text.includes('invalid_grant'))) {
        this.circuitOpen = true;
        this.circuitReason = `invalid_grant (${oauthDesc || 'refresh token expired or revoked'})`;
        this.tokens.accessToken = '';
        this.tokens.tokenExpiresAt = 0;
        this.options.onAuthCircuitTripped?.(this.circuitReason);
        throw new AuthCircuitOpenError(`Google OAuth refresh rejected with invalid_grant: ${oauthDesc}. Verify your OAuth app is in Production mode and sign in again.`);
      }
      throw new OAuthHttpError(`Google token refresh failed (${res.status}): ${oauthError || oauthDesc}`, res.status, oauthError || undefined);
    }

    const { accessToken, expiresInSec, nextRefresh, grantedScope } = this.extractTokenResponse(data, false);
    this.tokens = { ...this.tokens, accessToken, refreshToken: nextRefresh, tokenExpiresAt: this.now() + expiresInSec * 1000, grantedScope };
    await this.options.onTokensUpdated?.({ ...this.tokens });
    return accessToken;
  }

  private extractTokenResponse(data: Record<string, unknown>, requireRefresh: boolean) {
    const accessToken = typeof data.access_token === 'string' ? data.access_token : '';
    const nextRefresh = typeof data.refresh_token === 'string' && data.refresh_token ? data.refresh_token : this.tokens.refreshToken;
    if (!accessToken) throw new OAuthHttpError('Google token response missing access_token', 500);
    if (requireRefresh && !nextRefresh) throw new Error('Google OAuth did not return a refresh token. Ensure prompt=consent and retry.');
    const expiresInSec = typeof data.expires_in === 'number' ? data.expires_in : 3600;
    const grantedScope = typeof data.scope === 'string' && data.scope.trim() ? data.scope.trim() : (requireRefresh ? '' : this.tokens.grantedScope);
    return { accessToken, expiresInSec, nextRefresh, grantedScope };
  }

  async startDesktopOAuthFlow(openBrowserUrl: (url: string) => void, timeoutMs = 120_000): Promise<GoogleTokenState> {
    if (!this.options.isDesktop) {
      throw new Error('Interactive Google OAuth loopback is Desktop-only. On iOS/Android, sign in with your Firebase Email & Password above.');
    }
    if (!this.tokens.clientId || !this.tokens.clientSecret) {
      throw new Error('Please enter both Google Client ID and Client Secret first.');
    }
    this.closeActiveLoopback();

    const dynReq = (globalThis as unknown as { require?: (m: string) => unknown }).require;
    if (typeof dynReq !== 'function') throw new Error('Desktop Node runtime require is unavailable.');
    const http = dynReq(['ht', 'tp'].join('')) as NodeHttpModuleLike;

    const verifier = bytesToBase64Url(randomBytes(48));
    const challenge = bytesToBase64Url(new Uint8Array(await getSubtle().digest('SHA-256', utf8Enc.encode(verifier))));
    const state = bytesToBase64Url(randomBytes(24));

    const { code, redirectUri } = await new Promise<{ code: string; redirectUri: string }>((resolve, reject) => {
      let settled = false;
      let uri = '';
      const finish = (err?: Error, result?: { code: string; redirectUri: string }) => {
        if (settled) return;
        settled = true;
        this.closeActiveLoopback();
        if (err) reject(err); else resolve(result!);
      };

      const sendHtml = (res: { writeHead(s: number, h: Record<string, string>): void; end(b?: string): void }, status: number, html: string) => {
        res.writeHead(status, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(html);
      };

      const server = http.createServer((req, res) => {
        try {
          const parsed = new URL(req.url ?? '/', 'http://127.0.0.1');
          if (parsed.pathname !== '/callback') { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); res.end('Not found'); return; }
          const errParam = parsed.searchParams.get('error');
          const authCode = parsed.searchParams.get('code');
          if (errParam) { sendHtml(res, 400, '<h2>TriSync Authorization Cancelled</h2><p>You may close this tab.</p>'); finish(new Error(`Google OAuth error: ${errParam}`)); return; }
          if (!authCode || parsed.searchParams.get('state') !== state) { sendHtml(res, 400, '<h2>Invalid OAuth State</h2><p>Please retry from Obsidian.</p>'); finish(new Error('OAuth callback missing code or state mismatch')); return; }
          sendHtml(res, 200, '<h2>TriSync Connected!</h2><p>You can close this tab and return to Obsidian.</p>');
          finish(undefined, { code: authCode, redirectUri: uri });
        } catch (e) { finish(e instanceof Error ? e : new Error(String(e))); }
      });

      this.activeLoopbackServer = server;
      server.on('error', (err) => finish(err instanceof Error ? err : new Error(String(err))));
      server.listen(0, '127.0.0.1', () => {
        const addr = server.address();
        if (!addr || typeof addr === 'string') { finish(new Error('Failed to bind 127.0.0.1 ephemeral OAuth port')); return; }
        uri = `http://127.0.0.1:${addr.port}/callback`;
        const authUrl = new URL(GOOGLE_AUTH_ENDPOINT);
        for (const [k, v] of Object.entries({
          client_id: this.tokens.clientId, redirect_uri: uri, response_type: 'code',
          scope: GOOGLE_DRIVE_SCOPE, access_type: 'offline', prompt: 'consent',
          code_challenge: challenge, code_challenge_method: 'S256', state,
        })) authUrl.searchParams.set(k, v);
        this.activeLoopbackTimer = setTimeout(() => finish(new Error('Google OAuth sign-in timed out after 120 seconds.')), timeoutMs);
        openBrowserUrl(authUrl.toString());
      });
    });

    const { res, data } = await this.postTokenForm({
      code, client_id: this.tokens.clientId, client_secret: this.tokens.clientSecret,
      redirect_uri: redirectUri, code_verifier: verifier, grant_type: 'authorization_code',
    });
    if (res.status < 200 || res.status >= 300) {
      throw new OAuthHttpError(`OAuth code exchange failed (${res.status}): ${String(data.error_description ?? data.error ?? res.text)}`, res.status, typeof data.error === 'string' ? data.error : undefined);
    }
    const { accessToken, expiresInSec, nextRefresh, grantedScope } = this.extractTokenResponse(data, true);
    this.resetCircuit();
    this.tokens = { ...this.tokens, accessToken, refreshToken: nextRefresh, tokenExpiresAt: this.now() + expiresInSec * 1000, grantedScope };
    await this.options.onTokensUpdated?.({ ...this.tokens });
    return this.getTokenState();
  }

  closeActiveLoopback(): void {
    if (this.activeLoopbackTimer) { clearTimeout(this.activeLoopbackTimer); this.activeLoopbackTimer = null; }
    if (this.activeLoopbackServer) { try { this.activeLoopbackServer.close(); } catch { /* ignore */ } this.activeLoopbackServer = null; }
  }

  dispose(): void { this.closeActiveLoopback(); }
}

interface PasswordEncryptedConfigEnvelope { v: 2; alg: 'PBKDF2-AES-256-GCM'; iter: number; salt: string; iv: string; ct: string; }

async function deriveAesKey(password: string, salt: Uint8Array, iterations: number): Promise<CryptoKey> {
  const subtle = getSubtle();
  const baseKey = await subtle.importKey('raw', utf8Enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  return subtle.deriveKey(
    { name: 'PBKDF2', salt: toExactBuf(salt), iterations, hash: 'SHA-256' },
    baseKey, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
  );
}

export async function encryptSharedConfigWithPassword(payload: SharedConfigPayload, password: string): Promise<string> {
  if (!password || password.length < 4) throw new Error('Firebase password is required to encrypt shared cloud config.');
  const salt = randomBytes(16), iv = randomBytes(12);
  const key = await deriveAesKey(password, salt, PBKDF2_ITERATIONS);
  const ctBuf = await getSubtle().encrypt({ name: 'AES-GCM', iv: toExactBuf(iv) }, key, utf8Enc.encode(JSON.stringify(payload)));
  const env: PasswordEncryptedConfigEnvelope = {
    v: 2, alg: 'PBKDF2-AES-256-GCM', iter: PBKDF2_ITERATIONS,
    salt: bytesToBase64(salt), iv: bytesToBase64(iv), ct: bytesToBase64(new Uint8Array(ctBuf)),
  };
  return SHARED_CONFIG_PREFIX + bytesToBase64(utf8Enc.encode(JSON.stringify(env)));
}

export async function decryptSharedConfigWithPassword(ciphertext: string, password: string): Promise<SharedConfigPayload> {
  const trimmed = ciphertext.trim();
  if (!trimmed.startsWith(SHARED_CONFIG_PREFIX)) throw new Error('Invalid encrypted cloud config format (missing TRISYNC_CFG2: prefix).');
  if (!password) throw new Error('Firebase password is required to decrypt cloud config.');

  let env: PasswordEncryptedConfigEnvelope;
  try {
    env = JSON.parse(utf8Dec.decode(base64ToBytes(trimmed.slice(SHARED_CONFIG_PREFIX.length)))) as PasswordEncryptedConfigEnvelope;
  } catch { throw new Error('Corrupted encrypted cloud config envelope.'); }
  if (env.v !== 2 || env.alg !== 'PBKDF2-AES-256-GCM') throw new Error(`Unsupported encrypted config algorithm: ${String(env.alg)}`);

  const key = await deriveAesKey(password, base64ToBytes(env.salt), env.iter || PBKDF2_ITERATIONS);
  let plainBuf: ArrayBuffer;
  try {
    plainBuf = await getSubtle().decrypt({ name: 'AES-GCM', iv: toExactBuf(base64ToBytes(env.iv)) }, key, toExactBuf(base64ToBytes(env.ct)));
  } catch { throw new Error('Failed to decrypt cloud config (wrong password or corrupted data).'); }

  const raw = JSON.parse(utf8Dec.decode(plainBuf)) as Record<string, unknown>;
  const str = (k: string) => (typeof raw[k] === 'string' ? (raw[k] as string).trim() : '');
  const num = (k: string, min: number, max: number, def: number) =>
    typeof raw[k] === 'number' && (raw[k] as number) >= min && (raw[k] as number) <= max ? (raw[k] as number) : def;
  const vaultId = str('vaultId'), googleClientId = str('googleClientId'), googleClientSecret = str('googleClientSecret'), googleRefreshToken = str('googleRefreshToken');
  if (!vaultId || !googleClientId || !googleClientSecret || !googleRefreshToken) {
    throw new Error('Decrypted cloud config is missing required vault or Google OAuth fields.');
  }
  return {
    vaultId,
    vaultName: str('vaultName') || 'ObsidianVault',
    vaultRootFolderId: str('vaultRootFolderId'),
    googleClientId,
    googleClientSecret,
    googleRefreshToken,
    ignorePatterns: Array.isArray(raw.ignorePatterns) ? raw.ignorePatterns.map(String).filter(Boolean) : ['.obsidian/**', '.trash/**'],
    maxAttachmentSizeMB: num('maxAttachmentSizeMB', 1, 500, 50),
    debounceMs: num('debounceMs', 100, 10_000, 800),
    syncIntervalMinutes: num('syncIntervalMinutes', 1, 60, 5),
  };
}
