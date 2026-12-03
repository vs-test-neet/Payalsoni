import {
  GoogleAuthProvider,
  onAuthStateChanged,
  signInWithPopup,
  User,
} from '@firebase/auth';
import { auth } from '../firebase';

export const GOOGLE_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive',
  'https://www.googleapis.com/auth/drive.activity',
  'https://www.googleapis.com/auth/drive.activity.readonly',
  'https://www.googleapis.com/auth/drive.appdata',
  'https://www.googleapis.com/auth/drive.apps.readonly',
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive.install',
  'https://www.googleapis.com/auth/drive.meet.readonly',
  'https://www.googleapis.com/auth/drive.metadata',
  'https://www.googleapis.com/auth/drive.metadata.readonly',
  'https://www.googleapis.com/auth/drive.photos.readonly',
  'https://www.googleapis.com/auth/drive.readonly',
  'https://www.googleapis.com/auth/drive.scripts',
] as const;

// Core scopes requested during interactive sign-in so Google's mobile granular consent popup
// only shows clean Drive permissions instead of 13 separate unchecked boxes.
const INTERACTIVE_DRIVE_SCOPES = [
  'https://www.googleapis.com/auth/drive.file',
  'https://www.googleapis.com/auth/drive',
] as const;

export const DEFAULT_VS_DRIVE_STORAGE_EMAIL = 'rahulyadav89762@gmail.com';
export const DEFAULT_VS_DRIVE_FOLDER_NAME = 'VS_TEST_NEET_STORAGE';
export const VS_DRIVE_FOLDER_NAME = 'VS_TEST_NEET_STORAGE';
export const DEFAULT_VS_DRIVE_ROOT_FOLDER_ID = '1u1Gogmgmjg0CmIBcGdgHBaNIooterXUr';
const LEGACY_VS_DRIVE_ROOT_FOLDER_IDS = new Set([
  '1o-fFHj9Nmiy7CI1aMiENsmbcWmRJM_P-',
  'VS_TEST_NEET_STORAGE',
]);
const CUSTOM_ROOT_FOLDER_STORAGE_KEY = 'vs_custom_drive_root_folder_id_v1';
const DELETED_DRIVE_FILE_IDS_KEY = 'vs_deleted_drive_file_ids_v1';

export function clearLocalDriveDeletionTombstones(): void {
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.removeItem(DELETED_DRIVE_FILE_IDS_KEY);
      window.localStorage.removeItem('vs_neet_deleted_folder_ids_v1');
      window.localStorage.removeItem('vs_neet_deleted_test_ids_v1');
    }
  } catch {
    // ignore storage errors
  }
}

export function getDeletedDriveFileIdsSet(): Set<string> {
  try {
    if (typeof window !== 'undefined') {
      const raw = window.localStorage.getItem(DELETED_DRIVE_FILE_IDS_KEY);
      if (raw) {
        const arr = JSON.parse(raw);
        if (Array.isArray(arr)) {
          return new Set(arr.map((x) => String(x || '').trim()).filter(Boolean));
        }
      }
    }
  } catch {
    // ignore storage errors
  }
  return new Set();
}

export function isDriveFileDeletedLocally(fileId?: string): boolean {
  if (!fileId) return false;
  return getDeletedDriveFileIdsSet().has(fileId);
}

export function markDriveFileDeletedLocally(fileId?: string): void {
  if (!fileId) return;
  try {
    if (typeof window !== 'undefined') {
      const set = getDeletedDriveFileIdsSet();
      set.add(fileId);
      window.localStorage.setItem(DELETED_DRIVE_FILE_IDS_KEY, JSON.stringify(Array.from(set)));
    }
  } catch {
    // ignore storage errors
  }
}

export function extractDriveFolderIdFromInput(input: string): string {
  const raw = String(input || '').trim();
  if (!raw) return DEFAULT_VS_DRIVE_ROOT_FOLDER_ID;
  const folderMatch = raw.match(/\/folders\/([a-zA-Z0-9_-]{10,120})/);
  if (folderMatch && folderMatch[1]) return folderMatch[1];
  const idParamMatch = raw.match(/[?&]id=([a-zA-Z0-9_-]{10,120})/);
  if (idParamMatch && idParamMatch[1]) return idParamMatch[1];
  if (/^[a-zA-Z0-9_-]{10,120}$/.test(raw) && raw !== 'VS_TEST_NEET_STORAGE') return raw;
  return DEFAULT_VS_DRIVE_ROOT_FOLDER_ID;
}

export function getConfiguredRootDriveFolderId(): string {
  try {
    if (typeof window !== 'undefined') {
      const saved = window.localStorage.getItem(CUSTOM_ROOT_FOLDER_STORAGE_KEY);
      const trimmed = saved ? saved.trim() : '';
      if (trimmed && LEGACY_VS_DRIVE_ROOT_FOLDER_IDS.has(trimmed)) {
        window.localStorage.setItem(
          CUSTOM_ROOT_FOLDER_STORAGE_KEY,
          DEFAULT_VS_DRIVE_ROOT_FOLDER_ID
        );
        return DEFAULT_VS_DRIVE_ROOT_FOLDER_ID;
      }
      if (trimmed && /^[a-zA-Z0-9_-]{10,120}$/.test(trimmed)) {
        return trimmed;
      }
    }
  } catch {
    // ignore storage errors
  }
  return DEFAULT_VS_DRIVE_ROOT_FOLDER_ID;
}

export function setConfiguredRootDriveFolderId(inputOrId: string): string {
  const cleanId = extractDriveFolderIdFromInput(inputOrId);
  cachedDriveFolderId = cleanId;
  verifiedRootFolderInSession = null;
  cachedSubfolderMap.clear();
  try {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(CUSTOM_ROOT_FOLDER_STORAGE_KEY, cleanId);
    }
  } catch {
    // ignore storage errors
  }
  syncDriveTokenToServerRam(cachedDriveAccessToken, cleanId);
  return cleanId;
}

export class DriveApiError extends Error {
  status: number;
  reason: string;
  activationUrl?: string;
  needsConsent: boolean;

  constructor(
    message: string,
    opts: { status: number; reason?: string; activationUrl?: string; needsConsent?: boolean }
  ) {
    super(message);
    this.name = 'DriveApiError';
    this.status = opts.status;
    this.reason = opts.reason || '';
    this.activationUrl = opts.activationUrl;
    this.needsConsent = Boolean(opts.needsConsent);
  }
}

const driveProvider = new GoogleAuthProvider();
for (const scope of INTERACTIVE_DRIVE_SCOPES) {
  driveProvider.addScope(scope);
}
driveProvider.setCustomParameters({
  prompt: 'consent select_account',
  include_granted_scopes: 'true',
});

const DRIVE_OAUTH_TOKEN_STORAGE_KEY = 'vs_drive_oauth_token_v4';
const DRIVE_OAUTH_EXPIRY_STORAGE_KEY = 'vs_drive_oauth_expiry_v4';
const DRIVE_OAUTH_EMAIL_STORAGE_KEY = 'vs_drive_oauth_email_v4';

let isSigningInDrive = false;
let cachedDriveAccessToken: string | null = null;
let cachedDriveTokenExpiry = 0;
let cachedDriveUser: User | null = null;
let cachedDriveFolderId: string | null = null;
let verifiedRootFolderInSession: string | null = null;
const cachedSubfolderMap = new Map<string, { id: string; name: string; webViewLink?: string }>();
const tokenListeners = new Set<(user: User | null, token: string | null) => void>();

export function isSigningInGoogleDrive(): boolean {
  return isSigningInDrive;
}

function clearDriveFolderCaches() {
  cachedDriveFolderId = null;
  verifiedRootFolderInSession = null;
  cachedSubfolderMap.clear();
}

function syncDriveTokenToServerRam(token: string | null, rootFolderId?: string) {
  if (typeof window === 'undefined') return;
  const effectiveRoot = rootFolderId || cachedDriveFolderId || getConfiguredRootDriveFolderId();
  fetch('/api/store/drive-token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      accessToken: token || '',
      rootFolderId: effectiveRoot,
      storageEmail: cachedDriveUser?.email || DEFAULT_VS_DRIVE_STORAGE_EMAIL,
    }),
  }).catch(() => {});
}

// Rehydrate cached Drive OAuth token on module load (and purge legacy v2/v3 tokens)
if (typeof window !== 'undefined') {
  try {
    window.localStorage.removeItem('vs_drive_oauth_token_v2');
    window.localStorage.removeItem('vs_drive_oauth_expiry_v2');
    window.localStorage.removeItem('vs_drive_oauth_token_v3');
    window.localStorage.removeItem('vs_drive_oauth_expiry_v3');
    window.localStorage.removeItem('vs_drive_oauth_email_v3');
    const savedTok = window.localStorage.getItem(DRIVE_OAUTH_TOKEN_STORAGE_KEY);
    const savedExp = Number(window.localStorage.getItem(DRIVE_OAUTH_EXPIRY_STORAGE_KEY) || '0');
    if (savedTok && savedExp > Date.now() + 60000) {
      cachedDriveAccessToken = savedTok;
      cachedDriveTokenExpiry = savedExp;
      syncDriveTokenToServerRam(savedTok);
    }
  } catch {
    // ignore storage errors
  }
}

function saveDriveTokenToLocal(token: string | null, expiryMs = 0, email?: string | null) {
  if (typeof window === 'undefined') return;
  try {
    if (token && expiryMs > Date.now()) {
      window.localStorage.setItem(DRIVE_OAUTH_TOKEN_STORAGE_KEY, token);
      window.localStorage.setItem(DRIVE_OAUTH_EXPIRY_STORAGE_KEY, String(expiryMs));
      if (email) {
        window.localStorage.setItem(DRIVE_OAUTH_EMAIL_STORAGE_KEY, String(email).trim().toLowerCase());
      }
    } else {
      window.localStorage.removeItem(DRIVE_OAUTH_TOKEN_STORAGE_KEY);
      window.localStorage.removeItem(DRIVE_OAUTH_EXPIRY_STORAGE_KEY);
      window.localStorage.removeItem(DRIVE_OAUTH_EMAIL_STORAGE_KEY);
    }
  } catch {
    // ignore
  }
}

function notifyDriveAuthListeners() {
  syncDriveTokenToServerRam(cachedDriveAccessToken);
  for (const listener of tokenListeners) {
    try {
      listener(cachedDriveUser, cachedDriveAccessToken);
    } catch {
      // ignore listener errors
    }
  }
}

export function initDriveAuth(
  onAuthSuccess?: (user: User, token: string) => void,
  onAuthFailure?: () => void
): () => void {
  const unsubState = onAuthStateChanged(auth, (user: User | null) => {
    if (user) {
      cachedDriveUser = user;
      const activeTok = getDriveAccessToken();
      if (activeTok) {
        onAuthSuccess?.(user, activeTok);
      } else if (!isSigningInDrive) {
        clearDriveFolderCaches();
        onAuthFailure?.();
      }
    } else if (!isSigningInDrive && !getDriveAccessToken()) {
      cachedDriveUser = null;
      clearDriveFolderCaches();
      onAuthFailure?.();
    }
    notifyDriveAuthListeners();
  });

  const listener = (user: User | null, token: string | null) => {
    if (token && (user || cachedDriveUser)) {
      onAuthSuccess?.((user || cachedDriveUser)!, token);
    } else if (!isSigningInDrive && !token) {
      onAuthFailure?.();
    }
  };
  tokenListeners.add(listener);

  return () => {
    unsubState();
    tokenListeners.delete(listener);
  };
}

async function verifyTokenHasDriveScope(token: string): Promise<boolean> {
  try {
    const res = await fetch(
      `https://www.googleapis.com/oauth2/v1/tokeninfo?access_token=${encodeURIComponent(token)}`
    );
    if (!res.ok) return true; // let actual Drive API call report exact error
    const info = (await res.json()) as { scope?: string };
    const scopes = String(info.scope || '')
      .split(/\s+/)
      .map((s) => s.trim())
      .filter(Boolean);
    return (
      scopes.includes('https://www.googleapis.com/auth/drive') ||
      scopes.includes('https://www.googleapis.com/auth/drive.readonly')
    );
  } catch {
    return true;
  }
}

export async function signInWithGoogleDrive(): Promise<{
  user: User;
  accessToken: string;
}> {
  try {
    isSigningInDrive = true;
    const result = await signInWithPopup(auth, driveProvider);
    const credential = GoogleAuthProvider.credentialFromResult(result);
    if (!credential?.accessToken) {
      throw new Error('Google Drive access token could not be obtained. Please try signing in again.');
    }
    const hasScope = await verifyTokenHasDriveScope(credential.accessToken);
    if (!hasScope) {
      cachedDriveAccessToken = null;
      cachedDriveTokenExpiry = 0;
      cachedDriveFolderId = null;
      saveDriveTokenToLocal(null);
      notifyDriveAuthListeners();
      throw new DriveApiError(
        'Google Drive permission was not ticked on the Google consent popup. Please click "Sign in with Google" again and tick the Google Drive checkbox before tapping Continue.',
        {
          status: 403,
          reason: 'insufficientPermissions',
          needsConsent: true,
        }
      );
    }
    cachedDriveAccessToken = credential.accessToken;
    cachedDriveTokenExpiry = Date.now() + 55 * 60 * 1000;
    cachedDriveUser = result.user;
    cachedDriveFolderId = null;
    verifiedRootFolderInSession = null;
    saveDriveTokenToLocal(cachedDriveAccessToken, cachedDriveTokenExpiry, result.user.email);
    // Immediately resolve the "vstest" folder inside this Gmail's Drive before notifying server
    try {
      const resolvedId = await ensureVsTestStorageFolder();
      if (resolvedId) {
        cachedDriveFolderId = resolvedId;
      }
    } catch {
      // Fall back to configured root folder ID
    }
    notifyDriveAuthListeners();
    return { user: result.user, accessToken: credential.accessToken };
  } finally {
    isSigningInDrive = false;
  }
}

export function getDriveAccessToken(): string | null {
  if (cachedDriveAccessToken && cachedDriveTokenExpiry > Date.now() + 30000) {
    return cachedDriveAccessToken;
  }
  if (typeof window !== 'undefined') {
    try {
      const savedTok = window.localStorage.getItem(DRIVE_OAUTH_TOKEN_STORAGE_KEY);
      const savedExp = Number(window.localStorage.getItem(DRIVE_OAUTH_EXPIRY_STORAGE_KEY) || '0');
      if (savedTok && savedExp > Date.now() + 30000) {
        cachedDriveAccessToken = savedTok;
        cachedDriveTokenExpiry = savedExp;
        return cachedDriveAccessToken;
      }
    } catch {
      // ignore
    }
  }
  return cachedDriveAccessToken;
}

export function getDriveAuthUser(): User | null {
  return cachedDriveUser;
}

export function isDriveConnected(): boolean {
  return Boolean(getDriveAccessToken());
}

export async function signOutGoogleDrive(): Promise<void> {
  cachedDriveAccessToken = null;
  cachedDriveTokenExpiry = 0;
  cachedDriveUser = null;
  saveDriveTokenToLocal(null);
  clearDriveFolderCaches();
  try {
    await auth.signOut();
  } catch {
    // ignore sign out error
  }
  notifyDriveAuthListeners();
}

export interface DriveAboutInfo {
  user: {
    displayName: string;
    emailAddress: string;
    photoLink?: string;
  };
  storageQuota: {
    limit: number;
    usage: number;
    usageInDrive: number;
    usageInDriveTrash: number;
  };
}

export interface DriveFileEntry {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  modifiedTime?: string;
  webViewLink?: string;
  parents?: string[];
  shared?: boolean;
}

async function parseDriveErrorResponse(res: Response, fallbackPrefix: string): Promise<DriveApiError> {
  const rawText = await res.text().catch(() => '');
  let apiMessage = '';
  let reason = '';
  let activationUrl: string | undefined;

  try {
    const parsed = JSON.parse(rawText) as {
      error?: {
        message?: string;
        status?: string;
        errors?: Array<{ reason?: string; message?: string }>;
        details?: Array<{ reason?: string; metadata?: { activationUrl?: string } }>;
      };
    };
    apiMessage = parsed.error?.message || '';
    reason =
      parsed.error?.errors?.[0]?.reason ||
      parsed.error?.details?.[0]?.reason ||
      parsed.error?.status ||
      '';
    activationUrl = parsed.error?.details?.find((d) => d.metadata?.activationUrl)?.metadata
      ?.activationUrl;
  } catch {
    apiMessage = rawText.slice(0, 220);
  }

  if (!activationUrl) {
    const urlMatch = `${apiMessage} ${rawText}`.match(
      /https:\/\/console\.(?:developers\.)?google\.com\/[^\s"'<>]+/i
    );
    if (urlMatch) activationUrl = urlMatch[0];
  }

  const lower = `${reason} ${apiMessage}`.toLowerCase();
  const isInsufficientScope =
    lower.includes('insufficient') ||
    lower.includes('scope') ||
    reason === 'insufficientPermissions' ||
    reason === 'ACCESS_TOKEN_SCOPE_INSUFFICIENT';
  const isApiDisabled =
    lower.includes('has not been used in project') ||
    lower.includes('it is disabled') ||
    reason === 'accessNotConfigured' ||
    reason === 'SERVICE_DISABLED';

  if (isInsufficientScope) {
    cachedDriveAccessToken = null;
    cachedDriveFolderId = null;
    notifyDriveAuthListeners();
    return new DriveApiError(
      'Google Drive permission was not granted during Sign-in. Please click "Sign in with Google" and tick the Google Drive access checkbox ("Select all") before clicking Continue.',
      { status: res.status, reason: 'insufficientPermissions', needsConsent: true }
    );
  }

  if (isApiDisabled) {
    return new DriveApiError(
      'Google Drive API is not enabled yet on your Google Cloud project. Click "Enable Google Drive API" below, wait 10 seconds, then click Retry.',
      {
        status: res.status,
        reason: 'accessNotConfigured',
        activationUrl:
          activationUrl ||
          'https://console.cloud.google.com/apis/library/drive.googleapis.com?project=formal-electron-p5v9p',
      }
    );
  }

  return new DriveApiError(
    `${fallbackPrefix} (${res.status})${apiMessage ? `: ${apiMessage}` : ''}`,
    { status: res.status, reason, activationUrl }
  );
}

async function driveFetch(url: string, init: RequestInit = {}): Promise<Response> {
  const token = getDriveAccessToken();
  if (!token) {
    throw new DriveApiError('Google Drive is not connected. Please sign in with Google first.', {
      status: 401,
      needsConsent: true,
    });
  }
  const headers = new Headers(init.headers || {});
  headers.set('Authorization', `Bearer ${token}`);
  const res = await fetch(url, { ...init, headers });
  if (res.status === 401) {
    cachedDriveAccessToken = null;
    cachedDriveFolderId = null;
    notifyDriveAuthListeners();
    throw new DriveApiError(
      'Google Drive session expired. Please click Sign in with Google to reconnect.',
      { status: 401, needsConsent: true }
    );
  }
  return res;
}

export async function fetchDriveAbout(): Promise<DriveAboutInfo> {
  const res = await driveFetch(
    'https://www.googleapis.com/drive/v3/about?fields=user(displayName,emailAddress,photoLink),storageQuota(limit,usage,usageInDrive,usageInDriveTrash)'
  );
  if (!res.ok) {
    throw await parseDriveErrorResponse(res, 'Failed to fetch Google Drive quota');
  }
  const data = (await res.json()) as {
    user?: { displayName?: string; emailAddress?: string; photoLink?: string };
    storageQuota?: {
      limit?: string;
      usage?: string;
      usageInDrive?: string;
      usageInDriveTrash?: string;
    };
  };
  return {
    user: {
      displayName: data.user?.displayName || cachedDriveUser?.displayName || 'Google Drive User',
      emailAddress: data.user?.emailAddress || cachedDriveUser?.email || '',
      photoLink: data.user?.photoLink || cachedDriveUser?.photoURL || undefined,
    },
    storageQuota: {
      limit: Number(data.storageQuota?.limit || 0),
      usage: Number(data.storageQuota?.usage || 0),
      usageInDrive: Number(data.storageQuota?.usageInDrive || 0),
      usageInDriveTrash: Number(data.storageQuota?.usageInDriveTrash || 0),
    },
  };
}

function normalizeSimpleFolderName(name: string): string {
  return String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '');
}

export async function findVsTestFolderInSignedInDrive(): Promise<{
  id: string;
  name: string;
  webViewLink: string;
} | null> {
  if (!getDriveAccessToken()) return null;
  try {
    const q = encodeURIComponent(
      `mimeType = 'application/vnd.google-apps.folder' and trashed = false and name contains 'vstest'`
    );
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&supportsAllDrives=true&includeItemsFromAllDrives=true&pageSize=50&fields=files(id,name,webViewLink,ownedByMe,parents,owners(emailAddress))`
    );
    if (!res.ok) return null;
    const data = (await res.json()) as {
      files?: Array<{
        id?: string;
        name?: string;
        webViewLink?: string;
        ownedByMe?: boolean;
        owners?: Array<{ emailAddress?: string }>;
      }>;
    };
    const candidates = (data.files || []).filter((f) => Boolean(f.id));
    if (candidates.length === 0) return null;

    const targetEmail = DEFAULT_VS_DRIVE_STORAGE_EMAIL.toLowerCase();
    const scoreFolder = (f: (typeof candidates)[number]): number => {
      const norm = normalizeSimpleFolderName(f.name || '');
      const ownedByTarget = Boolean(
        f.ownedByMe ||
          (f.owners || []).some((o) => String(o.emailAddress || '').toLowerCase() === targetEmail)
      );
      let score = 0;
      if (norm === 'vstest') score += 100;
      else if (norm.startsWith('vstest')) score += 40;
      else score += 10;
      if (ownedByTarget) score += 50;
      if (f.id === DEFAULT_VS_DRIVE_ROOT_FOLDER_ID) score += 5;
      return score;
    };

    candidates.sort((a, b) => scoreFolder(b) - scoreFolder(a));
    const best = candidates[0];
    if (!best?.id) return null;
    return {
      id: best.id,
      name: String(best.name || DEFAULT_VS_DRIVE_FOLDER_NAME).trim(),
      webViewLink: best.webViewLink || `https://drive.google.com/drive/folders/${best.id}`,
    };
  } catch {
    return null;
  }
}

export async function ensureVsTestStorageFolder(preferredRootFolderId?: string): Promise<string> {
  const targetRootId = preferredRootFolderId
    ? extractDriveFolderIdFromInput(preferredRootFolderId)
    : getConfiguredRootDriveFolderId();
  const effectiveRootId = targetRootId || DEFAULT_VS_DRIVE_ROOT_FOLDER_ID;

  if (verifiedRootFolderInSession === effectiveRootId) {
    cachedDriveFolderId = effectiveRootId;
    return effectiveRootId;
  }

  if (getDriveAccessToken()) {
    try {
      const metaRes = await driveFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(effectiveRootId)}?supportsAllDrives=true&fields=id,name,mimeType,trashed`
      );
      if (metaRes.ok) {
        const info = (await metaRes.json()) as { id?: string; trashed?: boolean };
        if (info.id && !info.trashed) {
          cachedDriveFolderId = info.id;
          verifiedRootFolderInSession = info.id;
          syncDriveTokenToServerRam(cachedDriveAccessToken, info.id);
          return info.id;
        }
      }
    } catch {
      // ignore and fall back to configured root folder ID
    }
  }

  cachedDriveFolderId = effectiveRootId;
  return effectiveRootId;
}

export interface DriveSubfolderEntry {
  id: string;
  name: string;
  webViewLink: string;
  modifiedTime?: string;
  shared?: boolean;
}

export async function listSubfoldersInDriveFolder(parentFolderId: string): Promise<DriveSubfolderEntry[]> {
  const cleanParentId = extractDriveFolderIdFromInput(parentFolderId);
  const q = encodeURIComponent(
    `'${cleanParentId}' in parents and trashed = false and (mimeType = 'application/vnd.google-apps.folder' or mimeType = 'application/vnd.google-apps.shortcut')`
  );
  const resultsMap = new Map<string, DriveSubfolderEntry>();
  let pageToken = '';
  do {
    const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&supportsAllDrives=true&includeItemsFromAllDrives=true&orderBy=name&pageSize=1000&fields=nextPageToken,files(id,name,mimeType,webViewLink,modifiedTime,shared,shortcutDetails(targetId,targetMimeType))${tokenParam}`
    );
    if (!res.ok) {
      throw await parseDriveErrorResponse(res, 'Could not list subfolders inside Google Drive folder');
    }
    const data = (await res.json()) as {
      nextPageToken?: string;
      files?: Record<string, unknown>[];
    };
    for (const f of data.files || []) {
      const mimeType = String(f.mimeType || '');
      const shortcut = f.shortcutDetails as { targetId?: string; targetMimeType?: string } | undefined;
      if (mimeType === 'application/vnd.google-apps.shortcut') {
        if (
          shortcut?.targetId &&
          (!shortcut.targetMimeType ||
            shortcut.targetMimeType === 'application/vnd.google-apps.folder')
        ) {
          const targetId = String(shortcut.targetId);
          if (!resultsMap.has(targetId)) {
            resultsMap.set(targetId, {
              id: targetId,
              name: String(f.name || 'Untitled Folder').trim(),
              webViewLink: `https://drive.google.com/drive/folders/${targetId}`,
              modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : undefined,
              shared: Boolean(f.shared),
            });
          }
        }
        continue;
      }
      const id = String(f.id || '');
      if (!id || resultsMap.has(id)) continue;
      resultsMap.set(id, {
        id,
        name: String(f.name || 'Untitled Folder').trim(),
        webViewLink:
          typeof f.webViewLink === 'string' && f.webViewLink
            ? f.webViewLink
            : `https://drive.google.com/drive/folders/${id}`,
        modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : undefined,
        shared: Boolean(f.shared),
      });
    }
    pageToken = data.nextPageToken ? String(data.nextPageToken) : '';
  } while (pageToken);

  return Array.from(resultsMap.values());
}

export function normalizeDriveFolderMatchKey(name: string): string {
  return name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

export async function ensureSubfolderInVsStorage(
  folderName: string,
  existingFolderId?: string,
  createIfMissing = true
): Promise<{ id: string; name: string; webViewLink?: string }> {
  const cleanName = folderName.trim() || 'General Tests';
  const cacheKey = `${existingFolderId || ''}::${normalizeDriveFolderMatchKey(cleanName)}`;
  const cached = cachedSubfolderMap.get(cacheKey);
  if (cached) return cached;

  const rootId = await ensureVsTestStorageFolder();

  if (existingFolderId) {
    try {
      const checkRes = await driveFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(existingFolderId)}?supportsAllDrives=true&fields=id,name,trashed,webViewLink`
      );
      if (checkRes.ok) {
        const info = (await checkRes.json()) as {
          id?: string;
          name?: string;
          trashed?: boolean;
          webViewLink?: string;
        };
        if (info.id && !info.trashed) {
          const resolved = {
            id: info.id,
            name: info.name || cleanName,
            webViewLink: info.webViewLink || `https://drive.google.com/drive/folders/${info.id}`,
          };
          cachedSubfolderMap.set(cacheKey, resolved);
          return resolved;
        }
      }
    } catch {
      // Fall through to existing subfolder lookup
    }
  }

  try {
    const existingSubfolders = await listSubfoldersInDriveFolder(rootId);
    const targetNorm = normalizeDriveFolderMatchKey(cleanName);
    const matched =
      existingSubfolders.find((s) => normalizeDriveFolderMatchKey(s.name) === targetNorm) ||
      existingSubfolders.find((s) => {
        const sNoYear = normalizeDriveFolderMatchKey(s.name).replace(/\b202[5678]\b/g, '').trim();
        const tNoYear = targetNorm.replace(/\b202[5678]\b/g, '').trim();
        return sNoYear.length >= 3 && sNoYear === tNoYear;
      });
    if (matched) {
      const resolved = {
        id: matched.id,
        name: matched.name || cleanName,
        webViewLink: matched.webViewLink || `https://drive.google.com/drive/folders/${matched.id}`,
      };
      cachedSubfolderMap.set(cacheKey, resolved);
      return resolved;
    }
  } catch {
    // Fall back to create or root folder ID
  }

  if (createIfMissing && cleanName) {
    try {
      const createRes = await driveFetch(
        'https://www.googleapis.com/drive/v3/files?supportsAllDrives=true&fields=id,name,webViewLink',
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            name: cleanName,
            mimeType: 'application/vnd.google-apps.folder',
            parents: [rootId],
          }),
        }
      );
      if (createRes.ok) {
        const created = (await createRes.json()) as { id?: string; name?: string; webViewLink?: string };
        if (created?.id) {
          const resolved = {
            id: created.id,
            name: created.name || cleanName,
            webViewLink: created.webViewLink || `https://drive.google.com/drive/folders/${created.id}`,
          };
          cachedSubfolderMap.set(cacheKey, resolved);
          return resolved;
        }
      }
    } catch {
      // Fall back to root folder ID
    }
  }

  const rootResolved = {
    id: rootId,
    name: cleanName,
    webViewLink: `https://drive.google.com/drive/folders/${rootId}`,
  };
  cachedSubfolderMap.set(cacheKey, rootResolved);
  return rootResolved;
}

export async function listFilesInDriveFolder(folderId: string): Promise<DriveFileEntry[]> {
  const cleanId = extractDriveFolderIdFromInput(folderId);
  const q = encodeURIComponent(
    `'${cleanId}' in parents and trashed = false and mimeType != 'application/vnd.google-apps.folder'`
  );
  const resultsMap = new Map<string, DriveFileEntry>();
  let pageToken = '';
  do {
    const tokenParam = pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : '';
    const res = await driveFetch(
      `https://www.googleapis.com/drive/v3/files?q=${q}&supportsAllDrives=true&includeItemsFromAllDrives=true&orderBy=modifiedTime desc&pageSize=1000&fields=nextPageToken,files(id,name,mimeType,size,modifiedTime,webViewLink,parents,shared,shortcutDetails(targetId,targetMimeType))${tokenParam}`
    );
    if (!res.ok) {
      throw await parseDriveErrorResponse(res, 'Could not list files inside Google Drive folder');
    }
    const data = (await res.json()) as {
      nextPageToken?: string;
      files?: Record<string, unknown>[];
    };
    for (const f of data.files || []) {
      const rawMime = String(f.mimeType || 'application/octet-stream');
      const shortcut = f.shortcutDetails as { targetId?: string; targetMimeType?: string } | undefined;
      const isShortcut = rawMime === 'application/vnd.google-apps.shortcut' && Boolean(shortcut?.targetId);
      const effectiveId = isShortcut && shortcut?.targetId ? String(shortcut.targetId) : String(f.id || '');
      const effectiveMime =
        isShortcut && shortcut?.targetMimeType ? String(shortcut.targetMimeType) : rawMime;
      if (!effectiveId || effectiveMime === 'application/vnd.google-apps.folder') continue;
      const fileName = String(f.name || 'Untitled').trim();
      const isSupported =
        effectiveMime === 'text/html' ||
        effectiveMime === 'application/xhtml+xml' ||
        effectiveMime === 'application/pdf' ||
        /\.(html?|pdf)(\.gz)?$/i.test(fileName);
      if (!isSupported) continue;
      if (!resultsMap.has(effectiveId)) {
        resultsMap.set(effectiveId, {
          id: effectiveId,
          name: fileName,
          mimeType: effectiveMime,
          size: Number(f.size || 0),
          modifiedTime: typeof f.modifiedTime === 'string' ? f.modifiedTime : undefined,
          webViewLink: typeof f.webViewLink === 'string' ? f.webViewLink : undefined,
          parents: Array.isArray(f.parents) ? f.parents.map(String) : undefined,
          shared: Boolean(f.shared),
        });
      }
    }
    pageToken = data.nextPageToken ? String(data.nextPageToken) : '';
  } while (pageToken);

  return Array.from(resultsMap.values());
}

export async function listFilesInDriveFolderRecursive(
  folderId: string,
  maxDepth = 5
): Promise<DriveFileEntry[]> {
  const visitedFolders = new Set<string>();
  const collectedMap = new Map<string, DriveFileEntry>();

  const walk = async (currentFolderId: string, depth: number) => {
    const cleanId = extractDriveFolderIdFromInput(currentFolderId);
    if (!cleanId || visitedFolders.has(cleanId)) return;
    visitedFolders.add(cleanId);

    const [directFiles, childSubfolders] = await Promise.all([
      listFilesInDriveFolder(cleanId),
      depth < maxDepth
        ? listSubfoldersInDriveFolder(cleanId).catch(() => [] as DriveSubfolderEntry[])
        : Promise.resolve([] as DriveSubfolderEntry[]),
    ]);

    for (const file of directFiles) {
      if (!collectedMap.has(file.id)) {
        collectedMap.set(file.id, file);
      }
    }

    if (childSubfolders.length > 0 && depth < maxDepth) {
      await Promise.all(childSubfolders.map((sub) => walk(sub.id, depth + 1)));
    }
  };

  await walk(folderId, 0);
  return Array.from(collectedMap.values());
}

export async function setDriveFilePublicReader(fileId: string): Promise<void> {
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}/permissions?supportsAllDrives=true`,
    {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        role: 'reader',
        type: 'anyone',
      }),
    }
  );
  if (!res.ok && res.status !== 409) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Could not enable student read link on Drive file (${res.status}): ${errText.slice(0, 140)}`);
  }
}

export async function ensureDriveIdsPublicReader(ids: string[]): Promise<number> {
  const uniqueIds = Array.from(new Set(ids.map((id) => String(id || '').trim()).filter(Boolean)));
  if (uniqueIds.length === 0 || !getDriveAccessToken()) return 0;
  let repaired = 0;
  for (let i = 0; i < uniqueIds.length; i += 4) {
    const batch = uniqueIds.slice(i, i + 4);
    await Promise.all(
      batch.map(async (id) => {
        try {
          await setDriveFilePublicReader(id);
          repaired++;
        } catch {
          // retry once after short pause in case of 429 rate limit
          await new Promise((r) => setTimeout(r, 400));
          try {
            await setDriveFilePublicReader(id);
            repaired++;
          } catch {
            // ignore
          }
        }
      })
    );
    if (i + 4 < uniqueIds.length) {
      await new Promise((r) => setTimeout(r, 120));
    }
  }
  return repaired;
}

export async function uploadFileToGoogleDrive(
  fileOrBlob: Blob,
  options: {
    fileName: string;
    mimeType?: string;
    folderId?: string;
    existingFileId?: string;
    makePublic?: boolean;
    onProgress?: (loaded: number, total: number) => void;
  }
): Promise<DriveFileEntry> {
  const token = getDriveAccessToken();
  if (!token) {
    throw new Error('Google Drive is not connected. Please sign in with Google first.');
  }

  const folderId = options.folderId || (await ensureVsTestStorageFolder());
  const mimeType = options.mimeType || fileOrBlob.type || 'application/octet-stream';
  const totalBytes = fileOrBlob.size || 1;
  options.onProgress?.(0, totalBytes);

  const isUpdate = Boolean(options.existingFileId);
  const metadata: Record<string, unknown> = isUpdate
    ? { name: options.fileName }
    : { name: options.fileName, parents: [folderId] };

  const initUrl = isUpdate
    ? `https://www.googleapis.com/upload/drive/v3/files/${encodeURIComponent(options.existingFileId!)}?uploadType=resumable&fields=id,name,mimeType,size,modifiedTime,webViewLink,shared`
    : 'https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,mimeType,size,modifiedTime,webViewLink,shared';

  const initRes = await driveFetch(initUrl, {
    method: isUpdate ? 'PATCH' : 'POST',
    headers: {
      'Content-Type': 'application/json; charset=UTF-8',
      'X-Upload-Content-Type': mimeType,
      'X-Upload-Content-Length': String(fileOrBlob.size),
    },
    body: JSON.stringify(metadata),
  });

  if (!initRes.ok) {
    const errText = await initRes.text().catch(() => '');
    throw new Error(`Drive upload initiation failed (${initRes.status}): ${errText.slice(0, 180)}`);
  }

  const uploadUrl = initRes.headers.get('Location');
  if (!uploadUrl) {
    throw new Error('Google Drive did not return a resumable upload session URL.');
  }

  // Stream in 4MB chunks via resumable PUT so even 50MB–500MB files show smooth progress and never OOM
  const CHUNK_SIZE = 4 * 1024 * 1024;
  let offset = 0;
  let uploadedFile: DriveFileEntry | null = null;

  if (fileOrBlob.size === 0) {
    const putRes = await fetch(uploadUrl, {
      method: 'PUT',
      headers: { 'Content-Type': mimeType },
      body: fileOrBlob,
    });
    if (!putRes.ok) {
      throw new Error(`Drive empty file upload failed (${putRes.status})`);
    }
    const raw = (await putRes.json()) as Record<string, unknown>;
    uploadedFile = {
      id: String(raw.id || ''),
      name: String(raw.name || options.fileName),
      mimeType: String(raw.mimeType || mimeType),
      size: Number(raw.size || 0),
      modifiedTime: typeof raw.modifiedTime === 'string' ? raw.modifiedTime : undefined,
      webViewLink: typeof raw.webViewLink === 'string' ? raw.webViewLink : undefined,
      shared: Boolean(raw.shared),
    };
  } else {
    while (offset < fileOrBlob.size) {
      const end = Math.min(offset + CHUNK_SIZE, fileOrBlob.size);
      const chunk = fileOrBlob.slice(offset, end);
      const putRes = await fetch(uploadUrl, {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType,
          'Content-Range': `bytes ${offset}-${end - 1}/${fileOrBlob.size}`,
        },
        body: chunk,
      });

      if (putRes.status === 308) {
        offset = end;
        options.onProgress?.(offset, totalBytes);
        continue;
      }

      if (!putRes.ok) {
        const errText = await putRes.text().catch(() => '');
        throw new Error(`Drive chunk upload failed (${putRes.status}): ${errText.slice(0, 160)}`);
      }

      const raw = (await putRes.json()) as Record<string, unknown>;
      uploadedFile = {
        id: String(raw.id || ''),
        name: String(raw.name || options.fileName),
        mimeType: String(raw.mimeType || mimeType),
        size: Number(raw.size || fileOrBlob.size),
        modifiedTime: typeof raw.modifiedTime === 'string' ? raw.modifiedTime : undefined,
        webViewLink: typeof raw.webViewLink === 'string' ? raw.webViewLink : undefined,
        shared: Boolean(raw.shared),
      };
      offset = fileOrBlob.size;
      options.onProgress?.(totalBytes, totalBytes);
      break;
    }
  }

  if (!uploadedFile || !uploadedFile.id) {
    throw new Error('Google Drive upload completed without returning a file ID.');
  }

  if (options.makePublic !== false) {
    await setDriveFilePublicReader(uploadedFile.id);
    uploadedFile.shared = true;
  }

  return uploadedFile;
}

export async function listDriveFiles(options?: {
  onlyAppFolder?: boolean;
  searchQuery?: string;
  pageSize?: number;
}): Promise<DriveFileEntry[]> {
  // Strictly list files ONLY inside the linked root Google Drive folder (1u1Gogmgmjg0CmIBcGdgHBaNIooterXUr)
  const rootId = await ensureVsTestStorageFolder();
  const allInRoot = await listFilesInDriveFolderRecursive(rootId, 5);
  const search = (options?.searchQuery || '').trim().toLowerCase();
  return allInRoot.filter((f) => {
    if (search && !f.name.toLowerCase().includes(search)) return false;
    return true;
  });
}

export async function listAllDriveTestFiles(maxFiles = 2000): Promise<DriveFileEntry[]> {
  // Strictly restrict test discovery ONLY to the configured root folder (1u1Gogmgmjg0CmIBcGdgHBaNIooterXUr)
  const rootId = await ensureVsTestStorageFolder();
  const allInRoot = await listFilesInDriveFolderRecursive(rootId, 5);
  return allInRoot.slice(0, maxFiles);
}

export async function downloadDriveFileBlob(fileId: string): Promise<Blob> {
  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(fileId)}?alt=media&supportsAllDrives=true&acknowledgeAbuse=true`
  );
  if (!res.ok) {
    throw new Error(`Could not download Google Drive file (${res.status})`);
  }
  return res.blob();
}

export async function deleteDriveFile(fileId: string, parentFolderId?: string): Promise<void> {
  const cleanFileId = String(fileId || '').trim();
  if (!cleanFileId) return;
  markDriveFileDeletedLocally(cleanFileId);

  const res = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanFileId)}?supportsAllDrives=true`,
    { method: 'DELETE' }
  );
  if (res.ok || res.status === 204 || res.status === 404) {
    return;
  }

  // Fallback 1: move file to trash if caller is editor rather than direct owner
  const trashRes = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanFileId)}?supportsAllDrives=true`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ trashed: true }),
    }
  );
  if (trashRes.ok || trashRes.status === 404) {
    return;
  }

  // Fallback 2: remove file from the root Drive folder (1o-fFHj9Nmiy7CI1aMiENsmbcWmRJM_P-)
  const targetParent = parentFolderId || getConfiguredRootDriveFolderId();
  const unlinkRes = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanFileId)}?supportsAllDrives=true&removeParents=${encodeURIComponent(targetParent)}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }
  );
  if (!unlinkRes.ok && unlinkRes.status !== 404) {
    const errText = await res.text().catch(() => '');
    throw new Error(`Could not delete Google Drive file (${res.status}): ${errText.slice(0, 160)}`);
  }
}

export async function moveDriveFile(
  fileId: string,
  targetFolderId: string,
  previousFolderId?: string
): Promise<void> {
  const cleanFileId = String(fileId || '').trim();
  const cleanTargetId = String(targetFolderId || '').trim();
  if (!cleanFileId || !cleanTargetId) return;

  let removeParentsStr = previousFolderId ? previousFolderId.trim() : '';
  if (!removeParentsStr) {
    try {
      const metaRes = await driveFetch(
        `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanFileId)}?supportsAllDrives=true&fields=parents`
      );
      if (metaRes.ok) {
        const metaData = (await metaRes.json()) as { parents?: string[] };
        if (Array.isArray(metaData.parents) && metaData.parents.length > 0) {
          removeParentsStr = metaData.parents.filter((p) => p !== cleanTargetId).join(',');
        }
      }
    } catch {
      // ignore metadata lookup failure
    }
  }

  if (removeParentsStr === cleanTargetId) return;

  const queryParams = new URLSearchParams({
    supportsAllDrives: 'true',
    addParents: cleanTargetId,
  });
  if (removeParentsStr) {
    queryParams.set('removeParents', removeParentsStr);
  }

  const patchRes = await driveFetch(
    `https://www.googleapis.com/drive/v3/files/${encodeURIComponent(cleanFileId)}?${queryParams.toString()}`,
    {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    }
  );
  if (!patchRes.ok) {
    const errText = await patchRes.text().catch(() => '');
    throw new Error(`Could not move file in Google Drive (${patchRes.status}): ${errText.slice(0, 160)}`);
  }
}

export function formatDriveBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let val = bytes;
  let idx = 0;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val >= 100 || idx === 0 ? Math.round(val) : val.toFixed(1)} ${units[idx]}`;
}

