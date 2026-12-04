import { describe, expect, it } from 'vitest';
import {
  GOOGLE_DRIVE_SCOPE,
  GoogleAuthManager,
  decryptSharedConfigWithPassword,
  encryptSharedConfigWithPassword,
  hasFullDriveScope,
  type HttpRequestFn,
} from '../src/auth/googleAuth';
import {
  QUICK_SETUP_PREFIX,
  applyIncomingEncryptedConfig,
  buildAccountConfigDocId,
  createEncryptedConfigDocument,
  isPeerVersionNewer,
  parseFirebaseConfigInput,
  parseQuickSetupToken,
} from '../src/sync/configSync';
import { DEFAULT_SETTINGS, compareSemver, type TriSyncSettings } from '../src/types';

function makeDeviceSettings(overrides: Partial<TriSyncSettings> = {}): TriSyncSettings {
  return {
    ...DEFAULT_SETTINGS,
    deviceId: 'mac-device-1',
    deviceName: 'MacBook',
    vaultId: 'vault-shared-1',
    vaultName: 'MainVault',
    vaultRootFolderId: 'root-folder-123',
    googleClientId: 'cid-1',
    googleClientSecret: 'csec-1',
    googleRefreshToken: 'rt-initial',
    googleAccessToken: 'at-initial',
    googleTokenExpiresAt: Date.now() + 3600_000,
    googleGrantedScope: GOOGLE_DRIVE_SCOPE,
    firebaseConfig: {
      apiKey: 'fb-key',
      projectId: 'fb-proj',
      appId: 'fb-app',
    },
    firebaseEmail: 'user@example.com',
    firebasePassword: 'my-firebase-password',
    ...overrides,
  };
}

describe('Zero-bundle cloud sign-in, OAuth scope detection & encrypted config sync', () => {
  it('accurately distinguishes full drive scope from narrow drive.file scope', () => {
    expect(hasFullDriveScope('https://www.googleapis.com/auth/drive')).toBe(true);
    expect(
      hasFullDriveScope('openid https://www.googleapis.com/auth/drive email')
    ).toBe(true);
    expect(hasFullDriveScope('https://www.googleapis.com/auth/drive.file')).toBe(false);
    expect(hasFullDriveScope('')).toBe(false);
    expect(hasFullDriveScope(undefined)).toBe(false);
  });

  it('captures grantedScope from Google token refresh responses', async () => {
    let observedScope: string | undefined;
    const http: HttpRequestFn = async () => ({
      status: 200,
      headers: {},
      text: '',
      json: {
        access_token: 'new-access',
        expires_in: 3600,
        scope: 'https://www.googleapis.com/auth/drive.file',
      },
      arrayBuffer: new ArrayBuffer(0),
    });

    const auth = new GoogleAuthManager({
      tokens: {
        clientId: 'cid',
        clientSecret: 'csec',
        refreshToken: 'rt-old',
        accessToken: '',
        tokenExpiresAt: 0,
      },
      httpRequest: http,
      isDesktop: false,
      onTokensUpdated: (tokens) => {
        observedScope = tokens.grantedScope;
      },
    });

    await auth.getAccessToken(true);
    expect(observedScope).toBe('https://www.googleapis.com/auth/drive.file');
    expect(hasFullDriveScope(auth.getTokenState().grantedScope)).toBe(false);
  });

  it('builds UID-scoped account config document IDs inside sync_signals', () => {
    expect(buildAccountConfigDocId('AbC123XyZ')).toBe('uid_AbC123XyZ__config');
  });

  it('encrypts & decrypts shared config with Firebase password and rejects wrong passwords', async () => {
    const ciphertext = await encryptSharedConfigWithPassword(
      {
        vaultId: 'shared-vault-42',
        vaultName: 'MainVault',
        vaultRootFolderId: 'root-1',
        googleClientId: 'cid',
        googleClientSecret: 'csec',
        googleRefreshToken: 'rt-drive-full',
        ignorePatterns: ['.obsidian/**', '.trash/**', 'private/**'],
        maxAttachmentSizeMB: 75,
        debounceMs: 500,
        syncIntervalMinutes: 3,
      },
      'strong-firebase-pw'
    );

    expect(ciphertext.startsWith('TRISYNC_CFG2:')).toBe(true);
    expect(ciphertext).not.toContain('rt-drive-full');
    expect(ciphertext).not.toContain('strong-firebase-pw');

    const decrypted = await decryptSharedConfigWithPassword(
      ciphertext,
      'strong-firebase-pw'
    );
    expect(decrypted.vaultId).toBe('shared-vault-42');
    expect(decrypted.googleRefreshToken).toBe('rt-drive-full');
    expect(decrypted.syncIntervalMinutes).toBe(3);

    await expect(
      decryptSharedConfigWithPassword(ciphertext, 'wrong-pw')
    ).rejects.toThrow(/Failed to decrypt cloud config/);
  });

  it('bootstraps a brand-new phone from Email + Password alone (restoring vaultId, OAuth & settings while keeping unique deviceId)', async () => {
    const mac = makeDeviceSettings({
      deviceId: 'mac-id',
      deviceName: 'MacBook',
      vaultId: 'canonical-vault-uuid',
      vaultRootFolderId: 'drive-root-xyz',
      googleRefreshToken: 'rt-full-drive-scope',
      ignorePatterns: ['.obsidian/**', '.trash/**', 'archive/**'],
      syncIntervalMinutes: 2,
    });

    // Brand-new Android/iPhone with empty Google OAuth and a fresh random placeholder vaultId
    const freshPhone: TriSyncSettings = {
      ...DEFAULT_SETTINGS,
      deviceId: 'brand-new-android-id',
      deviceName: 'Android',
      vaultId: 'temporary-fresh-vault-id',
      firebaseConfig: mac.firebaseConfig,
      firebaseEmail: mac.firebaseEmail,
      firebasePassword: mac.firebasePassword,
    };

    const { doc, nextVersion } = await createEncryptedConfigDocument(mac, {
      pluginVersion: '1.0.2',
      now: () => 1_700_000_000_000,
    });

    const bootstrap = await applyIncomingEncryptedConfig(freshPhone, doc, {
      forceBootstrap: true,
    });
    expect(bootstrap.applied).toBe(true);
    if (!bootstrap.applied) return;

    expect(bootstrap.vaultIdChanged).toBe(true);
    expect(bootstrap.refreshTokenChanged).toBe(true);
    expect(bootstrap.rootFolderChanged).toBe(true);

    // Restored canonical vault + Google Drive credentials
    expect(bootstrap.nextSettings.vaultId).toBe('canonical-vault-uuid');
    expect(bootstrap.nextSettings.vaultRootFolderId).toBe('drive-root-xyz');
    expect(bootstrap.nextSettings.googleRefreshToken).toBe('rt-full-drive-scope');
    expect(bootstrap.nextSettings.ignorePatterns).toContain('archive/**');
    expect(bootstrap.nextSettings.syncIntervalMinutes).toBe(2);
    expect(bootstrap.nextSettings.appliedConfigVersion).toBe(nextVersion);

    // Preserved phone's own unique identity
    expect(bootstrap.nextSettings.deviceId).toBe('brand-new-android-id');
    expect(bootstrap.nextSettings.deviceName).toBe('Android');
  });

  it('propagates rotated OAuth tokens to existing devices without ping-pong loops or stale overwrites', async () => {
    const mac = makeDeviceSettings({
      deviceId: 'mac-id',
      deviceName: 'MacBook',
      googleRefreshToken: 'rt-new-full-drive-scope',
      ignorePatterns: ['.obsidian/**', '.trash/**', 'drafts/**'],
      syncIntervalMinutes: 2,
    });
    const iphone = makeDeviceSettings({
      deviceId: 'iphone-id',
      deviceName: 'iPhone',
      googleRefreshToken: 'rt-old-narrow-scope',
      googleAccessToken: 'stale-access-token',
      googleTokenExpiresAt: Date.now() + 1800_000,
      googleGrantedScope: 'https://www.googleapis.com/auth/drive.file',
      syncIntervalMinutes: 5,
    });

    const { doc, nextVersion } = await createEncryptedConfigDocument(mac, {
      pluginVersion: '1.0.2',
      now: () => 1_700_000_000_000,
    });

    // Mac ignores its own doc
    const macSelf = await applyIncomingEncryptedConfig(
      { ...mac, appliedConfigVersion: nextVersion },
      doc
    );
    expect(macSelf).toEqual({ applied: false, reason: 'self' });

    // Existing iPhone applies Mac's rotated OAuth token cleanly (no export/import!)
    const applied = await applyIncomingEncryptedConfig(iphone, doc);
    expect(applied.applied).toBe(true);
    if (!applied.applied) return;

    expect(applied.refreshTokenChanged).toBe(true);
    expect(applied.syncIntervalChanged).toBe(true);
    expect(applied.nextSettings.deviceId).toBe('iphone-id');
    expect(applied.nextSettings.deviceName).toBe('iPhone');
    expect(applied.nextSettings.googleRefreshToken).toBe('rt-new-full-drive-scope');
    expect(applied.nextSettings.googleAccessToken).toBe('');
    expect(applied.nextSettings.googleTokenExpiresAt).toBe(0);
    expect(applied.nextSettings.googleGrantedScope).toBe('');

    // Replaying same or older version is rejected (monotonic guard)
    expect(await applyIncomingEncryptedConfig(applied.nextSettings, doc)).toEqual({
      applied: false,
      reason: 'stale-version',
    });
    expect(
      await applyIncomingEncryptedConfig(applied.nextSettings, {
        ...doc,
        version: nextVersion - 10,
      })
    ).toEqual({ applied: false, reason: 'stale-version' });

    // Wrong password or disabled flag leaves local settings untouched
    const wrongPwRes = await applyIncomingEncryptedConfig(
      { ...iphone, firebasePassword: 'wrong-password' },
      doc
    );
    expect(wrongPwRes.applied).toBe(false);
    if (!wrongPwRes.applied) {
      expect(wrongPwRes.reason).toBe('decrypt-failed');
    }

    expect(
      await applyIncomingEncryptedConfig({ ...iphone, autoSyncConfig: false }, doc)
    ).toEqual({ applied: false, reason: 'disabled' });
  });

  it('compares semver peer plugin versions accurately', () => {
    expect(compareSemver('1.0.0', '1.0.2')).toBe(-1);
    expect(compareSemver('1.0.2', '1.0.2')).toBe(0);
    expect(compareSemver('1.1.0', '1.0.9')).toBe(1);
    expect(isPeerVersionNewer('1.0.0', '1.0.2')).toBe(true);
    expect(isPeerVersionNewer('1.0.2', '1.0.2')).toBe(false);
    expect(isPeerVersionNewer('1.0.2', '1.0.1')).toBe(false);
    expect(isPeerVersionNewer('1.0.2', null)).toBe(false);
  });

  it('parses raw Firebase Console JS snippets, strict JSON, and 1-line TRISYNC_SETUP tokens', () => {
    const jsSnippet = `
      const firebaseConfig = {
        apiKey: 'AIzaSyTest123',
        authDomain: 'my-proj.firebaseapp.com',
        projectId: 'my-proj',
        appId: '1:123:web:abc',
      };
    `;
    const parsedJs = parseFirebaseConfigInput(jsSnippet);
    expect(parsedJs).toEqual({
      apiKey: 'AIzaSyTest123',
      authDomain: 'my-proj.firebaseapp.com',
      projectId: 'my-proj',
      appId: '1:123:web:abc',
    });

    const parsedJson = parseFirebaseConfigInput(JSON.stringify(parsedJs));
    expect(parsedJson).toEqual(parsedJs);
    expect(parseFirebaseConfigInput('{ "apiKey": "only" }')).toBeNull();

    const token =
      QUICK_SETUP_PREFIX +
      Buffer.from(
        JSON.stringify({
          firebaseConfig: parsedJs,
          firebaseEmail: 'me@example.com',
          vaultName: 'BrainVault',
          googleClientId: 'cid-123',
          googleClientSecret: 'csec-456',
        }),
        'utf8'
      ).toString('base64');

    const bundle = parseQuickSetupToken(token);
    expect(bundle).toEqual({
      firebaseConfig: parsedJs,
      firebaseEmail: 'me@example.com',
      vaultName: 'BrainVault',
      googleClientId: 'cid-123',
      googleClientSecret: 'csec-456',
    });
    expect(parseQuickSetupToken('TRISYNC_SETUP:not-valid-base64!!!')).toBeNull();
    expect(parseQuickSetupToken('other-prefix')).toBeNull();
  });
});
