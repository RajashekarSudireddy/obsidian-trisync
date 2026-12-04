import { initializeApp, deleteApp, type FirebaseApp } from 'firebase/app';
import {
  initializeAuth,
  inMemoryPersistence,
  signInWithEmailAndPassword,
  type Auth,
} from 'firebase/auth';
import {
  initializeFirestore,
  memoryLocalCache,
  doc,
  getDoc,
  onSnapshot,
  setDoc,
  disableNetwork,
  enableNetwork,
  terminate,
  type Firestore,
  type Unsubscribe,
} from 'firebase/firestore';
import { buildAccountConfigDocId } from '../sync/configSync';
import {
  compareSemver,
  type EncryptedConfigDocument,
  type FirebaseWebConfig,
  type SignalDocument,
  type SignalEntry,
} from '../types';
import { generateUuid } from '../utils/concurrency';

/**
 * Firebase Firestore real-time signal bus (`sync_signals/{vaultId}`).
 *
 * Mobile & Spark Free Tier Safeguards:
 * - Uses `initializeAuth(app, { persistence: inMemoryPersistence })` -> zero WKWebView IndexedDB hangs.
 * - Uses `initializeFirestore(app, { localCache: memoryLocalCache(), experimentalAutoDetectLongPolling: true })`.
 * - Unique FirebaseApp name per instance + `terminate(db)` + `deleteApp(app)` in `disconnect()` -> zero reload collisions.
 * - Rolling ring buffer of last 10 `SignalEntry` records (`{ seq, id, path, md5, parentMd5, trashed, isFolder }`).
 * - Batches/throttles writes to <= 1 write/sec (and sets `requiresDeltaSync: true` for bursts > 10 files).
 * - Exposes `reconnectNetwork()` (`disableNetwork` -> `enableNetwork`) to tear down zombie iOS sockets on >15s resume.
 */

export const SIGNAL_RING_BUFFER_SIZE = 10;
export const SIGNAL_MIN_WRITE_INTERVAL_MS = 1000;

export type OutgoingSignalItem = Omit<SignalEntry, 'seq'>;

export interface PublishSignalOptions {
  requiresDeltaSync?: boolean;
  immediate?: boolean;
}

export interface ISignalBus {
  connect(): Promise<void>;
  disconnect(): Promise<void>;
  reconnectNetwork(): Promise<void>;
  publishChanges(items: OutgoingSignalItem[], options?: PublishSignalOptions): Promise<void>;
  flushPendingSignals(): Promise<void>;
  subscribe(handler: (doc: SignalDocument) => void): () => void;
  publishEncryptedConfig?(doc: EncryptedConfigDocument): Promise<void>;
  subscribeConfig?(handler: (doc: EncryptedConfigDocument) => void): () => void;
  isConnected(): boolean;
}

/**
 * Pure, testable signal batcher enforcing <= 1 write/sec and rolling 10-item ring buffer.
 */
export class SignalBatcher {
  private seq: number;
  private ringBuffer: SignalEntry[] = [];
  private queuedItems: OutgoingSignalItem[] = [];
  private queuedRequiresDeltaSync = false;
  private lastWriteAt = 0;
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private inFlightFlush: Promise<void> | null = null;

  constructor(
    private readonly deviceId: string,
    private readonly writeDoc: (doc: SignalDocument) => Promise<void>,
    private readonly options: {
      minIntervalMs?: number;
      ringBufferSize?: number;
      initialSeq?: number;
      pluginVersion?: string;
      now?: () => number;
    } = {}
  ) {
    // Seed with monotonic HLC floor so cold boots never reset `seq` to 1
    this.seq = Math.max(options.initialSeq ?? 0, this.now());
  }

  private get minIntervalMs(): number {
    return this.options.minIntervalMs ?? SIGNAL_MIN_WRITE_INTERVAL_MS;
  }

  private get ringBufferSize(): number {
    return this.options.ringBufferSize ?? SIGNAL_RING_BUFFER_SIZE;
  }

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  private nextMonotonicSeq(): number {
    this.seq = Math.max(this.seq + 1, this.now());
    return this.seq;
  }

  /**
   * Synchronizes our local sequence counter and ring buffer with observed remote docs.
   */
  observeRemoteDocument(remoteDoc: SignalDocument): void {
    if (remoteDoc.seq > this.seq) {
      this.seq = remoteDoc.seq;
    }
    if (Array.isArray(remoteDoc.entries) && remoteDoc.entries.length > 0) {
      // Keep the latest entries from the shared document so our ring buffer retains history
      const merged = [...this.ringBuffer, ...remoteDoc.entries];
      const dedupBySeq = new Map<number, SignalEntry>();
      for (const e of merged) {
        dedupBySeq.set(e.seq, e);
      }
      this.ringBuffer = Array.from(dedupBySeq.values())
        .sort((a, b) => a.seq - b.seq)
        .slice(-this.ringBufferSize);
    }
  }

  enqueue(items: OutgoingSignalItem[], options: PublishSignalOptions = {}): Promise<void> {
    if (items.length === 0 && !options.requiresDeltaSync) {
      return Promise.resolve();
    }

    this.queuedItems.push(...items);
    if (options.requiresDeltaSync || this.queuedItems.length > this.ringBufferSize) {
      this.queuedRequiresDeltaSync = true;
    }

    const elapsed = this.now() - this.lastWriteAt;
    if (
      (options.immediate && elapsed >= this.minIntervalMs) ||
      this.lastWriteAt === 0 ||
      elapsed >= this.minIntervalMs
    ) {
      return this.flush();
    }

    if (!this.flushTimer) {
      const waitMs = Math.max(0, this.minIntervalMs - elapsed);
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        void this.flush();
      }, waitMs);
    }

    return Promise.resolve();
  }

  async flush(): Promise<void> {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }

    if (this.inFlightFlush) {
      await this.inFlightFlush;
      if (this.queuedItems.length === 0 && !this.queuedRequiresDeltaSync) {
        return;
      }
    }

    if (this.queuedItems.length === 0 && !this.queuedRequiresDeltaSync) {
      return;
    }

    const batch = this.queuedItems.splice(0, this.queuedItems.length);
    const requiresDeltaSync =
      this.queuedRequiresDeltaSync || batch.length > this.ringBufferSize;
    this.queuedRequiresDeltaSync = false;

    // Assign monotonic HLC sequence numbers; keep only the last `ringBufferSize` entries
    const sliced = batch.slice(-this.ringBufferSize);
    for (const item of sliced) {
      const entrySeq = this.nextMonotonicSeq();
      const entry: SignalEntry = {
        seq: entrySeq,
        id: item.id,
        path: item.path,
      };
      if (item.md5 !== undefined) entry.md5 = item.md5;
      if (item.parentMd5 !== undefined) entry.parentMd5 = item.parentMd5;
      if (item.trashed !== undefined) entry.trashed = item.trashed;
      if (item.isFolder !== undefined) entry.isFolder = item.isFolder;
      if (item.oldPath !== undefined) entry.oldPath = item.oldPath;
      this.ringBuffer.push(entry);
    }
    if (sliced.length === 0) {
      this.nextMonotonicSeq();
    }

    if (this.ringBuffer.length > this.ringBufferSize) {
      this.ringBuffer = this.ringBuffer.slice(-this.ringBufferSize);
    }

    const payload: SignalDocument = {
      seq: this.seq,
      pulseId: generateUuid(),
      sender: this.deviceId,
      ...(this.options.pluginVersion ? { pluginVersion: this.options.pluginVersion } : {}),
      updatedAt: this.now(),
      requiresDeltaSync,
      entries: [...this.ringBuffer],
    };

    this.lastWriteAt = this.now();
    this.inFlightFlush = this.writeDoc(payload).finally(() => {
      this.inFlightFlush = null;
    });

    await this.inFlightFlush;
  }

  dispose(): void {
    if (this.flushTimer) {
      clearTimeout(this.flushTimer);
      this.flushTimer = null;
    }
    this.queuedItems.length = 0;
    this.queuedRequiresDeltaSync = false;
  }
}

export interface FirestoreSignalBusOptions {
  firebaseConfig: FirebaseWebConfig;
  email: string;
  password: string;
  vaultId: string;
  deviceId: string;
  forceLongPolling?: boolean;
  initialLastSeenSeq?: number;
  initialLastSeenPulseId?: string;
  pluginVersion?: string;
  onPeerVersionObserved?: (version: string) => void;
  onCloudConfigMissing?: () => void;
  onLog?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

function parseEncryptedConfigDoc(raw: Partial<EncryptedConfigDocument> | undefined): EncryptedConfigDocument | null {
  if (
    !raw ||
    typeof raw.version !== 'number' ||
    typeof raw.sender !== 'string' ||
    typeof raw.ciphertext !== 'string'
  ) {
    return null;
  }
  return {
    version: raw.version,
    sender: raw.sender,
    senderName: typeof raw.senderName === 'string' ? raw.senderName : undefined,
    pluginVersion: typeof raw.pluginVersion === 'string' ? raw.pluginVersion : undefined,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
    ciphertext: raw.ciphertext,
  };
}

/**
 * Authenticates with Firebase Email & Password using an isolated in-memory app instance
 * and fetches the account-level encrypted config document (`sync_signals/uid_<uid>__config`).
 * Works on brand-new devices before `vaultId` is known.
 */
export async function fetchAccountEncryptedConfig(options: {
  firebaseConfig: FirebaseWebConfig;
  email: string;
  password: string;
  forceLongPolling?: boolean;
}): Promise<{ uid: string; configDoc: EncryptedConfigDocument | null }> {
  const { firebaseConfig, email, password, forceLongPolling } = options;
  if (!firebaseConfig || !firebaseConfig.apiKey || !firebaseConfig.projectId) {
    throw new Error('Firebase Web Config JSON is required. Paste it from Firebase Project Settings -> Web App.');
  }
  if (!email || !password) {
    throw new Error('Firebase email and password are required.');
  }

  const appName = `trisync-bootstrap-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const app = initializeApp(firebaseConfig, appName);
  let db: Firestore | null = null;
  try {
    const auth = initializeAuth(app, { persistence: inMemoryPersistence });
    const cred = await signInWithEmailAndPassword(auth, email, password);
    const uid = cred.user.uid;

    db = initializeFirestore(app, {
      localCache: memoryLocalCache(),
      ...(forceLongPolling
        ? { experimentalForceLongPolling: true }
        : { experimentalAutoDetectLongPolling: true }),
    });

    const configDocRef = doc(db, 'sync_signals', buildAccountConfigDocId(uid));
    const snap = await getDoc(configDocRef);
    const configDoc = snap.exists()
      ? parseEncryptedConfigDoc(snap.data() as Partial<EncryptedConfigDocument>)
      : null;

    return { uid, configDoc };
  } finally {
    if (db) {
      try {
        await terminate(db);
      } catch {
        // ignore
      }
    }
    try {
      await deleteApp(app);
    } catch {
      // ignore
    }
  }
}

export class FirestoreSignalBus implements ISignalBus {
  private readonly options: FirestoreSignalBusOptions;
  private readonly listeners = new Set<(doc: SignalDocument) => void>();
  private readonly configListeners = new Set<(doc: EncryptedConfigDocument) => void>();
  private app: FirebaseApp | null = null;
  private auth: Auth | null = null;
  private db: Firestore | null = null;
  private userUid: string | null = null;
  private unsubscribeSnapshot: Unsubscribe | null = null;
  private unsubscribeConfigSnapshot: Unsubscribe | null = null;
  private batcher: SignalBatcher;
  private connected = false;
  private lastSeenSeq: number;
  private lastSeenPulseId?: string;
  private lastSeenConfigVersion = 0;
  private latestPeerVersion: string | null = null;
  private initializedSnapshot = false;
  private configMissingNotified = false;

  constructor(options: FirestoreSignalBusOptions) {
    this.options = options;
    this.lastSeenSeq = options.initialLastSeenSeq ?? 0;
    this.lastSeenPulseId = options.initialLastSeenPulseId;
    this.batcher = new SignalBatcher(
      options.deviceId,
      (signalDoc) => this.writeSignalDocument(signalDoc),
      {
        initialSeq: this.lastSeenSeq,
        pluginVersion: options.pluginVersion,
      }
    );
  }

  isConnected(): boolean {
    return this.connected;
  }

  getLatestPeerVersion(): string | null {
    return this.latestPeerVersion;
  }

  private recordPeerVersion(version?: string): void {
    if (!version || typeof version !== 'string') return;
    if (!this.latestPeerVersion || compareSemver(this.latestPeerVersion, version) < 0) {
      this.latestPeerVersion = version;
      this.options.onPeerVersionObserved?.(version);
    }
  }

  subscribe(handler: (doc: SignalDocument) => void): () => void {
    this.listeners.add(handler);
    return () => {
      this.listeners.delete(handler);
    };
  }

  subscribeConfig(handler: (doc: EncryptedConfigDocument) => void): () => void {
    this.configListeners.add(handler);
    return () => {
      this.configListeners.delete(handler);
    };
  }

  async connect(): Promise<void> {
    if (this.connected) return;
    const { firebaseConfig, email, password, vaultId, forceLongPolling } = this.options;
    if (!firebaseConfig || !firebaseConfig.apiKey || !firebaseConfig.projectId) {
      throw new Error('Firebase configuration is incomplete');
    }
    if (!email || !password) {
      throw new Error('Firebase email and password are required');
    }

    // Unique app name avoids `app/duplicate-app` and `firestore/already-initialized` across plugin reloads
    const appName = `trisync-${vaultId}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
    const app = initializeApp(firebaseConfig, appName);
    this.app = app;

    try {
      // Strictly in-memory persistence avoids iOS WKWebView IndexedDB deadlocks!
      const auth = initializeAuth(app, {
        persistence: inMemoryPersistence,
      });
      this.auth = auth;

      const cred = await signInWithEmailAndPassword(auth, email, password);
      this.userUid = cred.user.uid;
      this.configMissingNotified = false;

      const db = initializeFirestore(app, {
        localCache: memoryLocalCache(),
        ...(forceLongPolling
          ? { experimentalForceLongPolling: true }
          : { experimentalAutoDetectLongPolling: true }),
      });
      this.db = db;
      this.initializedSnapshot = false;

      const docRef = doc(db, 'sync_signals', vaultId);
      this.unsubscribeSnapshot = onSnapshot(
        docRef,
        (snapshot) => {
          // Ignore local cache echoes
          if (snapshot.metadata.fromCache) return;
          if (!snapshot.exists()) {
            this.initializedSnapshot = true;
            return;
          }

          const raw = snapshot.data() as Partial<SignalDocument>;
          if (typeof raw.seq !== 'number' || typeof raw.sender !== 'string') {
            return;
          }

          const signalDoc: SignalDocument = {
            seq: raw.seq,
            pulseId: typeof raw.pulseId === 'string' ? raw.pulseId : undefined,
            sender: raw.sender,
            pluginVersion: typeof raw.pluginVersion === 'string' ? raw.pluginVersion : undefined,
            updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
            requiresDeltaSync: Boolean(raw.requiresDeltaSync),
            entries: Array.isArray(raw.entries) ? (raw.entries as SignalEntry[]) : [],
          };

          if (signalDoc.sender !== this.options.deviceId && signalDoc.pluginVersion) {
            this.recordPeerVersion(signalDoc.pluginVersion);
          }

          this.batcher.observeRemoteDocument(signalDoc);

          // Ignore initial boot snapshot if already seen (by pulseId, or seq fallback for legacy docs)
          if (!this.initializedSnapshot) {
            this.initializedSnapshot = true;
            if (
              (signalDoc.pulseId && signalDoc.pulseId === this.lastSeenPulseId) ||
              (!signalDoc.pulseId && signalDoc.seq <= this.lastSeenSeq)
            ) {
              return;
            }
          }

          // Ignore our own echoes
          if (signalDoc.sender === this.options.deviceId) {
            if (signalDoc.pulseId) this.lastSeenPulseId = signalDoc.pulseId;
            if (signalDoc.seq > this.lastSeenSeq) this.lastSeenSeq = signalDoc.seq;
            return;
          }

          // On live snapshots from peers, deduplicate strictly by pulseId so concurrent
          // pulses with colliding/lower HLC seq are NEVER dropped!
          if (signalDoc.pulseId) {
            if (signalDoc.pulseId === this.lastSeenPulseId) {
              return;
            }
            this.lastSeenPulseId = signalDoc.pulseId;
          } else if (signalDoc.seq <= this.lastSeenSeq) {
            return;
          }

          if (signalDoc.seq > this.lastSeenSeq) {
            this.lastSeenSeq = signalDoc.seq;
          }

          for (const listener of this.listeners) {
            try {
              listener(signalDoc);
            } catch (err) {
              this.options.onLog?.('error', `Signal listener error: ${String(err)}`);
            }
          }
        },
        (error) => {
          this.options.onLog?.('warn', `Firestore onSnapshot error: ${error.message}`);
        }
      );

      // Account-level encrypted config doc in the same `sync_signals` collection
      // (`sync_signals/uid_<uid>__config` matches existing UID-locked security rules)
      const configDocRef = doc(db, 'sync_signals', buildAccountConfigDocId(this.userUid));
      this.unsubscribeConfigSnapshot = onSnapshot(
        configDocRef,
        (snapshot) => {
          if (snapshot.metadata.fromCache) return;
          if (!snapshot.exists()) {
            if (!this.configMissingNotified) {
              this.configMissingNotified = true;
              this.options.onCloudConfigMissing?.();
            }
            return;
          }
          const cfgDoc = parseEncryptedConfigDoc(
            snapshot.data() as Partial<EncryptedConfigDocument>
          );
          if (!cfgDoc) return;
          if (cfgDoc.sender !== this.options.deviceId && cfgDoc.pluginVersion) {
            this.recordPeerVersion(cfgDoc.pluginVersion);
          }
          if (cfgDoc.sender === this.options.deviceId) {
            if (cfgDoc.version > this.lastSeenConfigVersion) {
              this.lastSeenConfigVersion = cfgDoc.version;
            }
            return;
          }
          if (cfgDoc.version <= this.lastSeenConfigVersion) return;
          this.lastSeenConfigVersion = cfgDoc.version;

          for (const listener of this.configListeners) {
            try {
              listener(cfgDoc);
            } catch (err) {
              this.options.onLog?.('error', `Config listener error: ${String(err)}`);
            }
          }
        },
        (error) => {
          this.options.onLog?.('warn', `Firestore config listener warning: ${error.message}`);
        }
      );

      this.connected = true;
    } catch (err) {
      await this.disconnect();
      throw err;
    }
  }

  private async writeSignalDocument(signalDoc: SignalDocument): Promise<void> {
    if (!this.db || !this.connected) return;
    try {
      const docRef = doc(this.db, 'sync_signals', this.options.vaultId);
      await setDoc(docRef, signalDoc);
      if (signalDoc.pulseId) {
        this.lastSeenPulseId = signalDoc.pulseId;
      }
      if (signalDoc.seq > this.lastSeenSeq) {
        this.lastSeenSeq = signalDoc.seq;
      }
    } catch (err) {
      this.options.onLog?.('warn', `Firestore signal write failed (Drive fallback active): ${String(err)}`);
    }
  }

  async publishEncryptedConfig(configDoc: EncryptedConfigDocument): Promise<void> {
    if (!this.db || !this.connected || !this.userUid) {
      throw new Error('Firestore signal bus is not connected.');
    }
    const configDocRef = doc(this.db, 'sync_signals', buildAccountConfigDocId(this.userUid));
    await setDoc(configDocRef, configDoc);
    if (configDoc.version > this.lastSeenConfigVersion) {
      this.lastSeenConfigVersion = configDoc.version;
    }
  }

  async publishChanges(
    items: OutgoingSignalItem[],
    options: PublishSignalOptions = {}
  ): Promise<void> {
    if (!this.connected) return;
    await this.batcher.enqueue(items, options);
  }

  async flushPendingSignals(): Promise<void> {
    if (!this.connected) return;
    await this.batcher.flush();
  }

  /**
   * Tears down zombie half-open TCP sockets after mobile backgrounding >15s (P1 #4).
   */
  async reconnectNetwork(): Promise<void> {
    if (!this.db || !this.connected) return;
    try {
      await disableNetwork(this.db);
      await enableNetwork(this.db);
    } catch (err) {
      this.options.onLog?.('warn', `Firestore reconnectNetwork warning: ${String(err)}`);
    }
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.batcher.dispose();

    if (this.unsubscribeSnapshot) {
      try {
        this.unsubscribeSnapshot();
      } catch {
        // ignore
      }
      this.unsubscribeSnapshot = null;
    }

    if (this.unsubscribeConfigSnapshot) {
      try {
        this.unsubscribeConfigSnapshot();
      } catch {
        // ignore
      }
      this.unsubscribeConfigSnapshot = null;
    }

    if (this.db) {
      try {
        await terminate(this.db);
      } catch {
        // ignore
      }
      this.db = null;
    }

    this.auth = null;
    this.userUid = null;

    if (this.app) {
      try {
        await deleteApp(this.app);
      } catch {
        // ignore
      }
      this.app = null;
    }
  }
}
