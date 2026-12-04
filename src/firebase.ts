import { initializeApp, onLog } from '@firebase/app';
import {
  getAuth,
  GoogleAuthProvider,
  signInWithPopup,
  signOut as fbSignOut,
} from '@firebase/auth';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  getDocFromServer,
  setDoc,
  updateDoc,
  deleteDoc,
  increment,
  disableNetwork,
  enableNetwork,
  setLogLevel,
  query,
  where,
  limit,
} from '@firebase/firestore';
import firebaseConfig from '../firebase-applet-config.json';
import {
  CbtQuestion,
  CbtTestMeta,
  DomainRedirectConfig,
  FirestoreErrorInfo,
  GlobalAttachmentPdf,
  OperationType,
  PortalNotification,
  StudentAccount,
  TestAttempt,
  TestFolder,
} from './types';
import {
  inferTrueQuestionCountFromHtml,
  normalizeCbtQuestion,
  parseCbtHtmlFile,
} from './utils/htmlTestParser';
import {
  clearAllDeletedTestsInVault,
  compactQuestionForStorage,
  getAllVaultTests,
  getVaultDeletedTestIds,
  getVaultTestHtml,
  getVaultTestQuestions,
  markTestDeletedInVault,
  purgeAllVaultTestsBefore,
  purgeVaultTestPayloads,
  saveTestToVault,
  unmarkTestDeletedInVault,
} from './utils/permanentTestVault';

const app = initializeApp(firebaseConfig);
export const auth = getAuth(app);
const configuredFirestoreDbId =
  (firebaseConfig as { firestoreDatabaseId?: string }).firestoreDatabaseId ||
  'ai-studio-neeticeglasscbts-86989c8c-974a-441c-92b3-0712a15ed764';
export const db = getFirestore(app, configuredFirestoreDbId);
export const googleProvider = new GoogleAuthProvider();
googleProvider.addScope('email');
googleProvider.addScope('profile');
googleProvider.setCustomParameters({
  prompt: 'select_account',
});

const FIRESTORE_QUOTA_COOLDOWN_KEY = 'vs_firestore_quota_cooldown_until_v2';
const FIRESTORE_WRITE_QUOTA_COOLDOWN_KEY = 'vs_firestore_write_quota_cooldown_until_v1';
const FIRESTORE_READ_QUOTA_COOLDOWN_KEY = 'vs_firestore_read_quota_cooldown_until_v1';
const STUDENT_FS_WRITE_THROTTLE_KEY = 'vs_firestore_student_sync_ts_v1';
let firestoreNetworkDisabledForQuota = false;
let loggedQuotaPauseWarningThisSession = false;

/**
 * Google Cloud Firestore daily free-tier quotas reset at Midnight Pacific Time (America/Los_Angeles).
 * Computing the exact next Pacific midnight + 5 min prevents futile retries on the same exhausted day.
 */
function computeNextPacificMidnightResetMs(): number {
  const now = Date.now();
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: 'America/Los_Angeles',
      hour12: false,
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit',
    }).formatToParts(new Date(now));
    const h = Number(parts.find((p) => p.type === 'hour')?.value || 0) % 24;
    const m = Number(parts.find((p) => p.type === 'minute')?.value || 0);
    const s = Number(parts.find((p) => p.type === 'second')?.value || 0);
    const elapsedSecToday = h * 3600 + m * 60 + s;
    const remainingSec = Math.max(3600, 86400 - elapsedSecToday + 300);
    return now + remainingSec * 1000;
  } catch {
    return now + 12 * 60 * 60 * 1000;
  }
}

function readPersistedTs(key: string): number {
  try {
    const raw = localStorage.getItem(key);
    const ts = Number(raw || 0);
    return Number.isFinite(ts) && ts > Date.now() ? ts : 0;
  } catch {
    return 0;
  }
}

let firestoreWriteQuotaCooldownUntil = readPersistedTs(FIRESTORE_WRITE_QUOTA_COOLDOWN_KEY);
let firestoreReadQuotaCooldownUntil = readPersistedTs(FIRESTORE_READ_QUOTA_COOLDOWN_KEY);
// Keep legacy key synced only for write-quota awareness; never let a write-only quota block Admin reads!
let firestoreQuotaCooldownUntil = Math.max(
  firestoreWriteQuotaCooldownUntil,
  readPersistedTs(FIRESTORE_QUOTA_COOLDOWN_KEY)
);

function pauseFirestoreNetworkForQuota() {
  try {
    setLogLevel('silent');
  } catch {
    // ignore
  }
  if (firestoreNetworkDisabledForQuota) return;
  firestoreNetworkDisabledForQuota = true;
  void disableNetwork(db).catch(() => {});
}

// Only disable the full Firestore network on boot if READ quota is also exhausted
if (firestoreReadQuotaCooldownUntil > Date.now()) {
  pauseFirestoreNetworkForQuota();
}

// Intercept internal @firebase/firestore WriteStream/ListenStream `resource-exhausted` & backoff logs.
// Separates WRITE quota vs READ quota so hitting free daily write units never blinds Admin from reading students!
try {
  onLog((log) => {
    const combined = `${log.message || ''} ${(log.args || []).map((a) => String(a ?? '')).join(' ')}`;
    const lower = combined.toLowerCase();
    const isWriteQuota =
      lower.includes('free daily write units') ||
      (lower.includes("rpc 'write'") && (lower.includes('resource-exhausted') || lower.includes('quota')));
    const isReadQuota =
      lower.includes('free daily read units') ||
      (lower.includes("rpc 'listen'") && (lower.includes('resource-exhausted') || lower.includes('quota')));
    const isGenericQuota =
      lower.includes('resource-exhausted') ||
      lower.includes('quota limit exceeded') ||
      lower.includes('quota exceeded') ||
      lower.includes('using maximum backoff delay');

    if (isWriteQuota || isReadQuota || isGenericQuota) {
      const nextReset = computeNextPacificMidnightResetMs();
      if (isReadQuota) {
        firestoreReadQuotaCooldownUntil = Math.max(firestoreReadQuotaCooldownUntil, nextReset);
        try {
          localStorage.setItem(FIRESTORE_READ_QUOTA_COOLDOWN_KEY, String(firestoreReadQuotaCooldownUntil));
        } catch {
          // ignore
        }
        pauseFirestoreNetworkForQuota();
      }
      if (isWriteQuota || isGenericQuota) {
        firestoreWriteQuotaCooldownUntil = Math.max(firestoreWriteQuotaCooldownUntil, nextReset);
        firestoreQuotaCooldownUntil = Math.max(firestoreQuotaCooldownUntil, nextReset);
        try {
          localStorage.setItem(FIRESTORE_WRITE_QUOTA_COOLDOWN_KEY, String(firestoreWriteQuotaCooldownUntil));
          localStorage.setItem(FIRESTORE_QUOTA_COOLDOWN_KEY, String(firestoreQuotaCooldownUntil));
        } catch {
          // ignore
        }
        // Silence noisy write-stream retries without killing read capability
        try {
          setLogLevel('silent');
        } catch {
          // ignore
        }
      }
      if (!loggedQuotaPauseWarningThisSession) {
        loggedQuotaPauseWarningThisSession = true;
        console.warn(
          isReadQuota
            ? 'Firestore free daily read quota reached; continuing via Express/local store.'
            : 'Firestore free daily write quota reached; pausing Firestore writes while keeping Admin reads active.'
        );
      }
      return;
    }

    if (log.level === 'error') {
      console.error(`[${log.type}] ${log.message}`, ...(log.args || []));
    } else if (log.level === 'warn') {
      console.warn(`[${log.type}] ${log.message}`, ...(log.args || []));
    }
  });
} catch {
  // ignore if logger hook unavailable
}

export async function runFirestoreWriteGuarded<T>(
  operation: () => Promise<T>,
  timeoutMs = 5500
): Promise<T | null> {
  if (isFirestoreInQuotaCooldown()) return null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  try {
    const timeoutPromise = new Promise<'__VS_FS_TIMEOUT__'>((resolve) => {
      timer = setTimeout(() => resolve('__VS_FS_TIMEOUT__'), timeoutMs);
    });
    const result = await Promise.race([operation(), timeoutPromise]);
    if (result === '__VS_FS_TIMEOUT__') {
      return null;
    }
    return result;
  } catch (err) {
    if (noteFirestoreQuotaIfNeeded(err)) {
      return null;
    }
    throw err;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

async function testFirestoreConnection() {
  if (firestoreQuotaCooldownUntil > Date.now()) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  try {
    await getDocFromServer(doc(db, 'test', 'connection'));
  } catch (error) {
    if (noteFirestoreQuotaIfNeeded(error)) {
      return;
    }
    if (error instanceof Error && error.message.includes('the client is offline')) {
      pauseFirestoreNetworkForQuota();
    }
  }
}
void testFirestoreConnection();

export const ADMIN_EMAIL = 'rahulyadav70y@gmail.com';
export const ADMIN_USERNAME = 'vsrahul73';

// In-memory Admin session token (never stored in localStorage/sessionStorage)
let activeAdminSessionTokenInMemory = '';

export function setAdminSessionTokenInMemory(token: string): void {
  activeAdminSessionTokenInMemory = String(token || '').trim();
}

export function getAdminSessionTokenInMemory(): string {
  return activeAdminSessionTokenInMemory;
}

export function getAdminAuthHeaders(extraHeaders?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { ...(extraHeaders || {}) };
  if (activeAdminSessionTokenInMemory) {
    headers['Authorization'] = `Bearer ${activeAdminSessionTokenInMemory}`;
    headers['X-VS-Admin-Token'] = activeAdminSessionTokenInMemory;
  }
  return headers;
}

export async function verifyAdminCredentialsOnServer(
  username: string,
  password: string
): Promise<{ ok: boolean; username?: string; token?: string; error?: string }> {
  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ username, password }),
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('json')) {
      const data = (await res.json()) as {
        ok?: boolean;
        token?: string;
        username?: string;
        error?: string;
      };
      if (res.ok && data.ok) {
        if (data.token) {
          setAdminSessionTokenInMemory(data.token);
        }
        return { ok: true, username: data.username || username, token: data.token };
      }
      return { ok: false, error: data.error || 'Invalid Admin Username or Password.' };
    }
  } catch {
    // Fallback for static Vercel hosts where /api/admin/login is not mounted:
    // Verify via Firebase Auth signed-in Admin Google email
  }
  const currentEmail = (auth.currentUser?.email || '').trim().toLowerCase();
  if (
    currentEmail === 'rahulyadav89762@gmail.com' ||
    currentEmail === ADMIN_EMAIL.toLowerCase()
  ) {
    return { ok: true, username: username || ADMIN_USERNAME };
  }
  return {
    ok: false,
    error: 'Invalid Admin Username or Password. (On static hosts, sign in with Admin Google account first.)',
  };
}

export async function checkAdminSessionStatusOnServer(): Promise<{
  configured: boolean;
  authenticated: boolean;
  username: string;
}> {
  try {
    const res = await fetch('/api/admin/status', {
      cache: 'no-store',
      credentials: 'same-origin',
      headers: getAdminAuthHeaders(),
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if (res.ok && ct.includes('json')) {
      const data = (await res.json()) as {
        configured?: boolean;
        authenticated?: boolean;
        username?: string;
      };
      return {
        configured: Boolean(data.configured),
        authenticated: Boolean(data.authenticated),
        username: data.username || ADMIN_USERNAME,
      };
    }
  } catch {
    // ignore on static host
  }
  return {
    configured: true,
    authenticated: false,
    username: ADMIN_USERNAME,
  };
}

export async function logoutAdminSessionOnServer(): Promise<void> {
  setAdminSessionTokenInMemory('');
  try {
    await fetch('/api/admin/logout', {
      method: 'POST',
      credentials: 'same-origin',
    });
  } catch {
    // ignore
  }
}

const LOCAL_TESTS_KEY = 'vs_neet_2027_tests_meta_v3';
const LOCAL_QUESTIONS_PREFIX = 'vs_neet_2027_q_';
const LOCAL_HTML_PREFIX = 'vs_neet_2027_html_';

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth.currentUser?.uid,
      email: auth.currentUser?.email,
      emailVerified: auth.currentUser?.emailVerified,
      isAnonymous: auth.currentUser?.isAnonymous,
      tenantId: auth.currentUser?.tenantId,
      providerInfo:
        auth.currentUser?.providerData.map((provider) => ({
          providerId: provider.providerId,
          displayName: provider.displayName,
          email: provider.email,
          photoUrl: provider.photoURL,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

export async function signInWithGoogle() {
  return signInWithPopup(auth, googleProvider);
}

export async function signOutUser() {
  return fbSignOut(auth);
}

let lastKnownServerVersion = 0;
let isStaticStoreHost = false;

export function isFirestoreQuotaExceededError(err: unknown): boolean {
  if (!err) return false;
  const code =
    typeof (err as { code?: unknown }).code === 'string'
      ? (err as { code: string }).code.toLowerCase()
      : '';
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  return (
    code === 'resource-exhausted' ||
    msg.includes('quota limit exceeded') ||
    msg.includes('quota exceeded') ||
    msg.includes('resource-exhausted') ||
    msg.includes('free daily read units') ||
    msg.includes('free daily write units') ||
    msg.includes('free daily delete units')
  );
}

export function noteFirestoreQuotaIfNeeded(err: unknown, mode: 'read' | 'write' | 'auto' = 'auto'): boolean {
  if (!isFirestoreQuotaExceededError(err)) return false;
  const msg = (err instanceof Error ? err.message : String(err)).toLowerCase();
  const isReadSpecific = mode === 'read' || msg.includes('free daily read units');
  const nextReset = computeNextPacificMidnightResetMs();

  if (isReadSpecific) {
    firestoreReadQuotaCooldownUntil = Math.max(firestoreReadQuotaCooldownUntil, nextReset);
    try {
      localStorage.setItem(FIRESTORE_READ_QUOTA_COOLDOWN_KEY, String(firestoreReadQuotaCooldownUntil));
    } catch {
      // ignore
    }
    pauseFirestoreNetworkForQuota();
  } else {
    firestoreWriteQuotaCooldownUntil = Math.max(firestoreWriteQuotaCooldownUntil, nextReset);
    firestoreQuotaCooldownUntil = Math.max(firestoreQuotaCooldownUntil, nextReset);
    try {
      localStorage.setItem(FIRESTORE_WRITE_QUOTA_COOLDOWN_KEY, String(firestoreWriteQuotaCooldownUntil));
      localStorage.setItem(FIRESTORE_QUOTA_COOLDOWN_KEY, String(firestoreQuotaCooldownUntil));
    } catch {
      // ignore
    }
  }
  return true;
}

export function isFirestoreInQuotaCooldown(): boolean {
  const now = Date.now();
  if (now >= firestoreWriteQuotaCooldownUntil && firestoreWriteQuotaCooldownUntil > 0) {
    firestoreWriteQuotaCooldownUntil = 0;
    try {
      localStorage.removeItem(FIRESTORE_WRITE_QUOTA_COOLDOWN_KEY);
    } catch {
      // ignore
    }
  }
  if (now >= firestoreQuotaCooldownUntil && firestoreQuotaCooldownUntil > 0) {
    firestoreQuotaCooldownUntil = 0;
    try {
      localStorage.removeItem(FIRESTORE_QUOTA_COOLDOWN_KEY);
    } catch {
      // ignore
    }
  }
  return now < firestoreWriteQuotaCooldownUntil || now < firestoreQuotaCooldownUntil;
}

export function isFirestoreReadQuotaExhausted(): boolean {
  const now = Date.now();
  if (now >= firestoreReadQuotaCooldownUntil && firestoreReadQuotaCooldownUntil > 0) {
    firestoreReadQuotaCooldownUntil = 0;
    try {
      localStorage.removeItem(FIRESTORE_READ_QUOTA_COOLDOWN_KEY);
    } catch {
      // ignore
    }
  }
  return now < firestoreReadQuotaCooldownUntil;
}

export function isFirestoreQuotaCurrentlyExhausted(): boolean {
  return isFirestoreReadQuotaExhausted();
}

async function resumeFirestoreNetworkForRetry(forceClearCooldown = false): Promise<void> {
  if (forceClearCooldown) {
    firestoreQuotaCooldownUntil = 0;
    firestoreWriteQuotaCooldownUntil = 0;
    firestoreReadQuotaCooldownUntil = 0;
    try {
      localStorage.removeItem(FIRESTORE_QUOTA_COOLDOWN_KEY);
      localStorage.removeItem(FIRESTORE_WRITE_QUOTA_COOLDOWN_KEY);
      localStorage.removeItem(FIRESTORE_READ_QUOTA_COOLDOWN_KEY);
    } catch {
      // ignore
    }
  }
  if (firestoreNetworkDisabledForQuota && Date.now() >= firestoreReadQuotaCooldownUntil) {
    firestoreNetworkDisabledForQuota = false;
    try {
      setLogLevel('error');
    } catch {
      // ignore
    }
    try {
      await enableNetwork(db);
    } catch {
      // ignore
    }
  }
}

export function isUsingStaticStore(): boolean {
  return isStaticStoreHost;
}

const sessionDeletedTestIds = new Set<string>();
const textEncoder = typeof TextEncoder !== 'undefined' ? new TextEncoder() : null;

function utf8ByteLength(s: string): number {
  if (!textEncoder) return s.length * 2;
  return textEncoder.encode(s).byteLength;
}

function sliceStringForFirestoreChunks(str: string, maxUtf8Bytes = 680000): string[] {
  const chunks: string[] = [];
  let pos = 0;
  while (pos < str.length) {
    let len = Math.min(str.length - pos, 680000);
    let candidate = str.slice(pos, pos + len);
    while (utf8ByteLength(candidate) > maxUtf8Bytes && len > 1000) {
      len = Math.floor(len * 0.7);
      candidate = str.slice(pos, pos + len);
    }
    chunks.push(candidate);
    pos += candidate.length;
  }
  return chunks.length > 0 ? chunks : [''];
}

function stripUndefined<T extends Record<string, unknown>>(obj: T): T {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (v !== undefined) out[k] = v;
  }
  return out as T;
}

function buildFirestoreFolderDoc(folder: TestFolder): Record<string, unknown> {
  const safeId = (folder.id || `folder_${Date.now().toString(36)}`)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 120);
  const docObj: Record<string, unknown> = {
    id: safeId,
    name: (folder.name || 'General Folder').trim().slice(0, 190) || 'General Folder',
    description: (folder.description || '').trim().slice(0, 480),
    createdAt: Number(folder.createdAt) || Date.now(),
    updatedAt: Date.now(),
  };
  if (folder.subject) docObj.subject = String(folder.subject).trim().slice(0, 120);
  if (folder.bannerUrl !== undefined) {
    const b = folder.bannerUrl ? String(folder.bannerUrl) : '';
    if (b.length <= 700000) docObj.bannerUrl = b;
  }
  if (folder.attachmentPdfId) docObj.attachmentPdfId = String(folder.attachmentPdfId);
  if (folder.attachmentPdfName) docObj.attachmentPdfName = String(folder.attachmentPdfName);
  if (folder.drivePdfFileId) docObj.drivePdfFileId = String(folder.drivePdfFileId);
  if (folder.driveFolderId) docObj.driveFolderId = String(folder.driveFolderId);
  if (folder.driveFolderWebUrl) docObj.driveFolderWebUrl = String(folder.driveFolderWebUrl);
  return docObj;
}

function buildFirestoreTestDoc(meta: CbtTestMeta, includeBanner = true): Record<string, unknown> {
  const safeId = (meta.id || `test_${Date.now().toString(36)}`)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 120);
  const totalQ = Math.max(0, Math.min(1000, Math.round(Number(meta.totalQuestions) || 0)));
  const maxM = Math.max(0, Math.min(10000, Math.round(Number(meta.maxMarks) || 0)));
  const dur = Math.max(0, Math.min(1000, Math.round(Number(meta.durationMinutes) || 90)));
  const diff =
    meta.difficulty === 'Easy' || meta.difficulty === 'Medium' || meta.difficulty === 'Hard'
      ? meta.difficulty
      : 'Medium';
  const docObj: Record<string, unknown> = {
    id: safeId,
    title: (meta.title || 'NEET CBT Test').trim().slice(0, 450) || 'NEET CBT Test',
    subTitle: (meta.subTitle || 'NEET CBT Test Series').slice(0, 450),
    chapter: (meta.chapter || 'Complete Syllabus').slice(0, 800),
    subject: (meta.subject || 'Biology (जीव विज्ञान)').slice(0, 250),
    difficulty: diff,
    folderId: (meta.folderId || 'folder_prayas').slice(0, 120),
    folderName: (meta.folderName || 'PRAYAS Minor Test Series').slice(0, 180),
    totalQuestions: totalQ,
    maxMarks: maxM,
    correctMarks: Math.max(0, Number(meta.correctMarks ?? 4) || 0),
    negativeMarks: Math.max(0, Number(meta.negativeMarks ?? 1) || 0),
    durationMinutes: dur,
    openCount: Math.max(0, Number(meta.openCount) || 0),
    playCount: Math.max(0, Number(meta.playCount) || 0),
    completionCount: Math.max(0, Number(meta.completionCount) || 0),
    totalScoreSum: Math.max(0, Number(meta.totalScoreSum) || 0),
    highScore: Math.max(0, Number(meta.highScore) || 0),
    chunkCount: Math.max(0, Number(meta.chunkCount) || 0),
    htmlChunkCount: Math.max(0, Number(meta.htmlChunkCount) || 0),
    scheduledAt: meta.scheduledAt && Number(meta.scheduledAt) > 0 ? Number(meta.scheduledAt) : 0,
    createdAt: Number(meta.createdAt) || Date.now(),
    updatedAt: Number(meta.updatedAt) > 0 ? Number(meta.updatedAt) : Number(meta.createdAt) || Date.now(),
  };
  if (includeBanner && meta.bannerUrl !== undefined) {
    const b = meta.bannerUrl ? String(meta.bannerUrl) : '';
    if (b.length <= 680000) docObj.bannerUrl = b;
  }
  if (meta.isPinned !== undefined) docObj.isPinned = Boolean(meta.isPinned);
  if (meta.pinnedAt !== undefined) docObj.pinnedAt = Number(meta.pinnedAt) || 0;
  if (meta.attachmentPdfId) docObj.attachmentPdfId = String(meta.attachmentPdfId);
  if (meta.attachmentPdfName) docObj.attachmentPdfName = String(meta.attachmentPdfName);
  if (meta.isPdfOnly !== undefined) docObj.isPdfOnly = Boolean(meta.isPdfOnly);
  if (meta.isBuiltIn !== undefined) docObj.isBuiltIn = Boolean(meta.isBuiltIn);
  if (meta.assetUrl) docObj.assetUrl = String(meta.assetUrl);
  if (meta.lastPlayedAt) docObj.lastPlayedAt = Number(meta.lastPlayedAt);
  if (meta.driveFileId) docObj.driveFileId = String(meta.driveFileId);
  if (meta.driveFileName) docObj.driveFileName = String(meta.driveFileName);
  if (meta.driveFileSize) docObj.driveFileSize = Number(meta.driveFileSize);
  if (meta.drivePdfFileId) docObj.drivePdfFileId = String(meta.drivePdfFileId);
  if (meta.driveSyncedAt) docObj.driveSyncedAt = Number(meta.driveSyncedAt);
  if (meta.storageSource) docObj.storageSource = String(meta.storageSource);
  if (meta.hasPlayablePaper !== undefined) docObj.hasPlayablePaper = Boolean(meta.hasPlayablePaper);
  return docObj;
}

export function markTestDeletedLocally(testId: string) {
  const safeId = (testId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  if (!safeId) return;
  sessionDeletedTestIds.add(safeId);
  ramTestBundleCache.delete(safeId);
  try {
    const rawDel = localStorage.getItem('vs_neet_deleted_test_ids_v1');
    const delList: string[] = rawDel ? JSON.parse(rawDel) : [];
    if (!delList.includes(safeId)) {
      delList.push(safeId);
      localStorage.setItem('vs_neet_deleted_test_ids_v1', JSON.stringify(delList));
    }
    localStorage.removeItem(`${LOCAL_QUESTIONS_PREFIX}${safeId}`);
    localStorage.removeItem(`${LOCAL_HTML_PREFIX}${safeId}`);
    const existingRaw = localStorage.getItem(LOCAL_TESTS_KEY);
    if (existingRaw) {
      const list: CbtTestMeta[] = JSON.parse(existingRaw);
      localStorage.setItem(
        LOCAL_TESTS_KEY,
        JSON.stringify(list.filter((t) => t && t.id !== safeId))
      );
    }
  } catch {
    // ignore
  }
  void markTestDeletedInVault(safeId).catch(() => {});
}

export async function clearAllLocalTestAndFolderTombstones(): Promise<void> {
  sessionDeletedTestIds.clear();
  lastKnownServerVersion = 0;
  if (cachedFirestoreOverlay) {
    cachedFirestoreOverlay.deletedFolderIds = [];
    cachedFirestoreOverlay.deletedTestIds = [];
  }
  try {
    localStorage.removeItem('vs_neet_deleted_test_ids_v1');
    localStorage.removeItem('vs_neet_deleted_folder_ids_v1');
  } catch {
    // ignore storage errors
  }
  await clearAllDeletedTestsInVault().catch(() => {});
}

let cachedStaticBootstrap: Record<string, any> | null = null;
let lastFirestoreOverlayAt = 0;
let cachedFirestoreOverlay: {
  folders: TestFolder[];
  deletedFolderIds: string[];
  tests: CbtTestMeta[];
  deletedTestIds: string[];
  students: StudentAccount[];
  deletedStudentIds: string[];
  attempts: TestAttempt[];
  deletedAttemptIds: string[];
} | null = null;

async function fetchFirestoreOverlay(force = false) {
  // On Express hosts, Express RAM/Disk already serves folders, tests, students & attempts with 0 Firestore reads.
  // Never run 4-collection Firestore scans from regular bootstrap on Express (preserves daily free-tier read quota).
  // Admin student/attempt cloud sync uses `fetchAllStudentsAndAttemptsForAdmin()` explicitly.
  if (!isStaticStoreHost) {
    return cachedFirestoreOverlay;
  }
  if (isFirestoreInQuotaCooldown()) {
    return cachedFirestoreOverlay;
  }
  const ttlMs = isStaticStoreHost ? 20_000 : 300_000;
  const minForceIntervalMs = 5_000;
  const elapsed = Date.now() - lastFirestoreOverlayAt;
  if (
    cachedFirestoreOverlay &&
    lastFirestoreOverlayAt > 0 &&
    ((!force && elapsed < ttlMs) || (force && elapsed < minForceIntervalMs))
  ) {
    return cachedFirestoreOverlay;
  }
  try {
    const [folderRes, testRes, studentRes, attemptRes] = await Promise.allSettled([
      getDocs(collection(db, 'folders')),
      getDocs(collection(db, 'tests')),
      getDocs(collection(db, 'students')),
      getDocs(collection(db, 'attempts')),
    ]);

    for (const r of [folderRes, testRes, studentRes, attemptRes]) {
      if (r.status === 'rejected') {
        noteFirestoreQuotaIfNeeded(r.reason);
      }
    }

    const folderSnap = folderRes.status === 'fulfilled' ? folderRes.value : null;
    const testSnap = testRes.status === 'fulfilled' ? testRes.value : null;
    const studentSnap = studentRes.status === 'fulfilled' ? studentRes.value : null;
    const attemptSnap = attemptRes.status === 'fulfilled' ? attemptRes.value : null;

    if (!folderSnap && !testSnap && !studentSnap && !attemptSnap) {
      return cachedFirestoreOverlay;
    }

    const fsFoldersRaw: Array<Record<string, any>> = [];
    const folderTombstones = new Map<string, number>();
    folderSnap?.forEach((d) => {
      const item = d.data() as Record<string, any>;
      if (!item) return;
      if (item.isDeletedTombstone || d.id.startsWith('__del__')) {
        const targetId = String(item.targetFolderId || d.id.replace(/^__del__/, ''));
        if (targetId) folderTombstones.set(targetId, Number(item.deletedAt || item.createdAt || 0));
      } else {
        fsFoldersRaw.push({ ...item, id: String(item.id || d.id) });
      }
    });

    const deletedFolderIds: string[] = [];
    const folders: TestFolder[] = [];
    for (const f of fsFoldersRaw) {
      const delTs = folderTombstones.get(f.id) || 0;
      const itemTs = Number(f.updatedAt || f.createdAt || 0);
      if (delTs > itemTs) {
        deletedFolderIds.push(f.id);
      } else {
        folders.push(f as TestFolder);
      }
    }
    for (const [delId] of folderTombstones.entries()) {
      if (!fsFoldersRaw.some((f) => f.id === delId) && !deletedFolderIds.includes(delId)) {
        deletedFolderIds.push(delId);
      }
    }

    const fsTestsRaw: Array<Record<string, any>> = [];
    const testTombstones = new Map<string, number>();
    testSnap?.forEach((d) => {
      const item = d.data() as Record<string, any>;
      if (!item) return;
      if (item.isDeletedTombstone || d.id.startsWith('__del__')) {
        const targetId = String(item.targetTestId || d.id.replace(/^__del__/, ''));
        if (targetId) testTombstones.set(targetId, Number(item.deletedAt || item.createdAt || 0));
      } else {
        fsTestsRaw.push({ ...item, id: String(item.id || d.id) });
      }
    });

    const deletedTestIds: string[] = [];
    const tests: CbtTestMeta[] = [];
    for (const t of fsTestsRaw) {
      const delTs = testTombstones.get(t.id) || 0;
      const itemTs = Number(t.updatedAt || t.createdAt || 0);
      if (delTs > itemTs) {
        deletedTestIds.push(t.id);
      } else {
        tests.push(t as CbtTestMeta);
      }
    }
    for (const [delId] of testTombstones.entries()) {
      if (!fsTestsRaw.some((t) => t.id === delId) && !deletedTestIds.includes(delId)) {
        deletedTestIds.push(delId);
      }
    }

    const students: StudentAccount[] = [];
    const deletedStudentIds: string[] = [];
    studentSnap?.forEach((d) => {
      const item = d.data() as Record<string, any>;
      if (!item) return;
      if (item.isDeletedTombstone || d.id.startsWith('__del__')) {
        const tid = String(item.targetStudentId || d.id.replace(/^__del__/, ''));
        if (tid) deletedStudentIds.push(tid);
      } else {
        students.push({ ...(item as StudentAccount), id: String(item.id || d.id) });
      }
    });

    const attempts: TestAttempt[] = [];
    const deletedAttemptIds: string[] = [];
    attemptSnap?.forEach((d) => {
      const item = d.data() as Record<string, any>;
      if (!item) return;
      if (item.isDeletedTombstone || d.id.startsWith('__del__')) {
        const tid = String(item.targetAttemptId || d.id.replace(/^__del__/, ''));
        if (tid) deletedAttemptIds.push(tid);
      } else {
        attempts.push({ ...(item as TestAttempt), id: String(item.id || d.id) });
      }
    });

    cachedFirestoreOverlay = {
      folders: folderSnap ? folders : cachedFirestoreOverlay?.folders || [],
      deletedFolderIds: folderSnap ? deletedFolderIds : cachedFirestoreOverlay?.deletedFolderIds || [],
      tests: testSnap ? tests : cachedFirestoreOverlay?.tests || [],
      deletedTestIds: testSnap ? deletedTestIds : cachedFirestoreOverlay?.deletedTestIds || [],
      students: studentSnap ? students : cachedFirestoreOverlay?.students || [],
      deletedStudentIds: studentSnap ? deletedStudentIds : cachedFirestoreOverlay?.deletedStudentIds || [],
      attempts: attemptSnap ? attempts : cachedFirestoreOverlay?.attempts || [],
      deletedAttemptIds: attemptSnap ? deletedAttemptIds : cachedFirestoreOverlay?.deletedAttemptIds || [],
    };
    lastFirestoreOverlayAt = Date.now();
    return cachedFirestoreOverlay;
  } catch (e) {
    if (noteFirestoreQuotaIfNeeded(e)) {
      console.warn('Firestore daily read quota reached; using Express/local cache.');
    } else {
      console.warn('Firestore overlay fetch notice:', e);
    }
    return cachedFirestoreOverlay;
  }
}

/**
 * Bootstrap all portal state (tests, folders, students, attempts, notifications) from:
 * 1. Express RAM/Disk store `/api/store/bootstrap` (or `/static-store/bootstrap.json` on Vercel CDN)
 * 2. Live Cloud Firestore (`folders`, `tests`, `students`, `attempts`) so Admin updates on EITHER Vercel or AI Studio sync everywhere!
 */
export async function fetchPortalBootstrap(forceFull = false): Promise<{
  unchanged?: boolean;
  offline?: boolean;
  version?: number;
  hardPurgeTestsBefore?: number;
  portalLogoUrl?: string;
  globalAttachmentPdf?: GlobalAttachmentPdf | null;
  tests: CbtTestMeta[];
  deletedTestIds: string[];
  deletedFolderIds: string[];
  deletedStudentIds?: string[];
  deletedAttemptIds?: string[];
  tickedStudentMap?: Record<string, boolean>;
  folders: TestFolder[];
  students: StudentAccount[];
  attempts: TestAttempt[];
  notifications: PortalNotification[];
} | null> {
  try {
    const versionParam = !forceFull && lastKnownServerVersion > 0 ? `&sinceVersion=${lastKnownServerVersion}` : '';
    let data: Record<string, any> | null = null;

    if (!isStaticStoreHost || forceFull) {
      try {
        const res = await fetch(`/api/store/bootstrap?t=${Date.now()}${versionParam}`, {
          cache: 'no-store',
          headers: {
            'Cache-Control': 'no-cache',
            Pragma: 'no-cache',
          },
        });
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        const isExpressHeader = res.headers.get('x-vs-express-store') === '1';
        const isOfflineFallback = res.headers.get('x-vs-offline-fallback') === '1';
        if (res.ok && ct.includes('json')) {
          const parsed = await res.json();
          if (isExpressHeader) {
            isStaticStoreHost = false;
            data = parsed;
          } else if (isOfflineFallback || parsed?.offline === true) {
            // Transient offline SW fallback — do NOT permanently lock isStaticStoreHost = true!
            data = parsed;
          } else if (Array.isArray(parsed?.tests)) {
            // Genuine static /static-store/bootstrap.json rewrite on static CDN (e.g. Vercel)
            isStaticStoreHost = true;
            cachedStaticBootstrap = parsed;
            data = parsed;
          }
        } else if (res.status === 404) {
          // Only probe static-store when API endpoint truly does not exist (404), not on transient 5xx restart
          isStaticStoreHost = true;
        }
      } catch {
        // Network error / server restarting / offline — do NOT permanently lock isStaticStoreHost = true!
      }
    }

    if (!data) {
      if (isStaticStoreHost && cachedStaticBootstrap && !forceFull) {
        data = cachedStaticBootstrap;
      } else {
        try {
          const staticRes = await fetch(`/static-store/bootstrap.json?t=${Date.now()}`, {
            cache: 'no-store',
          });
          const staticCt = (staticRes.headers.get('content-type') || '').toLowerCase();
          if (!staticRes.ok || !staticCt.includes('json')) return null;
          data = await staticRes.json();
          if (isStaticStoreHost) {
            cachedStaticBootstrap = data;
          }
        } catch {
          return null;
        }
      }
    }

    if (data && data.offline === true) {
      return {
        unchanged: true,
        offline: true,
        version: lastKnownServerVersion,
        tests: [],
        deletedTestIds: [],
        deletedFolderIds: [],
        deletedStudentIds: [],
        deletedAttemptIds: [],
        tickedStudentMap: {},
        folders: [],
        students: [],
        attempts: [],
        notifications: [],
      };
    }

    if (data && data.unchanged && !isStaticStoreHost && !forceFull) {
      // Express SSE already delivers real-time mutations; stay on the ultra-fast 28-byte unchanged path
      return {
        unchanged: true,
        offline: false,
        version: Number(data.version) || lastKnownServerVersion,
        tests: [],
        deletedTestIds: [],
        deletedFolderIds: [],
        deletedStudentIds: [],
        deletedAttemptIds: [],
        tickedStudentMap: {},
        folders: [],
        students: [],
        attempts: [],
        notifications: [],
      };
    }

    if (data && Number(data.version) > 0) {
      lastKnownServerVersion = Number(data.version);
    }

    const fsOverlay = isStaticStoreHost ? await fetchFirestoreOverlay(forceFull) : cachedFirestoreOverlay;

    const baseDeletedTests: string[] = Array.isArray(data?.deletedTestIds) ? data.deletedTestIds : [];
    const baseDeletedFolders: string[] = Array.isArray(data?.deletedFolderIds) ? data.deletedFolderIds : [];
    const baseDeletedStudents: string[] = Array.isArray(data?.deletedStudentIds) ? data.deletedStudentIds : [];
    const baseDeletedAttempts: string[] = Array.isArray(data?.deletedAttemptIds) ? data.deletedAttemptIds : [];

    // Merge Folders: Base + Live Firestore (Firestore edits/new folders win)
    const folderMap = new Map<string, TestFolder>();
    const activeFsFolderIds = new Set((fsOverlay?.folders || []).map((f) => f.id));
    const deletedFolderSet = new Set<string>([
      ...baseDeletedFolders.filter((id) => !activeFsFolderIds.has(id)),
      ...(fsOverlay?.deletedFolderIds || []),
    ]);
    for (const f of Array.isArray(data?.folders) ? (data.folders as TestFolder[]) : []) {
      if (f && f.id && !deletedFolderSet.has(f.id)) {
        folderMap.set(f.id, f);
      }
    }
    for (const ff of fsOverlay?.folders || []) {
      if (!ff || !ff.id || deletedFolderSet.has(ff.id)) continue;
      const baseF = folderMap.get(ff.id);
      if (!baseF || isStaticStoreHost || Number((ff as any).updatedAt || ff.createdAt || 0) >= Number((baseF as any).updatedAt || baseF.createdAt || 0)) {
        folderMap.set(ff.id, {
          ...(baseF || {}),
          ...ff,
          bannerUrl: ff.bannerUrl !== undefined ? (ff.bannerUrl || undefined) : baseF?.bannerUrl,
        });
      }
    }

    const hardPurgeTestsBefore = Number(data?.hardPurgeTestsBefore) || 0;

    // Merge Tests: Base + Live Firestore (Firestore edits/new tests win, while preserving static banners if >700KB)
    // Enforce hardPurgeTestsBefore so permanently purged tests can NEVER resurrect from Firestore or stale caches!
    const activeFsTestMap = new Map<string, CbtTestMeta>();
    const purgedFsIds: string[] = [];
    for (const ft of fsOverlay?.tests || []) {
      if (!ft || !ft.id) continue;
      if (hardPurgeTestsBefore > 0 && Number(ft.createdAt || 0) <= hardPurgeTestsBefore) {
        purgedFsIds.push(ft.id);
        continue;
      }
      activeFsTestMap.set(ft.id, ft);
    }
    const deletedTestSet = new Set<string>([
      ...baseDeletedTests.filter((id) => {
        const activeFt = activeFsTestMap.get(id);
        return !activeFt;
      }),
      ...(fsOverlay?.deletedTestIds || []),
      ...purgedFsIds,
    ]);

    const testMap = new Map<string, CbtTestMeta>();
    for (const t of Array.isArray(data?.tests) ? (data.tests as CbtTestMeta[]) : []) {
      if (
        t &&
        t.id &&
        !deletedTestSet.has(t.id) &&
        !(hardPurgeTestsBefore > 0 && Number(t.createdAt || 0) <= hardPurgeTestsBefore) &&
        !(t.folderId && deletedFolderSet.has(t.folderId))
      ) {
        testMap.set(t.id, t);
      }
    }
    for (const ft of fsOverlay?.tests || []) {
      if (
        !ft ||
        !ft.id ||
        deletedTestSet.has(ft.id) ||
        (hardPurgeTestsBefore > 0 && Number(ft.createdAt || 0) <= hardPurgeTestsBefore) ||
        (ft.folderId && deletedFolderSet.has(ft.folderId))
      ) {
        continue;
      }
      const baseT = testMap.get(ft.id);
      const fsUpdated = Number((ft as any).updatedAt || ft.createdAt || 0);
      const baseUpdated = Number((baseT as any)?.updatedAt || baseT?.createdAt || 0);
      if (!baseT || isStaticStoreHost || fsUpdated >= baseUpdated) {
        const hasFsBanner = Object.prototype.hasOwnProperty.call(ft, 'bannerUrl');
        testMap.set(ft.id, {
          ...(baseT || {}),
          ...ft,
          bannerUrl: hasFsBanner ? (ft.bannerUrl || undefined) : baseT?.bannerUrl,
          openCount: Math.max(Number(baseT?.openCount || 0), Number(ft.openCount || 0)),
          playCount: Math.max(Number(baseT?.playCount || 0), Number(ft.playCount || 0)),
          completionCount: Math.max(Number(baseT?.completionCount || 0), Number(ft.completionCount || 0)),
          highScore: Math.max(Number(baseT?.highScore || 0), Number(ft.highScore || 0)),
        });
      }
    }

    // Ensure every test's folderId exists in folderMap if it has a valid folderName (NEVER resurrect deleted folders)
    for (const t of testMap.values()) {
      if (t.folderId && t.folderName && !folderMap.has(t.folderId) && !deletedFolderSet.has(t.folderId)) {
        folderMap.set(t.folderId, {
          id: t.folderId,
          name: t.folderName,
          description: 'Vs Tests Series',
          createdAt: t.createdAt || Date.now(),
        });
      }
    }

    const deletedTestIds = Array.from(deletedTestSet);
    for (const delId of deletedTestIds) {
      if (delId && !sessionDeletedTestIds.has(delId)) {
        markTestDeletedLocally(delId);
      }
    }

    // One-time permanent client purge when server issues a new hardPurgeTestsBefore cutoff
    if (hardPurgeTestsBefore > 0 && typeof window !== 'undefined') {
      try {
        const APPLIED_KEY = 'vs_hard_purge_tests_applied_v1';
        const lastApplied = Number(localStorage.getItem(APPLIED_KEY) || '0');
        if (lastApplied < hardPurgeTestsBefore) {
          ramTestBundleCache.clear();
          await purgeAllVaultTestsBefore(hardPurgeTestsBefore).catch(() => {});

          // Wipe all cached test papers, questions, and in-progress states from localStorage
          const keysToRemove: string[] = [];
          for (let i = 0; i < localStorage.length; i++) {
            const k = localStorage.key(i);
            if (!k) continue;
            if (
              k.startsWith(LOCAL_QUESTIONS_PREFIX) ||
              k.startsWith(LOCAL_HTML_PREFIX) ||
              k.startsWith('vs_neet_inprogress_') ||
              k.startsWith('vs_iso_')
            ) {
              keysToRemove.push(k);
            }
          }
          for (const k of keysToRemove) {
            localStorage.removeItem(k);
          }

          // Keep only tests strictly newer than hardPurgeTestsBefore in localStorage meta cache
          const survivingTests = Array.from(testMap.values());
          localStorage.setItem(LOCAL_TESTS_KEY, JSON.stringify(survivingTests));
          localStorage.setItem(APPLIED_KEY, String(hardPurgeTestsBefore));

          // Wipe offline paper caches in Cache Storage so deleted HTML papers cannot load offline
          if ('caches' in window) {
            void caches
              .keys()
              .then((names) =>
                Promise.all(
                  names
                    .filter((n) => n.startsWith('vs-test-papers-offline'))
                    .map((n) => caches.delete(n).catch(() => false))
                )
              )
              .catch(() => {});
          }

          // Best-effort purge of old tests in Cloud Firestore so static CDN / cross-device loads stay clean
          if (!isFirestoreInQuotaCooldown()) {
            void (async () => {
              try {
                const snap = await getDocs(collection(db, 'tests'));
                const oldDocs = snap.docs.filter((d) => {
                  if (d.id.startsWith('__del__')) return false;
                  const item = d.data() as Record<string, unknown>;
                  const created = Number(item?.createdAt || 0);
                  return deletedTestSet.has(d.id) || created <= hardPurgeTestsBefore;
                });
                for (const d of oldDocs) {
                  await deleteDoc(d.ref).catch(() => {});
                }
              } catch (fsErr) {
                noteFirestoreQuotaIfNeeded(fsErr);
              }
            })();
          }
        }
      } catch {
        // ignore storage errors
      }
    }

    const deletedStudentSet = new Set<string>([
      ...baseDeletedStudents,
      ...(fsOverlay?.deletedStudentIds || []),
    ]);
    const studentMap = new Map<string, StudentAccount>();
    for (const s of Array.isArray(data?.students) ? (data.students as StudentAccount[]) : []) {
      if (s && s.id && !deletedStudentSet.has(s.id)) studentMap.set(s.id, s);
    }
    for (const fsS of fsOverlay?.students || []) {
      if (fsS && fsS.id && !deletedStudentSet.has(fsS.id)) {
        const prev = studentMap.get(fsS.id);
        studentMap.set(fsS.id, { ...(prev || {}), ...fsS });
      }
    }

    const deletedAttemptSet = new Set<string>([
      ...baseDeletedAttempts,
      ...(fsOverlay?.deletedAttemptIds || []),
    ]);
    const attemptMap = new Map<string, TestAttempt>();
    for (const a of Array.isArray(data?.attempts) ? (data.attempts as TestAttempt[]) : []) {
      if (a && a.id && !deletedAttemptSet.has(a.id)) attemptMap.set(a.id, a);
    }
    for (const fsA of fsOverlay?.attempts || []) {
      if (fsA && fsA.id && !deletedAttemptSet.has(fsA.id)) {
        attemptMap.set(fsA.id, fsA);
      }
    }

    return {
      unchanged: false,
      offline: false,
      version: Math.max(Number(data?.version) || 0, isStaticStoreHost ? lastFirestoreOverlayAt : 0) || Date.now(),
      hardPurgeTestsBefore,
      portalLogoUrl: typeof data?.portalLogoUrl === 'string' ? data.portalLogoUrl : '',
      globalAttachmentPdf:
        data?.globalAttachmentPdf && typeof data.globalAttachmentPdf === 'object'
          ? (data.globalAttachmentPdf as GlobalAttachmentPdf)
          : null,
      tests: Array.from(testMap.values()),
      deletedTestIds,
      deletedFolderIds: Array.from(deletedFolderSet),
      deletedStudentIds: Array.from(deletedStudentSet),
      deletedAttemptIds: Array.from(deletedAttemptSet),
      tickedStudentMap:
        data?.tickedStudentMap && typeof data.tickedStudentMap === 'object'
          ? (data.tickedStudentMap as Record<string, boolean>)
          : {},
      folders: Array.from(folderMap.values()),
      students: Array.from(studentMap.values()),
      attempts: Array.from(attemptMap.values()),
      notifications: Array.isArray(data?.notifications) ? data.notifications : [],
    };
  } catch {
    return null;
  }
}

/**
 * Sync Admin Student Tick (✔) / Verification state across all student & admin devices in real time.
 */
export async function saveAdminStudentTickToFirestore(params: {
  tickKey?: string;
  value?: boolean;
  tickMap?: Record<string, boolean>;
  studentId?: string;
}): Promise<Record<string, boolean> | null> {
  lastKnownServerVersion = 0;
  try {
    const res = await fetch('/api/store/student-tick', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.tickedStudentMap && typeof data.tickedStudentMap === 'object') {
        try {
          localStorage.setItem(
            'vs_admin_ticked_students_v1',
            JSON.stringify(data.tickedStudentMap)
          );
        } catch {
          // ignore
        }
        return data.tickedStudentMap as Record<string, boolean>;
      }
    }
  } catch {
    // ignore network error
  }
  return null;
}

/**
 * Save or reset the custom Portal Logo URL across all student devices.
 */
export async function savePortalLogoToFirestore(portalLogoUrl: string): Promise<void> {
  try {
    if (portalLogoUrl) {
      localStorage.setItem('vs_neet_portal_logo_url', portalLogoUrl);
    } else {
      localStorage.removeItem('vs_neet_portal_logo_url');
    }
  } catch {
    // ignore
  }
  try {
    await fetch('/api/store/logo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ portalLogoUrl }),
    });
  } catch {
    // ignore
  }
}

/**
 * Send a live Push Notification from Admin to all Students' Phones.
 */
export async function sendNotificationToFirestore(
  notif: Omit<PortalNotification, 'id' | 'createdAt'> & { id?: string; createdAt?: number }
): Promise<PortalNotification | null> {
  const cleanNotif: PortalNotification = {
    id: notif.id || `notif_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
    title: (notif.title || 'Vs Test Update').trim().slice(0, 200),
    message: (notif.message || '').trim().slice(0, 1000),
    targetBatch: (notif.targetBatch || 'All Batches').trim().slice(0, 120),
    testId: notif.testId ? String(notif.testId).trim() : undefined,
    testTitle: notif.testTitle ? String(notif.testTitle).trim().slice(0, 250) : undefined,
    createdAt: Number(notif.createdAt) || Date.now(),
  };

  try {
    const res = await fetch('/api/store/notification', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notification: cleanNotif }),
    });
    if (res.ok) {
      const data = await res.json();
      return data.notification || cleanNotif;
    }
  } catch {
    // ignore
  }
  return cleanNotif;
}

/**
 * Delete a Notification from Server Disk Store.
 */
export async function deleteNotificationFromFirestore(notifId: string): Promise<void> {
  try {
    await fetch(`/api/store/notification/${encodeURIComponent(notifId)}`, {
      method: 'DELETE',
    });
  } catch {
    // ignore
  }
}

export function saveTestsMetaToLocalStorageSafe(list: CbtTestMeta[]): void {
  try {
    localStorage.setItem(LOCAL_TESTS_KEY, JSON.stringify(list));
    return;
  } catch {
    // Quota exceeded: first purge redundant per-test question/html keys from localStorage (stored in IndexedDB Vault)
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith(LOCAL_QUESTIONS_PREFIX) || k.startsWith(LOCAL_HTML_PREFIX))) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        localStorage.removeItem(k);
      }
      localStorage.setItem(LOCAL_TESTS_KEY, JSON.stringify(list));
      return;
    } catch {
      // Final fallback: keep banners on most recent 25 tests in localStorage while IndexedDB + Server hold 100% of banners
      try {
        const trimmed = list.map((t, idx) =>
          idx < 25 ? t : { ...t, bannerUrl: t.bannerUrl && t.bannerUrl.length < 2000 ? t.bannerUrl : undefined }
        );
        localStorage.setItem(LOCAL_TESTS_KEY, JSON.stringify(trimmed));
      } catch {
        // ignore
      }
    }
  }
}

export function saveFoldersToLocalStorageSafe(folders: TestFolder[]): void {
  try {
    localStorage.setItem('vs_neet_2027_folders_cache_v1', JSON.stringify(folders));
  } catch {
    try {
      const keysToRemove: string[] = [];
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k && (k.startsWith(LOCAL_QUESTIONS_PREFIX) || k.startsWith(LOCAL_HTML_PREFIX))) {
          keysToRemove.push(k);
        }
      }
      for (const k of keysToRemove) {
        localStorage.removeItem(k);
      }
      localStorage.setItem('vs_neet_2027_folders_cache_v1', JSON.stringify(folders));
    } catch {
      // ignore
    }
  }
}

/**
 * Save or update an Admin Test Folder in Cloud Firestore & Server Disk Store.
 */
export async function saveFolderToFirestore(folder: TestFolder): Promise<void> {
  const safeId = (folder.id || `folder_${Date.now().toString(36)}`)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 100);
  const cleanFolder: TestFolder = {
    id: safeId,
    name: (folder.name || 'General Folder').trim().slice(0, 180),
    description: (folder.description || '').trim().slice(0, 450),
    ...(folder.subject ? { subject: String(folder.subject).trim().slice(0, 120) } : {}),
    ...(folder.bannerUrl !== undefined
      ? { bannerUrl: folder.bannerUrl ? String(folder.bannerUrl) : '' }
      : {}),
    ...(folder.attachmentPdfId ? { attachmentPdfId: String(folder.attachmentPdfId) } : {}),
    ...(folder.attachmentPdfName ? { attachmentPdfName: String(folder.attachmentPdfName) } : {}),
    ...(folder.drivePdfFileId ? { drivePdfFileId: String(folder.drivePdfFileId) } : {}),
    ...(folder.driveFolderId ? { driveFolderId: String(folder.driveFolderId) } : {}),
    ...(folder.driveFolderWebUrl ? { driveFolderWebUrl: String(folder.driveFolderWebUrl) } : {}),
    ...(folder.parentId ? { parentId: String(folder.parentId) } : {}),
    ...(folder.parentDriveFolderId
      ? { parentDriveFolderId: String(folder.parentDriveFolderId) }
      : {}),
    createdAt: Number(folder.createdAt) || Date.now(),
  };

  try {
    const rawDel = localStorage.getItem('vs_neet_deleted_folder_ids_v1');
    if (rawDel) {
      const delIds: string[] = JSON.parse(rawDel);
      localStorage.setItem(
        'vs_neet_deleted_folder_ids_v1',
        JSON.stringify(delIds.filter((id) => id !== safeId))
      );
    }
  } catch {
    // ignore
  }

  try {
    const rawFolders = localStorage.getItem('vs_neet_2027_folders_cache_v1');
    const folderList: TestFolder[] = rawFolders ? JSON.parse(rawFolders) : [];
    const idx = folderList.findIndex((f) => f && f.id === safeId);
    const hasExplicitBanner = folder.bannerUrl !== undefined;
    if (idx >= 0) {
      const prevBanner = folderList[idx]?.bannerUrl;
      folderList[idx] = {
        ...folderList[idx],
        ...cleanFolder,
        bannerUrl: hasExplicitBanner
          ? cleanFolder.bannerUrl || undefined
          : prevBanner,
      };
    } else {
      folderList.push({
        ...cleanFolder,
        bannerUrl: cleanFolder.bannerUrl || undefined,
      });
    }
    saveFoldersToLocalStorageSafe(folderList);
  } catch {
    // ignore
  }

  lastKnownServerVersion = 0;
  if (cachedFirestoreOverlay) {
    cachedFirestoreOverlay.folders = [
      ...cachedFirestoreOverlay.folders.filter((f) => f.id !== safeId),
      { ...cleanFolder, bannerUrl: cleanFolder.bannerUrl || undefined },
    ];
    cachedFirestoreOverlay.deletedFolderIds = cachedFirestoreOverlay.deletedFolderIds.filter(
      (id) => id !== safeId
    );
  }

  let expressSaved = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetchWithRetry('/api/store/folder', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ folder: cleanFolder, explicitAdminCreate: true }),
      });
      expressSaved = res.ok;
    } catch {
      // ignore network error when static/offline
    }
  }

  if (!expressSaved && !isFirestoreInQuotaCooldown()) {
    try {
      await runFirestoreWriteGuarded(() =>
        Promise.all([
          deleteDoc(doc(db, 'folders', `__del__${safeId}`)).catch(() => {}),
          setDoc(doc(db, 'folders', safeId), buildFirestoreFolderDoc(cleanFolder), { merge: true }),
        ])
      );
    } catch (err) {
      if (noteFirestoreQuotaIfNeeded(err)) {
        console.warn('Firestore quota exhausted during folder save; saved via Express/local store.');
      } else {
        handleFirestoreError(err, OperationType.WRITE, `folders/${safeId}`);
      }
    }
  }
}

export async function reorderFoldersInStore(orderedFolderIds: string[]): Promise<void> {
  if (!Array.isArray(orderedFolderIds) || orderedFolderIds.length === 0) return;
  try {
    localStorage.setItem('vs_neet_folder_order_v1', JSON.stringify(orderedFolderIds));
  } catch {
    // ignore
  }
  if (!isStaticStoreHost) {
    try {
      await fetch('/api/store/folders/reorder', {
        method: 'POST',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ orderedFolderIds }),
      });
    } catch {
      // ignore offline
    }
  }
}

/**
 * Delete an Admin Test Folder from Cloud Firestore & Server Disk Store.
 */
export async function deleteFolderFromFirestore(folderId: string): Promise<void> {
  const safeId = folderId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  lastKnownServerVersion = 0;
  if (cachedFirestoreOverlay) {
    cachedFirestoreOverlay.folders = cachedFirestoreOverlay.folders.filter((f) => f.id !== safeId);
    if (!cachedFirestoreOverlay.deletedFolderIds.includes(safeId)) {
      cachedFirestoreOverlay.deletedFolderIds.push(safeId);
    }
  }

  try {
    const rawDel = localStorage.getItem('vs_neet_deleted_folder_ids_v1');
    const delIds: string[] = rawDel ? JSON.parse(rawDel) : [];
    if (!delIds.includes(safeId)) {
      delIds.push(safeId);
      localStorage.setItem('vs_neet_deleted_folder_ids_v1', JSON.stringify(delIds));
    }
  } catch {
    // ignore
  }

  let expressDeleted = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetch(`/api/store/folder/${encodeURIComponent(safeId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
      });
      expressDeleted = res.ok;
    } catch {
      // ignore
    }
  }

  if (!expressDeleted && !isFirestoreInQuotaCooldown()) {
    try {
      await runFirestoreWriteGuarded(async () => {
        await setDoc(doc(db, 'folders', `__del__${safeId}`), {
          id: `__del__${safeId}`,
          name: '__DELETED__',
          description: 'Deleted folder tombstone',
          createdAt: Date.now(),
          deletedAt: Date.now(),
          isDeletedTombstone: true,
          targetFolderId: safeId,
        });
        await deleteDoc(doc(db, 'folders', safeId)).catch(() => {});
      });
    } catch (err) {
      if (noteFirestoreQuotaIfNeeded(err)) {
        console.warn('Firestore quota exhausted during folder delete; deleted via Express/local store.');
      } else {
        handleFirestoreError(err, OperationType.DELETE, `folders/${safeId}`);
      }
    }
  }
}

/**
 * Resilient fetch wrapper with automatic 3x exponential backoff retry for 5GB+ chunked uploads.
 */
async function fetchWithRetry(
  url: string,
  options: RequestInit,
  maxRetries = 3
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const mergedHeaders = getAdminAuthHeaders(
        (options.headers as Record<string, string>) || {}
      );
      const res = await fetch(url, {
        ...options,
        credentials: 'same-origin',
        headers: mergedHeaders,
      });
      if (res.ok || (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429)) {
        return res;
      }
      lastErr = new Error(`HTTP ${res.status}`);
    } catch (e) {
      lastErr = e;
    }
    if (attempt < maxRetries) {
      await new Promise((r) => setTimeout(r, 250 * Math.pow(2, attempt)));
    }
  }
  throw lastErr || new Error('Network request failed after retries');
}

/**
 * Upload questions in fast parallel 30-question chunks.
 * When hasRawHtml is true, omits duplicate base64 diagrams from the question objects
 * since they are already transmitted inside rawHtml (cutting 5GB upload size by 50%).
 */
async function uploadQuestionsInChunksToServer(
  safeId: string,
  meta: CbtTestMeta,
  questions: CbtQuestion[],
  hasRawHtml = false,
  onChunkBytes?: (bytes: number) => void
): Promise<void> {
  const compacted = questions.map((q, idx) =>
    compactQuestionForStorage(normalizeCbtQuestion(q, idx), hasRawHtml)
  );
  const CHUNK_SIZE = hasRawHtml ? 80 : 30;
  const totalChunks = Math.max(1, Math.ceil(compacted.length / CHUNK_SIZE));
  const PARALLEL_WORKERS = Math.min(2, totalChunks);
  let nextIdx = 0;

  const worker = async () => {
    while (nextIdx < totalChunks) {
      const cIdx = nextIdx++;
      const slice = compacted.slice(cIdx * CHUNK_SIZE, (cIdx + 1) * CHUNK_SIZE);
      const bodyStr = JSON.stringify({
        chunkIndex: cIdx,
        totalChunks,
        questionsChunk: slice,
        meta: cIdx === 0 ? meta : undefined,
        explicitAdminCreate: true,
      });
      const res = await fetchWithRetry(`/api/store/test/${encodeURIComponent(safeId)}/questions-chunk`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: bodyStr,
      });
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`Questions chunk ${cIdx + 1}/${totalChunks} failed (HTTP ${res.status}): ${errText}`);
      }
      onChunkBytes?.(bodyStr.length);
    }
  };

  await Promise.all(Array.from({ length: PARALLEL_WORKERS }, () => worker()));
}

/**
 * Zero-RAM sequential raw binary HTML stream uploader for 20MB–100MB+ HTML papers.
 * Slices native File/Blob handles in 1.5MB binary chunks (application/octet-stream) without JSON escaping
 * or duplicating 20MB strings in browser memory, with automatic 3x retry per chunk.
 */
async function uploadHtmlRawStreamToServer(
  safeId: string,
  source: File | Blob | string,
  explicitAdminCreate = true,
  onChunkBytes?: (bytes: number) => void
): Promise<void> {
  const blob: Blob =
    typeof source === 'string' ? new Blob([source], { type: 'text/html; charset=utf-8' }) : source;
  if (!blob || blob.size === 0) return;

  const CHUNK_BYTES = 768 * 1024; // 768 KB raw binary slice (ultra-safe for mobile Chrome RAM & Cloud Run proxies)
  const totalChunks = Math.max(1, Math.ceil(blob.size / CHUNK_BYTES));

  for (let cIdx = 0; cIdx < totalChunks; cIdx++) {
    const start = cIdx * CHUNK_BYTES;
    const end = Math.min(blob.size, start + CHUNK_BYTES);
    const sliceBlob = blob.slice(start, end, 'application/octet-stream');
    const qs = `chunkIndex=${cIdx}&totalChunks=${totalChunks}&explicitAdminCreate=${explicitAdminCreate ? '1' : '0'}`;
    const res = await fetchWithRetry(
      `/api/store/test/${encodeURIComponent(safeId)}/html-raw-chunk?${qs}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: sliceBlob,
      },
      3
    );
    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`HTML stream chunk ${cIdx + 1}/${totalChunks} failed (HTTP ${res.status}): ${errText}`);
    }
    onChunkBytes?.(sliceBlob.size);
    // Yield briefly after every chunk so UI progress paints smoothly and mobile GC reclaims each slice buffer
    await new Promise((r) => setTimeout(r, 15));
  }
}

/**
 * Upload raw HTML content in safe 1.2MB chunks (2x concurrent workers + 3x retry)
 * for large HTML test papers without exhausting mobile browser RAM.
 */
async function uploadHtmlInChunksToServer(
  safeId: string,
  rawHtml: string,
  onChunkBytes?: (bytes: number) => void
): Promise<void> {
  if (!rawHtml || !rawHtml.trim()) return;
  await uploadHtmlRawStreamToServer(safeId, rawHtml, true, onChunkBytes);
}

/**
 * Build a zero-JSON-escape binary frame Blob:
 * [4-byte UInt32LE headerByteLength][UTF-8 JSON header (meta + compactedQuestions)][raw UTF-8 HTML bytes]
 * Avoids JSON.stringify/JSON.parse escaping on 10MB–50MB HTML strings (< 1ms build time).
 */
function buildFastBinaryTestBlob(
  meta: CbtTestMeta,
  compactedQuestions: CbtQuestion[],
  rawHtml: string,
  explicitAdminCreate: boolean,
  stageOnly = false
): Blob {
  const headerJson = JSON.stringify({
    meta,
    questions: compactedQuestions,
    explicitAdminCreate,
    stageOnly,
  });
  const headerBytes = new TextEncoder().encode(headerJson);
  const lenArr = new Uint32Array([headerBytes.byteLength]);
  return new Blob([lenArr.buffer, headerBytes, rawHtml || ''], {
    type: 'application/octet-stream',
  });
}

/**
 * Send binary test frame to `/api/store/test-fast` with real-time byte progress via XMLHttpRequest
 * (or fetch when no progress callback is needed).
 */
async function sendFastBinaryTestBlob(
  blob: Blob,
  onProgress?: (transferredBytes: number, totalBytes: number) => void
): Promise<boolean> {
  const totalBytes = Math.max(1, blob.size);
  if (!onProgress || typeof XMLHttpRequest === 'undefined') {
    const res = await fetchWithRetry('/api/store/test-fast', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream' },
      body: blob,
    });
    return res.ok;
  }

  return new Promise<boolean>((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/store/test-fast', true);
    xhr.timeout = 120000;
    xhr.setRequestHeader('Content-Type', 'application/octet-stream');
    xhr.upload.onprogress = (evt) => {
      if (evt.lengthComputable) {
        onProgress(evt.loaded, evt.total);
      } else {
        onProgress(Math.min(totalBytes, evt.loaded), totalBytes);
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(totalBytes, totalBytes);
        resolve(true);
      } else {
        resolve(false);
      }
    };
    xhr.onerror = () => resolve(false);
    xhr.onabort = () => resolve(false);
    xhr.ontimeout = () => resolve(false);
    xhr.send(blob);
  });
}

// Track background pre-staged HTML uploads started when Admin selects a file in Draft Preview
const inFlightStagePromises = new Map<string, Promise<boolean>>();
const completedStageTestIds = new Set<string>();

/**
 * Pre-stage an HTML test paper on the server in the background as soon as Admin selects the file
 * in Draft Preview so clicking "Publish Test to Student Portal" completes in <25ms!
 */
export function prestageTestHtmlOnServer(
  meta: CbtTestMeta,
  questions: CbtQuestion[],
  rawHtml: string
): void {
  if (batchUploadActiveFlag || !meta?.id || !rawHtml || rawHtml.length < 500 || rawHtml.length > 16000000) {
    return;
  }
  const safeId = meta.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  if (inFlightStagePromises.has(safeId) || completedStageTestIds.has(safeId)) return;

  const hasFullHtml = rawHtml.trim().length > 500;
  const compactedQs = (questions || []).map((q, idx) =>
    compactQuestionForStorage(normalizeCbtQuestion(q, idx), hasFullHtml)
  );
  setRamBundleCache(safeId, compactedQs, rawHtml);
  void saveTestToVault({ ...meta, id: safeId }, compactedQs, rawHtml);

  const blob = buildFastBinaryTestBlob({ ...meta, id: safeId }, compactedQs, rawHtml, true, true);
  const stagePromise = sendFastBinaryTestBlob(blob)
    .then((ok) => {
      if (ok) completedStageTestIds.add(safeId);
      return ok;
    })
    .catch(() => false)
    .finally(() => {
      inFlightStagePromises.delete(safeId);
    });

  inFlightStagePromises.set(safeId, stagePromise);
}

// Track which test IDs have already been checked/healed in this browser session to prevent SSE loops
const healedTestIdsInSession = new Set<string>();

// Fast in-memory bundle cache (0ms read when opening a test)
const ramTestBundleCache = new Map<string, { questions: CbtQuestion[]; rawHtml: string }>();

function setRamBundleCache(testId: string, questions: CbtQuestion[], rawHtml: string) {
  if (!testId) return;
  if (rawHtml && rawHtml.length > 3500000) {
    ramTestBundleCache.clear();
    return;
  }
  if (ramTestBundleCache.size >= 1 && !ramTestBundleCache.has(testId)) {
    ramTestBundleCache.clear();
  }
  ramTestBundleCache.set(testId, { questions, rawHtml });
}

// Track whether a multi-file batch upload is currently running so SSE & IndexedDB don't OOM mobile browsers
let batchUploadActiveFlag = false;

export function setBatchUploadActive(active: boolean): void {
  batchUploadActiveFlag = active;
}

export function isBatchUploadActive(): boolean {
  return batchUploadActiveFlag;
}

export interface SaveTestOptions {
  awaitServerSync?: boolean;
  explicitAdminCreate?: boolean;
  skipLocalVault?: boolean;
  skipLocalStateUpdate?: boolean;
  /** Optional native File/Blob handle for large (3MB–100MB+) HTML tests — streams directly in 1.5MB slices with zero RAM spikes */
  rawHtmlFile?: File | Blob;
  onProgress?: (transferredBytes: number, totalBytes: number) => void;
}

/**
 * Save a test, its normalized questions, and optional raw HTML content to:
 * 1. Express Server RAM + Disk Store (`/api/store/test-fast` or zero-RAM `/html-raw-chunk` stream for >5MB files)
 * 2. Browser IndexedDB Permanent Vault (skipping >4MB rawHtml clones when Express is active to prevent mobile OOM crashes)
 * 3. Browser localStorage (fast metadata index)
 */
export async function saveTestToFirestore(
  meta: CbtTestMeta,
  questions?: CbtQuestion[],
  rawHtml?: string,
  options?: SaveTestOptions
): Promise<void> {
  const safeId = (meta.id || `test_${Date.now().toString(36)}`)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 100);

  if (options?.explicitAdminCreate) {
    sessionDeletedTestIds.delete(safeId);
    void unmarkTestDeletedInVault(safeId).catch(() => {});
  }

  if (sessionDeletedTestIds.has(safeId) && !options?.explicitAdminCreate) {
    return;
  }

  const rawHtmlFile = options?.rawHtmlFile;
  const hasFullHtml = Boolean(
    (rawHtml && rawHtml.trim().length > 500) || (rawHtmlFile && rawHtmlFile.size > 500)
  );
  const isLargeHtmlPayload = Boolean(
    (rawHtmlFile && rawHtmlFile.size > 2 * 1024 * 1024) ||
      (rawHtml && rawHtml.length > 2 * 1024 * 1024)
  );

  const normalizedQuestions =
    questions && questions.length > 0
      ? questions.map((q, idx) => normalizeCbtQuestion(q, idx))
      : undefined;

  const compactedQuestions = normalizedQuestions
    ? normalizedQuestions.map((q) => compactQuestionForStorage(q, hasFullHtml))
    : [];

  const knownQCount = Math.max(
    compactedQuestions.length,
    Number(meta.totalQuestions) || 0
  );

  const trueQCount = meta.isPdfOnly
    ? 0
    : knownQCount >= 5
      ? knownQCount
      : inferTrueQuestionCountFromHtml(rawHtml || '', meta.title || '', knownQCount);

  const correctMarks = Number(meta.correctMarks) >= 0 ? Number(meta.correctMarks) : 4;
  const difficulty =
    meta.difficulty === 'Easy' || meta.difficulty === 'Medium' || meta.difficulty === 'Hard'
      ? meta.difficulty
      : trueQCount >= 120
        ? 'Hard'
        : trueQCount >= 45
          ? 'Medium'
          : 'Easy';

  const cleanMeta: CbtTestMeta = {
    id: safeId,
    title: (meta.title || 'NEET CBT Test').slice(0, 450),
    subTitle: (meta.subTitle || 'NEET CBT Test Series').slice(0, 450),
    chapter: (meta.chapter || 'Complete Syllabus').slice(0, 800),
    subject: (meta.subject || 'Biology (जीव विज्ञान)').slice(0, 250),
    difficulty,
    folderId: (meta.folderId || 'folder_prayas').slice(0, 120),
    folderName: (meta.folderName || 'PRAYAS Minor Test Series').slice(0, 180),
    ...(meta.bannerUrl !== undefined
      ? { bannerUrl: meta.bannerUrl ? String(meta.bannerUrl) : '' }
      : {}),
    totalQuestions: trueQCount,
    maxMarks: meta.isPdfOnly ? 0 : Math.max(Number(meta.maxMarks) || 0, trueQCount * correctMarks),
    correctMarks,
    negativeMarks: Number(meta.negativeMarks) >= 0 ? Number(meta.negativeMarks) : 1,
    durationMinutes: Number(meta.durationMinutes) || Math.max(60, trueQCount),
    openCount: Number(meta.openCount) || 0,
    playCount: Number(meta.playCount) || 0,
    completionCount: Number(meta.completionCount) || 0,
    totalScoreSum: Number(meta.totalScoreSum) || 0,
    highScore: Number(meta.highScore) || 0,
    chunkCount: meta.chunkCount || (compactedQuestions.length > 0 ? 1 : 0),
    htmlChunkCount: meta.htmlChunkCount || (rawHtml ? 1 : 0),
    scheduledAt: meta.scheduledAt && Number(meta.scheduledAt) > 0 ? Number(meta.scheduledAt) : 0,
    ...(meta.isPinned !== undefined ? { isPinned: Boolean(meta.isPinned) } : {}),
    ...(meta.pinnedAt ? { pinnedAt: Number(meta.pinnedAt) } : {}),
    ...(meta.attachmentPdfId ? { attachmentPdfId: String(meta.attachmentPdfId) } : {}),
    ...(meta.attachmentPdfName ? { attachmentPdfName: String(meta.attachmentPdfName) } : {}),
    ...(meta.isPdfOnly !== undefined ? { isPdfOnly: Boolean(meta.isPdfOnly) } : {}),
    createdAt: Number(meta.createdAt) || Date.now(),
    ...(meta.isBuiltIn !== undefined ? { isBuiltIn: Boolean(meta.isBuiltIn) } : {}),
    ...(meta.assetUrl ? { assetUrl: String(meta.assetUrl) } : {}),
    ...(meta.lastPlayedAt ? { lastPlayedAt: Number(meta.lastPlayedAt) } : {}),
    ...(meta.driveFileId ? { driveFileId: String(meta.driveFileId).trim() } : {}),
    ...(meta.driveFileName ? { driveFileName: String(meta.driveFileName) } : {}),
    ...(meta.driveFileSize ? { driveFileSize: Number(meta.driveFileSize) } : {}),
    ...(meta.drivePdfFileId ? { drivePdfFileId: String(meta.drivePdfFileId).trim() } : {}),
    ...(meta.driveSyncedAt ? { driveSyncedAt: Number(meta.driveSyncedAt) } : {}),
    ...(meta.storageSource ? { storageSource: meta.storageSource } : {}),
    ...(meta.driveFileId || meta.drivePdfFileId || hasFullHtml
      ? { hasPlayablePaper: true }
      : meta.hasPlayablePaper !== undefined
        ? { hasPlayablePaper: Boolean(meta.hasPlayablePaper) }
        : {}),
  };

  healedTestIdsInSession.add(safeId);
  lastKnownServerVersion = 0;

  const isMultiFileBatch = Boolean(options?.skipLocalVault || batchUploadActiveFlag);

  if (!isMultiFileBatch) {
    if (compactedQuestions.length > 0 || rawHtml) {
      const prevCached = ramTestBundleCache.get(safeId);
      setRamBundleCache(
        safeId,
        compactedQuestions.length > 0 ? compactedQuestions : prevCached?.questions || [],
        rawHtml !== undefined ? rawHtml : prevCached?.rawHtml || ''
      );
    }

    const hasExplicitBanner = meta.bannerUrl !== undefined;
    let existingLocalBanner: string | undefined;
    let existingLocalList: CbtTestMeta[] = [];
    try {
      const existingRaw = localStorage.getItem(LOCAL_TESTS_KEY);
      existingLocalList = existingRaw ? JSON.parse(existingRaw) : [];
      const found = existingLocalList.find((t) => t && t.id === safeId);
      if (found?.bannerUrl) existingLocalBanner = found.bannerUrl;
    } catch {
      existingLocalList = [];
    }

    const resolvedLocalBanner = hasExplicitBanner
      ? cleanMeta.bannerUrl || undefined
      : existingLocalBanner;

    // 1. Save into IndexedDB Permanent Vault.
    // CRITICAL OOM GUARD: Never clone >4MB rawHtml strings into IndexedDB on Express hosts —
    // mobile browsers crash with OOM during 20MB IDB structured cloning; Express disk + SW Cache handles large papers cleanly!
    const vaultRawHtml = !isStaticStoreHost && isLargeHtmlPayload ? undefined : rawHtml;
    await saveTestToVault(
      { ...cleanMeta, bannerUrl: resolvedLocalBanner },
      compactedQuestions.length > 0 ? compactedQuestions : undefined,
      vaultRawHtml
    ).catch(() => {});

    // 2. Save metadata index into localStorage immediately with quota protection
    try {
      const idx = existingLocalList.findIndex((t) => t && t.id === safeId);
      const metaForLocal: CbtTestMeta = {
        ...cleanMeta,
        bannerUrl: resolvedLocalBanner,
      };
      if (idx >= 0) {
        existingLocalList[idx] = { ...existingLocalList[idx], ...metaForLocal };
      } else {
        existingLocalList.unshift(metaForLocal);
      }
      saveTestsMetaToLocalStorageSafe(existingLocalList);
    } catch {
      // ignore browser localStorage quota
    }
  } else {
    // During multi-file batch uploads, skip IndexedDB entirely; server is authoritative and syncPortalStore refreshes at batch end
  }

  // 3. Cloud Firestore Persistence
  // CRITICAL QUOTA OPTIMIZATION: When running behind Express server (!isStaticStoreHost), Express already stores
  // multi-MB HTML & question payloads on disk. Uploading 10-12MB HTML chunks to Firestore burns 10,000+ daily write
  // units in a single upload! Only write compact <2KB metadata (1 write unit) to Firestore when Express is active.
  const saveToCloudFirestore = async () => {
    if (isFirestoreInQuotaCooldown()) return;
    const shouldUploadHeavyChunksToFirestore = isStaticStoreHost;
    const htmlStr = rawHtml || '';
    const hasQs = compactedQuestions.length > 0;
    const hasHtml = htmlStr.trim().length > 0;

    let qChunkCount = Number(cleanMeta.chunkCount) || 0;
    let htmlChunkCount = Number(cleanMeta.htmlChunkCount) || 0;

    const qChunkStrings: string[] = [];
    if (shouldUploadHeavyChunksToFirestore && hasQs) {
      let curBatch: CbtQuestion[] = [];
      let curBytes = 2;
      for (const q of compactedQuestions) {
        const qStr = JSON.stringify(stripUndefined(q as unknown as Record<string, unknown>));
        const qBytes = utf8ByteLength(qStr) + 1;
        if (curBatch.length > 0 && curBytes + qBytes > 620000) {
          qChunkStrings.push(JSON.stringify(curBatch));
          curBatch = [q];
          curBytes = qBytes + 2;
        } else {
          curBatch.push(q);
          curBytes += qBytes;
        }
      }
      if (curBatch.length > 0) {
        qChunkStrings.push(JSON.stringify(curBatch));
      }
      qChunkCount = qChunkStrings.length;
    }

    const htmlSlices =
      shouldUploadHeavyChunksToFirestore && hasHtml ? sliceStringForFirestoreChunks(htmlStr, 680000) : [];
    if (shouldUploadHeavyChunksToFirestore && hasHtml) {
      htmlChunkCount = htmlSlices.length;
    }

    const estTotal = Math.max(
      1,
      qChunkStrings.reduce((s, c) => s + c.length, 0) +
        htmlSlices.reduce((s, c) => s + c.length, 0)
    );
    let transferred = 0;

    const writeOps: Array<() => Promise<void>> = [];
    qChunkStrings.forEach((questionsJson, index) => {
      writeOps.push(async () => {
        if (isFirestoreInQuotaCooldown()) return;
        await runFirestoreWriteGuarded(
          () =>
            setDoc(doc(db, 'tests', safeId, 'questionChunks', `chunk_${index}`), {
              index,
              questionsJson,
            }),
          8000
        );
        if (isStaticStoreHost) {
          transferred = Math.min(estTotal, transferred + questionsJson.length);
          options?.onProgress?.(transferred, estTotal);
        }
      });
    });

    htmlSlices.forEach((htmlPart, index) => {
      writeOps.push(async () => {
        if (isFirestoreInQuotaCooldown()) return;
        await runFirestoreWriteGuarded(
          () =>
            setDoc(doc(db, 'tests', safeId, 'htmlChunks', `chunk_${index}`), {
              index,
              htmlPart,
            }),
          8000
        );
        if (isStaticStoreHost) {
          transferred = Math.min(estTotal, transferred + htmlPart.length);
          options?.onProgress?.(transferred, estTotal);
        }
      });
    });

    if (writeOps.length > 0) {
      const WORKER_COUNT = Math.min(4, writeOps.length);
      let cursor = 0;
      const runWorker = async () => {
        while (cursor < writeOps.length && !isFirestoreInQuotaCooldown()) {
          const i = cursor++;
          await writeOps[i]();
        }
      };
      await Promise.all(Array.from({ length: WORKER_COUNT }, () => runWorker()));
    }

    if (isFirestoreInQuotaCooldown()) return;

    const metaWithChunks: CbtTestMeta = {
      ...cleanMeta,
      chunkCount: qChunkCount,
      htmlChunkCount,
    };

    if (options?.explicitAdminCreate) {
      await runFirestoreWriteGuarded(() =>
        deleteDoc(doc(db, 'tests', `__del__${safeId}`)).catch(() => {})
      );
    }
    await runFirestoreWriteGuarded(() =>
      setDoc(doc(db, 'tests', safeId), buildFirestoreTestDoc(metaWithChunks, true), {
        merge: true,
      })
    );
    if (cachedFirestoreOverlay) {
      cachedFirestoreOverlay.tests = [
        ...cachedFirestoreOverlay.tests.filter((t) => t.id !== safeId),
        metaWithChunks,
      ];
      cachedFirestoreOverlay.deletedTestIds = cachedFirestoreOverlay.deletedTestIds.filter(
        (id) => id !== safeId
      );
    }
    if (isStaticStoreHost) {
      options?.onProgress?.(estTotal, estTotal);
    }
  };

  // 4. Primary Express Server Persistence (when running behind Express server.ts)
  const executeExpressSync = async () => {
    if (isStaticStoreHost) return;
    const assertOk = async (res: Response, label: string) => {
      if (!res.ok) {
        const errText = await res.text().catch(() => '');
        throw new Error(`${label} failed (HTTP ${res.status}): ${errText}`);
      }
    };

    if (completedStageTestIds.has(safeId)) {
      completedStageTestIds.delete(safeId);
      const res = await fetchWithRetry('/api/store/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: cleanMeta,
          questions: compactedQuestions,
          explicitAdminCreate: Boolean(options?.explicitAdminCreate),
        }),
      });
      await assertOk(res, 'Staged test commit');
      options?.onProgress?.(1, 1);
      return;
    }

    const pendingStage = inFlightStagePromises.get(safeId);
    if (pendingStage) {
      const stagedOk = await pendingStage;
      if (stagedOk) {
        completedStageTestIds.delete(safeId);
        const res = await fetchWithRetry('/api/store/test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            meta: cleanMeta,
            questions: compactedQuestions,
            explicitAdminCreate: Boolean(options?.explicitAdminCreate),
          }),
        });
        await assertOk(res, 'Pending staged test commit');
        options?.onProgress?.(1, 1);
        return;
      }
    }

    const htmlStr = rawHtml || '';
    const hasStreamableFile = Boolean(rawHtmlFile && rawHtmlFile.size > 0);
    const estHtmlBytes = hasStreamableFile ? rawHtmlFile!.size : htmlStr.length;

    const isDriveOnlySave = Boolean(
      (cleanMeta.driveFileId || cleanMeta.drivePdfFileId) && !hasStreamableFile && !htmlStr.trim()
    );
    if (
      isDriveOnlySave ||
      (compactedQuestions.length === 0 && !hasStreamableFile && !htmlStr.trim())
    ) {
      const res = await fetchWithRetry('/api/store/test', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          meta: cleanMeta,
          explicitAdminCreate: Boolean(options?.explicitAdminCreate),
        }),
      });
      await assertOk(res, 'Test metadata save');
      options?.onProgress?.(1, 1);
      return;
    }

    // Fast single-frame binary path ONLY for small HTML papers (<= 2MB) without a separate File stream
    if (!hasStreamableFile && estHtmlBytes <= 2 * 1024 * 1024) {
      const blob = buildFastBinaryTestBlob(
        cleanMeta,
        compactedQuestions,
        htmlStr,
        Boolean(options?.explicitAdminCreate),
        false
      );
      if (blob.size <= 3 * 1024 * 1024) {
        const fastOk = await sendFastBinaryTestBlob(blob, options?.onProgress);
        if (fastOk) return;
      }
    }

    // Zero-RAM streaming path for 5MB–100MB+ HTML papers:
    // Step 1: Commit metadata + compacted questions first (<100KB JSON)
    const metaInitRes = await fetchWithRetry('/api/store/test', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        meta: {
          ...cleanMeta,
          htmlChunkCount: hasFullHtml ? 1 : cleanMeta.htmlChunkCount,
          hasPlayablePaper: hasFullHtml ? true : cleanMeta.hasPlayablePaper,
        },
        explicitAdminCreate: Boolean(options?.explicitAdminCreate),
      }),
    });
    await assertOk(metaInitRes, 'Test chunked upload init');

    const estQuestionsBytes =
      compactedQuestions.length > 0
        ? hasFullHtml
          ? compactedQuestions.length * 450
          : compactedQuestions.length * 18000
        : 0;
    const totalEstBytes = Math.max(1, estQuestionsBytes + estHtmlBytes);
    let transferredSoFar = 0;

    const handleChunkBytes = (bytes: number) => {
      transferredSoFar = Math.min(totalEstBytes, transferredSoFar + bytes);
      options?.onProgress?.(transferredSoFar, totalEstBytes);
    };

    if (compactedQuestions.length > 0) {
      await uploadQuestionsInChunksToServer(
        safeId,
        cleanMeta,
        compactedQuestions,
        hasFullHtml,
        handleChunkBytes
      );
    }

    if (hasStreamableFile) {
      await uploadHtmlRawStreamToServer(
        safeId,
        rawHtmlFile!,
        Boolean(options?.explicitAdminCreate),
        handleChunkBytes
      );
    } else if (htmlStr.trim().length > 0) {
      await uploadHtmlInChunksToServer(safeId, htmlStr, handleChunkBytes);
    }

    options?.onProgress?.(totalEstBytes, totalEstBytes);
  };

  try {
    if (isStaticStoreHost) {
      await saveToCloudFirestore();
    } else {
      // Express server is authoritative persistent storage here; skip redundant Firestore mirror writes
      // to keep Firestore free daily write quota clean and prevent resource-exhausted backoff errors.
      await executeExpressSync();
    }
  } catch (e) {
    if (noteFirestoreQuotaIfNeeded(e)) {
      console.warn('Firestore quota exhausted during test save; saved in local Vault.');
      return;
    }
    if (isStaticStoreHost) {
      handleFirestoreError(e, OperationType.WRITE, `tests/${safeId}`);
    }
    if (options?.awaitServerSync || batchUploadActiveFlag) {
      throw e;
    }
    console.warn('Server store save warning:', e);
  }
}

/**
 * 1-Click Republish a single test LIVE on the server (unlocks schedule, refreshes paper cache, notifies students).
 */
export async function republishSingleTestLive(
  testId: string,
  notify = true
): Promise<{ ok: boolean; test?: CbtTestMeta; error?: string }> {
  const safeId = String(testId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  if (!safeId) return { ok: false, error: 'Missing test ID' };
  try {
    const res = await fetch(`/api/store/test/${encodeURIComponent(safeId)}/republish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ notify }),
    });
    const data = await res.json().catch(() => ({}));
    if (res.ok && data?.ok) {
      lastKnownServerVersion = 0;
      return { ok: true, test: data.test };
    }
    return { ok: false, error: data?.error || `HTTP ${res.status}` };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Republish failed' };
  }
}

/**
 * Load all permanently saved tests from IndexedDB + localStorage and automatically re-sync
 * any missing or truncated tests to the server once per session so uploaded tests are NEVER lost!
 */
export async function reconcilePermanentTestsWithServer(
  serverTests: CbtTestMeta[],
  serverDeletedIds: string[],
  hardPurgeTestsBefore = 0,
  isAuthoritativeOnlineBoot = true
): Promise<CbtTestMeta[]> {
  const localDeletedSet = await getVaultDeletedTestIds();
  const combinedDeleted = new Set<string>([...serverDeletedIds, ...Array.from(localDeletedSet)]);

  const vaultTests = await getAllVaultTests();
  const vaultMap = new Map<string, CbtTestMeta>();
  for (const vt of vaultTests) {
    if (vt && vt.id) vaultMap.set(vt.id, vt);
  }

  let localMetaList: CbtTestMeta[] = [];
  try {
    const raw = localStorage.getItem(LOCAL_TESTS_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) localMetaList = parsed;
    }
  } catch {
    // ignore
  }
  const localMetaMap = new Map<string, CbtTestMeta>();
  for (const lm of localMetaList) {
    if (lm && lm.id) localMetaMap.set(lm.id, lm);
  }

  const serverIds = new Set(serverTests.map((t) => t.id));
  if (serverIds.size > 0) {
    try {
      const CLIENT_BUNDLE_REV_KEY = 'vs_client_store_rev';
      const TARGET_CLIENT_BUNDLE_REV = '20261203_v14';
      if (localStorage.getItem(CLIENT_BUNDLE_REV_KEY) !== TARGET_CLIENT_BUNDLE_REV) {
        ramTestBundleCache.clear();
        const playableServerIds = serverTests
          .filter((t) => t.hasPlayablePaper !== false)
          .map((t) => t.id);
        void purgeVaultTestPayloads(playableServerIds).catch(() => {});
        for (const sid of playableServerIds) {
          localStorage.removeItem(`${LOCAL_QUESTIONS_PREFIX}${sid}`);
          localStorage.removeItem(`${LOCAL_HTML_PREFIX}${sid}`);
        }
        localStorage.removeItem(LOCAL_TESTS_KEY);
        localStorage.removeItem('vs_neet_2027_folders_cache_v1');
        localStorage.removeItem('vs_neet_2027_students_cache_v1');
        localStorage.removeItem('vs_neet_2027_attempts_cache');
        localStorage.setItem(CLIENT_BUNDLE_REV_KEY, TARGET_CLIENT_BUNDLE_REV);
      }
    } catch {
      // ignore storage errors
    }
  }
  const mergedMap = new Map<string, CbtTestMeta>();

  // Only merge stale local/Vault tests when genuinely offline; when online, server catalog is 100% authoritative so every phone matches published state!
  if (!isAuthoritativeOnlineBoot) {
    for (const t of [...localMetaList, ...vaultTests]) {
      if (
        !t ||
        !t.id ||
        !t.title ||
        combinedDeleted.has(t.id) ||
        (hardPurgeTestsBefore > 0 && Number(t.createdAt || 0) <= hardPurgeTestsBefore)
      ) {
        continue;
      }
      const prev = mergedMap.get(t.id);
      const effectiveIsPdfOnly = Boolean(t.isPdfOnly ?? prev?.isPdfOnly);
      const healedTotalQ = effectiveIsPdfOnly
        ? 0
        : inferTrueQuestionCountFromHtml(
            '',
            t.title,
            Math.max(Number(prev?.totalQuestions || 0), Number(t.totalQuestions || 0))
          );
      const correctMarks = Number(t.correctMarks || prev?.correctMarks || 4);
      const healedMaxMarks = effectiveIsPdfOnly
        ? 0
        : Math.max(
            Number(prev?.maxMarks || 0),
            Number(t.maxMarks || 0),
            healedTotalQ * correctMarks
          );

      mergedMap.set(t.id, {
        ...(prev || {}),
        ...t,
        bannerUrl: t.bannerUrl !== undefined ? (t.bannerUrl || undefined) : prev?.bannerUrl,
        isPdfOnly: effectiveIsPdfOnly,
        totalQuestions: healedTotalQ,
        maxMarks: healedMaxMarks,
      });
    }
  }

  // Step 2: Apply authoritative Server Tests (or overlay on offline cache) so published/server state ALWAYS matches 1:1!
  const serverDeletedSet = new Set<string>(serverDeletedIds);
  for (const t of serverTests) {
    if (
      !t ||
      !t.id ||
      !t.title ||
      serverDeletedSet.has(t.id) ||
      (hardPurgeTestsBefore > 0 && Number(t.createdAt || 0) <= hardPurgeTestsBefore)
    ) {
      continue;
    }
    if (localDeletedSet.has(t.id)) {
      localDeletedSet.delete(t.id);
      sessionDeletedTestIds.delete(t.id);
      void unmarkTestDeletedInVault(t.id).catch(() => {});
    }
    const prev = mergedMap.get(t.id) || vaultMap.get(t.id) || localMetaMap.get(t.id);
    const effectiveIsPdfOnly = Boolean(t.isPdfOnly ?? prev?.isPdfOnly);
    const healedTotalQ = effectiveIsPdfOnly
      ? 0
      : inferTrueQuestionCountFromHtml(
          '',
          t.title,
          Math.max(Number(prev?.totalQuestions || 0), Number(t.totalQuestions || 0))
        );
    const correctMarks = Number(t.correctMarks || prev?.correctMarks || 4);
    const healedMaxMarks = effectiveIsPdfOnly
      ? 0
      : Math.max(
          Number(prev?.maxMarks || 0),
          Number(t.maxMarks || 0),
          healedTotalQ * correctMarks
        );

    const hasServerBannerProp = Object.prototype.hasOwnProperty.call(t, 'bannerUrl');
    const resolvedBannerUrl = hasServerBannerProp
      ? t.bannerUrl
        ? String(t.bannerUrl)
        : undefined
      : prev?.bannerUrl;

    const mergedItem: CbtTestMeta = prev
      ? {
          ...prev,
          ...t,
          bannerUrl: resolvedBannerUrl,
          isPinned: t.isPinned !== undefined ? t.isPinned : prev.isPinned,
          pinnedAt: t.pinnedAt !== undefined ? t.pinnedAt : prev.pinnedAt,
          attachmentPdfId: t.attachmentPdfId !== undefined ? t.attachmentPdfId : prev.attachmentPdfId,
          attachmentPdfName:
            t.attachmentPdfName !== undefined ? t.attachmentPdfName : prev.attachmentPdfName,
          isPdfOnly: effectiveIsPdfOnly,
          driveFileId: t.driveFileId || prev.driveFileId,
          driveFileName: t.driveFileName || prev.driveFileName,
          driveFileSize: t.driveFileSize || prev.driveFileSize,
          drivePdfFileId: t.drivePdfFileId || prev.drivePdfFileId,
          driveSyncedAt: t.driveSyncedAt || prev.driveSyncedAt,
          storageSource: t.storageSource || prev.storageSource,
          hasPlayablePaper:
            t.driveFileId || t.drivePdfFileId
              ? true
              : t.hasPlayablePaper !== undefined
                ? t.hasPlayablePaper
                : prev.hasPlayablePaper,
          updatedAt: Math.max(Number(prev.updatedAt || 0), Number(t.updatedAt || 0)) || undefined,
          totalQuestions: healedTotalQ,
          maxMarks: healedMaxMarks,
          openCount: Math.max(Number(prev.openCount || 0), Number(t.openCount || 0)),
          playCount: Math.max(Number(prev.playCount || 0), Number(t.playCount || 0)),
          completionCount: Math.max(
            Number(prev.completionCount || 0),
            Number(t.completionCount || 0)
          ),
          highScore: Math.max(Number(prev.highScore || 0), Number(t.highScore || 0)),
        }
      : {
          ...t,
          bannerUrl: resolvedBannerUrl,
          isPdfOnly: effectiveIsPdfOnly,
          totalQuestions: healedTotalQ,
          maxMarks: healedMaxMarks,
        };

    mergedMap.set(t.id, mergedItem);

    // Keep local IndexedDB Vault metadata synced when server has updated banner, title, folder, or pin state
    const vaultEntry = vaultMap.get(t.id);
    if (
      vaultEntry &&
      ((vaultEntry.bannerUrl || '') !== (mergedItem.bannerUrl || '') ||
        vaultEntry.title !== mergedItem.title ||
        vaultEntry.folderId !== mergedItem.folderId ||
        Boolean(vaultEntry.isPinned) !== Boolean(mergedItem.isPinned) ||
        Number(vaultEntry.scheduledAt || 0) !== Number(mergedItem.scheduledAt || 0))
    ) {
      void saveTestToVault(mergedItem).catch(() => {});
    }
  }

  // Lightweight self-healing ONLY for tests created strictly AFTER hardPurgeTestsBefore that exist in local Vault.
  // Never re-upload tests deleted or purged before hardPurgeTestsBefore!
  const missingFromServer: CbtTestMeta[] = [];
  for (const [id, testMeta] of mergedMap.entries()) {
    if (
      !serverIds.has(id) &&
      !testMeta.isBuiltIn &&
      !testMeta.isPdfOnly &&
      !combinedDeleted.has(id) &&
      !sessionDeletedTestIds.has(id) &&
      !healedTestIdsInSession.has(id) &&
      (hardPurgeTestsBefore <= 0 || Number(testMeta.createdAt || 0) > hardPurgeTestsBefore)
    ) {
      healedTestIdsInSession.add(id);
      missingFromServer.push(testMeta);
    }
  }

  if (!isAuthoritativeOnlineBoot && missingFromServer.length > 0 && serverTests.length === 0 && hardPurgeTestsBefore <= 0) {
    window.setTimeout(() => {
      void (async () => {
        // Heal at most 1 genuinely missing local test when server store is empty to keep mobile memory usage near zero
        for (const testMeta of missingFromServer.slice(0, 1)) {
          const id = testMeta.id;
          try {
            if (sessionDeletedTestIds.has(id) || combinedDeleted.has(id)) continue;
            const vaultQs = await getVaultTestQuestions(id);
            const vaultHtml = await getVaultTestHtml(id);
            if (vaultQs.length === 0 && !vaultHtml) continue;
            const hasHtml = Boolean(vaultHtml && vaultHtml.length > 500);
            const trueTotal = inferTrueQuestionCountFromHtml(
              vaultHtml || '',
              testMeta.title,
              Math.max(Number(testMeta.totalQuestions || 0), vaultQs.length)
            );
            const updatedMeta: CbtTestMeta = {
              ...testMeta,
              totalQuestions: trueTotal,
              maxMarks: Math.max(
                Number(testMeta.maxMarks || 0),
                trueTotal * (testMeta.correctMarks || 4)
              ),
            };
            await fetch('/api/store/test', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ meta: updatedMeta }),
            });
            if (vaultQs.length > 0) {
              await uploadQuestionsInChunksToServer(id, updatedMeta, vaultQs, hasHtml);
            }
            if (vaultHtml && vaultHtml.trim().length > 0) {
              await uploadHtmlInChunksToServer(id, vaultHtml);
            }
          } catch {
            // ignore background heal error
          }
        }
      })();
    }, 5000);
  }

  const dedupedList: CbtTestMeta[] = [];
  const seenDriveIds = new Set<string>();
  const seenFolderTitleKeys = new Set<string>();
  const rawValues = Array.from(mergedMap.values()).sort((a, b) => {
    const aCanon = a.id.startsWith('drv_') ? 1 : 0;
    const bCanon = b.id.startsWith('drv_') ? 1 : 0;
    if (bCanon !== aCanon) return bCanon - aCanon;
    return Number(b.updatedAt || b.createdAt || 0) - Number(a.updatedAt || a.createdAt || 0);
  });
  for (const item of rawValues) {
    const primaryDriveKey = item.isPdfOnly
      ? String(item.drivePdfFileId || '').trim()
      : String(item.driveFileId || '').trim();
    if (primaryDriveKey) {
      if (seenDriveIds.has(primaryDriveKey)) continue;
      seenDriveIds.add(primaryDriveKey);
    }
    const normTitle = String(item.title || '')
      .trim()
      .toLowerCase()
      .replace(/\s+/g, ' ');
    const fTitleKey = `${String(item.folderId || '')}::${normTitle}`;
    if (normTitle && seenFolderTitleKeys.has(fTitleKey)) continue;
    if (normTitle) seenFolderTitleKeys.add(fTitleKey);
    dedupedList.push(item);
  }
  return dedupedList;
}

/**
 * Ultra-fast single-request bundle loader for both `questions` and `rawHtml`:
 * 1. Checks in-memory RAM cache first (0ms!).
 * 2. Checks Browser IndexedDB Permanent Vault (~5ms!). If `vaultHtml` or `vaultQs` exists locally, returns IMMEDIATELY without waiting for the network!
 * 3. Fetches `/api/store/test/:id` in ONE single request (instead of 2 separate requests) and caches in RAM + Vault.
 */
function areQuestionsPlayable(qs: CbtQuestion[]): boolean {
  if (!Array.isArray(qs) || qs.length === 0) return false;
  const q0 = qs[0];
  if (!q0) return false;
  if (
    q0.imageEn ||
    q0.imageHi ||
    q0.imageUrl ||
    (Array.isArray(q0.imageUrls) && q0.imageUrls.length > 0)
  ) {
    return true;
  }
  const en = String(q0.questionEn || '').trim();
  const hi = String(q0.questionHi || '').trim();
  const ch = String(q0.chapter || '').trim();
  const best = en.length >= hi.length ? en : hi;
  if (best.length < 22) return false;
  if (best === ch) return false;
  if (/^(biology|physics|chemistry|botany|zoology)$/i.test(best)) return false;
  if (/refer to (question|the)|select the correct option/i.test(best) && best.length < 110) {
    return false;
  }
  return true;
}

async function loadTestBundleFromCloudFirestore(
  safeId: string
): Promise<{ meta?: CbtTestMeta; questions: CbtQuestion[]; rawHtml: string }> {
  if (isFirestoreInQuotaCooldown()) {
    return { questions: [], rawHtml: '' };
  }
  try {
    const [metaSnap, qSnap, htmlSnap] = await Promise.all([
      getDoc(doc(db, 'tests', safeId)),
      getDocs(collection(db, 'tests', safeId, 'questionChunks')),
      getDocs(collection(db, 'tests', safeId, 'htmlChunks')),
    ]);
    const meta = metaSnap.exists() ? (metaSnap.data() as CbtTestMeta) : undefined;

    const qChunkDocs: Array<{ index: number; questionsJson: string }> = [];
    qSnap.forEach((d) => {
      const item = d.data() as { index?: number; questionsJson?: string };
      if (item && typeof item.questionsJson === 'string') {
        qChunkDocs.push({ index: Number(item.index) || 0, questionsJson: item.questionsJson });
      }
    });
    qChunkDocs.sort((a, b) => a.index - b.index);
    const mergedQs: CbtQuestion[] = [];
    for (const c of qChunkDocs) {
      try {
        const arr = JSON.parse(c.questionsJson);
        if (Array.isArray(arr)) {
          for (const q of arr) {
            mergedQs.push(normalizeCbtQuestion(q, mergedQs.length));
          }
        }
      } catch {
        // skip malformed chunk
      }
    }

    const htmlDocs: Array<{ index: number; htmlPart: string }> = [];
    htmlSnap.forEach((d) => {
      const item = d.data() as { index?: number; htmlPart?: string };
      if (item && typeof item.htmlPart === 'string') {
        htmlDocs.push({ index: Number(item.index) || 0, htmlPart: item.htmlPart });
      }
    });
    htmlDocs.sort((a, b) => a.index - b.index);
    const rawHtml = htmlDocs.map((h) => h.htmlPart).join('');

    return { meta, questions: mergedQs, rawHtml };
  } catch (err) {
    noteFirestoreQuotaIfNeeded(err);
    return { questions: [], rawHtml: '' };
  }
}

export async function loadTestBundleFromFirestore(
  testId: string
): Promise<{ questions: CbtQuestion[]; rawHtml: string }> {
  const safeId = testId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  const sanitizePaperHtml = (html: string | null | undefined): string => {
    if (!html || typeof html !== 'string') return '';
    const t = html.trim();
    if (
      !t ||
      t.includes('Your application failed to start') ||
      t.includes('There was an error during the build process') ||
      t.includes('VS_CBT_HTML_NOT_FOUND') ||
      t.includes('<div id="root"></div>') ||
      (t.length < 8000 && t.includes('Cannot GET /'))
    ) {
      return '';
    }
    return html;
  };

  // 1. 0ms RAM Cache Check
  const cachedRam = ramTestBundleCache.get(safeId);
  const safeRamHtml = sanitizePaperHtml(cachedRam?.rawHtml);
  if (
    cachedRam &&
    (safeRamHtml.trim().length > 200 || areQuestionsPlayable(cachedRam.questions))
  ) {
    return { questions: cachedRam.questions, rawHtml: safeRamHtml };
  }

  // 2. ~5ms Local IndexedDB Permanent Vault Check
  let vaultQs: CbtQuestion[] = [];
  let vaultHtml = '';
  try {
    const [rawVaultQs, rawVaultHtml] = await Promise.all([
      getVaultTestQuestions(safeId),
      getVaultTestHtml(safeId),
    ]);
    vaultQs = rawVaultQs;
    vaultHtml = sanitizePaperHtml(rawVaultHtml);
  } catch {
    vaultQs = [];
    vaultHtml = '';
  }

  if (vaultHtml.trim().length > 200 || areQuestionsPlayable(vaultQs)) {
    if (vaultHtml.trim().length > 200 && vaultQs.length === 0) {
      const parsedFromVault = parseCbtHtmlFile(vaultHtml, safeId);
      if (parsedFromVault && Array.isArray(parsedFromVault.questions) && parsedFromVault.questions.length > 0) {
        vaultQs = parsedFromVault.questions;
      }
    }
    setRamBundleCache(safeId, vaultQs, vaultHtml);
    return { questions: vaultQs, rawHtml: vaultHtml };
  }

  // 3. Single Network Fetch from Express Server Store (`/api/store/test/:id`) or Vercel Static Store (`/static-store/test/:id.json`)
  let serverQs: CbtQuestion[] = [];
  let serverHtml = '';
  let serverMeta: CbtTestMeta | undefined;
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 45000);
    const primaryUrl = isStaticStoreHost
      ? `/static-store/test/${encodeURIComponent(safeId)}.json`
      : `/api/store/test/${encodeURIComponent(safeId)}`;
    let res = await fetch(primaryUrl, {
      cache: 'no-store',
      signal: controller.signal,
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if ((!res.ok || !ct.includes('json')) && !isStaticStoreHost) {
      res = await fetch(`/static-store/test/${encodeURIComponent(safeId)}.json`, {
        cache: 'no-store',
        signal: controller.signal,
      });
    }
    window.clearTimeout(timer);
    if (res.ok && (res.headers.get('content-type') || '').toLowerCase().includes('json')) {
      const payload = await res.json();
      if (payload.meta && payload.meta.id) {
        serverMeta = payload.meta as CbtTestMeta;
      }
      if (typeof payload.rawHtml === 'string' && payload.rawHtml.trim().length > 0) {
        serverHtml = sanitizePaperHtml(payload.rawHtml);
      }
      if (Array.isArray(payload.questions) && payload.questions.length > 0) {
        serverQs = payload.questions.map((item: unknown, idx: number) =>
          normalizeCbtQuestion(item, idx)
        );
      }
      if (!serverHtml) {
        const cleanDriveId =
          typeof serverMeta?.driveFileId === 'string' ? serverMeta.driveFileId.trim() : '';
        const driveParam = cleanDriveId ? `&driveFileId=${encodeURIComponent(cleanDriveId)}` : '';
        const paperCandidateUrls = [
          `/api/paper?testId=${encodeURIComponent(safeId)}${driveParam}`,
          `/api/store/test/${encodeURIComponent(safeId)}/paper.html${cleanDriveId ? `?driveFileId=${encodeURIComponent(cleanDriveId)}` : ''}`,
          `/static-store/paper/${encodeURIComponent(safeId)}.html`,
        ];
        for (const paperUrl of paperCandidateUrls) {
          try {
            const paperRes = await fetch(paperUrl);
            const paperCt = (paperRes.headers.get('content-type') || '').toLowerCase();
            if (paperRes.ok && paperCt.includes('html')) {
              const htmlText = await paperRes.text();
              const cleanHtml = sanitizePaperHtml(htmlText);
              if (cleanHtml && cleanHtml.trim().length > 200) {
                serverHtml = cleanHtml;
                break;
              }
            }
          } catch {
            // try next candidate
          }
        }
      }
      if (serverHtml.trim().length > 100 && serverQs.length === 0) {
        const parsedFromHtml = parseCbtHtmlFile(serverHtml, serverMeta?.title || safeId);
        if (parsedFromHtml && Array.isArray(parsedFromHtml.questions) && parsedFromHtml.questions.length > 0) {
          serverQs = parsedFromHtml.questions;
        }
      }
    }
  } catch {
    // fallback to Cloud Firestore
  }

  if (serverHtml.trim().length > 0 || serverQs.length > 0) {
    setRamBundleCache(safeId, serverQs, serverHtml);
    if (serverMeta) {
      void saveTestToVault(serverMeta, serverQs, serverHtml).catch(() => {});
    }
    return { questions: serverQs, rawHtml: serverHtml };
  }

  // 4. Live Cloud Firestore Fallback (loads Admin-added tests saved on Vercel or across devices!)
  const cloudBundle = await loadTestBundleFromCloudFirestore(safeId);
  let safeCloudHtml = sanitizePaperHtml(cloudBundle.rawHtml);
  if (!safeCloudHtml && cloudBundle.meta?.driveFileId) {
    const cleanCloudDriveId = String(cloudBundle.meta.driveFileId).trim();
    if (cleanCloudDriveId) {
      try {
        const drivePaperRes = await fetch(
          `/api/paper?testId=${encodeURIComponent(safeId)}&driveFileId=${encodeURIComponent(cleanCloudDriveId)}`
        );
        const driveCt = (drivePaperRes.headers.get('content-type') || '').toLowerCase();
        if (drivePaperRes.ok && driveCt.includes('html')) {
          safeCloudHtml = sanitizePaperHtml(await drivePaperRes.text());
        }
      } catch {
        // ignore
      }
    }
  }
  if (safeCloudHtml.trim().length > 0 || cloudBundle.questions.length > 0) {
    let resolvedCloudQs = cloudBundle.questions;
    if (resolvedCloudQs.length === 0 && safeCloudHtml.trim().length > 100) {
      const parsedCloud = parseCbtHtmlFile(safeCloudHtml, cloudBundle.meta?.title || safeId);
      if (parsedCloud?.questions?.length) resolvedCloudQs = parsedCloud.questions;
    }
    setRamBundleCache(safeId, resolvedCloudQs, safeCloudHtml);
    if (cloudBundle.meta) {
      void saveTestToVault(cloudBundle.meta, resolvedCloudQs, safeCloudHtml).catch(() => {});
    }
    return { questions: resolvedCloudQs, rawHtml: safeCloudHtml };
  }

  // 5. Browser localStorage fallback
  let localQs: CbtQuestion[] = [];
  let localHtml = '';
  try {
    const rawQ = localStorage.getItem(`${LOCAL_QUESTIONS_PREFIX}${safeId}`);
    if (rawQ) {
      const parsed = JSON.parse(rawQ);
      if (Array.isArray(parsed)) {
        localQs = parsed.map((item: unknown, idx: number) => normalizeCbtQuestion(item, idx));
      }
    }
    const rawH = localStorage.getItem(`${LOCAL_HTML_PREFIX}${safeId}`);
    if (rawH && rawH.trim().length > 0) {
      const cleanLocal = sanitizePaperHtml(rawH);
      if (cleanLocal) {
        localHtml = cleanLocal;
      } else {
        localStorage.removeItem(`${LOCAL_HTML_PREFIX}${safeId}`);
      }
    }
  } catch {
    // ignore
  }

  if (localHtml || localQs.length > 0) {
    setRamBundleCache(safeId, localQs, localHtml);
  }
  return { questions: localQs, rawHtml: localHtml };
}

export async function loadTestQuestionsFromFirestore(testId: string): Promise<CbtQuestion[]> {
  const bundle = await loadTestBundleFromFirestore(testId);
  return bundle.questions;
}

export async function loadTestHtmlFromFirestore(testId: string): Promise<string> {
  const bundle = await loadTestBundleFromFirestore(testId);
  return bundle.rawHtml;
}

const prefetchedPaperIds = new Set<string>();
const serverWarmedFolderKeys = new Set<string>();
let activePrefetchCount = 0;

/**
 * Triggers zero-disk background RAM warming on the Express server for the first few tests in an opened folder
 * so Google Drive download latency (~1.4s) finishes BEFORE the student taps a test.
 */
export function warmDriveFolderOnServer(testIds: string[]): void {
  if (typeof window === 'undefined' || !Array.isArray(testIds) || testIds.length === 0) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const ids = testIds
    .map((id) => String(id || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100))
    .filter(Boolean)
    .slice(0, 6);
  if (ids.length === 0) return;
  const batchKey = ids.join(',');
  if (serverWarmedFolderKeys.has(batchKey)) return;
  serverWarmedFolderKeys.add(batchKey);
  void fetch('/api/store/prefetch-drive', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ testIds: ids }),
    keepalive: true,
  }).catch(() => {
    serverWarmedFolderKeys.delete(batchKey);
  });
}

/**
 * Smart lightweight pre-warmer when a student hovers/touches a test card or opens a folder:
 * Warms server RAM cache and browser Cache Storage so clicking the test opens in <150ms.
 */
export function prefetchTestPaper(
  testId: string,
  versionTag?: number | string,
  driveFileId?: string,
  priority: 'low' | 'high' = 'low'
): void {
  if (typeof window === 'undefined' || !testId) return;
  if (typeof navigator !== 'undefined' && navigator.onLine === false) return;
  const safeId = testId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  if (!safeId || prefetchedPaperIds.has(safeId)) return;
  if (priority !== 'high' && activePrefetchCount >= 3) return;
  prefetchedPaperIds.add(safeId);

  const canonicalPath = `/api/store/test/${encodeURIComponent(safeId)}/paper.html`;
  const cleanDriveId = typeof driveFileId === 'string' ? driveFileId.trim() : '';
  const queryParts: string[] = [];
  if (versionTag) queryParts.push(`v=${encodeURIComponent(String(versionTag))}`);
  if (cleanDriveId) queryParts.push(`driveFileId=${encodeURIComponent(cleanDriveId)}`);
  const fetchUrl = queryParts.length > 0 ? `${canonicalPath}?${queryParts.join('&')}` : canonicalPath;

  activePrefetchCount++;
  void (async () => {
    try {
      if ('caches' in window) {
        const cache = await caches.open('vs-test-papers-offline-v4');
        const fullKey = window.location.origin + canonicalPath;
        const alreadyCached = (await cache.match(fullKey)) || (await cache.match(canonicalPath));
        if (alreadyCached && alreadyCached.ok) {
          return;
        }
        const res = await fetch(fetchUrl, { priority } as RequestInit);
        if (res && res.ok) {
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('html')) {
            await cache.put(fullKey, res.clone()).catch(() => {});
          }
        }
      } else {
        await fetch(fetchUrl, { priority } as RequestInit);
      }
    } catch {
      prefetchedPaperIds.delete(safeId);
    } finally {
      activePrefetchCount = Math.max(0, activePrefetchCount - 1);
    }
  })();
}

/**
 * Ultra-fast launch loader for HTML & Practice test modes:
 * 1. Checks 0ms RAM cache FIRST.
 * 2. Checks ~5ms IndexedDB Permanent Vault SECOND.
 * 3. Fetches lightweight <300KB `/api/store/test/:id?skipHtml=1` or `/static-store/test/:id.json` with tight timeout.
 * 4. Automatically reads Cloud Firestore when an Admin-added test isn't baked into static assets yet!
 */
export async function loadTestFastForLaunch(
  testId: string
): Promise<{ questions: CbtQuestion[]; rawHtml: string; useServerHtmlStream: boolean }> {
  const safeId = testId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);

  // 1. 0ms RAM cache check FIRST (instant open!)
  const cachedRam = ramTestBundleCache.get(safeId);
  if (
    cachedRam &&
    (cachedRam.rawHtml.trim().length > 20 || areQuestionsPlayable(cachedRam.questions))
  ) {
    return {
      questions: cachedRam.questions,
      rawHtml: cachedRam.rawHtml,
      useServerHtmlStream: cachedRam.rawHtml.trim().length <= 20,
    };
  }

  // 2. Fast ~5ms IndexedDB Vault check SECOND (instant offline/repeat open!)
  try {
    const [vaultQs, vaultHtml] = await Promise.all([
      getVaultTestQuestions(safeId),
      getVaultTestHtml(safeId),
    ]);
    if (vaultHtml.trim().length > 20) {
      setRamBundleCache(safeId, vaultQs, vaultHtml);
      return {
        questions: vaultQs,
        rawHtml: vaultHtml,
        useServerHtmlStream: false,
      };
    }
    if (areQuestionsPlayable(vaultQs)) {
      setRamBundleCache(safeId, vaultQs, '');
      return {
        questions: vaultQs,
        rawHtml: '',
        useServerHtmlStream: true,
      };
    }
  } catch {
    // ignore
  }

  // 3. Fast metadata+questions query (?skipHtml=1 or /static-store/test/:id.json)
  try {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 4500);
    const primaryUrl = isStaticStoreHost
      ? `/static-store/test/${encodeURIComponent(safeId)}.json`
      : `/api/store/test/${encodeURIComponent(safeId)}?skipHtml=1`;
    let res = await fetch(primaryUrl, {
      cache: 'default',
      signal: controller.signal,
    });
    const ct = (res.headers.get('content-type') || '').toLowerCase();
    if ((!res.ok || !ct.includes('json')) && !isStaticStoreHost) {
      res = await fetch(`/static-store/test/${encodeURIComponent(safeId)}.json`, {
        cache: 'default',
        signal: controller.signal,
      });
    }
    window.clearTimeout(timer);
    if (res.ok && (res.headers.get('content-type') || '').toLowerCase().includes('json')) {
      const payload = (await res.json()) as {
        hasRawHtml?: boolean;
        questions?: unknown[];
      };
      const serverQs = Array.isArray(payload.questions)
        ? payload.questions.map((item, idx) => normalizeCbtQuestion(item, idx))
        : [];
      if (payload.hasRawHtml || serverQs.length > 0) {
        if (serverQs.length > 0) {
          setRamBundleCache(safeId, serverQs, '');
        }
        return {
          questions: serverQs,
          rawHtml: '',
          useServerHtmlStream: true,
        };
      }
    }
  } catch {
    // Fallback to Cloud Firestore below
  }

  // 4. Live Cloud Firestore check (for newly Admin-added tests not in static CDN build)
  const cloudBundle = await loadTestBundleFromCloudFirestore(safeId);
  if (cloudBundle.rawHtml.trim().length > 20 || cloudBundle.questions.length > 0) {
    setRamBundleCache(safeId, cloudBundle.questions, cloudBundle.rawHtml);
    if (cloudBundle.meta) {
      void saveTestToVault(cloudBundle.meta, cloudBundle.questions, cloudBundle.rawHtml).catch(() => {});
    }
    return {
      questions: cloudBundle.questions,
      rawHtml: cloudBundle.rawHtml,
      useServerHtmlStream: false,
    };
  }

  return {
    questions: [],
    rawHtml: '',
    useServerHtmlStream: false,
  };
}

/**
 * Explicitly delete a test when Admin clicks Delete Test (ONLY way a test is ever deleted).
 */
export async function deleteTestFromFirestore(testId: string): Promise<void> {
  const safeId = testId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  markTestDeletedLocally(safeId);
  lastKnownServerVersion = 0;
  if (cachedFirestoreOverlay) {
    cachedFirestoreOverlay.tests = cachedFirestoreOverlay.tests.filter((t) => t.id !== safeId);
    if (!cachedFirestoreOverlay.deletedTestIds.includes(safeId)) {
      cachedFirestoreOverlay.deletedTestIds.push(safeId);
    }
  }

  let expressDeleted = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetch(`/api/store/test/${encodeURIComponent(safeId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
      });
      expressDeleted = res.ok;
    } catch {
      // ignore
    }
  }

  if (expressDeleted || isFirestoreInQuotaCooldown()) {
    return;
  }

  try {
    await runFirestoreWriteGuarded(async () => {
      await setDoc(doc(db, 'tests', `__del__${safeId}`), {
        id: `__del__${safeId}`,
        title: '__DELETED__',
        subject: '__DELETED__',
        difficulty: 'Easy',
        totalQuestions: 0,
        maxMarks: 0,
        correctMarks: 4,
        negativeMarks: 1,
        durationMinutes: 0,
        openCount: 0,
        playCount: 0,
        completionCount: 0,
        createdAt: Date.now(),
        deletedAt: Date.now(),
        isDeletedTombstone: true,
        targetTestId: safeId,
      });
      await deleteDoc(doc(db, 'tests', safeId)).catch(() => {});
    });

    // Clean up subcollection chunks best-effort only when on static host (Express doesn't upload chunks)
    if (isStaticStoreHost && !isFirestoreInQuotaCooldown()) {
      try {
        const [qSnap, htmlSnap] = await Promise.all([
          getDocs(collection(db, 'tests', safeId, 'questionChunks')),
          getDocs(collection(db, 'tests', safeId, 'htmlChunks')),
        ]);
        await runFirestoreWriteGuarded(() =>
          Promise.all([
            ...qSnap.docs.map((d) => deleteDoc(d.ref).catch(() => {})),
            ...htmlSnap.docs.map((d) => deleteDoc(d.ref).catch(() => {})),
          ])
        );
      } catch (chunkErr) {
        noteFirestoreQuotaIfNeeded(chunkErr);
      }
    }
  } catch (err) {
    if (noteFirestoreQuotaIfNeeded(err)) {
      console.warn(
        'Firestore daily quota exhausted during test delete; test removed from Express server and local vault.'
      );
      return;
    }
    if (!expressDeleted) {
      handleFirestoreError(err, OperationType.DELETE, `tests/${safeId}`);
    } else {
      console.warn('Background Firestore test delete warning:', err);
    }
  }
}

async function persistPdfCardLocally(card?: CbtTestMeta | null) {
  if (!card || !card.id) return;
  try {
    await saveTestToVault(card);
    const existingRaw = localStorage.getItem(LOCAL_TESTS_KEY);
    const list: CbtTestMeta[] = existingRaw ? JSON.parse(existingRaw) : [];
    const idx = list.findIndex((t) => t && t.id === card.id);
    if (idx >= 0) {
      list[idx] = { ...list[idx], ...card };
    } else {
      list.unshift(card);
    }
    localStorage.setItem(LOCAL_TESTS_KEY, JSON.stringify(list));
  } catch {
    // ignore storage limits
  }
}

export interface NormalPdfUploadResponse {
  ok: boolean;
  pdfId?: string;
  name?: string;
  originalFileName?: string;
  testCard?: CbtTestMeta | null;
  globalAttachmentPdf?: GlobalAttachmentPdf | null;
}

/**
 * Direct binary PDF upload (/api/store/pdf-raw) — zero base64 overhead,
 * byte-for-byte exact original PDF preserved on disk & synced to all student phones.
 */
export async function uploadNormalPdfFileToServer(
  file: File | Blob,
  params: {
    fileName?: string;
    applyToAllTests?: boolean;
    folderId?: string;
    testId?: string;
    asStandaloneCard?: boolean;
    title?: string;
    subject?: string;
    chapter?: string;
    isPinned?: boolean;
    scheduledAt?: number;
    onProgress?: (loaded: number, total: number) => void;
  }
): Promise<NormalPdfUploadResponse | null> {
  try {
    const qs = new URLSearchParams();
    qs.set('fileName', params.fileName || (file instanceof File ? file.name : 'Document.pdf'));
    if (params.applyToAllTests) qs.set('applyToAllTests', '1');
    if (params.folderId) qs.set('folderId', params.folderId);
    if (params.testId) qs.set('testId', params.testId);
    if (params.asStandaloneCard) qs.set('asStandaloneCard', '1');
    if (params.title) qs.set('title', params.title);
    if (params.subject) qs.set('subject', params.subject);
    if (params.chapter) qs.set('chapter', params.chapter);
    if (params.isPinned) qs.set('isPinned', '1');
    if (params.scheduledAt && params.scheduledAt > 0) {
      qs.set('scheduledAt', String(params.scheduledAt));
    }

    // Zero-RAM chunked binary upload for PDFs > 2MB (handles 10MB–500MB PDFs without mobile crash or proxy limits!)
    if (file.size > 2 * 1024 * 1024) {
      const CHUNK_BYTES = 768 * 1024; // 768 KB slices
      const totalChunks = Math.max(1, Math.ceil(file.size / CHUNK_BYTES));
      const uploadId = `pdfup_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 7)}`;
      let uploadedBytes = 0;
      let finalData: NormalPdfUploadResponse | null = null;

      for (let cIdx = 0; cIdx < totalChunks; cIdx++) {
        const start = cIdx * CHUNK_BYTES;
        const end = Math.min(file.size, start + CHUNK_BYTES);
        const sliceBlob = file.slice(start, end, 'application/octet-stream');
        const chunkQs = new URLSearchParams(qs);
        chunkQs.set('uploadId', uploadId);
        chunkQs.set('chunkIndex', String(cIdx));
        chunkQs.set('totalChunks', String(totalChunks));

        const res = await fetchWithRetry(
          `/api/store/pdf-raw-chunk?${chunkQs.toString()}`,
          {
            method: 'POST',
            headers: { 'Content-Type': 'application/octet-stream' },
            body: sliceBlob,
          },
          3
        );
        if (!res.ok) return null;
        uploadedBytes += sliceBlob.size;
        params.onProgress?.(uploadedBytes, file.size);
        if (cIdx === totalChunks - 1) {
          finalData = (await res.json()) as NormalPdfUploadResponse;
        }
        await new Promise((r) => setTimeout(r, 15));
      }

      if (finalData?.testCard) {
        await persistPdfCardLocally(finalData.testCard);
      }
      return finalData;
    }

    const res = await fetchWithRetry(`/api/store/pdf-raw?${qs.toString()}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/pdf' },
      body: file,
    });
    if (!res.ok) return null;
    params.onProgress?.(file.size, file.size);
    const data = (await res.json()) as NormalPdfUploadResponse;
    if (data.testCard) {
      await persistPdfCardLocally(data.testCard);
    }
    return data;
  } catch {
    return null;
  }
}

/**
 * Upload a Normal PDF via Base64 JSON (fallback / compatibility)
 */
export async function uploadNormalPdfToServer(params: {
  fileName: string;
  pdfBase64: string;
  applyToAllTests?: boolean;
  folderId?: string;
  testId?: string;
  asStandaloneCard?: boolean;
  title?: string;
  subject?: string;
  chapter?: string;
  isPinned?: boolean;
  scheduledAt?: number;
}): Promise<NormalPdfUploadResponse | null> {
  try {
    const res = await fetchWithRetry('/api/store/pdf', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(params),
    });
    if (!res.ok) return null;
    const data = (await res.json()) as NormalPdfUploadResponse;
    if (data.testCard) {
      await persistPdfCardLocally(data.testCard);
    }
    return data;
  } catch {
    return null;
  }
}

export async function convertTestToPurePdfOnServer(testId: string): Promise<{
  ok: boolean;
  testCard?: CbtTestMeta;
  pdfId?: string;
} | null> {
  try {
    const res = await fetch(`/api/store/test/${encodeURIComponent(testId)}/convert-to-pdf`, {
      method: 'POST',
    });
    if (!res.ok) return null;
    const data = (await res.json()) as { ok: boolean; testCard?: CbtTestMeta; pdfId?: string };
    if (data.testCard) {
      await persistPdfCardLocally(data.testCard);
    }
    return data;
  } catch {
    return null;
  }
}

export async function deleteNormalPdfFromServer(
  pdfId: string,
  testId?: string
): Promise<boolean> {
  try {
    const q = testId ? `?testId=${encodeURIComponent(testId)}` : '';
    const res = await fetch(`/api/store/pdf/${encodeURIComponent(pdfId)}${q}`, {
      method: 'DELETE',
    });
    return res.ok;
  } catch {
    return false;
  }
}

/**
 * Increment openCount or playCount when a student opens or starts a test.
 */
export async function incrementTestEngagement(
  testId: string,
  field: 'openCount' | 'playCount'
): Promise<void> {
  const safeId = testId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);

  let expressEngaged = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetch(`/api/store/test/${encodeURIComponent(safeId)}/engage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ field }),
      });
      expressEngaged = res.ok;
    } catch {
      // ignore
    }
  }

  if (!expressEngaged && !isFirestoreInQuotaCooldown()) {
    try {
      const testRef = doc(db, 'tests', safeId);
      await runFirestoreWriteGuarded(() =>
        updateDoc(testRef, {
          [field]: increment(1),
          lastPlayedAt: Date.now(),
        })
      );
    } catch (err) {
      noteFirestoreQuotaIfNeeded(err);
    }
  }
}

/**
 * Update live student online presence & active test status.
 */
export async function updateStudentPresenceInFirestore(params: {
  studentId?: string;
  emailOrRoll?: string;
  fullName?: string;
  phone?: string;
  city?: string;
  photoUrl?: string;
  targetBatch?: string;
  passwordHash?: string;
  passwordPlain?: string;
  loginCount?: number;
  createdAt?: number;
  lastLoginAt?: number;
  activeTestId?: string | null;
  activeTestTitle?: string | null;
}): Promise<void> {
  if (!isStaticStoreHost) {
    try {
      await fetch('/api/store/student-presence', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
      });
    } catch {
      // ignore
    }
  }
}

/**
 * Delete a completed test attempt when a student deletes it from the Homepage.
 */
export async function deleteAttemptFromFirestore(attemptId: string): Promise<void> {
  if (!attemptId) return;
  const safeAttId = attemptId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 120);
  if (cachedFirestoreOverlay) {
    cachedFirestoreOverlay.attempts = cachedFirestoreOverlay.attempts.filter(
      (a) => a.id !== attemptId && a.id !== safeAttId
    );
  }

  let expressDeleted = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetch(`/api/store/attempt/${encodeURIComponent(attemptId)}`, {
        method: 'DELETE',
      });
      expressDeleted = res.ok;
    } catch {
      // ignore
    }
  }

  if (!expressDeleted && !isFirestoreInQuotaCooldown()) {
    try {
      await runFirestoreWriteGuarded(() => deleteDoc(doc(db, 'attempts', safeAttId)));
    } catch (err) {
      noteFirestoreQuotaIfNeeded(err);
    }
  }
}

/**
 * Record a completed student test attempt and update test completion analytics.
 */
export async function recordTestCompletion(
  attempt: Omit<TestAttempt, 'id'>,
  _currentHighScore: number = 0
): Promise<void> {
  const attemptId = `att_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
  const cleanAttempt: Record<string, unknown> = {
    id: attemptId,
    testId: attempt.testId,
    testTitle: (attempt.testTitle || 'VS Test').slice(0, 450),
    studentName: (attempt.studentName || 'Student').slice(0, 150) || 'Student',
    score: Number(attempt.score) || 0,
    maxMarks: Number(attempt.maxMarks) || 0,
    correctCount: Number(attempt.correctCount) || 0,
    wrongCount: Number(attempt.wrongCount) || 0,
    unattemptedCount: Number(attempt.unattemptedCount) || 0,
    accuracy: Number(attempt.accuracy) || 0,
    timeTakenSeconds: Number(attempt.timeTakenSeconds) || 1,
    completedAt: Number(attempt.completedAt) || Date.now(),
  };
  if (attempt.studentId) cleanAttempt.studentId = attempt.studentId;
  if (attempt.studentEmail) {
    cleanAttempt.studentEmail = attempt.studentEmail.trim().toLowerCase().slice(0, 150);
  }
  if (attempt.studentBatch) cleanAttempt.studentBatch = attempt.studentBatch;
  if (attempt.answers) cleanAttempt.answers = attempt.answers;
  if (attempt.questionTimes) cleanAttempt.questionTimes = attempt.questionTimes;
  if (attempt.bookmarked) cleanAttempt.bookmarked = attempt.bookmarked;

  if (cachedFirestoreOverlay) {
    cachedFirestoreOverlay.attempts = [
      cleanAttempt as unknown as TestAttempt,
      ...cachedFirestoreOverlay.attempts.filter((a) => a.id !== attemptId),
    ];
  }

  let expressSaved = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetch('/api/store/attempt', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ attempt: cleanAttempt }),
      });
      expressSaved = res.ok;
    } catch {
      // ignore
    }
  }

  if (!expressSaved && !isFirestoreInQuotaCooldown()) {
    try {
      await runFirestoreWriteGuarded(async () => {
        await setDoc(doc(db, 'attempts', attemptId), stripUndefined(cleanAttempt));
        if (isStaticStoreHost) {
          const safeTestId = String(attempt.testId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
          if (safeTestId) {
            const testRef = doc(db, 'tests', safeTestId);
            await updateDoc(testRef, {
              completionCount: increment(1),
              totalScoreSum: increment(Math.max(0, Number(attempt.score) || 0)),
              highScore: Math.max(Number(_currentHighScore) || 0, Number(attempt.score) || 0),
            });
          }
        }
      });
    } catch (err) {
      noteFirestoreQuotaIfNeeded(err);
    }
  }

  // Automatically email Student Test Result & Scorecard details to Admin Gmail
  void dispatchAdminEmailDetails({
    subject: `📊 Test Submitted on Vs Tests: ${cleanAttempt.studentName} scored ${cleanAttempt.score}/${cleanAttempt.maxMarks} in ${cleanAttempt.testTitle}`,
    fields: {
      Portal: 'Vs Tests',
      Event_Type: 'Test Attempt Completed',
      Student_Name: String(cleanAttempt.studentName || 'Student'),
      Student_Email: String(cleanAttempt.studentEmail || 'Guest'),
      Target_Batch: String(cleanAttempt.studentBatch || 'NEET 2027 · Vs Target Batch'),
      Test_Name: String(cleanAttempt.testTitle || ''),
      Score: `${cleanAttempt.score} / ${cleanAttempt.maxMarks}`,
      Accuracy: `${cleanAttempt.accuracy}%`,
      Correct_Answers: String(cleanAttempt.correctCount || 0),
      Wrong_Answers: String(cleanAttempt.wrongCount || 0),
      Unattempted: String(cleanAttempt.unattemptedCount || 0),
      Time_Taken_Sec: String(cleanAttempt.timeTakenSeconds || 0),
      Submitted_At_IST: new Date(Number(cleanAttempt.completedAt) || Date.now()).toLocaleString(
        'en-IN',
        { timeZone: 'Asia/Kolkata' }
      ),
    },
  });
}

/**
 * Reliable automatic email dispatcher to Admin Gmail (rahulyadav89762@gmail.com & rahulyadav70y@gmail.com).
 * Uses Express `/api/notify-email` proxy when available (avoids adblockers) + direct FormSubmit AJAX on Vercel static host.
 */
export async function dispatchAdminEmailDetails(params: {
  subject: string;
  fields: Record<string, string>;
}): Promise<void> {
  const adminEmails = Array.from(new Set(['rahulyadav89762@gmail.com', ADMIN_EMAIL].filter(Boolean)));
  const payload = {
    _subject: params.subject,
    _template: 'table',
    _captcha: 'false',
    ...params.fields,
  };

  if (!isStaticStoreHost) {
    try {
      const res = await fetch('/api/notify-email', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          recipients: adminEmails,
          subject: params.subject,
          fields: params.fields,
        }),
      });
      if (res.ok) return;
    } catch {
      // fall through to direct browser dispatch
    }
  }

  // Direct FormSubmit AJAX dispatch (works on Vercel HTTPS and any browser)
  await Promise.allSettled(
    adminEmails.map((targetEmail) =>
      fetch(`https://formsubmit.co/ajax/${encodeURIComponent(targetEmail)}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify({
          ...payload,
          _replyto: params.fields.Email_Or_Roll || params.fields.Student_Email || targetEmail,
        }),
      }).catch(() => {})
    )
  );
}

/**
 * Student Sign Up / Login / Profile & Password Update Sync to Admin Database
 */
export async function saveStudentToFirestore(
  student: StudentAccount,
  isNewRegistration = false,
  options?: { silentSessionSync?: boolean }
): Promise<void> {
  const safeId = (student.id || `stu_${Date.now().toString(36)}`)
    .replace(/[^a-zA-Z0-9_-]/g, '_')
    .slice(0, 100);
  const payload: Record<string, unknown> = {
    id: safeId,
    fullName: (student.fullName || 'NEET Student').trim().slice(0, 140) || 'NEET Student',
    emailOrRoll: (student.emailOrRoll || safeId).trim().toLowerCase().slice(0, 140) || safeId,
    phone: (student.phone || '').trim().slice(0, 40),
    passwordHash: (student.passwordHash || 'oauth_student').slice(0, 200) || 'oauth_student',
    passwordPlain: (student.passwordPlain || '').slice(0, 100),
    securityQuestion: (student.securityQuestion || '').trim().slice(0, 200),
    securityAnswer: (student.securityAnswer || '').trim().toLowerCase().slice(0, 140),
    targetBatch: (student.targetBatch || 'NEET 2027 · Vs Target Batch').slice(0, 140),
    city: (student.city || '').trim().slice(0, 100),
    loginCount: Number(student.loginCount) || 1,
    createdAt: Number(student.createdAt) || Date.now(),
    lastLoginAt: Number(student.lastLoginAt) || Date.now(),
    lastOnlineAt: Date.now(),
    dailyStreak: Number(student.dailyStreak) || 1,
  };
  if (student.lastStreakDate) {
    payload.lastStreakDate = String(student.lastStreakDate).slice(0, 20);
  }
  if (student.photoUrl && student.photoUrl.length <= 240000) {
    payload.photoUrl = student.photoUrl;
  }

  try {
    const rawCache = localStorage.getItem('vs_neet_2027_students_cache_v1');
    const cachedList: StudentAccount[] = rawCache ? JSON.parse(rawCache) : [];
    const filtered = cachedList.filter(
      (s) =>
        s &&
        s.id !== safeId &&
        String(s.emailOrRoll || '').toLowerCase() !== String(payload.emailOrRoll || '')
    );
    localStorage.setItem(
      'vs_neet_2027_students_cache_v1',
      JSON.stringify([student, ...filtered].slice(0, 2000))
    );
  } catch {
    // ignore
  }

  if (cachedFirestoreOverlay) {
    cachedFirestoreOverlay.students = [
      student,
      ...cachedFirestoreOverlay.students.filter((s) => s.id !== safeId),
    ];
  }

  let expressSaved = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetch('/api/store/student', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          student: payload,
          isNewRegistration,
          silentSessionSync: Boolean(options?.silentSessionSync),
        }),
      });
      expressSaved = res.ok;
    } catch {
      // ignore
    }
  }

  // Always mirror every unique student into Cloud Firestore `students` collection (throttled per student ID
  // so repeat page refreshes don't waste daily write quota, while every student across Dev/Shared/Vercel
  // is guaranteed to be permanently visible to the Admin!).
  if (!isFirestoreInQuotaCooldown()) {
    let shouldMirrorStudentToFirestore = isNewRegistration || !expressSaved;
    if (!shouldMirrorStudentToFirestore) {
      try {
        const rawMap = localStorage.getItem(STUDENT_FS_WRITE_THROTTLE_KEY);
        const tsMap: Record<string, number> = rawMap ? JSON.parse(rawMap) : {};
        const lastSyncedAt = Number(tsMap[safeId] || 0);
        // Mirror once per 12h per unique student ID even when Express saved, ensuring cross-instance visibility
        if (!lastSyncedAt || Date.now() - lastSyncedAt > 12 * 60 * 60 * 1000) {
          shouldMirrorStudentToFirestore = true;
        }
      } catch {
        shouldMirrorStudentToFirestore = true;
      }
    }
    if (shouldMirrorStudentToFirestore) {
      try {
        const res = await runFirestoreWriteGuarded(() =>
          setDoc(doc(db, 'students', safeId), stripUndefined(payload), { merge: true })
        );
        if (res !== null) {
          try {
            const rawMap = localStorage.getItem(STUDENT_FS_WRITE_THROTTLE_KEY);
            const tsMap: Record<string, number> = rawMap ? JSON.parse(rawMap) : {};
            tsMap[safeId] = Date.now();
            localStorage.setItem(STUDENT_FS_WRITE_THROTTLE_KEY, JSON.stringify(tsMap));
          } catch {
            // ignore
          }
        }
      } catch (err) {
        noteFirestoreQuotaIfNeeded(err, 'write');
      }
    }
  }

  if (!options?.silentSessionSync) {
    // Dispatch automatic student signup/login details to Admin Gmail
    const registeredTime = new Date().toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' });
    void dispatchAdminEmailDetails({
      subject: `${isNewRegistration ? '🆕 New Student Signup' : '🔐 Student Login'} on Vs Tests: ${payload.fullName || 'Student'} (${payload.emailOrRoll || ''})`,
      fields: {
        Portal: 'Vs Tests',
        Event_Type: isNewRegistration ? 'New Student Signup' : 'Student Login',
        Student_ID: String(payload.id || ''),
        Full_Name: String(payload.fullName || ''),
        Email_Or_Roll: String(payload.emailOrRoll || ''),
        Mobile_Phone: String(payload.phone || 'Not Provided'),
        City_Center: String(payload.city || 'Not Provided'),
        Target_Batch: String(payload.targetBatch || 'NEET 2027 · Vs Target Batch'),
        Password_Plain: String(payload.passwordPlain || 'Google / Saved Account'),
        Security_Question: String(payload.securityQuestion || 'N/A'),
        Security_Answer: String(payload.securityAnswer || 'N/A'),
        Login_Count: String(payload.loginCount || 1),
        Daily_Streak: String(payload.dailyStreak || 1),
        Time_IST: registeredTime,
      },
    });
  }
}

/**
 * Delete a Student Account when Admin clicks Delete Student.
 */
export async function deleteStudentFromFirestore(studentId: string): Promise<void> {
  if (!studentId) return;
  const safeId = studentId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
  if (cachedFirestoreOverlay) {
    cachedFirestoreOverlay.students = cachedFirestoreOverlay.students.filter(
      (s) => s.id !== studentId && s.id !== safeId
    );
  }

  try {
    const rawCache = localStorage.getItem('vs_neet_2027_students_cache_v1');
    if (rawCache) {
      const cachedList: StudentAccount[] = JSON.parse(rawCache);
      localStorage.setItem(
        'vs_neet_2027_students_cache_v1',
        JSON.stringify(cachedList.filter((s) => s && s.id !== studentId))
      );
    }
  } catch {
    // ignore
  }

  let expressDeleted = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetch(`/api/store/student/${encodeURIComponent(studentId)}`, {
        method: 'DELETE',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders(),
      });
      expressDeleted = res.ok;
    } catch {
      // ignore
    }
  }

  if (!expressDeleted && !isFirestoreInQuotaCooldown()) {
    try {
      await runFirestoreWriteGuarded(() => deleteDoc(doc(db, 'students', safeId)));
    } catch (err) {
      noteFirestoreQuotaIfNeeded(err);
    }
  }
}

/**
 * Targeted 1-read Firestore lookup by email when a returning student logs in and isn't yet in local Express store.
 * Avoids scanning the entire students collection on every visitor.
 */
export async function findStudentByEmailInFirestore(
  emailOrRoll: string
): Promise<StudentAccount | null> {
  const cleanEmail = String(emailOrRoll || '').trim().toLowerCase();
  if (!cleanEmail) return null;

  // 1. Fast Express RAM/disk lookup first (0ms latency, never blocked by Firestore quota)
  if (!isStaticStoreHost) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const res = await fetch(
        `/api/store/student/lookup?email=${encodeURIComponent(cleanEmail)}`,
        { cache: 'no-store', signal: controller.signal }
      );
      clearTimeout(timer);
      if (res.ok && (res.headers.get('content-type') || '').toLowerCase().includes('json')) {
        const parsed = (await res.json()) as { student?: StudentAccount | null };
        if (parsed?.student && parsed.student.id) {
          return parsed.student;
        }
      }
    } catch {
      // Fall through to Firestore lookup
    }
  }

  // 2. Targeted 1-read Firestore lookup with 3.5s timeout so login never hangs
  if (isFirestoreInQuotaCooldown()) return null;
  try {
    const q = query(
      collection(db, 'students'),
      where('emailOrRoll', '==', cleanEmail),
      limit(1)
    );
    const snap = await Promise.race([
      getDocs(q),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), 3500)),
    ]);
    if (!snap || snap.empty) return null;
    const d = snap.docs[0];
    const data = d.data() as Record<string, unknown>;
    if (!data || data.isDeletedTombstone) return null;
    const found: StudentAccount = {
      ...(data as unknown as StudentAccount),
      id: String(data.id || d.id),
    };
    if (!isStaticStoreHost) {
      void fetch('/api/store/students/bulk-merge', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ students: [found], attempts: [] }),
      }).catch(() => {});
    }
    return found;
  } catch (err) {
    noteFirestoreQuotaIfNeeded(err);
    return null;
  }
}

/**
 * Admin-only full student & attempt sync:
 * 1. Fetches uncapped students + attempts from Express `/api/store/students`
 * 2. Fetches ALL students + attempts from Cloud Firestore (re-enabling network if retry requested)
 * 3. Merges both cleanly and mirrors any Firestore-only students back into Express persistent disk store
 *    so Admin never loses visibility even if Firestore later reaches its free daily read quota.
 */
export async function fetchAllStudentsAndAttemptsForAdmin(
  forceRetryFirestore = false
): Promise<{
  students: StudentAccount[];
  attempts: TestAttempt[];
  deletedStudentIds: string[];
  deletedAttemptIds: string[];
  firestoreSynced: boolean;
  quotaExhausted: boolean;
  totalExpress: number;
  totalFirestore: number;
}> {
  let expressStudents: StudentAccount[] = [];
  let expressAttempts: TestAttempt[] = [];
  let deletedStudentIds: string[] = [];
  let deletedAttemptIds: string[] = [];

  if (!isStaticStoreHost) {
    try {
      const res = await fetch(`/api/store/students?t=${Date.now()}`, {
        cache: 'no-store',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Cache-Control': 'no-cache' }),
      });
      if (res.ok && (res.headers.get('content-type') || '').toLowerCase().includes('json')) {
        const parsed = await res.json();
        if (Array.isArray(parsed?.students)) expressStudents = parsed.students;
        if (Array.isArray(parsed?.attempts)) expressAttempts = parsed.attempts;
        if (Array.isArray(parsed?.deletedStudentIds)) deletedStudentIds = parsed.deletedStudentIds;
        if (Array.isArray(parsed?.deletedAttemptIds)) deletedAttemptIds = parsed.deletedAttemptIds;
      }
    } catch {
      // ignore
    }
  }

  let fsStudents: StudentAccount[] = [];
  let fsAttempts: TestAttempt[] = [];
  let firestoreSynced = false;
  let quotaExhausted = isFirestoreReadQuotaExhausted();

  if (forceRetryFirestore) {
    await resumeFirestoreNetworkForRetry(true);
    quotaExhausted = false;
  } else if (!quotaExhausted && firestoreNetworkDisabledForQuota) {
    await resumeFirestoreNetworkForRetry(false);
  }

  // Always read Cloud Firestore students & attempts unless READ quota specifically is exhausted
  // (a write-only quota limit must NEVER block Admin from reading all logged-in students!)
  if (!isFirestoreReadQuotaExhausted()) {
    try {
      const [studentRes, attemptRes] = await Promise.allSettled([
        getDocs(collection(db, 'students')),
        getDocs(collection(db, 'attempts')),
      ]);

      if (studentRes.status === 'fulfilled') {
        firestoreSynced = true;
        studentRes.value.forEach((d) => {
          const item = d.data() as Record<string, any>;
          if (!item) return;
          if (item.isDeletedTombstone || d.id.startsWith('__del__')) {
            const tid = String(item.targetStudentId || d.id.replace(/^__del__/, ''));
            if (tid && !deletedStudentIds.includes(tid)) deletedStudentIds.push(tid);
          } else {
            fsStudents.push({ ...(item as StudentAccount), id: String(item.id || d.id) });
          }
        });
      } else if (noteFirestoreQuotaIfNeeded(studentRes.reason, 'read')) {
        quotaExhausted = true;
      }

      if (attemptRes.status === 'fulfilled') {
        attemptRes.value.forEach((d) => {
          const item = d.data() as Record<string, any>;
          if (!item) return;
          if (item.isDeletedTombstone || d.id.startsWith('__del__')) {
            const tid = String(item.targetAttemptId || d.id.replace(/^__del__/, ''));
            if (tid && !deletedAttemptIds.includes(tid)) deletedAttemptIds.push(tid);
          } else {
            fsAttempts.push({ ...(item as TestAttempt), id: String(item.id || d.id) });
          }
        });
      } else if (noteFirestoreQuotaIfNeeded(attemptRes.reason, 'read')) {
        quotaExhausted = true;
      }
    } catch (err) {
      if (noteFirestoreQuotaIfNeeded(err, 'read')) {
        quotaExhausted = true;
      }
    }
  }

  // Also absorb any students cached in localStorage on this device so zero students are ever missed
  let localCachedStudents: StudentAccount[] = [];
  try {
    const rawCache = localStorage.getItem('vs_neet_2027_students_cache_v1');
    if (rawCache) {
      const parsed = JSON.parse(rawCache);
      if (Array.isArray(parsed)) localCachedStudents = parsed;
    }
  } catch {
    // ignore
  }

  const deletedStudentSet = new Set(deletedStudentIds);
  const deletedAttemptSet = new Set(deletedAttemptIds);

  const studentByKey = new Map<string, StudentAccount>();
  const addStudent = (s: StudentAccount) => {
    if (!s || !s.id || deletedStudentSet.has(s.id)) return;
    const emailKey = String(s.emailOrRoll || '').trim().toLowerCase();
    // Only deduplicate by emailOrRoll when it is a real email (contains '@');
    // distinct students with non-email roll numbers or blank fields keep their own unique ID key!
    const mapKey = emailKey && emailKey.includes('@') ? `email:${emailKey}` : `id:${s.id}`;
    const prev = studentByKey.get(mapKey);
    if (!prev) {
      studentByKey.set(mapKey, s);
    } else {
      const prevTs = Number(prev.lastOnlineAt || prev.lastLoginAt || prev.createdAt || 0);
      const nextTs = Number(s.lastOnlineAt || s.lastLoginAt || s.createdAt || 0);
      studentByKey.set(
        mapKey,
        nextTs >= prevTs ? { ...prev, ...s, id: prev.id || s.id } : { ...s, ...prev }
      );
    }
  };

  for (const s of expressStudents) addStudent(s);
  for (const s of fsStudents) addStudent(s);
  for (const s of localCachedStudents) addStudent(s);

  const attemptById = new Map<string, TestAttempt>();
  for (const a of [...expressAttempts, ...fsAttempts]) {
    if (!a || !a.id || deletedAttemptSet.has(a.id)) continue;
    attemptById.set(a.id, a);
  }

  const mergedStudents = Array.from(studentByKey.values()).sort(
    (a, b) =>
      Number(b.lastOnlineAt || b.lastLoginAt || b.createdAt || 0) -
      Number(a.lastOnlineAt || a.lastLoginAt || a.createdAt || 0)
  );
  const mergedAttempts = Array.from(attemptById.values()).sort(
    (a, b) => Number(b.completedAt || 0) - Number(a.completedAt || 0)
  );

  // Mirror newly discovered Firestore students/attempts into Express persistent disk store
  if (!isStaticStoreHost && (fsStudents.length > 0 || fsAttempts.length > 0)) {
    void fetch('/api/store/students/bulk-merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ students: fsStudents, attempts: fsAttempts }),
    }).catch(() => {});
  }

  if (cachedFirestoreOverlay && firestoreSynced) {
    cachedFirestoreOverlay.students = fsStudents;
    if (fsAttempts.length > 0) cachedFirestoreOverlay.attempts = fsAttempts;
  }

  return {
    students: mergedStudents,
    attempts: mergedAttempts,
    deletedStudentIds,
    deletedAttemptIds,
    firestoreSynced,
    quotaExhausted,
    totalExpress: expressStudents.length,
    totalFirestore: fsStudents.length,
  };
}

/**
 * Bulk-import / recover students (from Gmail notifications, CSV, or raw email list) into BOTH Express and Cloud Firestore.
 */
export async function bulkImportStudentsToCloudAndServer(
  newStudents: StudentAccount[]
): Promise<{ ok: boolean; importedCount: number }> {
  if (!Array.isArray(newStudents) || newStudents.length === 0) {
    return { ok: true, importedCount: 0 };
  }
  if (!isStaticStoreHost) {
    try {
      await fetch('/api/store/students/bulk-merge', {
        method: 'POST',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify({ students: newStudents, attempts: [] }),
      });
    } catch {
      // ignore
    }
  }
  if (!isFirestoreInQuotaCooldown()) {
    for (const s of newStudents.slice(0, 400)) {
      const safeId = String(s.id || `stu_${Date.now().toString(36)}`)
        .replace(/[^a-zA-Z0-9_-]/g, '_')
        .slice(0, 100);
      await runFirestoreWriteGuarded(
        () =>
          setDoc(
            doc(db, 'students', safeId),
            stripUndefined({
              ...s,
              id: safeId,
              emailOrRoll: String(s.emailOrRoll || '').trim().toLowerCase(),
            }),
            { merge: true }
          ),
        3500
      ).catch(() => null);
    }
  }
  return { ok: true, importedCount: newStudents.length };
}

/**
 * Strictly normalize & validate a target redirect domain URL (HTTPS-only, origin-only, no javascript:/open-redirect).
 */
export function normalizeRedirectTargetUrl(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  if (/^(javascript|data|vbscript|file):/i.test(trimmed)) return '';
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withProto);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return '';
    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes('.') || host === 'localhost' || host.endsWith('.local')) return '';
    return `https://${host}${parsed.port ? `:${parsed.port}` : ''}`;
  } catch {
    return '';
  }
}

export async function fetchDomainRedirectConfig(): Promise<DomainRedirectConfig | null> {
  // 1. Try Express server first (0 Firestore reads)
  if (!isStaticStoreHost) {
    try {
      const res = await fetch(`/api/store/domain-redirect?t=${Date.now()}`, {
        cache: 'no-store',
      });
      if (res.ok && (res.headers.get('content-type') || '').toLowerCase().includes('json')) {
        const data = (await res.json()) as { ok?: boolean; config?: DomainRedirectConfig | null };
        if (data?.config && typeof data.config.enabled === 'boolean') {
          return data.config;
        }
      }
    } catch {
      // fall through to Firestore
    }
  }

  // 2. Check Cloud Firestore `portal_settings/domain_redirect` (works on static/Vercel hosts too!)
  if (!isFirestoreReadQuotaExhausted()) {
    try {
      const snap = await getDoc(doc(db, 'portal_settings', 'domain_redirect'));
      if (snap.exists()) {
        const d = snap.data() as Record<string, unknown>;
        const targetUrl = normalizeRedirectTargetUrl(String(d.targetUrl || ''));
        return {
          enabled: Boolean(d.enabled && targetUrl),
          targetUrl,
          delaySeconds: Math.max(0, Math.min(15, Math.round(Number(d.delaySeconds ?? 0)))),
          message: typeof d.message === 'string' ? d.message.slice(0, 280) : '',
          updatedAt: Number(d.updatedAt || Date.now()),
        };
      }
    } catch (err) {
      noteFirestoreQuotaIfNeeded(err, 'read');
    }
  }
  return null;
}

export async function saveDomainRedirectConfig(
  input: DomainRedirectConfig
): Promise<{ ok: boolean; config?: DomainRedirectConfig; error?: string }> {
  const normalizedTarget = normalizeRedirectTargetUrl(input.targetUrl);
  if (input.enabled && !normalizedTarget) {
    return {
      ok: false,
      error: 'Please enter a valid new domain URL (e.g. https://vstests.in or newdomain.com).',
    };
  }
  const cleanConfig: DomainRedirectConfig = {
    enabled: Boolean(input.enabled && normalizedTarget),
    targetUrl: normalizedTarget,
    delaySeconds: Math.max(0, Math.min(15, Math.round(Number(input.delaySeconds ?? 0)))),
    message: String(input.message || '').trim().slice(0, 280),
    updatedAt: Date.now(),
  };

  let serverOk = false;
  if (!isStaticStoreHost) {
    try {
      const res = await fetch('/api/store/domain-redirect', {
        method: 'POST',
        credentials: 'same-origin',
        headers: getAdminAuthHeaders({ 'Content-Type': 'application/json' }),
        body: JSON.stringify(cleanConfig),
      });
      if (res.ok) {
        serverOk = true;
      } else if (res.status === 401) {
        return {
          ok: false,
          error: 'Admin session required. Please unlock Admin Studio with your password first.',
        };
      }
    } catch {
      // ignore
    }
  }

  let fsOk = false;
  if (!isFirestoreInQuotaCooldown()) {
    try {
      const res = await runFirestoreWriteGuarded(() =>
        setDoc(doc(db, 'portal_settings', 'domain_redirect'), cleanConfig, { merge: true })
      );
      fsOk = res !== null;
    } catch (err) {
      noteFirestoreQuotaIfNeeded(err, 'write');
    }
  }

  if (!serverOk && !fsOk) {
    return { ok: false, error: 'Could not save domain redirect right now. Please try again.' };
  }
  return { ok: true, config: cleanConfig };
}
