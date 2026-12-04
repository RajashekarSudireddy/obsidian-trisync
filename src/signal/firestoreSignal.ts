import { initializeApp, deleteApp, type FirebaseApp } from 'firebase/app';
import { initializeAuth, inMemoryPersistence, signInWithEmailAndPassword } from 'firebase/auth';
import {
  initializeFirestore, memoryLocalCache, doc, getDoc, onSnapshot, setDoc,
  disableNetwork, enableNetwork, terminate, type Firestore, type Unsubscribe,
} from 'firebase/firestore';
import { buildAccountConfigDocId } from '../sync/configSync';
import { compareSemver, type EncryptedConfigDocument, type FirebaseWebConfig, type SignalDocument, type SignalEntry } from '../types';
import { generateUuid } from '../utils/concurrency';

export const SIGNAL_RING_BUFFER_SIZE = 10;
export const SIGNAL_MIN_WRITE_INTERVAL_MS = 1000;
export type OutgoingSignalItem = Omit<SignalEntry, 'seq'>;
export interface PublishSignalOptions { requiresDeltaSync?: boolean; immediate?: boolean; }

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
    private readonly options: { minIntervalMs?: number; ringBufferSize?: number; initialSeq?: number; pluginVersion?: string; now?: () => number } = {}
  ) {
    this.seq = Math.max(options.initialSeq ?? 0, this.now());
  }

  private get minIntervalMs(): number { return this.options.minIntervalMs ?? SIGNAL_MIN_WRITE_INTERVAL_MS; }
  private get ringBufferSize(): number { return this.options.ringBufferSize ?? SIGNAL_RING_BUFFER_SIZE; }
  private now(): number { return (this.options.now ?? Date.now)(); }
  private nextSeq(): number { return (this.seq = Math.max(this.seq + 1, this.now())); }

  observeRemoteDocument(remoteDoc: SignalDocument): void {
    if (remoteDoc.seq > this.seq) this.seq = remoteDoc.seq;
    if (Array.isArray(remoteDoc.entries) && remoteDoc.entries.length > 0) {
      const dedup = new Map<number, SignalEntry>();
      for (const e of [...this.ringBuffer, ...remoteDoc.entries]) dedup.set(e.seq, e);
      this.ringBuffer = Array.from(dedup.values()).sort((a, b) => a.seq - b.seq).slice(-this.ringBufferSize);
    }
  }

  enqueue(items: OutgoingSignalItem[], options: PublishSignalOptions = {}): Promise<void> {
    if (items.length === 0 && !options.requiresDeltaSync) return Promise.resolve();
    this.queuedItems.push(...items);
    if (options.requiresDeltaSync || this.queuedItems.length > this.ringBufferSize) this.queuedRequiresDeltaSync = true;
    const elapsed = this.now() - this.lastWriteAt;
    if (this.lastWriteAt === 0 || elapsed >= this.minIntervalMs) return this.flush();
    if (!this.flushTimer) {
      this.flushTimer = setTimeout(() => { this.flushTimer = null; void this.flush(); }, Math.max(0, this.minIntervalMs - elapsed));
    }
    return Promise.resolve();
  }

  async flush(): Promise<void> {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
    if (this.inFlightFlush) {
      await this.inFlightFlush;
      if (this.queuedItems.length === 0 && !this.queuedRequiresDeltaSync) return;
    }
    if (this.queuedItems.length === 0 && !this.queuedRequiresDeltaSync) return;

    const batch = this.queuedItems.splice(0);
    const requiresDeltaSync = this.queuedRequiresDeltaSync || batch.length > this.ringBufferSize;
    this.queuedRequiresDeltaSync = false;

    const sliced = batch.slice(-this.ringBufferSize);
    for (const item of sliced) {
      const entry: SignalEntry = { seq: this.nextSeq(), id: item.id, path: item.path };
      for (const k of ['md5', 'parentMd5', 'trashed', 'isFolder', 'oldPath'] as const) {
        if (item[k] !== undefined) (entry as unknown as Record<string, unknown>)[k] = item[k];
      }
      this.ringBuffer.push(entry);
    }
    if (sliced.length === 0) this.nextSeq();
    if (this.ringBuffer.length > this.ringBufferSize) this.ringBuffer = this.ringBuffer.slice(-this.ringBufferSize);

    const payload: SignalDocument = {
      seq: this.seq, pulseId: generateUuid(), sender: this.deviceId,
      ...(this.options.pluginVersion ? { pluginVersion: this.options.pluginVersion } : {}),
      updatedAt: this.now(), requiresDeltaSync, entries: [...this.ringBuffer],
    };
    this.lastWriteAt = this.now();
    this.inFlightFlush = this.writeDoc(payload).finally(() => { this.inFlightFlush = null; });
    await this.inFlightFlush;
  }

  dispose(): void {
    if (this.flushTimer) { clearTimeout(this.flushTimer); this.flushTimer = null; }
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

function parseEncryptedConfigDoc(raw?: Partial<EncryptedConfigDocument>): EncryptedConfigDocument | null {
  if (!raw || typeof raw.version !== 'number' || typeof raw.sender !== 'string' || typeof raw.ciphertext !== 'string') return null;
  return {
    version: raw.version, sender: raw.sender, ciphertext: raw.ciphertext,
    senderName: typeof raw.senderName === 'string' ? raw.senderName : undefined,
    pluginVersion: typeof raw.pluginVersion === 'string' ? raw.pluginVersion : undefined,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
  };
}

async function openFirebaseSession(opts: {
  firebaseConfig: FirebaseWebConfig; email: string; password: string; forceLongPolling?: boolean; prefix: string;
}): Promise<{ app: FirebaseApp; db: Firestore; uid: string }> {
  if (!opts.firebaseConfig?.apiKey || !opts.firebaseConfig?.projectId) {
    throw new Error('Firebase Web Config JSON is required. Paste it from Firebase Project Settings -> Web App.');
  }
  if (!opts.email || !opts.password) throw new Error('Firebase email and password are required.');
  const app = initializeApp(opts.firebaseConfig, `${opts.prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
  let db: Firestore | null = null;
  try {
    const auth = initializeAuth(app, { persistence: inMemoryPersistence });
    const cred = await signInWithEmailAndPassword(auth, opts.email, opts.password);
    db = initializeFirestore(app, {
      localCache: memoryLocalCache(),
      ...(opts.forceLongPolling ? { experimentalForceLongPolling: true } : { experimentalAutoDetectLongPolling: true }),
    });
    return { app, db, uid: cred.user.uid };
  } catch (err) {
    await closeFirebaseSession(app, db);
    throw err;
  }
}

async function closeFirebaseSession(app: FirebaseApp | null, db: Firestore | null): Promise<void> {
  if (db) { try { await terminate(db); } catch { /* ignore */ } }
  if (app) { try { await deleteApp(app); } catch { /* ignore */ } }
}

export async function fetchAccountEncryptedConfig(options: {
  firebaseConfig: FirebaseWebConfig; email: string; password: string; forceLongPolling?: boolean;
}): Promise<{ uid: string; configDoc: EncryptedConfigDocument | null }> {
  const { app, db, uid } = await openFirebaseSession({ ...options, prefix: 'trisync-bootstrap' });
  try {
    const snap = await getDoc(doc(db, 'sync_signals', buildAccountConfigDocId(uid)));
    return { uid, configDoc: snap.exists() ? parseEncryptedConfigDoc(snap.data() as Partial<EncryptedConfigDocument>) : null };
  } finally {
    await closeFirebaseSession(app, db);
  }
}

export class FirestoreSignalBus implements ISignalBus {
  private readonly listeners = new Set<(doc: SignalDocument) => void>();
  private readonly configListeners = new Set<(doc: EncryptedConfigDocument) => void>();
  private app: FirebaseApp | null = null;
  private db: Firestore | null = null;
  private userUid: string | null = null;
  private unsubSignal: Unsubscribe | null = null;
  private unsubConfig: Unsubscribe | null = null;
  private readonly batcher: SignalBatcher;
  private connected = false;
  private lastSeenSeq: number;
  private lastSeenPulseId?: string;
  private lastSeenConfigVersion = 0;
  private latestPeerVersion: string | null = null;
  private initializedSnapshot = false;
  private configMissingNotified = false;

  constructor(private readonly options: FirestoreSignalBusOptions) {
    this.lastSeenSeq = options.initialLastSeenSeq ?? 0;
    this.lastSeenPulseId = options.initialLastSeenPulseId;
    this.batcher = new SignalBatcher(options.deviceId, (d) => this.writeSignalDocument(d), {
      initialSeq: this.lastSeenSeq,
      pluginVersion: options.pluginVersion,
    });
  }

  isConnected(): boolean { return this.connected; }
  getLatestPeerVersion(): string | null { return this.latestPeerVersion; }

  private recordPeerVersion(version?: string): void {
    if (!version || typeof version !== 'string') return;
    if (!this.latestPeerVersion || compareSemver(this.latestPeerVersion, version) < 0) {
      this.latestPeerVersion = version;
      this.options.onPeerVersionObserved?.(version);
    }
  }

  private dispatch<T>(set: Set<(doc: T) => void>, doc: T, label: string): void {
    for (const l of set) { try { l(doc); } catch (err) { this.options.onLog?.('error', `${label} listener error: ${String(err)}`); } }
  }

  subscribe(handler: (doc: SignalDocument) => void): () => void { this.listeners.add(handler); return () => { this.listeners.delete(handler); }; }
  subscribeConfig(handler: (doc: EncryptedConfigDocument) => void): () => void { this.configListeners.add(handler); return () => { this.configListeners.delete(handler); }; }

  async connect(): Promise<void> {
    if (this.connected) return;
    const { firebaseConfig, email, password, vaultId, forceLongPolling } = this.options;
    const { app, db, uid } = await openFirebaseSession({ firebaseConfig, email, password, forceLongPolling, prefix: `trisync-${vaultId}` });
    this.app = app;
    this.db = db;
    this.userUid = uid;
    this.initializedSnapshot = false;
    this.configMissingNotified = false;

    try {
      this.unsubSignal = onSnapshot(
        doc(db, 'sync_signals', vaultId),
        (snap) => {
          if (snap.metadata.fromCache) return;
          if (!snap.exists()) { this.initializedSnapshot = true; return; }
          const raw = snap.data() as Partial<SignalDocument>;
          if (typeof raw.seq !== 'number' || typeof raw.sender !== 'string') return;

          const sDoc: SignalDocument = {
            seq: raw.seq,
            pulseId: typeof raw.pulseId === 'string' ? raw.pulseId : undefined,
            sender: raw.sender,
            pluginVersion: typeof raw.pluginVersion === 'string' ? raw.pluginVersion : undefined,
            updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : Date.now(),
            requiresDeltaSync: Boolean(raw.requiresDeltaSync),
            entries: Array.isArray(raw.entries) ? (raw.entries as SignalEntry[]) : [],
          };
          if (sDoc.sender !== this.options.deviceId && sDoc.pluginVersion) this.recordPeerVersion(sDoc.pluginVersion);
          this.batcher.observeRemoteDocument(sDoc);

          if (!this.initializedSnapshot) {
            this.initializedSnapshot = true;
            if ((sDoc.pulseId && sDoc.pulseId === this.lastSeenPulseId) || (!sDoc.pulseId && sDoc.seq <= this.lastSeenSeq)) return;
          }
          if (sDoc.sender === this.options.deviceId) {
            if (sDoc.pulseId) this.lastSeenPulseId = sDoc.pulseId;
            if (sDoc.seq > this.lastSeenSeq) this.lastSeenSeq = sDoc.seq;
            return;
          }
          if (sDoc.pulseId) {
            if (sDoc.pulseId === this.lastSeenPulseId) return;
            this.lastSeenPulseId = sDoc.pulseId;
          } else if (sDoc.seq <= this.lastSeenSeq) return;
          if (sDoc.seq > this.lastSeenSeq) this.lastSeenSeq = sDoc.seq;

          this.dispatch(this.listeners, sDoc, 'Signal');
        },
        (err) => this.options.onLog?.('warn', `Firestore onSnapshot error: ${err.message}`)
      );

      this.unsubConfig = onSnapshot(
        doc(db, 'sync_signals', buildAccountConfigDocId(uid)),
        (snap) => {
          if (snap.metadata.fromCache) return;
          if (!snap.exists()) {
            if (!this.configMissingNotified) { this.configMissingNotified = true; this.options.onCloudConfigMissing?.(); }
            return;
          }
          const cfg = parseEncryptedConfigDoc(snap.data() as Partial<EncryptedConfigDocument>);
          if (!cfg) return;
          if (cfg.sender !== this.options.deviceId && cfg.pluginVersion) this.recordPeerVersion(cfg.pluginVersion);
          if (cfg.sender === this.options.deviceId) {
            if (cfg.version > this.lastSeenConfigVersion) this.lastSeenConfigVersion = cfg.version;
            return;
          }
          if (cfg.version <= this.lastSeenConfigVersion) return;
          this.lastSeenConfigVersion = cfg.version;
          this.dispatch(this.configListeners, cfg, 'Config');
        },
        (err) => this.options.onLog?.('warn', `Firestore config listener warning: ${err.message}`)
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
      await setDoc(doc(this.db, 'sync_signals', this.options.vaultId), signalDoc);
      if (signalDoc.pulseId) this.lastSeenPulseId = signalDoc.pulseId;
      if (signalDoc.seq > this.lastSeenSeq) this.lastSeenSeq = signalDoc.seq;
    } catch (err) {
      this.options.onLog?.('warn', `Firestore signal write failed (Drive fallback active): ${String(err)}`);
    }
  }

  async publishEncryptedConfig(configDoc: EncryptedConfigDocument): Promise<void> {
    if (!this.db || !this.connected || !this.userUid) throw new Error('Firestore signal bus is not connected.');
    await setDoc(doc(this.db, 'sync_signals', buildAccountConfigDocId(this.userUid)), configDoc);
    if (configDoc.version > this.lastSeenConfigVersion) this.lastSeenConfigVersion = configDoc.version;
  }

  async publishChanges(items: OutgoingSignalItem[], options: PublishSignalOptions = {}): Promise<void> {
    if (this.connected) await this.batcher.enqueue(items, options);
  }

  async flushPendingSignals(): Promise<void> {
    if (this.connected) await this.batcher.flush();
  }

  async reconnectNetwork(): Promise<void> {
    if (!this.db || !this.connected) return;
    try { await disableNetwork(this.db); await enableNetwork(this.db); }
    catch (err) { this.options.onLog?.('warn', `Firestore reconnectNetwork warning: ${String(err)}`); }
  }

  async disconnect(): Promise<void> {
    this.connected = false;
    this.batcher.dispose();
    for (const unsub of [this.unsubSignal, this.unsubConfig]) {
      try { unsub?.(); } catch { /* ignore */ }
    }
    this.unsubSignal = null;
    this.unsubConfig = null;
    const { app, db } = this;
    this.app = null;
    this.db = null;
    this.userUid = null;
    await closeFirebaseSession(app, db);
  }
}
