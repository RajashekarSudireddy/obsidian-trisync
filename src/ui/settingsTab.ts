import { App, Notice, Platform, PluginSettingTab, Setting } from 'obsidian';
import { hasFullDriveScope } from '../auth/googleAuth';
import { parseFirebaseConfigInput, parseQuickSetupToken } from '../sync/configSync';
import type TriSyncPlugin from '../main';

export class TriSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: TriSyncPlugin) { super(app, plugin); }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;
    const banner = (cls: 'is-error' | 'is-success', strong: string, text: string) => {
      const el = containerEl.createDiv({ cls: `trisync-banner ${cls}` });
      if (strong) el.createEl('strong', { text: strong });
      el.createSpan({ text });
    };
    const addText = (name: string, desc: string, val: string, onChange: (v: string) => Promise<void>, opts?: { ph?: string; secret?: boolean }) =>
      new Setting(containerEl).setName(name).setDesc(desc).addText((t) => {
        if (opts?.secret) t.inputEl.type = 'password';
        if (opts?.ph) t.setPlaceholder(opts.ph);
        t.setValue(val).onChange((v) => void onChange(v));
      });
    const addToggle = (name: string, desc: string, val: boolean, onChange: (v: boolean) => Promise<void>) =>
      new Setting(containerEl).setName(name).setDesc(desc).addToggle((t) => t.setValue(val).onChange((v) => void onChange(v)));
    const addNum = (name: string, desc: string, val: number, min: number, max: number, onValid: (n: number) => Promise<void>) =>
      addText(name, desc, String(val), async (v) => { const n = Number(v); if (!Number.isNaN(n) && n >= min && n <= max) await onValid(n); });
    const runBtn = (btn: { setDisabled(b: boolean): void }, fn: () => Promise<void>, errPrefix: string) => async () => {
      btn.setDisabled(true);
      try { await fn(); this.display(); }
      catch (err) { new Notice(`${errPrefix}: ${err instanceof Error ? err.message : String(err)}`, 10_000); }
      finally { btn.setDisabled(false); }
    };

    containerEl.createEl('h2', { text: 'TriSync — Google Drive + Firestore Real-Time Sync' });

    if (this.plugin.authManager.isCircuitOpen()) {
      banner('is-error', 'Google OAuth Paused (invalid_grant): ', `${this.plugin.authManager.getCircuitReason()}. Ensure GCP OAuth is In Production and sign in again on Desktop.`);
    } else if (this.plugin.authManager.isConfigured()) {
      const hasScope = Boolean(s.googleGrantedScope);
      if (hasScope && !hasFullDriveScope(s.googleGrantedScope)) {
        banner('is-error', 'Limited Google Drive scope: ', `Active token only has "${s.googleGrantedScope}". Re-authenticate on Desktop and approve full Drive access.`);
      } else {
        banner('is-success', '', `Google Drive connected (${hasScope ? 'drive' : 'verifying'}) · Root: ${s.vaultRootFolderId || 'pending'} · Firestore: ${this.plugin.signalBus?.isConnected() ? 'Live' : 'Disconnected'} · Cloud config: ${s.autoSyncConfig && this.plugin.signalBus?.isConnected() ? 'Active' : 'Sign in below'}`);
      }
    }
    if (this.plugin.isOutdatedAgainstPeer()) {
      banner('is-error', 'Plugin version mismatch: ', `Running v${this.plugin.manifest.version}; peer is on v${this.plugin.getLatestPeerPluginVersion()}. Update via BRAT.`);
    }

    // --- Cloud Account Sign-In ---
    containerEl.createEl('h3', { text: 'Cloud Account Sign-In (MacBook, iPhone & Android)' });
    const desc = containerEl.createEl('p', {
      text: 'Paste a 1-line TRISYNC_SETUP token (from npm run setup), a raw Firebase Console JS snippet, or Firebase JSON — then sign in with Email & Password.',
      cls: 'setting-item-description',
    });
    desc.style.marginBottom = '12px';

    new Setting(containerEl)
      .setName('Firebase Web Config (or TRISYNC_SETUP token)')
      .setDesc('Accepts TRISYNC_SETUP:..., raw Firebase Console JS (`const firebaseConfig = {...}`), or JSON.')
      .addTextArea((area) => {
        area.inputEl.addClass('trisync-textarea');
        area.setPlaceholder('TRISYNC_SETUP:... or {"apiKey":"...","projectId":"...","appId":"..."}');
        area.setValue(s.firebaseConfig ? JSON.stringify(s.firebaseConfig, null, 2) : '');
        area.onChange(async (val) => {
          const trimmed = val.trim();
          if (!trimmed) { s.firebaseConfig = null; await this.plugin.saveSettings(); return; }
          const bundle = parseQuickSetupToken(trimmed);
          if (bundle) {
            s.firebaseConfig = bundle.firebaseConfig;
            if (bundle.firebaseEmail) s.firebaseEmail = bundle.firebaseEmail;
            if (bundle.vaultName) s.vaultName = bundle.vaultName;
            if (bundle.googleClientId) s.googleClientId = bundle.googleClientId;
            if (bundle.googleClientSecret) s.googleClientSecret = bundle.googleClientSecret;
            await this.plugin.saveSettings();
            new Notice('TriSync Quick Setup imported! Enter your Firebase password and click Sign In.');
            this.display();
            return;
          }
          const parsed = parseFirebaseConfigInput(trimmed);
          if (parsed) { s.firebaseConfig = parsed; await this.plugin.saveSettings(); }
        });
      });

    addText('Account email', 'Your personal Firebase Auth email.', s.firebaseEmail, async (v) => {
      s.firebaseEmail = v.trim(); await this.plugin.saveSettings();
    }, { ph: 'you@example.com' });

    addText('Account password', 'Authenticates Firebase and derives the local AES-256-GCM key (never stored in Firestore).', s.firebasePassword, async (v) => {
      s.firebasePassword = v; await this.plugin.saveSettings();
    }, { ph: 'Enter password', secret: true });

    const cloudActions = new Setting(containerEl)
      .setName('Sign in & sync across devices')
      .setDesc(this.plugin.signalBus?.isConnected()
        ? 'Connected to Firebase. Re-pull cloud config or push changes to all devices.'
        : 'Restores encrypted vault config on new devices, or seeds it from your first desktop.')
      .addButton((btn) => btn
        .setButtonText(this.plugin.signalBus?.isConnected() ? 'Restore / Re-sync Config' : 'Sign In & Sync Vault')
        .setCta()
        .onClick(runBtn(btn, async () => {
          const out = await this.plugin.signInAndSyncFromCloud();
          new Notice(out === 'restored'
            ? 'TriSync signed in! Cloud config restored and vault sync started.'
            : out === 'seeded'
              ? 'TriSync connected and encrypted cloud config saved for all devices!'
              : 'Firebase connected! Now sign in with Google Drive below.', 8000);
        }, 'Cloud sign-in failed')));

    if (this.plugin.authManager.isConfigured()) {
      cloudActions.addButton((btn) => btn.setButtonText('Push Config Now').onClick(runBtn(btn, () => this.plugin.publishSharedConfigNow(false), 'Config push failed')));
    }

    addToggle('Auto-sync shared config across devices', 'Syncs Google Drive re-auth tokens & shared prefs encrypted via Firestore.', s.autoSyncConfig, async (v) => {
      s.autoSyncConfig = v; await this.plugin.saveSettings(); this.display();
    });
    addToggle('Force Firestore long polling', 'Enable if a corporate proxy or iOS network blocks WebChannel streaming.', s.forceLongPolling, async (v) => {
      s.forceLongPolling = v; await this.plugin.saveSettings(); await this.plugin.reconnectSignalBus().catch(() => {});
    });

    // --- Device & Vault ---
    containerEl.createEl('h3', { text: 'Device & Vault Identity' });
    addText('Device name', `Friendly name used in conflict copies (Device ID: ${s.deviceId}).`, s.deviceName, async (v) => {
      s.deviceName = v.trim() || 'My Device'; await this.plugin.saveSettings();
    }, { ph: 'MacBook / iPhone / Android' });
    addText('Vault name (Drive folder)', 'Synced under My Drive/ObsidianSync/<VaultName>/.', s.vaultName, async (v) => {
      s.vaultName = v.trim() || 'ObsidianVault'; await this.plugin.saveSettings(); this.plugin.scheduleSharedConfigPublish();
    }, { ph: 'MainVault' });
    addText('Vault ID (Firestore signal doc)', 'Shared automatically across all devices signed into your Cloud Account.', s.vaultId, async (v) => {
      s.vaultId = v.trim(); await this.plugin.saveSettings();
    });
    addText('Vault Root Folder ID', 'Auto-resolved on initial sync and shared via your Cloud Account.', s.vaultRootFolderId, async (v) => {
      s.vaultRootFolderId = v.trim(); await this.plugin.saveSettings(); this.plugin.scheduleSharedConfigPublish();
    }, { ph: 'Auto-resolved on initial sync' });

    // --- Google Drive OAuth ---
    containerEl.createEl('h3', { text: 'Google Drive API v3 (drive)' });
    addText('Google OAuth Client ID', 'Desktop app OAuth client from Google Cloud Console (Production mode).', s.googleClientId, async (v) => {
      s.googleClientId = v.trim(); await this.plugin.saveSettings();
    });
    addText('Google OAuth Client Secret', 'Required by Google for Desktop OAuth token/refresh endpoints alongside PKCE.', s.googleClientSecret, async (v) => {
      s.googleClientSecret = v.trim(); await this.plugin.saveSettings();
    }, { secret: true });

    const authSetting = new Setting(containerEl)
      .setName('Google Drive authorization')
      .setDesc(Platform.isDesktopApp
        ? 'Opens your browser via temporary 127.0.0.1 loopback (120s timeout) and pushes refreshed tokens to mobile.'
        : 'Synced automatically from your Cloud Account above. Re-authenticate on Desktop if expired.');

    if (Platform.isDesktopApp) {
      authSetting.addButton((btn) => btn
        .setButtonText(s.googleRefreshToken ? 'Re-authenticate Google Drive' : 'Sign in with Google')
        .setCta()
        .onClick(runBtn(btn, async () => { await this.plugin.runDesktopGoogleSignIn(); new Notice('Google Drive connected successfully!'); }, 'Google sign-in failed')));
    }
    if (this.plugin.authManager.isCircuitOpen()) {
      authSetting.addButton((btn) => btn.setButtonText('Reset Auth Breaker').onClick(() => { this.plugin.authManager.resetCircuit(); this.display(); }));
    }
    if (s.googleRefreshToken) {
      authSetting.addButton((btn) => btn.setButtonText('Sign Out').setWarning().onClick(async () => {
        Object.assign(s, { googleRefreshToken: '', googleAccessToken: '', googleTokenExpiresAt: 0, googleGrantedScope: '' });
        await this.plugin.saveSettings();
        new Notice('Signed out of Google Drive.');
        this.display();
      }));
    }

    // --- Sync Preferences ---
    containerEl.createEl('h3', { text: 'Sync Preferences' });
    addToggle('Enable automatic sync', '', s.autoSyncEnabled, async (v) => {
      s.autoSyncEnabled = v; await this.plugin.saveSettings(); this.plugin.syncEngine.setPaused(!v);
    });
    addNum('Typing debounce (ms)', 'Delay before uploading note edits (flushed on app switch/background).', s.debounceMs, 100, 10_000, async (n) => {
      s.debounceMs = n; this.plugin.debouncer.setDefaultDelay(n); await this.plugin.saveSettings(); this.plugin.scheduleSharedConfigPublish();
    });
    addNum('Google Drive poll interval (minutes)', 'Fallback check for external Drive edits when idle (1–60 min).', s.syncIntervalMinutes, 1, 60, async (n) => {
      s.syncIntervalMinutes = Math.round(n); await this.plugin.saveSettings(); this.plugin.restartPeriodicSyncTimer(); this.plugin.scheduleSharedConfigPublish();
    });
    addNum('Max attachment size (MB)', 'Files larger than this are skipped to protect mobile memory (default 50 MB).', s.maxAttachmentSizeMB, 1, 500, async (n) => {
      s.maxAttachmentSizeMB = n; await this.plugin.saveSettings(); this.plugin.scheduleSharedConfigPublish();
    });

    new Setting(containerEl)
      .setName('Ignore patterns (one glob per line)')
      .setDesc('Paths matching these globs are never synced.')
      .addTextArea((area) => {
        area.inputEl.addClass('trisync-textarea');
        area.setValue(s.ignorePatterns.join('\n')).onChange(async (v) => {
          s.ignorePatterns = v.split('\n').map((l) => l.trim()).filter(Boolean);
          await this.plugin.saveSettings();
          this.plugin.scheduleSharedConfigPublish();
        });
      });

    new Setting(containerEl)
      .setName('Manual sync actions')
      .addButton((btn) => btn.setButtonText('Run Full Reconcile').setCta().onClick(async () => {
        try { await this.plugin.syncEngine.fullReconcile(); new Notice('TriSync full reconcile complete.'); this.display(); }
        catch (err) { new Notice(`Reconcile failed: ${err instanceof Error ? err.message : String(err)}`); }
      }))
      .addButton((btn) => btn.setButtonText('Open Activity Log').onClick(() => this.plugin.openActivityModal()));
  }
}
