import {
  decryptSharedConfigWithPassword,
  encryptSharedConfigWithPassword,
} from '../auth/googleAuth';
import {
  compareSemver,
  type EncryptedConfigDocument,
  type SharedConfigPayload,
  type TriSyncSettings,
} from '../types';

/**
 * Pure, testable password-encrypted cloud config sync & bootstrap helpers.
 *
 * Guarantees:
 * - Zero Setup Bundle export/import: encryption key is derived via PBKDF2-SHA256 (210k)
 *   from the user's Firebase password (never stored in Firestore).
 * - Works for BOTH existing devices and brand-new installs (`forceBootstrap: true`).
 * - Only shared credentials & preferences are synced (`deviceId`, `deviceName`,
 *   and per-device toggles are NEVER overwritten).
 * - Strictly monotonic `version` check rejects stale/replayed docs on live sync.
 * - `sender === local.deviceId` is ignored on live sync to prevent ping-pong loops.
 * - Decryption + validation happen completely before any local settings mutate.
 */

export function buildAccountConfigDocId(uid: string): string {
  return `uid_${uid}__config`;
}

export function buildSharedConfigPayload(settings: TriSyncSettings): SharedConfigPayload {
  return {
    vaultId: settings.vaultId || '',
    vaultName: settings.vaultName || 'ObsidianVault',
    vaultRootFolderId: settings.vaultRootFolderId || '',
    googleClientId: settings.googleClientId || '',
    googleClientSecret: settings.googleClientSecret || '',
    googleRefreshToken: settings.googleRefreshToken || '',
    ignorePatterns: [...settings.ignorePatterns],
    maxAttachmentSizeMB: settings.maxAttachmentSizeMB || 50,
    debounceMs: settings.debounceMs || 800,
    syncIntervalMinutes: settings.syncIntervalMinutes || 5,
  };
}

export async function createEncryptedConfigDocument(
  settings: TriSyncSettings,
  options: {
    pluginVersion?: string;
    now?: () => number;
  } = {}
): Promise<{
  doc: EncryptedConfigDocument;
  nextVersion: number;
}> {
  if (!settings.firebasePassword) {
    throw new Error('Firebase password is required to encrypt and publish cloud config.');
  }
  if (
    !settings.vaultId ||
    !settings.googleClientId ||
    !settings.googleClientSecret ||
    !settings.googleRefreshToken
  ) {
    throw new Error('Cannot publish cloud config before Google OAuth is configured.');
  }

  const nowMs = (options.now ?? Date.now)();
  const nextVersion = Math.max((settings.appliedConfigVersion || 0) + 1, nowMs);
  const payload = buildSharedConfigPayload(settings);
  const ciphertext = await encryptSharedConfigWithPassword(payload, settings.firebasePassword);

  const doc: EncryptedConfigDocument = {
    version: nextVersion,
    sender: settings.deviceId,
    senderName: settings.deviceName || 'Peer Device',
    updatedAt: nowMs,
    ciphertext,
  };
  if (options.pluginVersion) {
    doc.pluginVersion = options.pluginVersion;
  }

  return { doc, nextVersion };
}

export type ApplyEncryptedConfigResult =
  | {
      applied: true;
      nextSettings: TriSyncSettings;
      vaultIdChanged: boolean;
      refreshTokenChanged: boolean;
      rootFolderChanged: boolean;
      syncIntervalChanged: boolean;
      senderName: string;
    }
  | {
      applied: false;
      reason:
        | 'disabled'
        | 'no-password'
        | 'self'
        | 'stale-version'
        | 'decrypt-failed'
        | 'unchanged';
      error?: string;
    };

export async function applyIncomingEncryptedConfig(
  currentSettings: TriSyncSettings,
  doc: EncryptedConfigDocument,
  options: { forceBootstrap?: boolean } = {}
): Promise<ApplyEncryptedConfigResult> {
  const forceBootstrap = Boolean(options.forceBootstrap);

  if (!forceBootstrap && !currentSettings.autoSyncConfig) {
    return { applied: false, reason: 'disabled' };
  }
  if (!currentSettings.firebasePassword) {
    return { applied: false, reason: 'no-password' };
  }
  if (!doc || typeof doc.version !== 'number' || typeof doc.ciphertext !== 'string') {
    return { applied: false, reason: 'decrypt-failed', error: 'Malformed config document' };
  }
  if (!forceBootstrap && doc.sender === currentSettings.deviceId) {
    return { applied: false, reason: 'self' };
  }
  if (!forceBootstrap && doc.version <= (currentSettings.appliedConfigVersion || 0)) {
    return { applied: false, reason: 'stale-version' };
  }

  let payload: SharedConfigPayload;
  try {
    payload = await decryptSharedConfigWithPassword(
      doc.ciphertext,
      currentSettings.firebasePassword
    );
  } catch (err) {
    return {
      applied: false,
      reason: 'decrypt-failed',
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const vaultIdChanged =
    Boolean(payload.vaultId) && payload.vaultId !== currentSettings.vaultId;
  const refreshTokenChanged =
    payload.googleRefreshToken !== currentSettings.googleRefreshToken ||
    payload.googleClientId !== currentSettings.googleClientId ||
    payload.googleClientSecret !== currentSettings.googleClientSecret;
  const rootFolderChanged =
    Boolean(payload.vaultRootFolderId) &&
    payload.vaultRootFolderId !== currentSettings.vaultRootFolderId;
  const syncIntervalChanged =
    payload.syncIntervalMinutes !== currentSettings.syncIntervalMinutes;

  const currentShared = JSON.stringify(buildSharedConfigPayload(currentSettings));
  const incomingShared = JSON.stringify(payload);

  const nextSettings: TriSyncSettings = {
    ...currentSettings,
    vaultId: payload.vaultId || currentSettings.vaultId,
    vaultName: payload.vaultName || currentSettings.vaultName,
    vaultRootFolderId: payload.vaultRootFolderId || currentSettings.vaultRootFolderId,
    googleClientId: payload.googleClientId,
    googleClientSecret: payload.googleClientSecret,
    googleRefreshToken: payload.googleRefreshToken,
    // Clear cached access token & scope whenever OAuth credentials rotate
    googleAccessToken: refreshTokenChanged ? '' : currentSettings.googleAccessToken,
    googleTokenExpiresAt: refreshTokenChanged ? 0 : currentSettings.googleTokenExpiresAt,
    googleGrantedScope: refreshTokenChanged ? '' : currentSettings.googleGrantedScope,
    ignorePatterns: [...payload.ignorePatterns],
    maxAttachmentSizeMB: payload.maxAttachmentSizeMB,
    debounceMs: payload.debounceMs,
    syncIntervalMinutes: payload.syncIntervalMinutes,
    appliedConfigVersion: Math.max(currentSettings.appliedConfigVersion || 0, doc.version),
  };

  if (!forceBootstrap && currentShared === incomingShared) {
    return { applied: false, reason: 'unchanged' };
  }

  return {
    applied: true,
    nextSettings,
    vaultIdChanged,
    refreshTokenChanged,
    rootFolderChanged,
    syncIntervalChanged,
    senderName: doc.senderName || 'another device',
  };
}

export function isPeerVersionNewer(localVersion: string, peerVersion?: string | null): boolean {
  if (!localVersion || !peerVersion) return false;
  return compareSemver(localVersion, peerVersion) < 0;
}
