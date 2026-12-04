# TriSync (`obsidian-trisync`) Setup Guide

This guide walks you through setting up **Google Drive API v3 (`drive` scope)** and **Firebase Firestore (Spark Free Tier — $0/month, no credit card)** so your Obsidian vault syncs in ~1–2 seconds across **macOS**, **iOS**, and **Android**.

---

## ADHD Version (Quick-Scan Checklist)

> Want the full explanations and details? Skip down to [Section 1](#1-google-cloud-project--drive-api-v3).

### ⚡ Fastest Path: 1-Command Setup (~45 Seconds)
If you have Node 22+ on your computer:
```bash
npm run setup
```
- **With `gcloud` + `firebase` CLIs installed:** auto-creates your GCP/Firebase project, enables Drive + Firestore APIs, creates your 1 user, locks sign-ups, deploys UID-locked Firestore rules, and prints a **1-line `TRISYNC_SETUP:...` token** (or writes `data.json` straight into your vault!).
- **Without CLIs:** runs a fast guided mode that opens the exact console URLs, accepts raw Firebase JS snippets (no manual JSON formatting), and prints the same **1-line `TRISYNC_SETUP:...` token**.
- **In Obsidian:** paste that single token into the **first box** in **Settings → TriSync**, type your password, click **Sign in with Google**, and click **Sign In & Sync Vault**. Done!

### The 10-Second Mental Model (Manual Path)
You're wiring **TriSync** to two free Google services (no credit card):
- **Google Drive** = stores your actual `.md` notes & files
- **Firebase (Spark Free)** = instant ~1–2s sync pings + 1-step phone login

**Tip:** You can paste the raw `const firebaseConfig = { ... };` JS snippet straight from Firebase Console into TriSync Settings — no manual JSON editing required.

### 1. Google Drive (The Storage)
Open [Google Cloud Console](https://console.cloud.google.com/):
- [ ] **Create a project** (e.g. `my-obsidian-trisync`).
- [ ] Go to **APIs & Services → Library** → search **Google Drive API** → **Enable**.
- [ ] Open **OAuth consent screen** (or **Google Auth Platform**):
  - Choose **External**, add an app name + your email.
  - Add scope: `https://www.googleapis.com/auth/drive`
  - Go to **Audience → Publish App** (*In Production*).
  > **Don't skip Publish App!** Leaving it in *Testing* breaks your login every 7 days.
- [ ] Go to **Credentials → Create Credentials → OAuth client ID** → choose **Desktop app**.
- [ ] Copy & save your **Client ID** and **Client Secret**.

### 2. Firebase (Fast Sync + Easy Phone Login)
Open [Firebase Console](https://console.firebase.google.com/) (stay on the **Spark Free** plan):
- [ ] **Create or link a project**.
- [ ] **Build → Firestore Database → Create database** → **Production mode** + closest region.
- [ ] **Build → Authentication → Sign-in method** → enable **Email/Password**.
- [ ] **Authentication → Users → Add user** → create **one** personal email + password, then **copy its User UID**.
- [ ] **Authentication → Settings → User actions** → **uncheck** *"Enable create (sign-up)"* *(locks everyone else out)*.
- [ ] **Firestore Database → Rules** → paste the snippet below (swap in your copied UID) → **Publish**:
  ```javascript
  rules_version = '2';
  service cloud.firestore {
    match /databases/{database}/documents {
      match /sync_signals/{vaultId} {
        allow read, write: if request.auth != null
          && request.auth.uid == "YOUR_UID";
      }
    }
  }
  ```
- [ ] **Project Settings (gear icon) → Your apps → Add Web App (`</>`)** → **copy the Firebase Config JSON**.

### 3. Main Computer (Desktop)
Open Obsidian on your Mac/PC:
- [ ] **Settings → Community plugins → Browse** → install & enable **BRAT**.
- [ ] **BRAT Settings → Add Beta plugin** → paste `https://github.com/RajashekarSudireddy/obsidian-trisync` → **Add Plugin**.
- [ ] Enable **TriSync** in **Community plugins** *(turn on BRAT auto-update too)*.
- [ ] Open **Settings → TriSync**:
  - Set **Device Name** (e.g. `MacBook`) & **Vault Name** (e.g. `MainVault`).
  - Paste Google **Client ID** + **Client Secret** → click **Sign in with Google** *(on "App isn't verified", click **Advanced → Continue** — normal for your own private app)*.
  - Paste **Firebase Web Config JSON**, **Email**, and **Password**.
  - Click **Run Full Reconcile / Initial Sync**.

**Checkpoint:** Your vault is now live in `My Drive/ObsidianSync/<VaultName>/`.

### 4. Phone / Any Other Device (~60 Seconds)
On iPhone, Android, or a 2nd computer:
- [ ] Install **BRAT** in Obsidian → add the same GitHub URL → enable **TriSync**.
- [ ] Open **Settings → TriSync → Cloud Account Sign-In**.
- [ ] Paste **Firebase Web Config JSON** + enter **Firebase Email & Password** → tap **Sign In & Sync Vault**.

**Done!** It automatically pulls your encrypted Google Drive login — no Google OAuth steps needed on mobile.

---

## 1. Google Cloud Project & Drive API v3

1. Open [Google Cloud Console](https://console.cloud.google.com/) and create a personal project (e.g. `my-obsidian-trisync`).
2. Go to **APIs & Services → Library**, search for **Google Drive API**, and click **Enable**.

### 1.1 Configure OAuth Consent Screen (**Production Mode**)

> **CRITICAL — Avoid 7-Day Refresh Token Expiration**
> OAuth apps left in **Testing** mode automatically expire refresh tokens every **7 days**. For your own personal OAuth app, you can publish it to **In Production** (without submitting for public Google verification) and click **Advanced → Continue** during sign-in so your refresh token stays valid indefinitely.

1. Go to **APIs & Services → OAuth consent screen** (or **Google Auth Platform → Branding / Audience**).
2. Choose **External** user type.
3. Fill in an app name (e.g. `TriSync Personal`) and your personal email for support & developer contact.
4. Add the scope:
   - `https://www.googleapis.com/auth/drive`
5. Go to **Audience** and click **Publish App** to switch status to **In Production**.
   - During MacBook sign-in, Google will show an *"App isn't verified"* warning screen because it is your private personal OAuth app. Click **Advanced → Go to TriSync Personal (unsafe) → Continue** once. Your refresh token will then stay valid indefinitely across Mac, iPhone, and Android.

### 1.2 Create a Desktop OAuth Client

1. Go to **APIs & Services → Credentials → Create Credentials → OAuth client ID**.
2. Application type: **Desktop app** (required so Google permits ephemeral loopback redirects `http://127.0.0.1:<port>/callback`).
3. Copy both:
   - **Client ID**
   - **Client Secret** *(required by Google's Desktop OAuth token/refresh endpoints even alongside PKCE)*

### 1.3 Creating or Uploading Files Directly in Google Drive

Because TriSync requests the `drive` scope (while strictly limiting sync operations to `My Drive/ObsidianSync/<VaultName>/`):
- Files and folders created or uploaded directly into `My Drive/ObsidianSync/<VaultName>/` via Google Drive Web, Drive Mobile, Drive for Desktop, or other tools **will automatically sync** to your Obsidian vault on the next sync (or immediately when clicking **Sync Now**).
- Native Google Workspace documents (Google Docs, Sheets, Slides, Forms, Shortcuts) cannot be downloaded as raw Markdown/binary files and are safely skipped without interrupting sync.
- If you previously signed in with the older `drive.file` scope, add `https://www.googleapis.com/auth/drive` in Google Cloud Console and click **Re-authenticate Google Drive** on Desktop — all signed-in mobile devices receive the refreshed token automatically.

---

## 2. Firebase Firestore (Spark Free Tier)

You can attach Firebase to the same Google Cloud project (or create a separate free Spark project) in [Firebase Console](https://console.firebase.google.com/).

1. Keep the project on the **Spark (Free)** plan — no billing card required.
2. **Enable Firestore Database**:
   - Go to **Build → Firestore Database → Create database**.
   - Start in **Production mode** and pick the region closest to you.
3. **Enable Authentication (Single Personal User)**:
   - Go to **Build → Authentication → Get started → Sign-in method**.
   - Enable **Email/Password**.
   - Go to **Authentication → Users → Add user** and create one personal email/password account for TriSync.
   - Copy that user's **User UID** (e.g. `AbC123XyZ...`).
   - **Disable public sign-up**: Go to **Authentication → Settings → User actions** and **uncheck "Enable create (sign-up)"** so nobody else can ever register an account on your Firebase project.
4. **Apply Firestore Security Rules (UID-Locked)**:
   - Go to **Firestore Database → Rules**, paste the following (replacing `YOUR_UID` with the exact User UID from Step 3), and click **Publish**:

```javascript
rules_version = '2';
service cloud.firestore {
  match /databases/{database}/documents {
    match /sync_signals/{vaultId} {
      allow read, write: if request.auth != null
        && request.auth.uid == "YOUR_UID";
    }
  }
}
```

> Why `request.auth.uid` instead of email? Firebase normalizes `request.auth.token.email` to lowercase, so mixed-case email rules silently fail. Comparing `request.auth.uid == "YOUR_UID"` is exact, immutable, and immune to email casing issues.

5. **Get the Firebase Web Config**:
   - Go to **Project Settings (gear icon) → Your apps → Add app → Web (`</>`)**.
   - Register an app name (e.g. `TriSync`) and copy the JSON config object (`apiKey`, `authDomain`, `projectId`, `appId`, etc.).

---

## 3. Build & Install the Plugin

### 3.1 Build from Source (on MacBook)

```bash
cd obsidian-trisync
npm install
npm run build
```

This produces `main.js` alongside `manifest.json` and `styles.css`.

### 3.2 Install on macOS (MacBook)

1. Copy `main.js`, `manifest.json`, and `styles.css` into:
   ```text
   <YourVault>/.obsidian/plugins/obsidian-trisync/
   ```
2. In Obsidian: **Settings → Community plugins → Enable TriSync**.
3. Open **Settings → TriSync**:
   - Set **Device Name** to `MacBook` (each device automatically gets its own unique `deviceId`).
   - Set **Vault Name** (e.g. `MainVault`).
   - Paste Google **Client ID** and **Client Secret**, then click **Sign in with Google**.
     - Your browser opens to Google OAuth (`127.0.0.1:<port>/callback`, auto-closes after 120s).
     - Click **Advanced → Continue** and approve Google Drive (`drive`) access.
   - Paste your **Firebase Web Config JSON**, Firebase **Email**, and **Password**.
   - Click **Run Full Reconcile / Initial Sync**.
     - TriSync creates `My Drive/ObsidianSync/<VaultName>/` and stores its **`vaultRootFolderId`**, uploads your vault, and verifies Firestore signaling.

### 3.3 Install & Onboard on iPhone (iOS), Android, or Any New Device (Zero Export/Import!)

1. Install **TriSync** via **BRAT** (`https://github.com/RajashekarSudireddy/obsidian-trisync`) and enable **Auto-update plugins at startup** in BRAT on Desktop, iPhone, and Android.
2. **Sign in on iPhone / Android (or any 2nd device)**:
   - Open **Settings → TriSync → Cloud Account Sign-In**.
   - Paste your **Firebase Web Config JSON** (from Step 2.5), enter your **Firebase Email** and **Firebase Password**, and tap **Sign In & Sync Vault**.
   - TriSync signs into Firebase Auth, fetches your encrypted cloud config (`sync_signals/uid_<uid>__config`, matching your existing UID-locked rule), decrypts it locally with your password via PBKDF2 + AES-256-GCM, assigns a fresh unique `deviceId`, and immediately syncs your vault.
   - **Automatic updates forever:** Existing devices automatically receive Google Drive re-auth tokens and shared preference updates whenever you change them on Desktop — no Setup Bundles ever needed.

---

## 4. Troubleshooting

- **`invalid_grant` / Auth Circuit Breaker**: TriSync automatically pauses Drive requests if Google revokes or expires a refresh token. Re-authenticate on Desktop (confirm your OAuth app is **In Production**), and paired mobile devices will receive the new token automatically.
- **iOS Background Resume**: Switching back to Obsidian on iPhone after >15s automatically cycles the Firestore network socket and runs an immediate `changes.list` delta sync.
- **Conflicts**: Overlapping edits or binary collisions never lose data — TriSync keeps the canonical file intact and writes `<Name> (conflict <Device> YYYY-MM-DD HHmmss).<ext>` (Android-safe filename with no colons). Open **TriSync: Show Activity & Conflicts** from the command palette to inspect and click directly into any conflict file.
