import { App, Notice, Platform, PluginSettingTab, Setting } from 'obsidian';
import { hasFullDriveScope } from '../auth/googleAuth';
import type { FirebaseWebConfig } from '../types';
import type TriSyncPlugin from '../main';

export class TriSyncSettingTab extends PluginSettingTab {
  constructor(app: App, private readonly plugin: TriSyncPlugin) {
    super(app, plugin);
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    const s = this.plugin.settings;

    containerEl.createEl('h2', { text: 'TriSync — Google Drive + Firestore Real-Time Sync' });

    if (this.plugin.authManager.isCircuitOpen()) {
      const banner = containerEl.createDiv({ cls: 'trisync-banner is-error' });
      banner.createEl('strong', { text: 'Google OAuth Paused (invalid_grant): ' });
      banner.createSpan({
        text: `${this.plugin.authManager.getCircuitReason()}. Ensure your GCP OAuth Consent Screen is in Production mode and sign in again on MacBook.`,
      });
    } else if (this.plugin.authManager.isConfigured()) {
      const hasKnownScope = Boolean(s.googleGrantedScope);
      const hasFullScope = hasFullDriveScope(s.googleGrantedScope);
      if (hasKnownScope && !hasFullScope) {
        const warn = containerEl.createDiv({ cls: 'trisync-banner is-error' });
        warn.createEl('strong', { text: 'Limited Google Drive scope detected: ' });
        warn.createSpan({
          text: `Active token only has "${s.googleGrantedScope}" (missing full "drive" scope), so files created directly in Google Drive are hidden. Re-authenticate on MacBook and check the full Drive access box.`,
        });
      } else {
        const scopeLabel = hasKnownScope ? 'drive' : 'verifying on next refresh';
        const configSyncLabel =
          s.autoSyncConfig && this.plugin.signalBus?.isConnected()
            ? 'Cloud config: Active'
            : 'Cloud config: Sign in below';
        const banner = containerEl.createDiv({ cls: 'trisync-banner is-success' });
        banner.setText(
          `Google Drive connected (${scopeLabel}) · Vault Root ID: ${s.vaultRootFolderId || '(pending initial sync)'} · Firestore: ${this.plugin.signalBus?.isConnected() ? 'Live' : 'Disconnected'} · ${configSyncLabel}`
        );
      }
    }

    if (this.plugin.isOutdatedAgainstPeer()) {
      const peerVer = this.plugin.getLatestPeerPluginVersion();
      const verBanner = containerEl.createDiv({ cls: 'trisync-banner is-error' });
      verBanner.createEl('strong', { text: 'Plugin version mismatch: ' });
      verBanner.createSpan({
        text: `This device is running TriSync v${this.plugin.manifest.version}, while another device is on v${peerVer}. Update via BRAT so all devices stay aligned.`,
      });
    }

    // --- Cloud Account Sign-In (Zero-Bundle Multi-Device Setup) ---
    containerEl.createEl('h3', { text: 'Cloud Account Sign-In (MacBook, iPhone & Android)' });

    const signInDesc = containerEl.createEl('p', {
      text: 'Paste your Firebase Web Config JSON and sign in with your Firebase Email & Password on any device to automatically restore your encrypted vault settings & Google Drive credentials — no Setup Bundles needed.',
      cls: 'setting-item-description',
    });
    signInDesc.style.marginBottom = '12px';

    new Setting(containerEl)
      .setName('Firebase Web Config JSON')
      .setDesc('Paste the JSON object from Firebase Project Settings -> Web App.')
      .addTextArea((area) => {
        area.inputEl.addClass('trisync-textarea');
        area.setPlaceholder('{"apiKey":"...","projectId":"...","appId":"..."}');
        area.setValue(s.firebaseConfig ? JSON.stringify(s.firebaseConfig, null, 2) : '');
        area.onChange(async (val) => {
          const trimmed = val.trim();
          if (!trimmed) {
            s.firebaseConfig = null;
            await this.plugin.saveSettings();
            return;
          }
          try {
            const parsed = JSON.parse(trimmed) as FirebaseWebConfig;
            if (parsed.apiKey && parsed.projectId) {
              s.firebaseConfig = parsed;
              await this.plugin.saveSettings();
            }
          } catch {
            // Wait until valid JSON is finished
          }
        });
      });

    new Setting(containerEl)
      .setName('Account email')
      .setDesc('Your personal Firebase Auth email.')
      .addText((text) =>
        text
          .setPlaceholder('you@example.com')
          .setValue(s.firebaseEmail)
          .onChange(async (val) => {
            s.firebaseEmail = val.trim();
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Account password')
      .setDesc('Used to authenticate and derive the local AES-256-GCM key for your encrypted cloud config (never stored in Firestore).')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.setPlaceholder('Enter password');
        text.setValue(s.firebasePassword).onChange(async (val) => {
          s.firebasePassword = val;
          await this.plugin.saveSettings();
        });
      });

    const cloudActions = new Setting(containerEl)
      .setName('Sign in & sync across devices')
      .setDesc(
        this.plugin.signalBus?.isConnected()
          ? 'Connected to Firebase. Click Sign In & Restore to re-pull cloud config, or Push Config Now to broadcast changes.'
          : 'Restores your encrypted vault config on new devices, or connects and seeds it from your first desktop device.'
      )
      .addButton((btn) =>
        btn
          .setButtonText(
            this.plugin.signalBus?.isConnected() ? 'Restore / Re-sync Config' : 'Sign In & Sync Vault'
          )
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            try {
              const outcome = await this.plugin.signInAndSyncFromCloud();
              if (outcome === 'restored') {
                new Notice('TriSync signed in! Cloud config restored and vault sync started.');
              } else if (outcome === 'seeded') {
                new Notice('TriSync connected and encrypted cloud config saved for all devices!');
              } else {
                new Notice(
                  'Firebase connected! Now sign in with Google Drive below to finish first-time setup.',
                  8000
                );
              }
              this.display();
            } catch (err) {
              new Notice(
                `Cloud sign-in failed: ${err instanceof Error ? err.message : String(err)}`,
                10_000
              );
            } finally {
              btn.setDisabled(false);
            }
          })
      );

    if (this.plugin.authManager.isConfigured()) {
      cloudActions.addButton((btn) =>
        btn.setButtonText('Push Config Now').onClick(async () => {
          btn.setDisabled(true);
          try {
            await this.plugin.publishSharedConfigNow(false);
            this.display();
          } catch (err) {
            new Notice(`Config push failed: ${err instanceof Error ? err.message : String(err)}`);
          } finally {
            btn.setDisabled(false);
          }
        })
      );
    }

    new Setting(containerEl)
      .setName('Auto-sync shared config across devices')
      .setDesc(
        'Automatically syncs Google Drive re-auth tokens and shared preferences encrypted via Firestore (never overwrites Device ID/Name).'
      )
      .addToggle((toggle) =>
        toggle.setValue(s.autoSyncConfig).onChange(async (val) => {
          s.autoSyncConfig = val;
          await this.plugin.saveSettings();
          this.display();
        })
      );

    new Setting(containerEl)
      .setName('Force Firestore long polling')
      .setDesc('Enable if a corporate proxy or iOS network blocks WebChannel streaming.')
      .addToggle((toggle) =>
        toggle.setValue(s.forceLongPolling).onChange(async (val) => {
          s.forceLongPolling = val;
          await this.plugin.saveSettings();
          await this.plugin.reconnectSignalBus().catch(() => {});
        })
      );

    // --- Device & Vault ---
    containerEl.createEl('h3', { text: 'Device & Vault Identity' });

    new Setting(containerEl)
      .setName('Device name')
      .setDesc(`Friendly name used in conflict copies (Device ID: ${s.deviceId}).`)
      .addText((text) =>
        text
          .setPlaceholder('MacBook / iPhone / Android')
          .setValue(s.deviceName)
          .onChange(async (val) => {
            s.deviceName = val.trim() || 'My Device';
            await this.plugin.saveSettings();
          })
      );

    new Setting(containerEl)
      .setName('Vault name (Drive folder)')
      .setDesc('Synced under My Drive/ObsidianSync/<VaultName>/.')
      .addText((text) =>
        text
          .setPlaceholder('MainVault')
          .setValue(s.vaultName)
          .onChange(async (val) => {
            s.vaultName = val.trim() || 'ObsidianVault';
            await this.plugin.saveSettings();
            this.plugin.scheduleSharedConfigPublish();
          })
      );

    new Setting(containerEl)
      .setName('Vault ID (Firestore signal doc)')
      .setDesc('Shared automatically across all devices signed into your Cloud Account.')
      .addText((text) =>
        text.setValue(s.vaultId).onChange(async (val) => {
          s.vaultId = val.trim();
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('Vault Root Folder ID')
      .setDesc('Populated automatically on first sync and synced via your Cloud Account to prevent duplicate Drive folders.')
      .addText((text) =>
        text
          .setPlaceholder('Auto-resolved on initial sync')
          .setValue(s.vaultRootFolderId)
          .onChange(async (val) => {
            s.vaultRootFolderId = val.trim();
            await this.plugin.saveSettings();
            this.plugin.scheduleSharedConfigPublish();
          })
      );

    // --- Google Drive OAuth ---
    containerEl.createEl('h3', { text: 'Google Drive API v3 (drive)' });

    new Setting(containerEl)
      .setName('Google OAuth Client ID')
      .setDesc('Desktop app OAuth client from Google Cloud Console (Production mode). Synced automatically to mobile.')
      .addText((text) =>
        text.setValue(s.googleClientId).onChange(async (val) => {
          s.googleClientId = val.trim();
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName('Google OAuth Client Secret')
      .setDesc('Required by Google for Desktop OAuth token/refresh endpoints alongside PKCE. Synced automatically to mobile.')
      .addText((text) => {
        text.inputEl.type = 'password';
        text.setValue(s.googleClientSecret).onChange(async (val) => {
          s.googleClientSecret = val.trim();
          await this.plugin.saveSettings();
        });
      });

    const authSetting = new Setting(containerEl)
      .setName('Google Drive authorization')
      .setDesc(
        Platform.isDesktopApp
          ? 'Opens your browser to authenticate via temporary 127.0.0.1 loopback (120s timeout) and automatically pushes the refreshed token to mobile.'
          : 'Synced automatically from your Cloud Account above. Re-authenticate on MacBook if your Google token ever expires.'
      );

    if (Platform.isDesktopApp) {
      authSetting.addButton((btn) =>
        btn
          .setButtonText(s.googleRefreshToken ? 'Re-authenticate Google Drive' : 'Sign in with Google')
          .setCta()
          .onClick(async () => {
            btn.setDisabled(true);
            try {
              await this.plugin.runDesktopGoogleSignIn();
              new Notice('Google Drive connected successfully!');
              this.display();
            } catch (err) {
              new Notice(`Google sign-in failed: ${err instanceof Error ? err.message : String(err)}`);
            } finally {
              btn.setDisabled(false);
            }
          })
      );
    }

    if (this.plugin.authManager.isCircuitOpen()) {
      authSetting.addButton((btn) =>
        btn.setButtonText('Reset Auth Breaker').onClick(() => {
          this.plugin.authManager.resetCircuit();
          this.display();
        })
      );
    }

    if (s.googleRefreshToken) {
      authSetting.addButton((btn) =>
        btn
          .setButtonText('Sign Out')
          .setWarning()
          .onClick(async () => {
            s.googleRefreshToken = '';
            s.googleAccessToken = '';
            s.googleTokenExpiresAt = 0;
            s.googleGrantedScope = '';
            await this.plugin.saveSettings();
            this.plugin.authManager.updateCredentials({
              refreshToken: '',
              accessToken: '',
              tokenExpiresAt: 0,
              grantedScope: '',
            });
            new Notice('Signed out of Google Drive.');
            this.display();
          })
      );
    }

    // --- Sync Preferences ---
    containerEl.createEl('h3', { text: 'Sync Preferences' });

    new Setting(containerEl)
      .setName('Enable automatic sync')
      .addToggle((toggle) =>
        toggle.setValue(s.autoSyncEnabled).onChange(async (val) => {
          s.autoSyncEnabled = val;
          await this.plugin.saveSettings();
          this.plugin.syncEngine.setPaused(!val);
        })
      );

    new Setting(containerEl)
      .setName('Typing debounce (ms)')
      .setDesc('Delay before uploading note edits (flushed immediately on app switch or background).')
      .addText((text) =>
        text.setValue(String(s.debounceMs)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isNaN(parsed) && parsed >= 100 && parsed <= 10000) {
            s.debounceMs = parsed;
            this.plugin.debouncer.setDefaultDelay(parsed);
            await this.plugin.saveSettings();
            this.plugin.scheduleSharedConfigPublish();
          }
        })
      );

    new Setting(containerEl)
      .setName('Google Drive poll interval (minutes)')
      .setDesc('How often to check Google Drive directly for external edits when idle (1–60 min; default 5).')
      .addText((text) =>
        text.setValue(String(s.syncIntervalMinutes)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isNaN(parsed) && parsed >= 1 && parsed <= 60) {
            s.syncIntervalMinutes = Math.round(parsed);
            await this.plugin.saveSettings();
            this.plugin.restartPeriodicSyncTimer();
            this.plugin.scheduleSharedConfigPublish();
          }
        })
      );

    new Setting(containerEl)
      .setName('Max attachment size (MB)')
      .setDesc('Files larger than this are skipped to protect mobile WKWebView memory (default 50 MB).')
      .addText((text) =>
        text.setValue(String(s.maxAttachmentSizeMB)).onChange(async (val) => {
          const parsed = Number(val);
          if (!Number.isNaN(parsed) && parsed >= 1 && parsed <= 500) {
            s.maxAttachmentSizeMB = parsed;
            await this.plugin.saveSettings();
            this.plugin.scheduleSharedConfigPublish();
          }
        })
      );

    new Setting(containerEl)
      .setName('Ignore patterns (one glob per line)')
      .setDesc('Paths matching these globs are never synced.')
      .addTextArea((area) => {
        area.inputEl.addClass('trisync-textarea');
        area.setValue(s.ignorePatterns.join('\n'));
        area.onChange(async (val) => {
          s.ignorePatterns = val
            .split('\n')
            .map((line) => line.trim())
            .filter((line) => line.length > 0);
          await this.plugin.saveSettings();
          this.plugin.scheduleSharedConfigPublish();
        });
      });

    new Setting(containerEl)
      .setName('Manual sync actions')
      .addButton((btn) =>
        btn
          .setButtonText('Run Full Reconcile')
          .setCta()
          .onClick(async () => {
            try {
              await this.plugin.syncEngine.fullReconcile();
              new Notice('TriSync full reconcile complete.');
              this.display();
            } catch (err) {
              new Notice(`Reconcile failed: ${err instanceof Error ? err.message : String(err)}`);
            }
          })
      )
      .addButton((btn) =>
        btn.setButtonText('Open Activity Log').onClick(() => {
          this.plugin.openActivityModal();
        })
      );
  }
}
