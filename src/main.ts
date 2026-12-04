import { Notice, Platform, Plugin, TAbstractFile, TFolder, requestUrl } from 'obsidian';
import { GoogleAuthManager, hasFullDriveScope, type HttpRequestFn } from './auth/googleAuth';
import { GoogleDriveClient } from './drive/driveClient';
import { FirestoreSignalBus, fetchAccountEncryptedConfig } from './signal/firestoreSignal';
import {
  applyIncomingEncryptedConfig,
  createEncryptedConfigDocument,
  isPeerVersionNewer,
  type ApplyEncryptedConfigResult,
} from './sync/configSync';
import { SyncEngine } from './sync/syncEngine';
import { ObsidianVaultAdapter } from './sync/vaultStore';
import {
  DEFAULT_SETTINGS,
  compareSemver,
  type EncryptedConfigDocument,
  type SyncStatusState,
  type TriSyncSettings,
} from './types';
import { ActivityModal } from './ui/activityModal';
import { TriSyncSettingTab } from './ui/settingsTab';
import { KeyedDebouncer, generateUuid } from './utils/concurrency';

const SOCKET_RECONNECT_THRESHOLD_MS = 15_000;
const STATUS_LABELS: Record<SyncStatusState, string> = {
  idle: 'TriSync', syncing: 'TriSync: Syncing…', offline: 'TriSync: Offline',
  'auth-error': 'TriSync: Auth Error', paused: 'TriSync: Paused',
};

function createObsidianHttpRequest(): HttpRequestFn {
  return async (params) => {
    const res = await requestUrl({ url: params.url, method: params.method ?? 'GET', headers: params.headers, body: params.body, throw: false });
    let json: unknown;
    try { json = res.json; } catch { /* binary or non-JSON */ }
    return { status: res.status, headers: res.headers ?? {}, text: res.text ?? '', json, arrayBuffer: res.arrayBuffer ?? new ArrayBuffer(0) };
  };
}

export default class TriSyncPlugin extends Plugin {
  settings!: TriSyncSettings;
  authManager!: GoogleAuthManager;
  driveClient!: GoogleDriveClient;
  signalBus: FirestoreSignalBus | null = null;
  vaultAdapter!: ObsidianVaultAdapter;
  syncEngine!: SyncEngine;
  debouncer!: KeyedDebouncer;

  private vaultReady = false;
  private hiddenAt: number | null = null;
  private statusDotEl: HTMLElement | null = null;
  private statusTextEl: HTMLElement | null = null;
  private configUnsubscribe: (() => void) | null = null;
  private periodicSyncTimerId: number | null = null;
  private configPublishTimer: ReturnType<typeof setTimeout> | null = null;
  private applyingRemoteConfig = false;
  private latestPeerPluginVersion: string | null = null;

  private isSyncActive(): boolean {
    return this.vaultReady && this.settings.autoSyncEnabled && this.authManager.isConfigured();
  }

  private getTokenPayload() {
    const s = this.settings;
    return {
      clientId: s.googleClientId, clientSecret: s.googleClientSecret, refreshToken: s.googleRefreshToken,
      accessToken: s.googleAccessToken, tokenExpiresAt: s.googleTokenExpiresAt, grantedScope: s.googleGrantedScope,
    };
  }

  async onload(): Promise<void> {
    await this.loadSettings();
    this.debouncer = new KeyedDebouncer(this.settings.debounceMs);
    this.vaultAdapter = new ObsidianVaultAdapter(this.app, { pluginId: this.manifest.id, caseInsensitive: Platform.isMacOS || Platform.isIosApp || Platform.isWin });
    const httpRequest = createObsidianHttpRequest();
    this.authManager = new GoogleAuthManager({
      tokens: this.getTokenPayload(), httpRequest, isDesktop: Platform.isDesktopApp,
      onTokensUpdated: async (t) => {
        Object.assign(this.settings, { googleAccessToken: t.accessToken, googleRefreshToken: t.refreshToken, googleTokenExpiresAt: t.tokenExpiresAt, ...(t.grantedScope ? { googleGrantedScope: t.grantedScope } : {}) });
        await this.saveSettings();
      },
      onAuthCircuitTripped: (reason) => { new Notice(`TriSync: Google OAuth paused (${reason}). Open Settings -> TriSync to re-authenticate.`, 12_000); this.updateStatusBar('auth-error'); },
    });
    this.driveClient = new GoogleDriveClient({ auth: this.authManager, httpRequest });
    this.syncEngine = new SyncEngine({
      settings: this.settings, vault: this.vaultAdapter, drive: this.driveClient, signalBus: null,
      callbacks: {
        onStatusChange: (st) => this.updateStatusBar(st),
        onConflict: (rec) => new Notice(`TriSync conflict saved: ${rec.conflictPath}`, 8000),
        onVaultRootFolderResolved: async (rootId) => { this.settings.vaultRootFolderId = rootId; await this.saveSettings(); },
      },
    });
    await this.syncEngine.init();
    this.syncEngine.setPaused(!this.settings.autoSyncEnabled);
    this.vaultAdapter.setTempRenameHopCallback((o, t, n) => { const s = this.syncEngine.getEchoSuppressor(); s.recordRename(o, t); s.recordRename(t, n); });
    this.addSettingTab(new TriSyncSettingTab(this.app, this));
    this.addRibbonIcon('refresh-cw', 'TriSync: Sync Now', () => void this.triggerManualSync());
    if (Platform.isDesktopApp) {
      const bar = this.addStatusBarItem();
      bar.addClass('trisync-status-bar');
      this.statusDotEl = bar.createSpan({ cls: 'trisync-status-dot is-idle' });
      this.statusTextEl = bar.createSpan({ text: 'TriSync' });
      bar.addEventListener('click', () => this.openActivityModal());
    }
    this.registerCommands();
    this.registerLifecycleListeners();
    this.app.workspace.onLayoutReady(async () => {
      await new Promise((r) => setTimeout(r, 150));
      this.vaultReady = true;
      this.registerVaultWatchers();
      if (this.settings.autoSyncEnabled && this.authManager.isConfigured()) {
        await this.reconnectSignalBus().catch(() => {});
        void this.syncEngine.onResume();
      }
    });
    this.restartPeriodicSyncTimer();
  }

  restartPeriodicSyncTimer(): void {
    if (this.periodicSyncTimerId !== null) window.clearInterval(this.periodicSyncTimerId);
    const intervalMs = Math.max(1, this.settings.syncIntervalMinutes || 5) * 60_000;
    this.periodicSyncTimerId = window.setInterval(() => {
      if (this.isSyncActive()) void this.syncEngine.runDeltaSync().catch(() => {});
    }, intervalMs);
  }

  onunload(): void {
    this.vaultReady = false;
    if (this.periodicSyncTimerId !== null) { window.clearInterval(this.periodicSyncTimerId); this.periodicSyncTimerId = null; }
    if (this.configPublishTimer !== null) { clearTimeout(this.configPublishTimer); this.configPublishTimer = null; }
    this.configUnsubscribe?.();
    this.configUnsubscribe = null;
    this.debouncer?.clear();
    this.syncEngine?.dispose();
    this.authManager?.dispose();
    if (this.signalBus) { const bus = this.signalBus; this.signalBus = null; void bus.disconnect(); }
  }

  private registerCommands(): void {
    this.addCommand({ id: 'trisync-sync-now', name: 'Sync Now (Delta Sync)', callback: () => void this.triggerManualSync() });
    this.addCommand({ id: 'trisync-full-reconcile', name: 'Run Full Vault Reconcile', callback: () => void this.runWithNotice('reconcile', async () => { await this.debouncer.flushAll(); await this.syncEngine.fullReconcile(); }, 'TriSync: Full reconcile complete.') });
    this.addCommand({ id: 'trisync-open-activity', name: 'Show Sync Activity & Conflicts', callback: () => this.openActivityModal() });
    this.addCommand({
      id: 'trisync-toggle-pause', name: 'Pause / Resume Automatic Sync',
      callback: async () => {
        const paused = !this.syncEngine.isPaused();
        this.syncEngine.setPaused(paused);
        this.settings.autoSyncEnabled = !paused;
        await this.saveSettings();
        new Notice(paused ? 'TriSync paused.' : 'TriSync resumed.');
      },
    });
  }

  private async runWithNotice(label: string, fn: () => Promise<void>, okMsg: string): Promise<void> {
    if (!this.authManager.isConfigured()) { new Notice('TriSync: Configure Google Drive credentials in Settings first.'); return; }
    try { await fn(); new Notice(okMsg); }
    catch (err) { new Notice(`TriSync ${label} failed: ${err instanceof Error ? err.message : String(err)}`); }
  }

  private registerVaultWatchers(): void {
    const ready = () => this.vaultReady && this.authManager.isConfigured();
    this.registerEvent(this.app.vault.on('create', (f: TAbstractFile) => {
      if (!ready()) return;
      void (f instanceof TFolder ? this.syncEngine.handleLocalFolderCreate(f.path) : this.syncEngine.handleLocalCreateOrModify(f.path)).catch(() => {});
    }));
    this.registerEvent(this.app.vault.on('modify', (f: TAbstractFile) => {
      if (!ready() || f instanceof TFolder) return;
      this.debouncer.schedule(f.path, () => this.syncEngine.handleLocalCreateOrModify(f.path));
    }));
    this.registerEvent(this.app.vault.on('delete', (f: TAbstractFile) => {
      if (!ready()) return;
      if (f instanceof TFolder) { void this.syncEngine.handleLocalFolderDelete(f.path).catch(() => {}); return; }
      this.debouncer.cancel(f.path);
      void this.syncEngine.handleLocalDelete(f.path).catch(() => {});
    }));
    this.registerEvent(this.app.vault.on('rename', (f: TAbstractFile, oldPath: string) => {
      if (!ready()) return;
      this.debouncer.cancel(oldPath);
      void this.syncEngine.handleLocalRename(oldPath, f.path, f instanceof TFolder).catch(() => {});
    }));
  }

  private registerLifecycleListeners(): void {
    this.registerEvent(this.app.workspace.on('editor-change', () => {
      const active = this.app.workspace.getActiveFile();
      if (active) this.vaultAdapter.recordActiveEditorEdit(active.path, Date.now());
    }));
    this.registerEvent(this.app.workspace.on('active-leaf-change', () => {
      if (this.vaultReady) void this.debouncer.flushAll();
    }));
    this.registerDomEvent(document, 'visibilitychange', () => {
      if (!this.vaultReady) return;
      if (document.visibilityState === 'hidden') { this.hiddenAt = Date.now(); void this.debouncer.flushAll(); return; }
      if (document.visibilityState === 'visible') {
        const bgMs = this.hiddenAt !== null ? Date.now() - this.hiddenAt : 0;
        this.hiddenAt = null;
        if (!this.settings.autoSyncEnabled || !this.authManager.isConfigured()) return;
        if (bgMs > SOCKET_RECONNECT_THRESHOLD_MS && this.signalBus?.isConnected()) void this.signalBus.reconnectNetwork();
        void this.syncEngine.onResume();
      }
    });
    this.registerDomEvent(window, 'online', () => {
      if (!this.isSyncActive()) return;
      if (this.signalBus?.isConnected()) void this.signalBus.reconnectNetwork();
      else void this.reconnectSignalBus().catch(() => {});
      void this.syncEngine.onResume();
    });
    this.registerDomEvent(window, 'focus', () => {
      if (this.isSyncActive()) void this.syncEngine.onResume();
    });
  }

  async runDesktopGoogleSignIn(): Promise<void> {
    this.authManager.updateCredentials({ clientId: this.settings.googleClientId, clientSecret: this.settings.googleClientSecret });
    const t = await this.authManager.startDesktopOAuthFlow((url) => window.open(url, '_blank'));
    Object.assign(this.settings, {
      googleAccessToken: t.accessToken, googleRefreshToken: t.refreshToken,
      googleTokenExpiresAt: t.tokenExpiresAt, googleGrantedScope: t.grantedScope ?? '',
    });
    await this.saveSettings();
    if (t.grantedScope && !hasFullDriveScope(t.grantedScope)) {
      new Notice('TriSync warning: Google did not grant full "drive" scope. Re-authenticate and check full Google Drive access.', 12_000);
    }
    await this.syncEngine.resetChangeCursor();
    await this.ensureVaultRootFolderResolved().catch(() => {});
    if (this.settings.autoSyncConfig && this.signalBus?.isConnected() && this.settings.firebasePassword) {
      await this.publishSharedConfigNow(true).catch(() => {});
    }
    if (this.settings.autoSyncEnabled) void this.syncEngine.runDeltaSync().catch(() => {});
  }

  async ensureVaultRootFolderResolved(): Promise<void> {
    if (!this.settings.vaultRootFolderId && this.authManager.isConfigured()) {
      this.settings.vaultRootFolderId = await this.driveClient.ensureVaultRootFolder(this.settings.vaultName || 'ObsidianVault');
      await this.saveSettings();
    }
  }

  private async commitAppliedConfig(res: Extract<ApplyEncryptedConfigResult, { applied: true }>, isBootstrap: boolean): Promise<void> {
    this.applyingRemoteConfig = true;
    try {
      this.settings = res.nextSettings;
      if (res.rootFolderChanged) await this.syncEngine.resetForNewVaultRoot(res.nextSettings.vaultRootFolderId);
      else if (isBootstrap || res.refreshTokenChanged) await this.syncEngine.resetChangeCursor();
      await this.saveSettings();
      await this.reinitializeServices();
      if (isBootstrap || res.syncIntervalChanged) this.restartPeriodicSyncTimer();
      if (!isBootstrap) new Notice(`TriSync: Synced updated config from ${res.senderName}.`, 6000);
      if ((isBootstrap || res.refreshTokenChanged || res.rootFolderChanged || res.vaultIdChanged) && this.settings.autoSyncEnabled && this.authManager.isConfigured()) {
        void this.syncEngine.runDeltaSync().catch(() => {});
      }
    } finally {
      this.applyingRemoteConfig = false;
    }
  }

  async signInAndSyncFromCloud(): Promise<'restored' | 'seeded' | 'needs-google-auth'> {
    const fc = this.settings.firebaseConfig;
    if (!fc?.apiKey || !fc.projectId) throw new Error('Paste your Firebase Web Config (JSON or JS snippet) first.');
    const { configDoc } = await fetchAccountEncryptedConfig({
      firebaseConfig: fc, email: this.settings.firebaseEmail, password: this.settings.firebasePassword, forceLongPolling: this.settings.forceLongPolling,
    });
    if (configDoc) {
      const res = await applyIncomingEncryptedConfig(this.settings, configDoc, { forceBootstrap: true });
      if (!res.applied) throw new Error(res.error || 'Could not decrypt cloud config with this Firebase password.');
      await this.commitAppliedConfig(res, true);
      return 'restored';
    }
    await this.reconnectSignalBus();
    if (this.authManager.isConfigured()) {
      await this.ensureVaultRootFolderResolved().catch(() => {});
      await this.publishSharedConfigNow(true);
      return 'seeded';
    }
    return 'needs-google-auth';
  }

  getLatestPeerPluginVersion(): string | null { return this.latestPeerPluginVersion; }
  isOutdatedAgainstPeer(): boolean { return isPeerVersionNewer(this.manifest.version, this.latestPeerPluginVersion); }

  scheduleSharedConfigPublish(): void {
    if (this.applyingRemoteConfig || !this.settings.autoSyncConfig || !this.signalBus?.isConnected() || !this.authManager.isConfigured() || !this.settings.firebasePassword) return;
    if (this.configPublishTimer !== null) clearTimeout(this.configPublishTimer);
    this.configPublishTimer = setTimeout(() => { this.configPublishTimer = null; void this.publishSharedConfigNow(true).catch(() => {}); }, 1500);
  }

  async publishSharedConfigNow(silent = false): Promise<void> {
    if (this.applyingRemoteConfig) return;
    if (!this.signalBus?.isConnected()) { if (!silent) new Notice('TriSync: Sign in to your Firebase Cloud Account first to push config.'); return; }
    if (!this.authManager.isConfigured()) { if (!silent) new Notice('TriSync: Sign in to Google Drive before pushing cloud config.'); return; }
    await this.ensureVaultRootFolderResolved().catch(() => {});
    const { doc, nextVersion } = await createEncryptedConfigDocument(this.settings, { pluginVersion: this.manifest.version });
    this.settings.appliedConfigVersion = nextVersion;
    await this.saveData(this.settings);
    await this.signalBus.publishEncryptedConfig(doc);
    if (!silent) new Notice('TriSync: Encrypted cloud config pushed to all devices.');
  }

  private async handleIncomingEncryptedConfig(doc: EncryptedConfigDocument): Promise<void> {
    const res = await applyIncomingEncryptedConfig(this.settings, doc);
    if (!res.applied) {
      if (res.reason === 'unchanged' && doc.version > this.settings.appliedConfigVersion) {
        this.settings.appliedConfigVersion = doc.version;
        await this.saveData(this.settings);
      }
      return;
    }
    await this.commitAppliedConfig(res, false);
  }

  async reconnectSignalBus(): Promise<void> {
    this.configUnsubscribe?.();
    this.configUnsubscribe = null;
    if (this.signalBus) {
      this.syncEngine.attachSignalBus(null);
      await this.signalBus.disconnect();
      this.signalBus = null;
    }
    const { firebaseConfig, firebaseEmail, firebasePassword, vaultId } = this.settings;
    if (!firebaseConfig || !firebaseEmail || !firebasePassword || !vaultId) return;

    const snap = this.syncEngine.getIndexSnapshot();
    const bus = new FirestoreSignalBus({
      firebaseConfig, email: firebaseEmail, password: firebasePassword, vaultId,
      deviceId: this.settings.deviceId, forceLongPolling: this.settings.forceLongPolling,
      initialLastSeenSeq: snap.lastSeenSignalSeq, initialLastSeenPulseId: snap.lastSeenPulseId,
      pluginVersion: this.manifest.version,
      onPeerVersionObserved: (ver) => {
        if (!this.latestPeerPluginVersion || compareSemver(this.latestPeerPluginVersion, ver) < 0) this.latestPeerPluginVersion = ver;
      },
      onCloudConfigMissing: () => {
        if (Platform.isDesktopApp && this.settings.autoSyncConfig && this.authManager.isConfigured() && this.settings.firebasePassword) {
          void this.publishSharedConfigNow(true).catch(() => {});
        }
      },
    });
    await bus.connect();
    this.signalBus = bus;
    this.syncEngine.attachSignalBus(bus);
    this.configUnsubscribe = bus.subscribeConfig((cfg) => void this.handleIncomingEncryptedConfig(cfg));
  }

  async reinitializeServices(): Promise<void> {
    this.authManager.updateCredentials(this.getTokenPayload());
    const curRoot = this.syncEngine.getIndexSnapshot().vaultRootFolderId;
    if (curRoot && this.settings.vaultRootFolderId && curRoot !== this.settings.vaultRootFolderId) {
      await this.syncEngine.resetForNewVaultRoot(this.settings.vaultRootFolderId);
    }
    this.syncEngine.updateSettings(this.settings);
    this.debouncer.setDefaultDelay(this.settings.debounceMs);
    await this.reconnectSignalBus().catch(() => {});
  }

  triggerManualSync(): Promise<void> {
    return this.runWithNotice('sync', async () => {
      await this.debouncer.flushAll();
      await this.syncEngine.flushOfflineQueue();
      await this.syncEngine.runDeltaSync();
    }, 'TriSync: Vault synced.');
  }

  openActivityModal(): void {
    new ActivityModal(
      this.app, this.syncEngine,
      () => `${this.settings.deviceName} (${this.settings.deviceId.slice(0, 8)})`,
      () => Boolean(this.signalBus?.isConnected()),
      () => this.authManager.isCircuitOpen(),
      () => this.triggerManualSync(),
      (p) => this.vaultAdapter.findExistingPath(p)
    ).open();
  }

  private updateStatusBar(status: SyncStatusState): void {
    if (!this.statusDotEl || !this.statusTextEl) return;
    this.statusDotEl.className = `trisync-status-dot is-${status}`;
    this.statusTextEl.setText(STATUS_LABELS[status]);
  }

  async loadSettings(): Promise<void> {
    const loaded = (await this.loadData()) as Partial<TriSyncSettings> | null;
    this.settings = {
      ...DEFAULT_SETTINGS,
      ...(loaded ?? {}),
      ignorePatterns: Array.isArray(loaded?.ignorePatterns) ? loaded!.ignorePatterns : [...DEFAULT_SETTINGS.ignorePatterns],
    };
    let mutated = false;
    if (!this.settings.deviceId) { this.settings.deviceId = generateUuid(); mutated = true; }
    if (!this.settings.vaultId) { this.settings.vaultId = generateUuid(); mutated = true; }
    if (!loaded?.vaultName) {
      const name = this.app.vault.getName?.();
      if (name) { this.settings.vaultName = name; mutated = true; }
    }
    if (!loaded?.deviceName) {
      this.settings.deviceName = Platform.isIosApp ? 'iPhone' : Platform.isAndroidApp ? 'Android' : Platform.isMacOS ? 'MacBook' : 'Desktop';
      mutated = true;
    }
    if (mutated) await this.saveData(this.settings);
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
    this.syncEngine?.updateSettings(this.settings);
    this.authManager?.updateCredentials(this.getTokenPayload());
  }
}
