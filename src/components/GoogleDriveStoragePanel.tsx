import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Cloud,
  CloudUpload,
  CheckCircle2,
  ExternalLink,
  FolderOpen,
  FolderPlus,
  HardDrive,
  Loader2,
  LogOut,
  RefreshCw,
  Search,
  Trash2,
  AlertTriangle,
  DownloadCloud,
  ShieldCheck,
  Bell,
  BellOff,
  Zap,
  X,
} from 'lucide-react';
import { User } from '@firebase/auth';
import { CbtQuestion, CbtTestMeta, TestFolder } from '../types';
import {
  clearLocalDriveDeletionTombstones,
  DEFAULT_VS_DRIVE_FOLDER_NAME,
  DEFAULT_VS_DRIVE_ROOT_FOLDER_ID,
  DEFAULT_VS_DRIVE_STORAGE_EMAIL,
  deleteDriveFile,
  downloadDriveFileBlob,
  DriveAboutInfo,
  DriveApiError,
  DriveFileEntry,
  DriveSubfolderEntry,
  ensureDriveIdsPublicReader,
  ensureSubfolderInVsStorage,
  ensureVsTestStorageFolder,
  extractDriveFolderIdFromInput,
  fetchDriveAbout,
  formatDriveBytes,
  getConfiguredRootDriveFolderId,
  getDriveAccessToken,
  getDriveAuthUser,
  initDriveAuth,
  listDriveFiles,
  listFilesInDriveFolder,
  listFilesInDriveFolderRecursive,
  listSubfoldersInDriveFolder,
  normalizeDriveFolderMatchKey,
  setConfiguredRootDriveFolderId,
  setDriveFilePublicReader,
  signInWithGoogleDrive,
  signOutGoogleDrive,
  uploadFileToGoogleDrive,
  VS_DRIVE_FOLDER_NAME,
} from '../utils/googleDriveStorage';
import { parseCbtHtmlFileStreaming } from '../utils/htmlTestParser';
import {
  clearAllLocalTestAndFolderTombstones,
  deleteFolderFromFirestore,
  deleteTestFromFirestore,
  uploadNormalPdfFileToServer,
} from '../firebase';

interface StorageBreakdown {
  localTestFilesCount: number;
  localTestBytes: number;
  driveBackedTestsCount: number;
  totalTestsCount: number;
}

interface PendingConfirmAction {
  title: string;
  description: string;
  confirmLabel: string;
  danger?: boolean;
  onConfirm: () => Promise<void>;
}

interface GoogleDriveStoragePanelProps {
  tests: CbtTestMeta[];
  folders: TestFolder[];
  autoUploadToDrive: boolean;
  onToggleAutoUploadToDrive: (enabled: boolean) => void;
  notifyOnPublish: boolean;
  onToggleNotifyOnPublish: (enabled: boolean) => void;
  onSendNotification?: (notif: {
    title: string;
    message: string;
    targetBatch?: string;
    testId?: string;
    testTitle?: string;
  }) => Promise<unknown>;
  onDriveConnectionChange?: (connected: boolean, email?: string) => void;
  onSaveFolder?: (folder: TestFolder) => Promise<void>;
  onSaveTest: (
    meta: CbtTestMeta,
    questions: CbtQuestion[],
    rawHtml?: string,
    options?: {
      awaitServerSync?: boolean;
      explicitAdminCreate?: boolean;
      skipLocalVault?: boolean;
      skipLocalStateUpdate?: boolean;
      rawHtmlFile?: File;
      onProgress?: (loaded: number, total: number) => void;
    }
  ) => Promise<void>;
  onRefreshPortal?: () => void | Promise<void>;
  autoRunRootSyncCounter?: number;
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

function isSyllabusOrSchedulePdfName(fileName: string): boolean {
  return /\b(syllabus|schedule|planner|curriculum|timetable|time[-_\s]*table|brochure|calendar|scheme|symbols|formula)\b/i.test(
    fileName
  );
}

function findMatchingPortalFolderForSubfolder(
  sub: DriveSubfolderEntry,
  portalFolders: TestFolder[],
  alreadyClaimedIds: Set<string>
): TestFolder | undefined {
  // 1. Direct driveFolderId match
  const byId = portalFolders.find(
    (f) => !alreadyClaimedIds.has(f.id) && f.driveFolderId === sub.id
  );
  if (byId) return byId;

  // 2. Deterministic folder_drv_<sub.id> match
  const cleanSubId = sub.id.replace(/[^a-zA-Z0-9_-]/g, '');
  const expectedPortalId = `folder_drv_${cleanSubId}`;
  const byExpectedId = portalFolders.find(
    (f) => !alreadyClaimedIds.has(f.id) && f.id === expectedPortalId
  );
  if (byExpectedId) return byExpectedId;

  const subNorm = normalizeDriveFolderMatchKey(sub.name);
  if (!subNorm) return undefined;

  // 3. Exact normalized name match (only for folders not already linked to a different Drive folder ID)
  return portalFolders.find(
    (f) =>
      !alreadyClaimedIds.has(f.id) &&
      !f.driveFolderId &&
      normalizeDriveFolderMatchKey(f.name) === subNorm
  );
}

function guessPortalFolderForRootFile(
  fileName: string,
  portalFolders: TestFolder[]
): TestFolder | undefined {
  const norm = normalizeDriveFolderMatchKey(fileName);
  for (const folder of portalFolders) {
    const fNorm = normalizeDriveFolderMatchKey(folder.name)
      .replace(/\b202[5678]\b/g, '')
      .replace(/\s+/g, ' ')
      .trim();
    if (fNorm.length >= 4 && norm.includes(fNorm)) {
      return folder;
    }
  }
  if (/\b(allen|aits)\b/i.test(norm)) {
    return portalFolders.find((f) => /allen|aits/i.test(f.name));
  }
  if (/\b(bio\s*booster|bts)\b/i.test(norm)) {
    return portalFolders.find((f) => /bio\s*booster/i.test(f.name));
  }
  if (/\b(sarvam|prayas)\b/i.test(norm)) {
    return portalFolders.find((f) => /sarvam|prayas/i.test(f.name));
  }
  if (/\b(fts|new\s*light|newlight)\b/i.test(norm)) {
    return portalFolders.find((f) => /fts|newlight/i.test(f.name));
  }
  if (/\b(sample)\b/i.test(norm)) {
    return portalFolders.find((f) => /sample/i.test(f.name));
  }
  if (/\bp\s*2\b/i.test(norm)) {
    return portalFolders.find((f) => /\bp\s*2\b/i.test(f.name));
  }
  if (/\b(real|p\s*1)\b/i.test(norm)) {
    return portalFolders.find((f) => /real/i.test(f.name) && !/\bp\s*2\b/i.test(f.name));
  }
  return portalFolders[0];
}

export const GoogleDriveStoragePanel: React.FC<GoogleDriveStoragePanelProps> = ({
  tests,
  folders,
  autoUploadToDrive,
  onToggleAutoUploadToDrive,
  notifyOnPublish,
  onToggleNotifyOnPublish,
  onSendNotification,
  onDriveConnectionChange,
  onSaveFolder,
  onSaveTest,
  onRefreshPortal,
  autoRunRootSyncCounter = 0,
  showToast,
}) => {
  const [driveUser, setDriveUser] = useState<User | null>(() => getDriveAuthUser());
  const [needsAuth, setNeedsAuth] = useState<boolean>(() => !getDriveAccessToken());
  const [isLoggingIn, setIsLoggingIn] = useState(false);
  const [aboutInfo, setAboutInfo] = useState<DriveAboutInfo | null>(null);
  const [driveFiles, setDriveFiles] = useState<DriveFileEntry[]>([]);
  const [isLoadingFiles, setIsLoadingFiles] = useState(false);
  const [browseScope, setBrowseScope] = useState<'app_folder' | 'all_drive'>('app_folder');
  const [searchQuery, setSearchQuery] = useState('');
  const [importFolderId, setImportFolderId] = useState<string>(() => folders[0]?.id || '');
  const [storageBreakdown, setStorageBreakdown] = useState<StorageBreakdown | null>(null);
  const [freeLocalAfterMigrate, setFreeLocalAfterMigrate] = useState(true);
  const [migrationState, setMigrationState] = useState<{
    running: boolean;
    currentIndex: number;
    total: number;
    currentTitle: string;
    succeeded: number;
    failed: number;
  } | null>(null);
  const [importingFileId, setImportingFileId] = useState<string | null>(null);
  const [confirmAction, setConfirmAction] = useState<PendingConfirmAction | null>(null);
  const [isRunningConfirm, setIsRunningConfirm] = useState(false);
  const [driveError, setDriveError] = useState<{
    message: string;
    activationUrl?: string;
    needsConsent?: boolean;
  } | null>(null);
  const [isCreatingFolders, setIsCreatingFolders] = useState(false);
  const [isSyncingDriveFolders, setIsSyncingDriveFolders] = useState(false);
  const [isPublicSyncing, setIsPublicSyncing] = useState(false);
  const [syncStatusText, setSyncStatusText] = useState<string>('');
  const [lastAutoSyncAt, setLastAutoSyncAt] = useState<number>(0);
  const [autoSyncEnabled, setAutoSyncEnabled] = useState<boolean>(true);
  const [rootDriveFolderInput, setRootDriveFolderInput] = useState<string>(() =>
    getConfiguredRootDriveFolderId()
  );
  const isSyncingFoldersRef = useRef(false);
  const syncedDriveFileIdsRef = useRef<Set<string>>(new Set());

  const handlePublicFolderSync = async () => {
    if (isPublicSyncing || isSyncingDriveFolders) return;
    const cleanRootId = extractDriveFolderIdFromInput(
      rootDriveFolderInput || DEFAULT_VS_DRIVE_ROOT_FOLDER_ID
    );
    setConfiguredRootDriveFolderId(cleanRootId);
    setRootDriveFolderInput(cleanRootId);
    setIsPublicSyncing(true);
    setDriveError(null);
    setSyncStatusText(`Scanning public Drive folder (${cleanRootId}) without Google login...`);
    try {
      const res = await fetch('/api/store/drive-sync-public', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rootFolderId: cleanRootId }),
      });
      const data = (await res.json().catch(() => ({}))) as {
        ok?: boolean;
        error?: string;
        code?: string;
        syncedFolders?: number;
        syncedTests?: number;
        syncedSyllabus?: number;
        driveUrl?: string;
      };
      if (!res.ok || !data.ok) {
        const errMsg =
          data.error ||
          'Folder private hai. Google Drive Sign-In button se connect karein ya Drive folder par Share -> Anyone with the link (Viewer) karein.';
        setDriveError({ message: errMsg });
        showToast(errMsg, 'error');
        setSyncStatusText('');
        return;
      }
      setLastAutoSyncAt(Date.now());
      await Promise.all([loadStorageBreakdown(), Promise.resolve(onRefreshPortal?.())]);
      const summary = `Synced ${data.syncedFolders ?? 0} folders & ${data.syncedTests ?? 0} tests from Google Drive!`;
      setSyncStatusText(summary);
      showToast(summary, 'success');
    } catch (err) {
      const msg =
        err instanceof Error ? err.message : 'Could not sync public Google Drive folder.';
      setDriveError({ message: msg });
      showToast(msg, 'error');
      setSyncStatusText('');
    } finally {
      setIsPublicSyncing(false);
    }
  };

  useEffect(() => {
    for (const t of tests) {
      if (t.driveFileId) syncedDriveFileIdsRef.current.add(t.driveFileId);
      if (t.drivePdfFileId) syncedDriveFileIdsRef.current.add(t.drivePdfFileId);
    }
    for (const f of folders) {
      if (f.drivePdfFileId) syncedDriveFileIdsRef.current.add(f.drivePdfFileId);
    }
  }, [tests, folders]);

  const loadStorageBreakdown = async () => {
    try {
      const res = await fetch('/api/store/storage-breakdown');
      if (res.ok) {
        const data = (await res.json()) as StorageBreakdown;
        setStorageBreakdown(data);
      }
    } catch {
      // ignore
    }
  };

  const refreshDriveWorkspace = async (scopeOverride?: 'app_folder' | 'all_drive') => {
    if (!getDriveAccessToken()) return;
    setIsLoadingFiles(true);
    setDriveError(null);
    try {
      await ensureVsTestStorageFolder(rootDriveFolderInput);
      const [about, files] = await Promise.all([
        fetchDriveAbout(),
        listDriveFiles({
          onlyAppFolder: (scopeOverride || browseScope) === 'app_folder',
          searchQuery,
        }),
      ]);
      setAboutInfo(about);
      setDriveFiles(files);
      setDriveError(null);
      onDriveConnectionChange?.(true, about.user.emailAddress);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Failed to load Google Drive files';
      if (err instanceof DriveApiError) {
        setDriveError({
          message: err.message,
          activationUrl: err.activationUrl,
          needsConsent: err.needsConsent,
        });
        if (err.needsConsent || err.status === 401) {
          setNeedsAuth(true);
          onDriveConnectionChange?.(false);
        }
      } else {
        setDriveError({ message: msg });
        if (msg.toLowerCase().includes('session expired') || msg.toLowerCase().includes('not connected')) {
          setNeedsAuth(true);
          onDriveConnectionChange?.(false);
        }
      }
      showToast(msg, 'error');
    } finally {
      setIsLoadingFiles(false);
    }
  };

  useEffect(() => {
    void loadStorageBreakdown();
    const unsub = initDriveAuth(
      (user) => {
        setDriveUser(user);
        setNeedsAuth(false);
        onDriveConnectionChange?.(true, user.email || undefined);
      },
      () => {
        setDriveUser(null);
        setNeedsAuth(true);
        setAboutInfo(null);
        setDriveFiles([]);
        onDriveConnectionChange?.(false);
      }
    );
    if (getDriveAccessToken()) {
      void refreshDriveWorkspace();
    }
    return unsub;
  }, []);

  useEffect(() => {
    if (!importFolderId && folders.length > 0) {
      setImportFolderId(folders[0].id);
    }
  }, [folders, importFolderId]);

  const localOnlyTests = useMemo(
    () =>
      tests.filter(
        (t) =>
          t.hasPlayablePaper &&
          !t.isPdfOnly &&
          !t.driveFileId &&
          t.id !== 'prayas_06' &&
          !(t.assetUrl && t.assetUrl.startsWith('/assets/'))
      ),
    [tests]
  );

  const driveLinkedTests = useMemo(
    () => tests.filter((t) => Boolean(t.driveFileId || t.drivePdfFileId)),
    [tests]
  );

  const linkPortalFolderInServer = async (
    portalFolderId: string,
    driveFolderId: string,
    driveFolderWebUrl?: string,
    extraPdfFields?: {
      drivePdfFileId?: string;
      attachmentPdfId?: string;
      attachmentPdfName?: string;
    }
  ) => {
    await fetch(`/api/store/folder/${encodeURIComponent(portalFolderId)}/drive-link`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        driveFolderId,
        driveFolderWebUrl:
          driveFolderWebUrl || `https://drive.google.com/drive/folders/${driveFolderId}`,
        ...(extraPdfFields || {}),
      }),
    }).catch(() => {});
  };

  const executeCreateFoldersInDrive = async (targetFolders: TestFolder[]) => {
    if (!getDriveAccessToken()) {
      showToast('Please sign in with Google Drive first.', 'error');
      return;
    }
    setIsCreatingFolders(true);
    let createdOrLinked = 0;
    try {
      const cleanRootId = setConfiguredRootDriveFolderId(rootDriveFolderInput);
      setRootDriveFolderInput(cleanRootId);
      for (const folder of targetFolders) {
        const ensured = await ensureSubfolderInVsStorage(folder.name, folder.driveFolderId);
        await linkPortalFolderInServer(folder.id, ensured.id, ensured.webViewLink);
        createdOrLinked++;
      }
      await onRefreshPortal?.();
      showToast(
        `Linked & verified ${createdOrLinked} test folder${createdOrLinked > 1 ? 's' : ''} inside Drive folder (${cleanRootId})!`,
        'success'
      );
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Could not create folders in Google Drive',
        'error'
      );
    } finally {
      setIsCreatingFolders(false);
    }
  };

  const requestCreateAllFoldersConfirmation = () => {
    const unlinkedCount = folders.filter((f) => !f.driveFolderId).length;
    const cleanRootId = extractDriveFolderIdFromInput(rootDriveFolderInput);
    setConfirmAction({
      title: `Link & verify all ${folders.length} test folders in Google Drive?`,
      description:
        unlinkedCount > 0
          ? `This will match existing subfolders or create ${unlinkedCount} missing subfolder(s) inside your root Google Drive folder (${cleanRootId}) so every portal folder stays synced with your Drive folder.`
          : `All ${folders.length} folders are already linked. Confirm to verify each subfolder inside your root Google Drive folder (${cleanRootId}).`,
      confirmLabel: 'Link & Verify All Folders',
      onConfirm: () => executeCreateFoldersInDrive(folders),
    });
  };

  const requestCreateSingleFolderConfirmation = (folder: TestFolder) => {
    const cleanRootId = extractDriveFolderIdFromInput(rootDriveFolderInput);
    setConfirmAction({
      title: `Link or create "${folder.name}" in Google Drive?`,
      description: `This will match or create a subfolder named "${folder.name}" inside your Google Drive root folder (${cleanRootId}) and link it so files uploaded there auto-publish into this portal folder.`,
      confirmLabel: 'Link Folder in Drive',
      onConfirm: () => executeCreateFoldersInDrive([folder]),
    });
  };

  const attachSyllabusPdfFromDriveToFolder = useCallback(
    async (file: DriveFileEntry, targetFolder: TestFolder): Promise<void> => {
      void setDriveFilePublicReader(file.id).catch(() => {});
      const resolvedPdfId = targetFolder.attachmentPdfId || `pdf_folder_${targetFolder.id}`;

      targetFolder.attachmentPdfId = resolvedPdfId;
      targetFolder.attachmentPdfName = file.name;
      targetFolder.drivePdfFileId = file.id;

      await Promise.all([
        linkPortalFolderInServer(
          targetFolder.id,
          targetFolder.driveFolderId || getConfiguredRootDriveFolderId(),
          targetFolder.driveFolderWebUrl,
          {
            drivePdfFileId: file.id,
            attachmentPdfId: resolvedPdfId,
            attachmentPdfName: file.name,
          }
        ),
        onSaveFolder
          ? onSaveFolder({
              ...targetFolder,
              attachmentPdfId: resolvedPdfId,
              attachmentPdfName: file.name,
              drivePdfFileId: file.id,
            }).catch(() => {})
          : Promise.resolve(),
      ]);
      syncedDriveFileIdsRef.current.add(file.id);
    },
    [onSaveFolder]
  );

  const publishDriveFileIntoFolder = useCallback(
    async (file: DriveFileEntry, targetFolder: TestFolder): Promise<CbtTestMeta> => {
      // Enable public reader in background without delaying instant delta publish
      void setDriveFilePublicReader(file.id).catch(() => {});
      const isPdf =
        file.mimeType === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
      const cleanTitle =
        file.name.replace(/\.(html?|pdf|gz)$/i, '').replace(/[_-]+/g, ' ').trim() || file.name;
      const newTestId = `drv_${file.id.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 22)}`;

      const parsedDriveModMs = file.modifiedTime ? Date.parse(file.modifiedTime) : 0;
      const effectiveModTime =
        Number.isFinite(parsedDriveModMs) && parsedDriveModMs > 0 ? parsedDriveModMs : Date.now();

      if (isPdf) {
        const resolvedAttachmentPdfId = `pdf_${newTestId}`;

        const pdfMeta: CbtTestMeta = {
          id: newTestId,
          title: cleanTitle,
          subTitle: `${targetFolder.name} · PDF Test / Document`,
          chapter: file.name,
          subject: targetFolder.subject || 'Normal PDF Document',
          difficulty: 'Medium',
          folderId: targetFolder.id,
          folderName: targetFolder.name,
          bannerUrl: targetFolder.bannerUrl || undefined,
          totalQuestions: 0,
          maxMarks: 0,
          correctMarks: 4,
          negativeMarks: 1,
          durationMinutes: 180,
          openCount: 0,
          playCount: 0,
          completionCount: 0,
          isPdfOnly: true,
          attachmentPdfId: resolvedAttachmentPdfId,
          attachmentPdfName: file.name,
          drivePdfFileId: file.id,
          driveFileName: file.name,
          driveFileSize: file.size,
          driveSyncedAt: Date.now(),
          storageSource: 'google-drive',
          hasPlayablePaper: true,
          scheduledAt: 0,
          createdAt: effectiveModTime,
          updatedAt: effectiveModTime,
        };
        await Promise.all([
          onSaveTest(pdfMeta, [], undefined, {
            awaitServerSync: true,
            explicitAdminCreate: true,
            skipLocalVault: true,
          }),
          fetch(`/api/store/test/${encodeURIComponent(pdfMeta.id)}/drive-link`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              drivePdfFileId: file.id,
              driveFileName: file.name,
              driveFileSize: file.size,
              storageSource: 'google-drive',
              updatedAt: effectiveModTime,
            }),
          }).catch(() => {}),
        ]);
        syncedDriveFileIdsRef.current.add(file.id);
        return pdfMeta;
      }

      // Instant Delta Publish (0ms wait — no multi-MB HTML download needed during sync; paper streams directly on open)
      const totalQs = 180;
      const cMarks = 4;
      const htmlMeta: CbtTestMeta = {
        title: cleanTitle,
        subTitle: `${targetFolder.name} · NEET CBT Test`,
        chapter: 'Complete Syllabus',
        subject: targetFolder.subject || 'NEET Full Syllabus',
        difficulty: 'Medium',
        correctMarks: cMarks,
        negativeMarks: 1,
        durationMinutes: 180,
        openCount: 0,
        playCount: 0,
        completionCount: 0,
        id: newTestId,
        folderId: targetFolder.id,
        folderName: targetFolder.name,
        bannerUrl: targetFolder.bannerUrl || undefined,
        ...(targetFolder.attachmentPdfId
          ? {
              attachmentPdfId: targetFolder.attachmentPdfId,
              attachmentPdfName:
                targetFolder.attachmentPdfName || `${targetFolder.name} Syllabus.pdf`,
            }
          : {}),
        ...(targetFolder.drivePdfFileId ? { drivePdfFileId: targetFolder.drivePdfFileId } : {}),
        totalQuestions: totalQs,
        maxMarks: totalQs * cMarks,
        driveFileId: file.id,
        driveFileName: file.name,
        driveFileSize: file.size,
        driveSyncedAt: Date.now(),
        storageSource: 'google-drive',
        hasPlayablePaper: true,
        scheduledAt: 0,
        createdAt: effectiveModTime,
        updatedAt: effectiveModTime,
      };
      await Promise.all([
        onSaveTest(htmlMeta, [], undefined, {
          awaitServerSync: true,
          explicitAdminCreate: true,
          skipLocalVault: true,
        }),
        fetch(`/api/store/test/${encodeURIComponent(htmlMeta.id)}/drive-link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            driveFileId: file.id,
            driveFileName: file.name,
            driveFileSize: file.size,
            storageSource: 'google-drive',
            updatedAt: effectiveModTime,
          }),
        }).catch(() => {}),
      ]);
      syncedDriveFileIdsRef.current.add(file.id);
      return htmlMeta;
    },
    [onSaveTest]
  );

  const executeSyncDriveFolders = useCallback(
    async (targetFolders: TestFolder[], silentIfNone = false, forceFullSync?: boolean) => {
      if (!getDriveAccessToken()) return;
      if (isSyncingFoldersRef.current && silentIfNone) return;

      isSyncingFoldersRef.current = true;
      if (!silentIfNone) {
        setIsSyncingDriveFolders(true);
      }
      const cleanRootId = setConfiguredRootDriveFolderId(
        rootDriveFolderInput || DEFAULT_VS_DRIVE_ROOT_FOLDER_ID
      );
      setRootDriveFolderInput(cleanRootId);
      if (!silentIfNone) {
        setSyncStatusText('Checking Google Drive for new changes...');
      }

      const publishedItems: { meta: CbtTestMeta; folderName: string }[] = [];
      let attachedSyllabusCount = 0;
      let metadataUpdatedCount = 0;
      let deletedItemsCount = 0;

      try {
        const verifiedRootId = await ensureVsTestStorageFolder(cleanRootId);
        if (verifiedRootId && verifiedRootId !== cleanRootId) {
          setRootDriveFolderInput(verifiedRootId);
        }
        const isFullSync =
          forceFullSync !== undefined
            ? forceFullSync
            : targetFolders.length === 0 ||
              targetFolders.length > 1 ||
              targetFolders.length === folders.length;

        if (isFullSync) {
          clearLocalDriveDeletionTombstones();
          await Promise.all([
            clearAllLocalTestAndFolderTombstones().catch(() => {}),
            fetch('/api/store/drive-clear-tombstones', { method: 'POST' }).catch(() => {}),
          ]);
        }

        // Fetch authoritative server state so restarted/empty server RAM/disk ALWAYS receives missing Drive folders & tests
        const serverBoot = await fetch(`/api/store/bootstrap?t=${Date.now()}`, {
          cache: 'no-store',
        })
          .then((r) => (r.ok ? r.json() : null))
          .catch(() => null);
        const serverFoldersList: TestFolder[] = Array.isArray(serverBoot?.folders)
          ? serverBoot.folders
          : [];
        const serverTestsList: CbtTestMeta[] = Array.isArray(serverBoot?.tests)
          ? serverBoot.tests
          : [];
        const serverFolderMap = new Map<string, TestFolder>(
          serverFoldersList.filter((f) => f && f.id).map((f) => [f.id, f])
        );
        const serverTestMap = new Map<string, CbtTestMeta>(
          serverTestsList.filter((t) => t && t.id).map((t) => [t.id, t])
        );

        const knownTestsMap = new Map<string, CbtTestMeta>();
        for (const t of tests) {
          if (t && t.id) knownTestsMap.set(t.id, t);
        }
        for (const st of serverTestsList) {
          if (st && st.id) knownTestsMap.set(st.id, st);
        }
        const knownTests = Array.from(knownTestsMap.values());

        const workingFolderMap = new Map<string, TestFolder>();
        for (const f of targetFolders) {
          if (f && f.id) workingFolderMap.set(f.id, { ...f });
        }
        if (isFullSync) {
          for (const sf of serverFoldersList) {
            if (sf && sf.id && !workingFolderMap.has(sf.id)) {
              workingFolderMap.set(sf.id, { ...sf });
            }
          }
        }
        let workingFolders: TestFolder[] = Array.from(workingFolderMap.values());

        const folderSubjects = [
          'NEET Full Syllabus',
          'Physics · Chemistry · Biology',
          'Major & Minor CBT Series',
          'All India Test Series',
          'Full Mock & Rank Booster',
          'Complete Test Series',
        ];

        // Fetch ALL subfolders inside root Drive folder (with pagination & shortcut resolution)
        const rawSubfolders = await listSubfoldersInDriveFolder(verifiedRootId);
        const allDriveSubfoldersMap = new Map<string, DriveSubfolderEntry>();
        for (const sub of rawSubfolders) {
          const subNorm = sub.name.toLowerCase().replace(/[^a-z0-9]+/g, '');
          if (
            sub.name === VS_DRIVE_FOLDER_NAME ||
            sub.name === 'VS_Test_Storage' ||
            subNorm === 'vstest'
          ) {
            const nestedSubs = await listSubfoldersInDriveFolder(sub.id).catch(() => []);
            for (const ns of nestedSubs) {
              if (!allDriveSubfoldersMap.has(ns.id)) allDriveSubfoldersMap.set(ns.id, ns);
            }
          } else if (!allDriveSubfoldersMap.has(sub.id)) {
            allDriveSubfoldersMap.set(sub.id, sub);
          }
        }
        const allDriveSubfolders = Array.from(allDriveSubfoldersMap.values());

        if (isFullSync) {
          const claimedPortalFolderIds = new Set<string>();
          const activeDriveSubfolderIds = new Set<string>(allDriveSubfolders.map((s) => s.id));

          for (let i = 0; i < allDriveSubfolders.length; i++) {
            const sub = allDriveSubfolders[i];
            const matched = findMatchingPortalFolderForSubfolder(
              sub,
              workingFolders,
              claimedPortalFolderIds
            );
            if (matched) {
              claimedPortalFolderIds.add(matched.id);
              const cleanDesc =
                !matched.description || /google\s*drive|live\s*from/i.test(matched.description)
                  ? 'NEET & Paramedical Bilingual Test Series'
                  : matched.description;
              const serverMatch = serverFolderMap.get(matched.id);
              const missingOrUnlinkedOnServer =
                !serverMatch || serverMatch.driveFolderId !== sub.id || serverMatch.name !== sub.name;
              const folderChanged =
                matched.name !== sub.name ||
                matched.description !== cleanDesc ||
                matched.driveFolderId !== sub.id;
              matched.name = sub.name;
              matched.description = cleanDesc;
              matched.driveFolderId = sub.id;
              matched.driveFolderWebUrl = sub.webViewLink;
              if (folderChanged || missingOrUnlinkedOnServer) {
                if (onSaveFolder) {
                  await onSaveFolder(matched).catch(() => {});
                }
                await linkPortalFolderInServer(matched.id, sub.id, sub.webViewLink);
                metadataUpdatedCount++;
              }
            } else {
              const subject = folderSubjects[i % folderSubjects.length];
              const cleanSubId = sub.id.replace(/[^a-zA-Z0-9_-]/g, '');
              const newFolder: TestFolder = {
                id: `folder_drv_${cleanSubId}`,
                name: sub.name,
                description: 'NEET & Paramedical Bilingual Test Series',
                subject,
                driveFolderId: sub.id,
                driveFolderWebUrl: sub.webViewLink,
                createdAt: Date.now() + i,
              };
              workingFolders.push(newFolder);
              claimedPortalFolderIds.add(newFolder.id);
              if (onSaveFolder) {
                await onSaveFolder(newFolder).catch(() => {});
              }
              await linkPortalFolderInServer(newFolder.id, sub.id, sub.webViewLink);
              metadataUpdatedCount++;
            }
          }

          // Strictly keep ONLY the folders that exist in Google Drive — delete any extra/old folder not in Google Drive!
          if (allDriveSubfolders.length > 0) {
            const foldersDeletedInDrive = workingFolders.filter(
              (f) =>
                !claimedPortalFolderIds.has(f.id) ||
                !f.driveFolderId ||
                !activeDriveSubfolderIds.has(f.driveFolderId)
            );
            if (foldersDeletedInDrive.length > 0) {
              const removedFolderIds = new Set(foldersDeletedInDrive.map((f) => f.id));
              workingFolders = workingFolders.filter((f) => !removedFolderIds.has(f.id));
              for (const removedFolder of foldersDeletedInDrive) {
                await deleteFolderFromFirestore(removedFolder.id).catch(() => {});
                const orphanTests = knownTests.filter((t) => t.folderId === removedFolder.id);
                for (const ot of orphanTests) {
                  await deleteTestFromFirestore(ot.id).catch(() => {});
                }
                deletedItemsCount++;
              }
            }
          }
        } else {
          // Single-folder refresh: also check if the folder was renamed in Google Drive or missing on server
          for (const folder of workingFolders) {
            const matchedSub = allDriveSubfolders.find((s) => s.id === folder.driveFolderId);
            const serverMatch = serverFolderMap.get(folder.id);
            if (matchedSub && (matchedSub.name !== folder.name || !serverMatch)) {
              folder.name = matchedSub.name;
              if (onSaveFolder) {
                await onSaveFolder(folder).catch(() => {});
              }
              await linkPortalFolderInServer(folder.id, matchedSub.id, matchedSub.webViewLink);
              metadataUpdatedCount++;
            } else if (!folder.driveFolderId) {
              const ensured = await ensureSubfolderInVsStorage(
                folder.name,
                folder.driveFolderId,
                false
              );
              folder.driveFolderId = ensured.id;
              folder.driveFolderWebUrl = ensured.webViewLink;
              if (onSaveFolder) {
                await onSaveFolder(folder).catch(() => {});
              }
              await linkPortalFolderInServer(folder.id, ensured.id, ensured.webViewLink);
            } else if (!serverMatch) {
              if (onSaveFolder) {
                await onSaveFolder(folder).catch(() => {});
              }
              await linkPortalFolderInServer(folder.id, folder.driveFolderId, folder.driveFolderWebUrl);
              metadataUpdatedCount++;
            }
          }
        }

        const linkedFolders = workingFolders.filter(
          (f) => Boolean(f.driveFolderId) && f.driveFolderId !== verifiedRootId
        );
        const allSeenDriveFileIds = new Set<string>();
        const unsharedDriveIds = new Set<string>();
        if (verifiedRootId) unsharedDriveIds.add(verifiedRootId);
        for (const sub of allDriveSubfolders) {
          if (!sub.shared) unsharedDriveIds.add(sub.id);
        }
        const scannedFolderIds = new Set<string>();

        // Scan all folders IN PARALLEL recursively (depth 5, full nextPageToken pagination)
        const folderFilesResults = await Promise.all(
          linkedFolders.map(async (folder) => {
            try {
              const filesInFolder = await listFilesInDriveFolderRecursive(
                folder.driveFolderId!,
                5
              );
              return { folder, filesInFolder, ok: true };
            } catch {
              return { folder, filesInFolder: [] as DriveFileEntry[], ok: false };
            }
          })
        );

        for (const { folder, filesInFolder, ok } of folderFilesResults) {
          if (!ok) continue;
          scannedFolderIds.add(folder.id);
          filesInFolder.sort((a, b) => {
            const aMod = a.modifiedTime ? Date.parse(a.modifiedTime) : 0;
            const bMod = b.modifiedTime ? Date.parse(b.modifiedTime) : 0;
            if (bMod !== aMod) return bMod - aMod;
            return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' });
          });
          for (const f of filesInFolder) {
            allSeenDriveFileIds.add(f.id);
            if (!f.shared) {
              unsharedDriveIds.add(f.id);
            }
          }

          const htmlFiles = filesInFolder.filter(
            (f) =>
              f.mimeType === 'text/html' ||
              f.mimeType === 'application/xhtml+xml' ||
              /\.html?(\.gz)?$/i.test(f.name)
          );
          const pdfFiles = filesInFolder.filter(
            (f) => f.mimeType === 'application/pdf' || /\.pdf$/i.test(f.name)
          );

          // Identify Syllabus PDFs in this folder:
          const syllabusPdfs = pdfFiles.filter(
            (pdf) =>
              isSyllabusOrSchedulePdfName(pdf.name) ||
              (htmlFiles.length > 0 && pdfFiles.length === 1)
          );
          const syllabusPdfIdSet = new Set(syllabusPdfs.map((p) => p.id));

          if (syllabusPdfs.length > 0) {
            const primarySyllabus = syllabusPdfs[0];
            const serverFolder = serverFolderMap.get(folder.id);
            const alreadyAttachedToFolder =
              folder.drivePdfFileId === primarySyllabus.id &&
              Boolean(folder.attachmentPdfId) &&
              folder.attachmentPdfName === primarySyllabus.name &&
              serverFolder?.drivePdfFileId === primarySyllabus.id;
            if (!alreadyAttachedToFolder) {
              await attachSyllabusPdfFromDriveToFolder(primarySyllabus, folder);
              attachedSyllabusCount++;
            }
          } else if (folder.drivePdfFileId) {
            const clearedFolder: TestFolder = {
              ...folder,
              drivePdfFileId: undefined,
              attachmentPdfId: undefined,
              attachmentPdfName: undefined,
            };
            folder.drivePdfFileId = undefined;
            folder.attachmentPdfId = undefined;
            folder.attachmentPdfName = undefined;
            if (onSaveFolder) {
              await onSaveFolder(clearedFolder).catch(() => {});
            }
            metadataUpdatedCount++;
          }

          // Delta-only check: publish NEW test files, update CHANGED test files, or push tests missing on Express server
          const testFilesToPublish = [
            ...htmlFiles,
            ...pdfFiles.filter((pdf) => !syllabusPdfIdSet.has(pdf.id)),
          ];

          for (const file of testFilesToPublish) {
            const existingTest = knownTests.find(
              (t) =>
                t.driveFileId === file.id ||
                (t.isPdfOnly && t.drivePdfFileId === file.id) ||
                (!t.isPdfOnly && !t.driveFileId && t.drivePdfFileId === file.id)
            );
            if (existingTest) {
              const existsOnServer = serverTestMap.has(existingTest.id);
              const cleanTitle =
                file.name.replace(/\.(html?|pdf|gz)$/i, '').replace(/[_-]+/g, ' ').trim() ||
                file.name;
              const prevCleanFromDriveName = existingTest.driveFileName
                ? existingTest.driveFileName
                    .replace(/\.(html?|pdf|gz)$/i, '')
                    .replace(/[_-]+/g, ' ')
                    .trim()
                : '';
              const fileWasRenamedInDrive =
                Boolean(existingTest.driveFileName && existingTest.driveFileName !== file.name) ||
                (!existingTest.driveFileName && existingTest.title !== cleanTitle) ||
                (prevCleanFromDriveName &&
                  existingTest.title === prevCleanFromDriveName &&
                  cleanTitle !== existingTest.title);
              const cleanSubTitle =
                (existingTest.subTitle || '')
                  .replace(/\s*[—\-·]?\s*Live from Google Drive/gi, '')
                  .replace(/\s*\(?Google Drive\)?/gi, '')
                  .trim() || `${folder.name} · NEET CBT Test`;
              const folderOrMetaChanged =
                fileWasRenamedInDrive ||
                existingTest.folderId !== folder.id ||
                existingTest.folderName !== folder.name ||
                existingTest.subTitle !== cleanSubTitle ||
                (folder.drivePdfFileId &&
                  !existingTest.isPdfOnly &&
                  existingTest.drivePdfFileId !== folder.drivePdfFileId);

              const parsedModMs = file.modifiedTime ? Date.parse(file.modifiedTime) : 0;
              const validDriveModMs =
                Number.isFinite(parsedModMs) && parsedModMs > 0 ? parsedModMs : 0;
              const modTimeNeedsSync =
                validDriveModMs > 0 && Number(existingTest.updatedAt || 0) !== validDriveModMs;

              if (folderOrMetaChanged || modTimeNeedsSync || !existsOnServer) {
                const updatedMeta: CbtTestMeta = {
                  ...existingTest,
                  title: fileWasRenamedInDrive ? cleanTitle : existingTest.title,
                  subTitle: cleanSubTitle,
                  driveFileName: file.name,
                  driveFileSize: file.size || existingTest.driveFileSize,
                  folderId: folder.id,
                  folderName: folder.name,
                  hasPlayablePaper: true,
                  storageSource: 'google-drive',
                  ...(validDriveModMs > 0
                    ? {
                        createdAt: validDriveModMs,
                        updatedAt: validDriveModMs,
                      }
                    : {}),
                  ...(folder.attachmentPdfId && !existingTest.isPdfOnly
                    ? {
                        attachmentPdfId: folder.attachmentPdfId,
                        attachmentPdfName:
                          folder.attachmentPdfName || `${folder.name} Syllabus.pdf`,
                        drivePdfFileId: folder.drivePdfFileId,
                      }
                    : {}),
                };
                await Promise.all([
                  onSaveTest(updatedMeta, [], undefined, {
                    awaitServerSync: true,
                    explicitAdminCreate: true,
                    skipLocalVault: true,
                  }),
                  fetch(`/api/store/test/${encodeURIComponent(updatedMeta.id)}/drive-link`, {
                    method: 'POST',
                    headers: { 'Content-Type': 'application/json' },
                    body: JSON.stringify({
                      ...(updatedMeta.isPdfOnly
                        ? { drivePdfFileId: file.id }
                        : { driveFileId: file.id }),
                      driveFileName: file.name,
                      driveFileSize: file.size,
                      storageSource: 'google-drive',
                      ...(validDriveModMs > 0 ? { updatedAt: validDriveModMs } : {}),
                    }),
                  }).catch(() => {}),
                ]);
                metadataUpdatedCount++;
              }
              continue;
            }
            setSyncStatusText(`Activating new test "${file.name}" in "${folder.name}"...`);
            const savedMeta = await publishDriveFileIntoFolder(file, folder);
            publishedItems.push({ meta: savedMeta, folderName: folder.name });
          }
        }

        // Also check any direct HTML or PDF files sitting right in the root folder (1o-fFHj9Nmiy7CI1aMiENsmbcWmRJM_P-)
        const rootDirectFiles = isFullSync
          ? await listFilesInDriveFolder(verifiedRootId).catch(() => [])
          : [];
        for (const rf of rootDirectFiles) {
          allSeenDriveFileIds.add(rf.id);
          if (!rf.shared) {
            unsharedDriveIds.add(rf.id);
          }
        }
        if (rootDirectFiles.length > 0) {
          if (workingFolders.length === 0) {
            const cleanRootFolderId = verifiedRootId.replace(/[^a-zA-Z0-9_-]/g, '');
            const rootPortalFolder: TestFolder = {
              id: `folder_drv_root_${cleanRootFolderId}`,
              name: 'NEET CBT Test Series',
              description: 'NEET & Paramedical Bilingual Test Series',
              subject: 'NEET Full Syllabus',
              driveFolderId: verifiedRootId,
              driveFolderWebUrl: `https://drive.google.com/drive/folders/${verifiedRootId}`,
              createdAt: Date.now(),
            };
            workingFolders.push(rootPortalFolder);
            if (onSaveFolder) {
              await onSaveFolder(rootPortalFolder).catch(() => {});
            }
            await linkPortalFolderInServer(
              rootPortalFolder.id,
              verifiedRootId,
              rootPortalFolder.driveFolderWebUrl
            );
            metadataUpdatedCount++;
          }

          rootDirectFiles.sort((a, b) => {
            const aMod = a.modifiedTime ? Date.parse(a.modifiedTime) : 0;
            const bMod = b.modifiedTime ? Date.parse(b.modifiedTime) : 0;
            if (bMod !== aMod) return bMod - aMod;
            return b.name.localeCompare(a.name, undefined, { numeric: true, sensitivity: 'base' });
          });
          for (const file of rootDirectFiles) {
            const targetFolder =
              guessPortalFolderForRootFile(file.name, workingFolders) || workingFolders[0];
            if (!targetFolder) continue;

            const isPdf =
              file.mimeType === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
            if (isPdf && isSyllabusOrSchedulePdfName(file.name)) {
              const serverFolder = serverFolderMap.get(targetFolder.id);
              const alreadyAttached =
                targetFolder.drivePdfFileId === file.id &&
                Boolean(targetFolder.attachmentPdfId) &&
                serverFolder?.drivePdfFileId === file.id;
              if (!alreadyAttached) {
                await attachSyllabusPdfFromDriveToFolder(file, targetFolder);
                attachedSyllabusCount++;
              }
              continue;
            }

            const existingRootTest = knownTests.find(
              (t) => t.driveFileId === file.id || t.drivePdfFileId === file.id
            );
            if (existingRootTest && serverTestMap.has(existingRootTest.id)) continue;
            const savedMeta = await publishDriveFileIntoFolder(file, targetFolder);
            publishedItems.push({ meta: savedMeta, folderName: targetFolder.name });
          }
        }

        // Delete any test that was removed from Google Drive (only for folders whose scan succeeded!)
        if (scannedFolderIds.size > 0) {
          for (const existingTest of knownTests) {
            if (!existingTest.folderId || !scannedFolderIds.has(existingTest.folderId)) {
              continue;
            }
            const primaryDriveId = existingTest.isPdfOnly
              ? existingTest.drivePdfFileId || existingTest.driveFileId
              : existingTest.driveFileId;
            if (primaryDriveId && !allSeenDriveFileIds.has(primaryDriveId)) {
              await deleteTestFromFirestore(existingTest.id).catch(() => {});
              syncedDriveFileIdsRef.current.delete(primaryDriveId);
              deletedItemsCount++;
            }
          }
        }

        // Ensure all Drive folders & unshared test files have public student reader link enabled
        if (unsharedDriveIds.size > 0) {
          void ensureDriveIdsPublicReader(Array.from(unsharedDriveIds));
        }

        setLastAutoSyncAt(Date.now());

        const anyChange =
          publishedItems.length > 0 ||
          attachedSyllabusCount > 0 ||
          metadataUpdatedCount > 0 ||
          deletedItemsCount > 0;

        if (anyChange) {
          if (publishedItems.length > 0 && notifyOnPublish && onSendNotification) {
            const first = publishedItems[0];
            await onSendNotification({
              title:
                publishedItems.length === 1
                  ? `🔥 New Test Live: ${first.meta.title}`
                  : `🔥 ${publishedItems.length} New Tests Published Live!`,
              message:
                publishedItems.length === 1
                  ? `"${first.meta.title}" is now LIVE in "${first.folderName}" on Vs Tests!`
                  : `${publishedItems.length} new test papers are now LIVE on Vs Tests!`,
              targetBatch: 'All Batches',
              testId: first.meta.id,
              testTitle: first.meta.title,
            }).catch(() => {});
          }
          await Promise.all([
            loadStorageBreakdown(),
            refreshDriveWorkspace(),
            onRefreshPortal?.(),
          ]);
          if (!silentIfNone || publishedItems.length > 0 || deletedItemsCount > 0) {
            showToast(
              `Drive Updated Instantly (${publishedItems.length} new, ${
                metadataUpdatedCount + attachedSyllabusCount
              } updated, ${deletedItemsCount} deleted)!`,
              'success'
            );
          }
        } else if (!silentIfNone) {
          await Promise.all([
            loadStorageBreakdown(),
            refreshDriveWorkspace(),
            onRefreshPortal?.(),
          ]);
          showToast('No new changes found — all Drive folders & tests are up to date!', 'info');
        }
      } catch (err) {
        if (!silentIfNone) {
          showToast(
            err instanceof Error ? err.message : 'Failed to sync Google Drive folders',
            'error'
          );
        }
      } finally {
        isSyncingFoldersRef.current = false;
        setIsSyncingDriveFolders(false);
        setSyncStatusText('');
      }
    },
    [
      attachSyllabusPdfFromDriveToFolder,
      folders.length,
      notifyOnPublish,
      onRefreshPortal,
      onSaveFolder,
      onSaveTest,
      onSendNotification,
      publishDriveFileIntoFolder,
      rootDriveFolderInput,
      showToast,
      tests,
    ]
  );

  const handleGoogleDriveSignIn = async (autoSyncAfterSignIn = false) => {
    setIsLoggingIn(true);
    setDriveError(null);
    try {
      const result = await signInWithGoogleDrive();
      setDriveUser(result.user);
      setNeedsAuth(false);
      onToggleAutoUploadToDrive(true);
      const resolvedFolderId = await ensureVsTestStorageFolder();
      if (resolvedFolderId) {
        setRootDriveFolderInput(resolvedFolderId);
      }
      await refreshDriveWorkspace();
      showToast(
        `Google Drive connected (${result.user.email || result.user.displayName}) · Syncing "${DEFAULT_VS_DRIVE_FOLDER_NAME}" folder...`,
        'success'
      );
      if (
        autoSyncAfterSignIn ||
        tests.length === 0 ||
        folders.length === 0 ||
        String(result.user.email || '').trim().toLowerCase() ===
          DEFAULT_VS_DRIVE_STORAGE_EMAIL.toLowerCase()
      ) {
        await executeSyncDriveFolders(folders, false, true);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Drive sign-in cancelled or failed.';
      if (err instanceof DriveApiError) {
        setDriveError({
          message: err.message,
          activationUrl: err.activationUrl,
          needsConsent: err.needsConsent,
        });
      } else {
        setDriveError({ message: msg });
      }
      setNeedsAuth(true);
      showToast(msg, 'error');
    } finally {
      setIsLoggingIn(false);
    }
  };

  const handleDisconnectDrive = async () => {
    setAutoSyncEnabled(false);
    await signOutGoogleDrive();
    setDriveUser(null);
    setNeedsAuth(true);
    setAboutInfo(null);
    setDriveFiles([]);
    onToggleAutoUploadToDrive(false);
    onDriveConnectionChange?.(false);
    showToast('Disconnected Google Drive.', 'info');
  };

  const executeSyncDriveFoldersRef = useRef(executeSyncDriveFolders);
  executeSyncDriveFoldersRef.current = executeSyncDriveFolders;
  const foldersRef = useRef(folders);
  foldersRef.current = folders;

  // Periodic background auto-sync every 8s + instant sync when user returns to browser tab from Google Drive
  useEffect(() => {
    if (!autoSyncEnabled || needsAuth) return;
    const interval = window.setInterval(() => {
      void executeSyncDriveFoldersRef.current(foldersRef.current, true, true);
    }, 8000);
    const onTabFocusOrVisible = () => {
      if (document.visibilityState === 'visible') {
        void executeSyncDriveFoldersRef.current(foldersRef.current, true, true);
      }
    };
    window.addEventListener('focus', onTabFocusOrVisible);
    document.addEventListener('visibilitychange', onTabFocusOrVisible);
    return () => {
      window.clearInterval(interval);
      window.removeEventListener('focus', onTabFocusOrVisible);
      document.removeEventListener('visibilitychange', onTabFocusOrVisible);
    };
  }, [autoSyncEnabled, needsAuth]);

  const lastHandledSyncCounterRef = useRef<number>(0);
  useEffect(() => {
    if (
      autoRunRootSyncCounter > 0 &&
      autoRunRootSyncCounter !== lastHandledSyncCounterRef.current
    ) {
      lastHandledSyncCounterRef.current = autoRunRootSyncCounter;
      if (getDriveAccessToken()) {
        void executeSyncDriveFoldersRef.current(foldersRef.current, false, true);
      } else {
        void handleGoogleDriveSignIn(true);
      }
    }
  }, [autoRunRootSyncCounter]);

  const initialZeroTestSyncRef = useRef<boolean>(false);
  useEffect(() => {
    if (
      !initialZeroTestSyncRef.current &&
      !needsAuth &&
      getDriveAccessToken()
    ) {
      initialZeroTestSyncRef.current = true;
      void executeSyncDriveFoldersRef.current(foldersRef.current, true, true);
    }
  }, [needsAuth]);

  const requestSyncDriveFoldersConfirmation = (targetFolders: TestFolder[], label?: string) => {
    const cleanRootId = extractDriveFolderIdFromInput(rootDriveFolderInput);
    setConfirmAction({
      title:
        label ||
        `Import & Sync All Folders, Tests & Syllabus from Google Drive (${cleanRootId})?`,
      description: `This will scan your Google Drive folder (${cleanRootId}), match or create all subfolders, attach each folder's Syllabus PDF, and upload & activate all HTML/PDF test papers LIVE (${
        notifyOnPublish ? 'Student Notification is ON' : 'Silent Mode — Notification is OFF'
      }).`,
      confirmLabel: 'Import & Activate All Tests + Syllabus',
      onConfirm: () => executeSyncDriveFolders(targetFolders, false, true),
    });
  };

  const requestToggleAutoSync = () => {
    if (autoSyncEnabled) {
      setAutoSyncEnabled(false);
      showToast('Auto-Sync turned OFF.', 'info');
      return;
    }
    const cleanRootId = extractDriveFolderIdFromInput(rootDriveFolderInput);
    setConfirmAction({
      title: 'Enable Automatic Drive Folder Sync & Publish?',
      description: `While Auto-Sync is ON (every 30s while this tab is open), any new HTML test, PDF test, or Syllabus PDF uploaded into your subfolders inside Google Drive folder (${cleanRootId}) will automatically sync and publish LIVE into that exact portal folder.`,
      confirmLabel: 'Turn ON Auto-Sync',
      onConfirm: async () => {
        setAutoSyncEnabled(true);
        await executeSyncDriveFolders(folders, true);
        showToast('Auto-Sync ON! Any test uploaded into your Drive folders will auto-publish LIVE.', 'success');
      },
    });
  };

  const executeMigrateLocalTestsToDrive = async (alsoFreeLocal: boolean) => {
    if (localOnlyTests.length === 0) {
      showToast('All eligible tests are already stored on Google Drive!', 'info');
      return;
    }
    const folderId = await ensureVsTestStorageFolder();
    let succeeded = 0;
    let failed = 0;

    setMigrationState({
      running: true,
      currentIndex: 0,
      total: localOnlyTests.length,
      currentTitle: localOnlyTests[0].title,
      succeeded: 0,
      failed: 0,
    });

    for (let i = 0; i < localOnlyTests.length; i++) {
      const test = localOnlyTests[i];
      setMigrationState({
        running: true,
        currentIndex: i + 1,
        total: localOnlyTests.length,
        currentTitle: test.title,
        succeeded,
        failed,
      });

      try {
        const paperRes = await fetch(`/api/store/test/${encodeURIComponent(test.id)}/paper.html`, {
          cache: 'no-store',
        });
        if (!paperRes.ok) {
          failed++;
          continue;
        }
        const htmlBlob = await paperRes.blob();
        if (htmlBlob.size < 300) {
          failed++;
          continue;
        }
        const safeFileName = `${test.id}_${test.title
          .replace(/[^a-zA-Z0-9_-]+/g, '_')
          .slice(0, 60)}.html`;

        const portalFolder = folders.find((f) => f.id === test.folderId);
        let targetDriveFolderId = folderId;
        if (portalFolder) {
          const ensuredSub = await ensureSubfolderInVsStorage(
            portalFolder.name,
            portalFolder.driveFolderId
          );
          targetDriveFolderId = ensuredSub.id;
          if (!portalFolder.driveFolderId) {
            await linkPortalFolderInServer(portalFolder.id, ensuredSub.id, ensuredSub.webViewLink);
          }
        }

        const uploaded = await uploadFileToGoogleDrive(htmlBlob, {
          fileName: safeFileName,
          mimeType: 'text/html',
          folderId: targetDriveFolderId,
          makePublic: true,
        });

        const linkRes = await fetch(`/api/store/test/${encodeURIComponent(test.id)}/drive-link`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            driveFileId: uploaded.id,
            driveFileName: uploaded.name,
            driveFileSize: uploaded.size || htmlBlob.size,
            storageSource: 'google-drive',
          }),
        });
        if (!linkRes.ok) {
          failed++;
          continue;
        }

        if (alsoFreeLocal) {
          await fetch(`/api/store/test/${encodeURIComponent(test.id)}/free-local-copy`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ driveFileId: uploaded.id }),
          });
        }
        succeeded++;
      } catch {
        failed++;
      }
    }

    setMigrationState(null);
    await Promise.all([refreshDriveWorkspace(), loadStorageBreakdown(), onRefreshPortal?.()]);
    showToast(
      `Moved ${succeeded}/${localOnlyTests.length} tests to Google Drive${
        alsoFreeLocal ? ' and freed local server storage' : ''
      }${failed > 0 ? ` (${failed} skipped)` : ''}!`,
      succeeded > 0 ? 'success' : 'error'
    );
  };

  const requestMigrateConfirmation = () => {
    if (localOnlyTests.length === 0) {
      showToast('All local tests are already backed up to Google Drive!', 'info');
      return;
    }
    setConfirmAction({
      title: `Move ${localOnlyTests.length} local tests to Google Drive?`,
      description: freeLocalAfterMigrate
        ? `This will upload ${localOnlyTests.length} test papers into your "${VS_DRIVE_FOLDER_NAME}" Google Drive folder, enable student read-only access links, and remove the duplicate local server copies to free ~${formatDriveBytes(
            storageBreakdown?.localTestBytes || 0
          )} of app storage.`
        : `This will upload ${localOnlyTests.length} test papers into your "${VS_DRIVE_FOLDER_NAME}" Google Drive folder and enable student read-only access links while keeping local copies intact.`,
      confirmLabel: freeLocalAfterMigrate ? 'Upload & Free Server Storage' : 'Upload to Google Drive',
      danger: freeLocalAfterMigrate,
      onConfirm: () => executeMigrateLocalTestsToDrive(freeLocalAfterMigrate),
    });
  };

  const executeImportDriveFile = async (file: DriveFileEntry) => {
    setImportingFileId(file.id);
    try {
      const chosenFolder = folders.find((f) => f.id === importFolderId) || folders[0];
      if (!chosenFolder) {
        throw new Error('Please create a portal test folder first.');
      }
      const savedMeta = await publishDriveFileIntoFolder(file, chosenFolder);
      if (notifyOnPublish && onSendNotification) {
        await onSendNotification({
          title: `🔥 New Test Live: ${savedMeta.title}`,
          message: `"${savedMeta.title}" is now LIVE in "${chosenFolder.name}" on Vs Tests!`,
          targetBatch: 'All Batches',
          testId: savedMeta.id,
          testTitle: savedMeta.title,
        }).catch(() => {});
      }
      await Promise.all([loadStorageBreakdown(), onRefreshPortal?.()]);
      showToast(
        `Imported "${savedMeta.title}" LIVE from Google Drive (0 MB server disk used)!`,
        'success'
      );
    } catch (err) {
      showToast(err instanceof Error ? err.message : 'Failed to import file from Google Drive', 'error');
    } finally {
      setImportingFileId(null);
    }
  };

  const requestImportConfirmation = (file: DriveFileEntry) => {
    setConfirmAction({
      title: `Import "${file.name}" from Google Drive?`,
      description: `This will enable a read-only share link on "${file.name}" in your Google Drive so students can take the test, and publish it directly into "${
        folders.find((f) => f.id === importFolderId)?.name || folders[0]?.name || 'Default Folder'
      }" without copying the file to server storage.`,
      confirmLabel: 'Enable Link & Import Live',
      onConfirm: () => executeImportDriveFile(file),
    });
  };

  const requestDeleteDriveFileConfirmation = (file: DriveFileEntry) => {
    const linkedTest = tests.find((t) => t.driveFileId === file.id || t.drivePdfFileId === file.id);
    setConfirmAction({
      title: `Delete "${file.name}" from Google Drive?`,
      description: linkedTest
        ? `Warning: This file is currently linked to live test "${linkedTest.title}". Permanently deleting it from Google Drive cannot be undone and students will no longer be able to load it from Drive.`
        : `Are you sure you want to permanently delete "${file.name}" (${formatDriveBytes(
            file.size
          )}) from your Google Drive? This action cannot be undone.`,
      confirmLabel: 'Delete from Google Drive',
      danger: true,
      onConfirm: async () => {
        await deleteDriveFile(file.id);
        setDriveFiles((prev) => prev.filter((f) => f.id !== file.id));
        showToast(`Deleted "${file.name}" from Google Drive.`, 'success');
      },
    });
  };

  const quotaPct = useMemo(() => {
    if (!aboutInfo?.storageQuota.limit) return 0;
    return Math.min(100, Math.round((aboutInfo.storageQuota.usage / aboutInfo.storageQuota.limit) * 100));
  }, [aboutInfo]);

  return (
    <div className="space-y-5">
      {/* Header & Storage Summary */}
      <div className="ice-glass rounded-3xl p-5 sm:p-6 border border-white/60 dark:border-slate-700/60 shadow-lg">
        <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
          <div className="flex items-start gap-3.5">
            <div className="w-12 h-12 rounded-2xl bg-gradient-to-br from-sky-500 to-indigo-600 text-white flex items-center justify-center shadow-md shrink-0">
              <Cloud className="w-6 h-6" />
            </div>
            <div>
              <h2 className="text-lg sm:text-xl font-black text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                Google Drive Cloud Storage
                {!needsAuth && driveUser && (
                  <span className="inline-flex items-center gap-1 px-2.5 py-0.5 rounded-full text-xs font-bold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300">
                    <CheckCircle2 className="w-3.5 h-3.5" />
                    Connected
                  </span>
                )}
              </h2>
              <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 mt-0.5">
                Linked Storage Gmail:{' '}
                <span className="font-mono font-extrabold text-sky-700 dark:text-sky-300">
                  {DEFAULT_VS_DRIVE_STORAGE_EMAIL}
                </span>{' '}
                · Folder:{' '}
                <span className="font-mono font-extrabold text-emerald-700 dark:text-emerald-300">
                  {VS_DRIVE_FOLDER_NAME}
                </span>{' '}
                (All subfolders &amp; tests sync automatically).
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2.5">
            {needsAuth ? (
              <>
                <button
                  type="button"
                  disabled={isPublicSyncing}
                  onClick={() => void handlePublicFolderSync()}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-emerald-600 to-sky-600 hover:from-emerald-500 hover:to-sky-500 text-white shadow-sm font-extrabold text-xs sm:text-sm transition cursor-pointer disabled:opacity-60"
                >
                  {isPublicSyncing ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <DownloadCloud className="w-4 h-4" />
                  )}
                  <span>
                    {isPublicSyncing ? 'Syncing Drive...' : 'Sync Drive (Without Login)'}
                  </span>
                </button>
                <button
                  type="button"
                  disabled={isLoggingIn}
                  onClick={() => void handleGoogleDriveSignIn(true)}
                  className="inline-flex items-center gap-3 px-4 py-2.5 rounded-xl bg-white hover:bg-slate-50 text-slate-800 border border-slate-300 shadow-sm font-semibold text-sm transition cursor-pointer disabled:opacity-60"
                >
                  {isLoggingIn ? (
                    <Loader2 className="w-5 h-5 animate-spin text-sky-600" />
                  ) : (
                    <svg
                      version="1.1"
                      xmlns="http://www.w3.org/2000/svg"
                      viewBox="0 0 48 48"
                      className="w-5 h-5 block shrink-0"
                    >
                      <path
                        fill="#EA4335"
                        d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z"
                      />
                      <path
                        fill="#4285F4"
                        d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z"
                      />
                      <path
                        fill="#FBBC05"
                        d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z"
                      />
                      <path
                        fill="#34A853"
                        d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z"
                      />
                    </svg>
                  )}
                  <span>
                    {isLoggingIn ? 'Connecting Google Drive...' : 'Sign in with Google Drive'}
                  </span>
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={isLoadingFiles || isSyncingDriveFolders}
                  onClick={() => void executeSyncDriveFolders(folders, false, true)}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold shadow-sm transition cursor-pointer disabled:opacity-60"
                >
                  <RefreshCw
                    className={`w-3.5 h-3.5 ${
                      isLoadingFiles || isSyncingDriveFolders ? 'animate-spin' : ''
                    }`}
                  />
                  {isSyncingDriveFolders ? 'Updating Changes...' : 'Refresh & Update Changes'}
                </button>
                <button
                  type="button"
                  onClick={() => void handleDisconnectDrive()}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/40 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 text-xs font-bold transition cursor-pointer"
                >
                  <LogOut className="w-3.5 h-3.5" />
                  Disconnect
                </button>
              </>
            )}
          </div>
        </div>

        {/* Notice if connected Gmail differs from configured storage Gmail (vstest9762@gmail.com) */}
        {!needsAuth &&
          (aboutInfo?.user.emailAddress || driveUser?.email) &&
          String(aboutInfo?.user.emailAddress || driveUser?.email || '')
            .trim()
            .toLowerCase() !== DEFAULT_VS_DRIVE_STORAGE_EMAIL.toLowerCase() && (
            <div className="mt-4 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="flex items-start gap-2 text-xs font-semibold text-amber-900 dark:text-amber-200">
                <AlertTriangle className="w-4 h-4 text-amber-600 shrink-0 mt-0.5" />
                <span>
                  Connected as{' '}
                  <strong>{aboutInfo?.user.emailAddress || driveUser?.email}</strong>. Switch to{' '}
                  <strong className="font-mono">{DEFAULT_VS_DRIVE_STORAGE_EMAIL}</strong> to load
                  all folders &amp; tests from its <strong>{DEFAULT_VS_DRIVE_FOLDER_NAME}</strong>{' '}
                  folder.
                </span>
              </div>
              <button
                type="button"
                onClick={() => void handleGoogleDriveSignIn(true)}
                className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-extrabold shrink-0 cursor-pointer transition"
              >
                Switch to {DEFAULT_VS_DRIVE_STORAGE_EMAIL}
              </button>
            </div>
          )}

        {/* Actionable Drive Permission / API Status Banner */}
        {driveError && (
          <div className="mt-4 rounded-2xl bg-amber-50 dark:bg-amber-950/40 border border-amber-300 dark:border-amber-700 p-4 space-y-2.5">
            <div className="flex items-start gap-2.5 text-amber-900 dark:text-amber-200">
              <AlertTriangle className="w-5 h-5 text-amber-600 shrink-0 mt-0.5" />
              <div className="text-xs sm:text-sm font-semibold leading-relaxed">
                {driveError.message}
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pl-7">
              {driveError.activationUrl && (
                <a
                  href={driveError.activationUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-extrabold transition"
                >
                  <ExternalLink className="w-3.5 h-3.5" />
                  Enable Google Drive API
                </a>
              )}
              <button
                type="button"
                disabled={isPublicSyncing}
                onClick={() => void handlePublicFolderSync()}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold transition cursor-pointer disabled:opacity-60"
              >
                <DownloadCloud className="w-3.5 h-3.5" />
                {isPublicSyncing ? 'Syncing...' : 'Sync vstest (Without Login)'}
              </button>
              <button
                type="button"
                onClick={() =>
                  driveError.needsConsent
                    ? void handleGoogleDriveSignIn()
                    : void refreshDriveWorkspace()
                }
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-slate-900 dark:bg-sky-600 text-white text-xs font-extrabold hover:opacity-90 transition cursor-pointer"
              >
                <RefreshCw className="w-3.5 h-3.5" />
                {driveError.needsConsent ? 'Reconnect & Tick Drive Permission' : 'Retry Connection'}
              </button>
            </div>
          </div>
        )}

        {/* Error 403: access_denied Instant Fix Guide */}
        {(needsAuth || Boolean(driveError)) && (
          <div className="mt-4 rounded-2xl bg-sky-50/90 dark:bg-slate-900/80 border border-sky-300/90 dark:border-sky-700/70 p-4 space-y-2.5">
            <div className="flex items-start gap-2.5">
              <ShieldCheck className="w-5 h-5 text-sky-600 dark:text-sky-400 shrink-0 mt-0.5" />
              <div className="text-xs sm:text-sm text-slate-800 dark:text-slate-200 leading-relaxed">
                <strong className="text-slate-950 dark:text-white">
                  Google &ldquo;Error 403: access_denied&rdquo; आ रहा है? (2 आसान तरीके):
                </strong>
                <div className="mt-1 space-y-1 text-xs">
                  <div>
                    <strong>Option 1 (बिना Login के तुरंत Sync):</strong> अपने{' '}
                    <span className="font-mono font-bold">vstest</span> Drive folder पर{' '}
                    <strong>Share → Anyone with the link (Viewer)</strong> सेट करें और ऊपर{' '}
                    <strong>Sync vstest (Without Login)</strong> दबाएं।
                  </div>
                  <div>
                    <strong>Option 2 (Google Login हमेशा के लिए Fix):</strong> Google Cloud Console
                    में <strong>Audience</strong> खोलकर <strong>Test users</strong> में{' '}
                    <span className="font-mono font-bold">{DEFAULT_VS_DRIVE_STORAGE_EMAIL}</span>{' '}
                    add करें और <strong>Publish App</strong> पर क्लिक करें (इससे Drive + सभी Students का
                    Google Login तुरंत चलने लगेगा)।
                  </div>
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 pl-7">
              <a
                href="https://console.cloud.google.com/auth/audience?project=formal-electron-p5v9p"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold transition shadow-sm"
              >
                <ExternalLink className="w-3.5 h-3.5" />
                Fix Error 403 (Publish App / Add Test User)
              </a>
              <a
                href={`https://drive.google.com/drive/folders/${encodeURIComponent(
                  extractDriveFolderIdFromInput(rootDriveFolderInput)
                )}`}
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-100 dark:hover:bg-slate-700 text-slate-900 dark:text-white border border-slate-300 dark:border-slate-600 text-xs font-extrabold transition"
              >
                <FolderOpen className="w-3.5 h-3.5 text-emerald-600" />
                Set vstest Share → Anyone with link
              </a>
            </div>
          </div>
        )}

        {/* Storage Quota & Local vs Drive Metrics */}
        <div className="grid grid-cols-1 md:grid-cols-3 gap-3.5 mt-5">
          <div className="rounded-2xl bg-white/75 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-700/70 p-4">
            <div className="flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400">
              <span>SERVER DISK (LOCAL TESTS)</span>
              <HardDrive className="w-4 h-4 text-amber-500" />
            </div>
            <div className="text-xl font-black text-slate-900 dark:text-white mt-1.5">
              {storageBreakdown ? formatDriveBytes(storageBreakdown.localTestBytes) : 'Checking...'}
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              {localOnlyTests.length} tests stored locally · Keep under 250 MB for fast publishing
            </p>
          </div>

          <div className="rounded-2xl bg-white/75 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-700/70 p-4">
            <div className="flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400">
              <span>GOOGLE DRIVE TESTS</span>
              <CloudUpload className="w-4 h-4 text-sky-500" />
            </div>
            <div className="text-xl font-black text-slate-900 dark:text-white mt-1.5">
              {driveLinkedTests.length} Tests Live
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Streamed on-demand to all students with zero server disk bloat
            </p>
          </div>

          <div className="rounded-2xl bg-white/75 dark:bg-slate-900/60 border border-slate-200/80 dark:border-slate-700/70 p-4">
            <div className="flex items-center justify-between text-xs font-bold text-slate-500 dark:text-slate-400">
              <span>YOUR GOOGLE DRIVE QUOTA</span>
              <ShieldCheck className="w-4 h-4 text-emerald-500" />
            </div>
            {aboutInfo ? (
              <>
                <div className="text-xl font-black text-slate-900 dark:text-white mt-1.5">
                  {formatDriveBytes(Math.max(0, aboutInfo.storageQuota.limit - aboutInfo.storageQuota.usage))} Free
                </div>
                <div className="w-full h-2 bg-slate-200 dark:bg-slate-700 rounded-full overflow-hidden mt-2">
                  <div
                    className="h-full bg-gradient-to-r from-sky-500 to-emerald-500 transition-all"
                    style={{ width: `${quotaPct}%` }}
                  />
                </div>
                <p className="text-[11px] text-slate-500 dark:text-slate-400 mt-1 truncate">
                  {formatDriveBytes(aboutInfo.storageQuota.usage)} / {formatDriveBytes(aboutInfo.storageQuota.limit)} · {aboutInfo.user.emailAddress}
                </p>
              </>
            ) : (
              <div className="text-sm font-semibold text-slate-500 dark:text-slate-400 mt-2">
                Sign in with Google above to view your 15 GB+ Google Drive space.
              </div>
            )}
          </div>
        </div>

        {/* Auto-Upload Toggle & Migration Action */}
        {!needsAuth && (
          <div className="mt-5 pt-5 border-t border-slate-200/80 dark:border-slate-700/70 flex flex-col lg:flex-row lg:items-center lg:justify-between gap-4">
            <label className="flex items-start gap-3 cursor-pointer">
              <input
                type="checkbox"
                checked={autoUploadToDrive}
                onChange={(e) => onToggleAutoUploadToDrive(e.target.checked)}
                className="mt-1 w-4 h-4 accent-sky-600 rounded"
              />
              <div>
                <div className="text-sm font-extrabold text-slate-900 dark:text-white">
                  Save all new HTML &amp; PDF uploads directly to Google Drive (Recommended)
                </div>
                <div className="text-xs text-slate-600 dark:text-slate-400">
                  When enabled, new tests uploaded in &ldquo;Upload &amp; Schedule&rdquo; upload straight to your Google Drive folder instead of taking app server storage.
                </div>
              </div>
            </label>

            <div className="flex flex-wrap items-center gap-3">
              <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-700 dark:text-slate-300 cursor-pointer">
                <input
                  type="checkbox"
                  checked={freeLocalAfterMigrate}
                  onChange={(e) => setFreeLocalAfterMigrate(e.target.checked)}
                  className="w-3.5 h-3.5 accent-emerald-600"
                />
                Free local disk after Drive upload
              </label>
              <button
                type="button"
                disabled={Boolean(migrationState?.running) || localOnlyTests.length === 0}
                onClick={requestMigrateConfirmation}
                className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-sky-600 to-indigo-600 hover:from-sky-500 hover:to-indigo-500 disabled:opacity-50 text-white text-xs font-extrabold shadow-md transition cursor-pointer"
              >
                {migrationState?.running ? (
                  <Loader2 className="w-4 h-4 animate-spin" />
                ) : (
                  <CloudUpload className="w-4 h-4" />
                )}
                {localOnlyTests.length > 0
                  ? `Move ${localOnlyTests.length} Local Tests to Drive`
                  : 'All Tests Synced to Drive'}
              </button>
            </div>
          </div>
        )}

        {/* Migration Progress Bar */}
        {migrationState?.running && (
          <div className="mt-4 rounded-2xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 p-4">
            <div className="flex items-center justify-between text-xs font-bold text-sky-900 dark:text-sky-200">
              <span>
                Uploading {migrationState.currentIndex} / {migrationState.total}: {migrationState.currentTitle}
              </span>
              <span>
                {Math.round((migrationState.currentIndex / Math.max(1, migrationState.total)) * 100)}%
              </span>
            </div>
            <div className="w-full h-2.5 bg-sky-200/70 dark:bg-sky-900 rounded-full overflow-hidden mt-2">
              <div
                className="h-full bg-gradient-to-r from-sky-500 to-indigo-600 transition-all"
                style={{
                  width: `${Math.round(
                    (migrationState.currentIndex / Math.max(1, migrationState.total)) * 100
                  )}%`,
                }}
              />
            </div>
          </div>
        )}
      </div>

      {/* Direct Upload -> Auto-Publish Portal Folders in Google Drive (1o-fFHj9Nmiy7CI1aMiENsmbcWmRJM_P-) */}
      <div className="ice-glass rounded-3xl p-5 sm:p-6 border border-emerald-200/80 dark:border-emerald-800/60 shadow-lg space-y-4">
        <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
          <div>
            <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
              <FolderPlus className="w-5 h-5 text-emerald-600" />
              Linked Google Drive Master Folder (All Folders, Tests &amp; Syllabus)
            </h3>
            <p className="text-xs text-slate-600 dark:text-slate-300 mt-1">
              Connected to <span className="font-mono font-bold text-sky-700 dark:text-sky-300">{DEFAULT_VS_DRIVE_STORAGE_EMAIL}</span> → folder <span className="font-mono font-bold text-emerald-700 dark:text-emerald-300">{DEFAULT_VS_DRIVE_FOLDER_NAME}</span> (<span className="font-mono">{extractDriveFolderIdFromInput(rootDriveFolderInput)}</span>). Clicking below signs in with <strong>{DEFAULT_VS_DRIVE_STORAGE_EMAIL}</strong>, finds every subfolder &amp; test inside <strong>{DEFAULT_VS_DRIVE_FOLDER_NAME}</strong>, attaches Syllabus PDFs, and publishes all tests LIVE.
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <a
              href={`https://drive.google.com/drive/folders/${encodeURIComponent(
                extractDriveFolderIdFromInput(rootDriveFolderInput)
              )}`}
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-50 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 text-xs font-extrabold shadow-sm transition"
            >
              <ExternalLink className="w-3.5 h-3.5 text-sky-600" />
              Open Master Drive Folder
            </a>

            {needsAuth ? (
              <>
                <button
                  type="button"
                  disabled={isPublicSyncing}
                  onClick={() => void handlePublicFolderSync()}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-gradient-to-r from-emerald-600 to-sky-600 hover:from-emerald-500 hover:to-sky-500 disabled:opacity-50 text-white text-xs sm:text-sm font-black shadow-md transition cursor-pointer"
                >
                  {isPublicSyncing ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <DownloadCloud className="w-4 h-4" />
                  )}
                  {isPublicSyncing
                    ? 'Syncing Drive Folder...'
                    : 'Sync Drive (Without Login)'}
                </button>
                <button
                  type="button"
                  disabled={isLoggingIn}
                  onClick={() => void handleGoogleDriveSignIn(true)}
                  className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 text-slate-900 dark:text-white border border-slate-300 dark:border-slate-600 text-xs sm:text-sm font-black shadow-sm transition cursor-pointer"
                >
                  {isLoggingIn ? (
                    <Loader2 className="w-4 h-4 animate-spin text-sky-600" />
                  ) : (
                    <Cloud className="w-4 h-4 text-sky-600" />
                  )}
                  {isLoggingIn
                    ? 'Connecting Google Drive...'
                    : 'Sign in & Sync Drive Folder'}
                </button>
              </>
            ) : (
              <>
                <button
                  type="button"
                  disabled={isSyncingDriveFolders}
                  onClick={() => void executeSyncDriveFolders(folders, false, true)}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gradient-to-r from-sky-600 to-indigo-600 hover:from-sky-500 hover:to-indigo-500 disabled:opacity-50 text-white text-xs font-black shadow-md transition cursor-pointer"
                >
                  <RefreshCw className={`w-4 h-4 ${isSyncingDriveFolders ? 'animate-spin' : ''}`} />
                  {isSyncingDriveFolders
                    ? 'Updating New Changes...'
                    : 'Refresh & Sync New Changes Now'}
                </button>
              </>
            )}
          </div>
        </div>

        {/* Root Google Drive Folder URL / ID bar */}
        <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2 bg-white/75 dark:bg-slate-900/60 p-2.5 rounded-2xl border border-slate-200/80 dark:border-slate-700/70">
          <span className="text-[11px] font-extrabold uppercase tracking-wider text-slate-500 dark:text-slate-400 px-2 shrink-0">
            Root Drive Folder URL / ID:
          </span>
          <input
            type="text"
            value={rootDriveFolderInput}
            onChange={(e) => setRootDriveFolderInput(e.target.value)}
            placeholder="https://drive.google.com/drive/folders/1u1Gogmgmjg0CmIBcGdgHBaNIooterXUr"
            className="flex-1 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-950 border border-slate-200 dark:border-slate-700 text-xs font-mono text-slate-800 dark:text-slate-100"
          />
          <button
            type="button"
            onClick={() => {
              const saved = setConfiguredRootDriveFolderId(
                rootDriveFolderInput || DEFAULT_VS_DRIVE_ROOT_FOLDER_ID
              );
              setRootDriveFolderInput(saved);
              showToast(`Linked root Google Drive folder: ${saved}`, 'success');
            }}
            className="px-3 py-1.5 rounded-xl bg-slate-900 dark:bg-sky-600 text-white text-xs font-extrabold hover:opacity-90 transition cursor-pointer shrink-0"
          >
            Save Root Folder
          </button>
        </div>

        {/* Auto-Sync & Notification ON/OFF Controls */}
        {!needsAuth && (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
            <div className="rounded-2xl bg-white/80 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700 p-3.5 flex items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                <Zap
                  className={`w-4 h-4 mt-0.5 shrink-0 ${
                    autoSyncEnabled ? 'text-emerald-600' : 'text-slate-400'
                  }`}
                />
                <div>
                  <div className="text-xs font-extrabold text-slate-900 dark:text-white">
                    Auto-Sync Drive Folders (Every 30s)
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {autoSyncEnabled
                      ? lastAutoSyncAt
                        ? `Active · Last checked ${new Date(lastAutoSyncAt).toLocaleTimeString('en-IN')}`
                        : 'Active · Checking Drive folders automatically'
                      : 'Turn ON to auto-publish new files dropped into your Drive folders'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={requestToggleAutoSync}
                className={`px-3 py-1.5 rounded-xl text-xs font-extrabold transition cursor-pointer shrink-0 ${
                  autoSyncEnabled
                    ? 'bg-emerald-600 text-white shadow-sm'
                    : 'bg-slate-200 dark:bg-slate-700 text-slate-700 dark:text-slate-200'
                }`}
              >
                {autoSyncEnabled ? 'ON' : 'OFF'}
              </button>
            </div>

            <div className="rounded-2xl bg-white/80 dark:bg-slate-900/60 border border-slate-200 dark:border-slate-700 p-3.5 flex items-center justify-between gap-3">
              <div className="flex items-start gap-2.5">
                {notifyOnPublish ? (
                  <Bell className="w-4 h-4 mt-0.5 text-sky-600 shrink-0" />
                ) : (
                  <BellOff className="w-4 h-4 mt-0.5 text-amber-600 shrink-0" />
                )}
                <div>
                  <div className="text-xs font-extrabold text-slate-900 dark:text-white">
                    Student Notification on Auto-Publish
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400">
                    {notifyOnPublish
                      ? 'ON · Students receive alert when a Drive test publishes'
                      : 'OFF · Silent publish (No student notification sent)'}
                  </div>
                </div>
              </div>
              <button
                type="button"
                onClick={() => onToggleNotifyOnPublish(!notifyOnPublish)}
                className={`px-3 py-1.5 rounded-xl text-xs font-extrabold transition cursor-pointer shrink-0 ${
                  notifyOnPublish
                    ? 'bg-sky-600 text-white shadow-sm'
                    : 'bg-amber-100 dark:bg-amber-900/50 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700'
                }`}
              >
                {notifyOnPublish ? 'ON' : 'OFF'}
              </button>
            </div>
          </div>
        )}

        {syncStatusText && (
          <div className="rounded-xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 px-3.5 py-2.5 text-xs font-bold text-sky-800 dark:text-sky-200 flex items-center gap-2">
            <Loader2 className="w-4 h-4 animate-spin shrink-0" />
            <span>{syncStatusText}</span>
          </div>
        )}

        {/* Portal Folder <-> Drive Folder Mapping List */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-2.5">
          {folders.map((folder) => {
            const folderTestsCount = tests.filter((t) => t.folderId === folder.id).length;
            const driveUrl =
              folder.driveFolderWebUrl ||
              (folder.driveFolderId
                ? `https://drive.google.com/drive/folders/${folder.driveFolderId}`
                : `https://drive.google.com/drive/folders/${DEFAULT_VS_DRIVE_ROOT_FOLDER_ID}`);
            return (
              <div
                key={folder.id}
                className="rounded-2xl bg-white/80 dark:bg-slate-900/55 border border-slate-200/90 dark:border-slate-700/80 p-3.5 flex items-center justify-between gap-3"
              >
                <div className="min-w-0">
                  <div className="text-sm font-extrabold text-slate-900 dark:text-white truncate flex items-center gap-2">
                    <FolderOpen className="w-4 h-4 text-sky-600 shrink-0" />
                    <span className="truncate">{folder.name}</span>
                  </div>
                  <div className="text-[11px] text-slate-500 dark:text-slate-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                    <span>{folderTestsCount} tests live</span>
                    <span>·</span>
                    <span className="text-emerald-700 dark:text-emerald-400 font-bold">
                      Linked to Drive Folder
                    </span>
                    {folder.attachmentPdfId && (
                      <>
                        <span>·</span>
                        <span className="text-sky-700 dark:text-sky-300 font-bold truncate max-w-[160px]">
                          Syllabus: {folder.attachmentPdfName || 'Attached'}
                        </span>
                      </>
                    )}
                  </div>
                </div>

                <div className="flex items-center gap-1.5 shrink-0">
                  <a
                    href={driveUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded-lg bg-emerald-50 dark:bg-emerald-950/50 hover:bg-emerald-100 text-emerald-700 dark:text-emerald-300 border border-emerald-200 dark:border-emerald-800 text-[11px] font-extrabold transition"
                    title="Open this folder in Google Drive"
                  >
                    <ExternalLink className="w-3 h-3" />
                    Open Drive
                  </a>
                  {!needsAuth && (
                    <button
                      type="button"
                      disabled={isSyncingDriveFolders}
                      onClick={() => void executeSyncDriveFolders([folder], false, false)}
                      className="p-1.5 rounded-lg bg-sky-50 dark:bg-sky-950/50 hover:bg-sky-100 text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800 transition cursor-pointer disabled:opacity-50"
                      title="Sync tests & syllabus from this Drive folder"
                    >
                      <RefreshCw
                        className={`w-3.5 h-3.5 ${isSyncingDriveFolders ? 'animate-spin' : ''}`}
                      />
                    </button>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      </div>

      {/* Drive File Browser & Direct Import (Strictly Folder 1o-fFHj9Nmiy7CI1aMiENsmbcWmRJM_P-) */}
      {!needsAuth && (
        <div className="ice-glass rounded-3xl p-5 sm:p-6 border border-white/60 dark:border-slate-700/60 shadow-lg space-y-4">
          <div className="flex flex-col md:flex-row md:items-center md:justify-between gap-3">
            <div>
              <h3 className="text-base font-black text-slate-900 dark:text-white flex items-center gap-2">
                <FolderOpen className="w-5 h-5 text-sky-600" />
                Tests in Drive Folder ({driveFiles.length})
              </h3>
              <p className="text-xs text-slate-600 dark:text-slate-400">
                Showing only tests &amp; syllabus inside your Drive folder ({DEFAULT_VS_DRIVE_ROOT_FOLDER_ID}).
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <span className="px-3 py-1.5 rounded-lg text-xs font-bold bg-sky-600 text-white">
                Folder: {DEFAULT_VS_DRIVE_ROOT_FOLDER_ID}
              </span>
            </div>
          </div>

          <div className="flex flex-col sm:flex-row gap-2.5">
            <div className="relative flex-1">
              <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter') void refreshDriveWorkspace();
                }}
                placeholder="Search file name in Google Drive..."
                className="w-full pl-9 pr-3 py-2 rounded-xl bg-white/90 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-sm text-slate-900 dark:text-white"
              />
            </div>

            <select
              value={importFolderId}
              onChange={(e) => setImportFolderId(e.target.value)}
              className="px-3 py-2 rounded-xl bg-white/90 dark:bg-slate-900 border border-slate-200 dark:border-slate-700 text-xs font-bold text-slate-800 dark:text-white"
              title="Target portal folder when importing from Google Drive"
            >
              {folders.map((f) => (
                <option key={f.id} value={f.id}>
                  Import to: {f.name}
                </option>
              ))}
            </select>

            <button
              type="button"
              onClick={() => void refreshDriveWorkspace()}
              className="px-4 py-2 rounded-xl bg-slate-900 dark:bg-sky-600 text-white text-xs font-bold hover:opacity-90 transition cursor-pointer"
            >
              Search
            </button>
          </div>

          {isLoadingFiles ? (
            <div className="py-10 flex items-center justify-center gap-2 text-sm font-bold text-slate-500">
              <Loader2 className="w-5 h-5 animate-spin text-sky-600" />
              Loading Google Drive files...
            </div>
          ) : driveFiles.length === 0 ? (
            <div className="py-10 text-center rounded-2xl border border-dashed border-slate-300 dark:border-slate-700 text-sm text-slate-500 dark:text-slate-400">
              No files found in {browseScope === 'app_folder' ? VS_DRIVE_FOLDER_NAME : 'Google Drive'}. Upload a new test or click &ldquo;Move Local Tests to Drive&rdquo; above!
            </div>
          ) : (
            <div className="divide-y divide-slate-200/70 dark:divide-slate-700/70 rounded-2xl border border-slate-200/80 dark:border-slate-700/70 bg-white/70 dark:bg-slate-900/50 overflow-hidden">
              {driveFiles.map((file) => {
                const linkedTest = tests.find(
                  (t) => t.driveFileId === file.id || t.drivePdfFileId === file.id
                );
                const isImportable =
                  file.mimeType === 'text/html' ||
                  file.mimeType === 'application/pdf' ||
                  /\.(html?|pdf)$/i.test(file.name);
                return (
                  <div
                    key={file.id}
                    className="p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3 hover:bg-white/90 dark:hover:bg-slate-800/60 transition"
                  >
                    <div className="min-w-0">
                      <div className="text-sm font-bold text-slate-900 dark:text-white truncate flex items-center gap-2">
                        <span>{file.name}</span>
                        {linkedTest && (
                          <span className="inline-flex items-center px-2 py-0.5 rounded-md text-[10px] font-extrabold bg-emerald-100 text-emerald-800 dark:bg-emerald-900/40 dark:text-emerald-300 shrink-0">
                            Live: {linkedTest.title.slice(0, 28)}
                          </span>
                        )}
                      </div>
                      <div className="text-xs text-slate-500 dark:text-slate-400 mt-0.5">
                        {formatDriveBytes(file.size)} · {file.mimeType}
                        {file.modifiedTime
                          ? ` · Updated ${new Date(file.modifiedTime).toLocaleDateString('en-IN')}`
                          : ''}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {isImportable && !linkedTest && (
                        <button
                          type="button"
                          disabled={importingFileId === file.id}
                          onClick={() => requestImportConfirmation(file)}
                          className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-bold transition cursor-pointer"
                        >
                          {importingFileId === file.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <DownloadCloud className="w-3.5 h-3.5" />
                          )}
                          Import Live
                        </button>
                      )}
                      {file.webViewLink && (
                        <a
                          href={file.webViewLink}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="p-2 rounded-lg bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 transition"
                          title="Open in Google Drive"
                        >
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                      )}
                      <button
                        type="button"
                        onClick={() => requestDeleteDriveFileConfirmation(file)}
                        className="p-2 rounded-lg bg-rose-50 dark:bg-rose-950/40 hover:bg-rose-100 dark:hover:bg-rose-900/50 text-rose-600 dark:text-rose-400 transition cursor-pointer"
                        title="Delete from Google Drive"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      )}

      {/* Mandatory Explicit Confirmation Modal for all Google Drive mutating/destructive operations */}
      {confirmAction && (
        <div className="fixed inset-0 z-[120] bg-slate-950/60 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="w-full max-w-md rounded-3xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-700 shadow-2xl p-6 space-y-4">
            <div className="flex items-start justify-between gap-3">
              <div className="flex items-center gap-3">
                <div
                  className={`w-10 h-10 rounded-2xl flex items-center justify-center shrink-0 ${
                    confirmAction.danger
                      ? 'bg-rose-100 text-rose-600 dark:bg-rose-950/60 dark:text-rose-400'
                      : 'bg-sky-100 text-sky-600 dark:bg-sky-950/60 dark:text-sky-400'
                  }`}
                >
                  <AlertTriangle className="w-5 h-5" />
                </div>
                <h4 className="text-base font-black text-slate-900 dark:text-white">
                  {confirmAction.title}
                </h4>
              </div>
              <button
                type="button"
                disabled={isRunningConfirm}
                onClick={() => setConfirmAction(null)}
                className="p-1.5 rounded-lg hover:bg-slate-100 dark:hover:bg-slate-800 text-slate-500"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">
              {confirmAction.description}
            </p>

            <div className="flex items-center justify-end gap-2.5 pt-2">
              <button
                type="button"
                disabled={isRunningConfirm}
                onClick={() => setConfirmAction(null)}
                className="px-4 py-2 rounded-xl bg-slate-100 dark:bg-slate-800 hover:bg-slate-200 dark:hover:bg-slate-700 text-slate-700 dark:text-slate-200 text-xs font-bold transition cursor-pointer"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isRunningConfirm}
                onClick={async () => {
                  setIsRunningConfirm(true);
                  try {
                    await confirmAction.onConfirm();
                    setConfirmAction(null);
                  } catch (err) {
                    showToast(
                      err instanceof Error ? err.message : 'Google Drive action failed',
                      'error'
                    );
                  } finally {
                    setIsRunningConfirm(false);
                  }
                }}
                className={`inline-flex items-center gap-1.5 px-4 py-2 rounded-xl text-white text-xs font-extrabold transition cursor-pointer disabled:opacity-50 ${
                  confirmAction.danger
                    ? 'bg-rose-600 hover:bg-rose-500'
                    : 'bg-sky-600 hover:bg-sky-500'
                }`}
              >
                {isRunningConfirm && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
                {confirmAction.confirmLabel}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
