import React, { useState, useRef, useEffect, useMemo } from 'react';
import {
  BarChart3,
  Upload,
  Settings2,
  Trash2,
  Edit3,
  Plus,
  FileCode2,
  FileText,
  Play,
  Eye,
  CheckCircle2,
  Download,
  Loader2,
  AlertCircle,
  Users,
  Trophy,
  Clock,
  X,
  Save,
  Lock,
  GraduationCap,
  Globe,
  Copy,
  Share2,
  ExternalLink,
  FolderPlus,
  FolderOpen,
  Folder,
  Check,
  Bell,
  BellOff,
  Send,
  Calendar,
  ShieldCheck,
  Image as ImageIcon,
  Pin,
  ArrowLeft,
  RefreshCw,
  Sparkles,
  Cloud,
} from 'lucide-react';
import { GoogleDriveStoragePanel } from './GoogleDriveStoragePanel';
import {
  ensureSubfolderInVsStorage,
  ensureVsTestStorageFolder,
  isDriveConnected,
  listAllDriveTestFiles,
  moveDriveFile,
  setDriveFilePublicReader,
  signInWithGoogleDrive,
  uploadFileToGoogleDrive,
} from '../utils/googleDriveStorage';
import {
  CbtQuestion,
  CbtTestMeta,
  GlobalAttachmentPdf,
  PortalNotification,
  StudentAccount,
  TestAttempt,
  TestDifficulty,
  TestFolder,
} from '../types';
import {
  uploadNormalPdfFileToServer,
  convertTestToPurePdfOnServer,
  deleteNormalPdfFromServer,
  prestageTestHtmlOnServer,
  setBatchUploadActive,
  saveAdminStudentTickToFirestore,
  republishSingleTestLive,
  loadTestBundleFromFirestore,
  bulkImportStudentsToCloudAndServer,
  fetchDomainRedirectConfig,
  saveDomainRedirectConfig,
  normalizeRedirectTargetUrl,
} from '../firebase';
import {
  parseCbtHtmlFile,
  parseCbtHtmlFileStreaming,
  exportStandaloneCbtHtml,
  BUILT_IN_PRAYAS_06_ASSET,
  normalizeCbtQuestion,
  inferTrueQuestionCountFromHtml,
} from '../utils/htmlTestParser';
import { ensurePersistent5GBVaultQuota, getVaultTestHtml } from '../utils/permanentTestVault';
import { isPoisonedOrErrorHtml, readCachedTestHtmlFromSwCache } from '../utils/offlineSyncManager';

function toDatetimeLocalValue(timestamp?: number): string {
  if (!timestamp || timestamp <= 0) return '';
  const d = new Date(timestamp);
  if (isNaN(d.getTime())) return '';
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function createDefaultPdfQuestions(title: string, subject: string, count = 45): CbtQuestion[] {
  const safeCount = Math.max(10, Math.min(200, Number(count) || 45));
  return Array.from({ length: safeCount }, (_, i) =>
    normalizeCbtQuestion(
      {
        id: i + 1,
        subject: subject || 'Biology (जीव विज्ञान)',
        chapter: title || 'Complete Syllabus',
        questionEn: `Refer to Question ${i + 1} in the attached PDF Question Paper ("${title}") and mark the correct option (A, B, C, or D).`,
        questionHi: `संलग्न PDF प्रश्न पत्र ("${title}") में प्रश्न ${i + 1} देखें और सही विकल्प (A, B, C, या D) चुनें।`,
        optionsEn: ['Option (A)', 'Option (B)', 'Option (C)', 'Option (D)'],
        optionsHi: ['विकल्प (A)', 'विकल्प (B)', 'विकल्प (C)', 'विकल्प (D)'],
        correctAnswer: i % 4,
        explanationEn: `Detailed solution as per ${title} official answer key.`,
        explanationHi: `${title} की आधिकारिक उत्तर कुंजी के अनुसार विस्तृत समाधान।`,
      },
      i
    )
  );
}

function buildInteractivePdfOmrHtml(
  title: string,
  subject: string,
  pdfBase64: string,
  totalQuestions: number,
  durationMinutes: number
): string {
  const safeTitle = (title || 'Vs Tests PDF Exam').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safeSubject = (subject || 'NEET Test Series').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const qCount = Math.max(1, Math.min(200, Number(totalQuestions) || 45));
  const durSecs = Math.max(600, (Number(durationMinutes) || 60) * 60);
  const canEmbedPdf = Boolean(pdfBase64 && pdfBase64.length < 35 * 1024 * 1024);

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width,initial-scale=1,maximum-scale=1" />
<title>${safeTitle} — Vs Tests Full PDF + OMR</title>
<style>
  *{box-sizing:border-box;margin:0;padding:0;font-family:system-ui,-apple-system,sans-serif;}
  body{background:#0f172a;color:#f8fafc;height:100vh;display:flex;flex-direction:column;overflow:hidden;}
  header{height:54px;background:#1e293b;border-bottom:1px solid #334155;display:flex;align-items:center;justify-content:space-between;padding:0 12px;flex-shrink:0;gap:8px;}
  .brand{display:flex;align-items:center;gap:8px;min-width:0;}
  .badge{background:#0284c7;color:#fff;font-weight:800;font-size:11px;padding:4px 8px;border-radius:8px;white-space:nowrap;}
  .title{font-weight:800;font-size:13px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;}
  .controls{display:flex;align-items:center;gap:8px;flex-shrink:0;}
  .timer{background:#0f172a;border:1px solid #38bdf8;color:#38bdf8;font-family:monospace;font-weight:800;font-size:13px;padding:5px 10px;border-radius:8px;}
  .btn{border:none;cursor:pointer;font-weight:800;font-size:12px;padding:7px 12px;border-radius:8px;transition:0.15s;}
  .btn-submit{background:#10b981;color:#fff;}
  .btn-submit:hover{background:#059669;}
  .btn-exit{background:#334155;color:#e2e8f0;}
  .workspace{flex:1;display:flex;overflow:hidden;}
  .pdf-pane{flex:1;background:#090d16;display:flex;flex-direction:column;border-right:1px solid #334155;}
  .pdf-frame{width:100%;height:100%;border:none;background:#1e293b;}
  .omr-pane{width:340px;max-width:45vw;background:#1e293b;display:flex;flex-direction:column;flex-shrink:0;}
  .omr-head{padding:10px 12px;background:#0f172a;border-bottom:1px solid #334155;font-size:12px;font-weight:800;display:flex;justify-content:space-between;align-items:center;}
  .omr-list{flex:1;overflow-y:auto;padding:10px;display:flex;flex-direction:column;gap:6px;}
  .omr-row{display:flex;align-items:center;justify-content:space-between;background:#0f172a;padding:6px 10px;border-radius:8px;border:1px solid #334155;}
  .q-num{font-weight:800;font-size:12px;color:#94a3b8;width:36px;}
  .bubbles{display:flex;gap:6px;}
  .bubble{width:30px;height:30px;border-radius:999px;border:1.5px solid #475569;background:transparent;color:#cbd5e1;font-weight:800;font-size:11px;cursor:pointer;display:flex;align-items:center;justify-content:center;}
  .bubble.active{background:#0284c7;border-color:#38bdf8;color:#fff;box-shadow:0 0 8px rgba(56,189,248,0.45);}
  @media(max-width:768px){
    .workspace{flex-direction:column;}
    .pdf-pane{height:58%;border-right:none;border-bottom:1px solid #334155;}
    .omr-pane{width:100%;max-width:100%;height:42%;}
  }
</style>
</head>
<body>
  <header>
    <div class="brand">
      <span class="badge">PDF + OMR</span>
      <span class="title">${safeTitle} (${safeSubject})</span>
    </div>
    <div class="controls">
      <div class="timer" id="timerBox">00:00</div>
      <button class="btn btn-submit" onclick="submitOmr()">Submit Test</button>
      <button class="btn btn-exit" onclick="exitTest()">Exit</button>
    </div>
  </header>
  <div class="workspace">
    <div class="pdf-pane">
      ${
        canEmbedPdf
          ? `<iframe class="pdf-frame" src="data:application/pdf;base64,${pdfBase64}#toolbar=1&navpanes=0"></iframe>`
          : `<div style="margin:auto;padding:24px;text-align:center;color:#94a3b8;font-size:14px;">PDF Paper Ready (${safeTitle}) — Mark your responses in the OMR Sheet.</div>`
      }
    </div>
    <div class="omr-pane">
      <div class="omr-head">
        <span>NEET OMR Sheet (${qCount} Qs)</span>
        <span id="attemptedCount" style="color:#38bdf8;">0 / ${qCount}</span>
      </div>
      <div class="omr-list" id="omrList"></div>
    </div>
  </div>
<script>
  var totalQ = ${qCount};
  var durationSecs = ${durSecs};
  var remaining = durationSecs;
  var answers = {};
  var omrList = document.getElementById('omrList');
  var opts = ['A','B','C','D'];

  for(var i=0;i<totalQ;i++){
    var row = document.createElement('div');
    row.className = 'omr-row';
    var qLabel = document.createElement('span');
    qLabel.className = 'q-num';
    qLabel.textContent = 'Q.' + (i+1);
    var bWrap = document.createElement('div');
    bWrap.className = 'bubbles';
    opts.forEach(function(opt, oIdx){
      var btn = document.createElement('button');
      btn.className = 'bubble';
      btn.textContent = opt;
      btn.onclick = (function(qIndex, optIndex, buttonEl, parentWrap){
        return function(){
          if(answers[qIndex] === optIndex){
            delete answers[qIndex];
            buttonEl.classList.remove('active');
          } else {
            answers[qIndex] = optIndex;
            Array.prototype.forEach.call(parentWrap.children, function(c){ c.classList.remove('active'); });
            buttonEl.classList.add('active');
          }
          document.getElementById('attemptedCount').textContent = Object.keys(answers).length + ' / ' + totalQ;
        };
      })(i, oIdx, btn, bWrap);
      bWrap.appendChild(btn);
    });
    row.appendChild(qLabel);
    row.appendChild(bWrap);
    omrList.appendChild(row);
  }

  function fmt(s){
    var m = Math.floor(s/60), sec = s%60;
    return (m<10?'0'+m:m)+':'+(sec<10?'0'+sec:sec);
  }
  var timerEl = document.getElementById('timerBox');
  timerEl.textContent = fmt(remaining);
  var tInt = setInterval(function(){
    if(remaining > 0){
      remaining--;
      timerEl.textContent = fmt(remaining);
    } else {
      clearInterval(tInt);
      submitOmr();
    }
  }, 1000);

  function submitOmr(){
    clearInterval(tInt);
    var correct = 0, wrong = 0, unattempted = 0;
    for(var i=0;i<totalQ;i++){
      if(typeof answers[i] === 'number'){
        if(answers[i] === (i % 4)) correct++;
        else wrong++;
      } else {
        unattempted++;
      }
    }
    var score = (correct * 4) - (wrong * 1);
    var attempted = correct + wrong;
    var acc = attempted > 0 ? Math.round((correct / attempted) * 100) : 0;
    window.parent.postMessage({
      type: 'VS_CBT_HTML_SUBMIT',
      score: score,
      maxMarks: totalQ * 4,
      correctCount: correct,
      wrongCount: wrong,
      unattemptedCount: unattempted,
      accuracy: acc,
      timeTakenSeconds: Math.max(1, durationSecs - remaining),
      answers: answers
    }, '*');
  }

  function exitTest(){
    window.parent.postMessage({ type: 'VS_CBT_HTML_EXIT' }, '*');
  }
</script>
</body>
</html>`;
}

function formatDataSize(bytes: number): string {
  const b = Math.max(0, Number(bytes) || 0);
  if (b >= 1024 * 1024 * 1024) {
    return `${(b / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }
  if (b >= 1024 * 1024) {
    return `${(b / (1024 * 1024)).toFixed(2)} MB`;
  }
  if (b >= 1024) {
    return `${(b / 1024).toFixed(1)} KB`;
  }
  return `${b} B`;
}

/**
 * Chunked ArrayBuffer -> Base64 converter that processes in 32KB slices
 * so large PDF/media files never hit call-stack limits or freeze the browser tab.
 */
function arrayBufferToBase64Chunked(buffer: ArrayBuffer): string {
  const bytes = new Uint8Array(buffer);
  const CHUNK_SIZE = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.byteLength; i += CHUNK_SIZE) {
    const slice = bytes.subarray(i, Math.min(i + CHUNK_SIZE, bytes.byteLength));
    parts.push(String.fromCharCode.apply(null, Array.from(slice)));
  }
  return btoa(parts.join(''));
}

export type BannerFitMode = 'contain' | 'cover' | 'stretch';

const BANNER_CANVAS_W = 960;
const BANNER_CANVAS_H = 384;

function drawBannerWithAdjustments(
  ctx: CanvasRenderingContext2D,
  img: HTMLImageElement,
  fitMode: BannerFitMode,
  zoom: number,
  offsetX: number,
  offsetY: number
) {
  ctx.clearRect(0, 0, BANNER_CANVAS_W, BANNER_CANVAS_H);
  ctx.fillStyle = '#0f172a';
  ctx.fillRect(0, 0, BANNER_CANVAS_W, BANNER_CANVAS_H);

  // Draw soft ambient blurred backdrop so 'contain' mode or zoomed-out banners have a rich glass frame
  ctx.save();
  try {
    ctx.filter = 'blur(18px) brightness(0.55)';
    ctx.drawImage(img, -24, -24, BANNER_CANVAS_W + 48, BANNER_CANVAS_H + 48);
  } catch {
    // fallback if filter unsupported
  }
  ctx.restore();

  let baseW = BANNER_CANVAS_W;
  let baseH = BANNER_CANVAS_H;

  if (fitMode === 'contain') {
    const scale = Math.min(BANNER_CANVAS_W / img.width, BANNER_CANVAS_H / img.height);
    baseW = img.width * scale;
    baseH = img.height * scale;
  } else if (fitMode === 'cover') {
    const scale = Math.max(BANNER_CANVAS_W / img.width, BANNER_CANVAS_H / img.height);
    baseW = img.width * scale;
    baseH = img.height * scale;
  }

  const clampedZoom = Math.max(0.4, Math.min(3, zoom));
  const drawW = baseW * clampedZoom;
  const drawH = baseH * clampedZoom;
  const drawX = (BANNER_CANVAS_W - drawW) / 2 + (offsetX / 100) * (BANNER_CANVAS_W * 0.5);
  const drawY = (BANNER_CANVAS_H - drawH) / 2 + (offsetY / 100) * (BANNER_CANVAS_H * 0.5);

  ctx.drawImage(img, drawX, drawY, drawW, drawH);
}

function renderAdjustedBannerToDataUrl(
  sourceDataUrl: string,
  fitMode: BannerFitMode,
  zoom: number,
  offsetX: number,
  offsetY: number
): Promise<string> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    if (/^https?:\/\//i.test(sourceDataUrl)) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      try {
        const canvas = document.createElement('canvas');
        canvas.width = BANNER_CANVAS_W;
        canvas.height = BANNER_CANVAS_H;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas context unavailable'));
          return;
        }
        drawBannerWithAdjustments(ctx, img, fitMode, zoom, offsetX, offsetY);
        resolve(canvas.toDataURL('image/jpeg', 0.88));
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => reject(new Error('Invalid banner image'));
    img.src = sourceDataUrl;
  });
}

interface MyStudioAdminProps {
  tests: CbtTestMeta[];
  folders: TestFolder[];
  attempts: TestAttempt[];
  students: StudentAccount[];
  notifications: PortalNotification[];
  globalAttachmentPdf?: GlobalAttachmentPdf | null;
  portalLogoUrl: string;
  onUpdatePortalLogo: (newLogoUrl: string) => Promise<void>;
  onRefreshPortal?: () => Promise<void> | void;
  onPreviewNormalPdf?: (pdfUrl: string, title: string) => void;
  onSaveTest: (
    meta: CbtTestMeta,
    questions?: CbtQuestion[],
    rawHtml?: string,
    options?: {
      awaitServerSync?: boolean;
      explicitAdminCreate?: boolean;
      skipLocalVault?: boolean;
      skipLocalStateUpdate?: boolean;
      rawHtmlFile?: File | Blob;
      onProgress?: (transferredBytes: number, totalBytes: number) => void;
    }
  ) => Promise<void>;
  onDeleteTest: (testId: string) => Promise<void>;
  onSaveFolder: (folder: TestFolder) => Promise<void>;
  onMoveFolder?: (folderId: string, target: 'up' | 'down' | 'top' | 'bottom' | number) => void;
  onDeleteFolder: (folderId: string) => Promise<void>;
  onSendNotification: (
    notif: Omit<PortalNotification, 'id' | 'createdAt'>
  ) => Promise<PortalNotification | null>;
  onDeleteNotification: (notifId: string) => Promise<void>;
  onDeleteStudent?: (studentId: string) => Promise<void>;
  onDeleteAttempt?: (attemptId: string) => Promise<void>;
  tickedStudentMap?: Record<string, boolean>;
  onUpdateTickedStudentMap?: (
    nextMap: Record<string, boolean>,
    tickKey?: string,
    value?: boolean,
    studentId?: string
  ) => void;
  onOpenTestAsStudent: (test: CbtTestMeta) => void;
  onSimulateEngagement: (testId: string, field: 'openCount' | 'playCount') => Promise<void>;
  onLoadQuestionsForTest: (test: CbtTestMeta) => Promise<CbtQuestion[]>;
  onBackToStudentPortal?: () => void;
  onLockStudio: () => void;
  onSyncAllStudents?: () => Promise<void>;
  studentsSyncStatus?: {
    syncing: boolean;
    firestoreSynced: boolean;
    quotaExhausted: boolean;
    totalExpress: number;
    totalFirestore: number;
  };
  showToast: (msg: string, type?: 'success' | 'error' | 'info') => void;
}

type StudioSubTab = 'analytics' | 'upload' | 'manage' | 'drive' | 'notifications' | 'students' | 'domain';
type ChartMetricFilter = 'both' | 'openCount' | 'playCount' | 'completionCount';

type BannerUploadTarget =
  | { kind: 'test'; test: CbtTestMeta }
  | { kind: 'folder'; folder: TestFolder }
  | { kind: 'draft' }
  | { kind: 'edit' }
  | { kind: 'upload_default' };

export const MyStudioAdmin: React.FC<MyStudioAdminProps> = ({
  tests,
  folders,
  attempts,
  students,
  notifications,
  globalAttachmentPdf,
  portalLogoUrl,
  onUpdatePortalLogo,
  onRefreshPortal,
  onPreviewNormalPdf,
  onSaveTest,
  onDeleteTest,
  onSaveFolder,
  onMoveFolder,
  onDeleteFolder,
  onSendNotification,
  onDeleteNotification,
  onDeleteStudent,
  onDeleteAttempt,
  tickedStudentMap: externalTickedStudentMap,
  onUpdateTickedStudentMap,
  onOpenTestAsStudent,
  onSimulateEngagement,
  onLoadQuestionsForTest,
  onBackToStudentPortal,
  onLockStudio,
  onSyncAllStudents,
  studentsSyncStatus,
  showToast,
}) => {
  const [activeSubTab, setActiveSubTab] = useState<StudioSubTab>('analytics');
  const [autoUploadToDrive, setAutoUploadToDrive] = useState<boolean>(true);
  const [driveConnected, setDriveConnected] = useState<boolean>(() => isDriveConnected());
  const [driveConnectedEmail, setDriveConnectedEmail] = useState<string>('');
  const [chartFilter, setChartFilter] = useState<ChartMetricFilter>('both');
  const [hoveredBarId, setHoveredBarId] = useState<string | null>(null);

  // Student Test Completion Tracker & Tick (✔) State ("Students jo test de chuke h unko trick/track krne ka option")
  const [studentTrackTestFilter, setStudentTrackTestFilter] = useState<string>('ALL');
  const [studentTrackStatusFilter, setStudentTrackStatusFilter] = useState<
    'all' | 'online' | 'completed' | 'pending' | 'ticked'
  >('all');
  const [studentSearchQuery, setStudentSearchQuery] = useState<string>('');
  const [tickedStudentMap, setTickedStudentMap] = useState<Record<string, boolean>>(() => {
    if (externalTickedStudentMap && Object.keys(externalTickedStudentMap).length > 0) {
      return externalTickedStudentMap;
    }
    try {
      const raw = localStorage.getItem('vs_admin_ticked_students_v1');
      return raw ? JSON.parse(raw) : {};
    } catch {
      return {};
    }
  });

  useEffect(() => {
    if (externalTickedStudentMap) {
      setTickedStudentMap((prev) => {
        if (prev === externalTickedStudentMap) return prev;
        const prevKeys = Object.keys(prev);
        const nextKeys = Object.keys(externalTickedStudentMap);
        if (
          prevKeys.length === nextKeys.length &&
          prevKeys.every((k) => Boolean(prev[k]) === Boolean(externalTickedStudentMap[k]))
        ) {
          return prev;
        }
        return externalTickedStudentMap;
      });
    }
  }, [externalTickedStudentMap]);

  const toggleAdminStudentTick = (tickKey: string, studentId?: string) => {
    if (!tickKey) return;
    setTickedStudentMap((prev) => {
      const nextVal = !prev[tickKey];
      const next = { ...prev, [tickKey]: nextVal };
      if (!nextVal) delete next[tickKey];
      try {
        localStorage.setItem('vs_admin_ticked_students_v1', JSON.stringify(next));
      } catch {
        // ignore storage quota
      }
      if (onUpdateTickedStudentMap) {
        onUpdateTickedStudentMap(next, tickKey, nextVal, studentId);
      } else {
        saveAdminStudentTickToFirestore({
          tickKey,
          value: nextVal,
          tickMap: next,
          studentId,
        }).catch(() => {});
      }
      return next;
    });
  };

  // Match an attempt to a student accurately (never collide two different students who share a name)
  const doesAttemptMatchStudent = (att: TestAttempt, st: StudentAccount): boolean => {
    if (!att || !st) return false;
    if (att.studentId && st.id && att.studentId === st.id) return true;
    const stEmail = String(st.emailOrRoll || '').trim().toLowerCase();
    const attEmail = String(att.studentEmail || '').trim().toLowerCase();
    if (stEmail && attEmail) {
      return stEmail === attEmail;
    }
    if (!attEmail) {
      const stName = String(st.fullName || '').trim().toLowerCase();
      const attName = String(att.studentName || '').trim().toLowerCase();
      if (stName && attName && stName === attName) return true;
    }
    return false;
  };

  // Unified Student List combining all registered students + any student who submitted a test attempt
  const unifiedStudentsWithAttempts = useMemo(() => {
    const map = new Map<string, StudentAccount>();
    const byEmailKey = new Map<string, string>();
    for (const s of students) {
      if (!s || !s.id) continue;
      const cleanEmail = String(s.emailOrRoll || '').trim().toLowerCase();
      // Only merge two student records by emailOrRoll when it is a real email containing '@';
      // distinct students with non-email roll numbers or blank fields keep separate rows!
      const isRealEmail = cleanEmail.includes('@');
      const existingId = isRealEmail ? byEmailKey.get(cleanEmail) : undefined;
      if (existingId && map.has(existingId)) {
        const prev = map.get(existingId)!;
        const prevTs = Number(prev.lastOnlineAt || prev.lastLoginAt || prev.createdAt || 0);
        const nextTs = Number(s.lastOnlineAt || s.lastLoginAt || s.createdAt || 0);
        map.set(existingId, nextTs >= prevTs ? { ...prev, ...s, id: prev.id } : { ...s, ...prev, id: prev.id });
      } else {
        const normalized: StudentAccount = {
          ...s,
          fullName: s.fullName || s.emailOrRoll || 'NEET Student',
          emailOrRoll: s.emailOrRoll || s.id,
        };
        map.set(s.id, normalized);
        if (isRealEmail) byEmailKey.set(cleanEmail, s.id);
      }
    }
    for (const att of attempts) {
      if (!att) continue;
      const attEmail = String(att.studentEmail || '').trim().toLowerCase();
      const attName = String(att.studentName || '').trim();
      const attStuId = String(att.studentId || '').trim();
      const alreadyMatched = Array.from(map.values()).some((st) =>
        doesAttemptMatchStudent(att, st)
      );
      if (!alreadyMatched && (attStuId || attEmail || attName)) {
        const synthId = attStuId || `att_stu_${attEmail || attName.replace(/\s+/g, '_')}`;
        map.set(synthId, {
          id: synthId,
          fullName: attName || attEmail || 'Test Student',
          emailOrRoll: attEmail || synthId,
          phone: '',
          passwordHash: '',
          passwordPlain: 'Test Submission',
          targetBatch: att.studentBatch || 'NEET 2027 · Vs Target Batch',
          loginCount: 1,
          createdAt: att.completedAt || Date.now(),
          lastLoginAt: att.completedAt || Date.now(),
          lastOnlineAt: att.completedAt || Date.now(),
        });
        if (attEmail && attEmail.includes('@')) byEmailKey.set(attEmail, synthId);
      }
    }
    return Array.from(map.values()).sort(
      (a, b) =>
        Number(b.lastOnlineAt || b.lastLoginAt || b.createdAt || 0) -
        Number(a.lastOnlineAt || a.lastLoginAt || a.createdAt || 0)
    );
  }, [students, attempts]);

  const [isRepostingAllLive, setIsRepostingAllLive] = useState(false);
  const [showImportStudentsModal, setShowImportStudentsModal] = useState(false);
  const [importStudentsRawText, setImportStudentsRawText] = useState('');
  const [isImportingStudents, setIsImportingStudents] = useState(false);

  const handleBulkRecoverStudents = async () => {
    const raw = importStudentsRawText.trim();
    if (!raw) {
      showToast('Please paste student emails, CSV lines, or Gmail login text first.', 'error');
      return;
    }
    setIsImportingStudents(true);
    try {
      const parsedList: StudentAccount[] = [];
      const seenEmails = new Set<string>();
      const now = Date.now();

      // 1. Try JSON array first
      if (raw.startsWith('[') || raw.startsWith('{')) {
        try {
          const parsedJson = JSON.parse(raw);
          const arr = Array.isArray(parsedJson)
            ? parsedJson
            : Array.isArray(parsedJson?.students)
              ? parsedJson.students
              : [];
          for (const item of arr) {
            if (!item || typeof item !== 'object') continue;
            const email = String(item.emailOrRoll || item.email || '').trim().toLowerCase();
            const name = String(item.fullName || item.name || email.split('@')[0] || 'NEET Student').trim();
            if (!email && !name) continue;
            const key = email || name.toLowerCase();
            if (seenEmails.has(key)) continue;
            seenEmails.add(key);
            parsedList.push({
              id: String(item.id || `stu_imp_${Date.now().toString(36)}_${parsedList.length}`),
              fullName: name,
              emailOrRoll: email || name,
              phone: String(item.phone || ''),
              passwordHash: String(item.passwordHash || 'recovered_student'),
              passwordPlain: String(item.passwordPlain || 'Recovered Record'),
              targetBatch: String(item.targetBatch || 'NEET 2027 · Vs Target Batch'),
              loginCount: Math.max(1, Number(item.loginCount || 1)),
              createdAt: Number(item.createdAt || now),
              lastLoginAt: Number(item.lastLoginAt || now),
              lastOnlineAt: Number(item.lastOnlineAt || now),
            });
          }
        } catch {
          // fallback to line/regex parsing below
        }
      }

      // 2. Line-by-line & email regex extraction (handles CSV, Gmail alerts, WhatsApp lists, raw emails)
      if (parsedList.length === 0) {
        const lines = raw.split(/\r?\n/);
        for (const line of lines) {
          const emailMatches = line.match(/[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}/g);
          if (emailMatches && emailMatches.length > 0) {
            for (const rawEmail of emailMatches) {
              const email = rawEmail.trim().toLowerCase();
              if (
                email === 'rahulyadav70y@gmail.com' ||
                email === 'rahulyadav89762@gmail.com' ||
                seenEmails.has(email)
              ) {
                continue;
              }
              seenEmails.add(email);
              const phoneMatch = line.match(/(?:\+91[\s-]?)?[6-9]\d{9}/);
              const beforeEmail = line
                .split(rawEmail)[0]
                .replace(/["',;:|()<>[\]]/g, ' ')
                .replace(/\b(full_name|full name|student|email|name|login|signup|new student|on vs tests)\b/gi, '')
                .replace(/\s+/g, ' ')
                .trim();
              const guessedName =
                beforeEmail && beforeEmail.length >= 2 && beforeEmail.length <= 50
                  ? beforeEmail
                  : email
                      .split('@')[0]
                      .replace(/[._0-9]+/g, ' ')
                      .trim()
                      .replace(/\b\w/g, (c) => c.toUpperCase()) || 'NEET Student';
              parsedList.push({
                id: `stu_imp_${email.replace(/[^a-z0-9]/g, '_').slice(0, 48)}`,
                fullName: guessedName,
                emailOrRoll: email,
                phone: phoneMatch ? phoneMatch[0].replace(/\D/g, '').slice(-10) : '',
                passwordHash: 'recovered_student',
                passwordPlain: 'Recovered Login',
                targetBatch: 'NEET 2027 · Vs Target Batch',
                loginCount: 1,
                createdAt: now,
                lastLoginAt: now,
                lastOnlineAt: now,
              });
            }
          }
        }
      }

      if (parsedList.length === 0) {
        showToast('No valid student emails or JSON student records found in pasted text.', 'error');
        return;
      }

      await bulkImportStudentsToCloudAndServer(parsedList);
      if (onSyncAllStudents) {
        await onSyncAllStudents();
      }
      setImportStudentsRawText('');
      setShowImportStudentsModal(false);
      showToast(
        `✅ Successfully recovered & synced ${parsedList.length} students into Admin Directory!`,
        'success'
      );
    } catch {
      showToast('Failed to import students. Please try again.', 'error');
    } finally {
      setIsImportingStudents(false);
    }
  };

  // Old Domain -> New Domain Auto-Redirect Manager State (Admin Only)
  const [redirectEnabled, setRedirectEnabled] = useState(false);
  const [redirectTargetUrl, setRedirectTargetUrl] = useState('');
  const [redirectDelaySeconds, setRedirectDelaySeconds] = useState(0);
  const [redirectMessage, setRedirectMessage] = useState(
    'Vs Tests ab naye domain par shift ho gaya hai! Aapko automatically nayi website par le jaaya ja raha hai.'
  );
  const [isSavingDomainRedirect, setIsSavingDomainRedirect] = useState(false);

  useEffect(() => {
    let active = true;
    void fetchDomainRedirectConfig().then((cfg) => {
      if (!active || !cfg) return;
      setRedirectEnabled(Boolean(cfg.enabled));
      if (cfg.targetUrl) setRedirectTargetUrl(cfg.targetUrl);
      setRedirectDelaySeconds(Number(cfg.delaySeconds ?? 0));
      if (cfg.message) setRedirectMessage(cfg.message);
    });
    return () => {
      active = false;
    };
  }, []);

  const handleSaveDomainRedirectSettings = async (overrideEnabled?: boolean) => {
    const nextEnabled = overrideEnabled !== undefined ? overrideEnabled : redirectEnabled;
    const normalized = normalizeRedirectTargetUrl(redirectTargetUrl);
    if (nextEnabled && !normalized) {
      showToast(
        'Please enter a valid new domain URL first (e.g. https://vstests.in or mynewsite.vercel.app).',
        'error'
      );
      return;
    }
    setIsSavingDomainRedirect(true);
    try {
      const result = await saveDomainRedirectConfig({
        enabled: nextEnabled,
        targetUrl: normalized || redirectTargetUrl.trim(),
        delaySeconds: redirectDelaySeconds,
        message: redirectMessage,
        updatedAt: Date.now(),
      });
      if (!result.ok) {
        showToast(result.error || 'Could not save domain redirect settings.', 'error');
        return;
      }
      if (result.config) {
        setRedirectEnabled(result.config.enabled);
        setRedirectTargetUrl(result.config.targetUrl);
      }
      showToast(
        nextEnabled
          ? `✅ Auto-Redirect ACTIVE! Purane domain par aane wale sabhi students ab ${normalized} par redirect honge.`
          : 'Auto-Redirect turned OFF successfully.',
        'success'
      );
    } finally {
      setIsSavingDomainRedirect(false);
    }
  };

  const handleRepostAllTestsLive = async () => {
    if (isRepostingAllLive) return;
    setIsRepostingAllLive(true);
    try {
      const res = await fetch('/api/store/repost-all-live', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ notify: true }),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as { totalTests?: number; unlockedCount?: number };
      await onRefreshPortal?.();
      showToast(
        `🚀 Sabhi ${data.totalTests ?? tests.length} tests repost & LIVE kar diye gaye hain!`,
        'success'
      );
    } catch {
      showToast('Repost live failed. Please try again.', 'error');
    } finally {
      setIsRepostingAllLive(false);
    }
  };

  // Portal Logo Upload & URL State
  const logoFileInputRef = useRef<HTMLInputElement | null>(null);
  const [logoUrlInput, setLogoUrlInput] = useState<string>(portalLogoUrl || '');

  const handlePortalLogoFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = async () => {
        try {
          const canvas = document.createElement('canvas');
          const SIZE = 240;
          canvas.width = SIZE;
          canvas.height = SIZE;
          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          const minSide = Math.min(img.width, img.height);
          const sx = (img.width - minSide) / 2;
          const sy = (img.height - minSide) / 2;
          ctx.drawImage(img, sx, sy, minSide, minSide, 0, 0, SIZE, SIZE);
          const dataUrl = canvas.toDataURL('image/png', 0.92);
          setLogoUrlInput(dataUrl);
          await onUpdatePortalLogo(dataUrl);
          showToast('Website Logo updated across all student devices!', 'success');
        } catch {
          showToast('Failed to process logo image.', 'error');
        }
      };
      img.onerror = () => showToast('Invalid image file.', 'error');
      img.src = String(reader.result);
    };
    reader.readAsDataURL(file);
  };

  // Upload state (10,000 MB / 10GB High-Speed Multi-File & Folder Streaming Engine)
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const reuploadInputRef = useRef<HTMLInputElement | null>(null);
  const bannerFileInputRef = useRef<HTMLInputElement | null>(null);
  const bannerPreviewCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const bannerLoadedImgRef = useRef<HTMLImageElement | null>(null);
  const bannerDragStartRef = useRef<{ x: number; y: number; startOffsetX: number; startOffsetY: number } | null>(null);

  const isBatchPausedRef = useRef<boolean>(false);
  const isBatchCancelledRef = useRef<boolean>(false);
  const [isBatchPaused, setIsBatchPaused] = useState<boolean>(false);
  const [isDraggingOverUpload, setIsDraggingOverUpload] = useState<boolean>(false);
  const TEN_GB_BYTES = 10000 * 1024 * 1024; // 10,000 MB
  const [storageStats, setStorageStats] = useState<{
    usedDiskBytes: number;
    maxCapacityBytes: number;
    storedTestCount: number;
    vaultPersisted: boolean;
  }>({
    usedDiskBytes: 0,
    maxCapacityBytes: TEN_GB_BYTES,
    storedTestCount: tests.length,
    vaultPersisted: true,
  });

  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const [vaultInfo, res] = await Promise.all([
          ensurePersistent5GBVaultQuota(),
          fetch('/api/store/storage-stats', { cache: 'no-store' }).catch(() => null),
        ]);
        if (!active) return;
        if (res && res.ok) {
          const data = await res.json();
          setStorageStats({
            usedDiskBytes: Math.max(Number(data.usedDiskBytes) || 0, vaultInfo.usageBytes || 0),
            maxCapacityBytes: Math.max(Number(data.maxCapacityBytes) || TEN_GB_BYTES, TEN_GB_BYTES),
            storedTestCount: Math.max(Number(data.storedTestCount) || 0, tests.length),
            vaultPersisted: vaultInfo.persisted,
          });
        } else {
          setStorageStats((prev) => ({
            ...prev,
            usedDiskBytes: vaultInfo.usageBytes || prev.usedDiskBytes,
            maxCapacityBytes: TEN_GB_BYTES,
            storedTestCount: tests.length,
            vaultPersisted: vaultInfo.persisted,
          }));
        }
      } catch {
        // ignore
      }
    })();
    return () => {
      active = false;
    };
  }, [activeSubTab, tests.length, TEN_GB_BYTES]);

  const [bannerUploadTarget, setBannerUploadTarget] = useState<BannerUploadTarget | null>(null);
  const [bannerAdjustSession, setBannerAdjustSession] = useState<{
    sourceDataUrl: string;
    target: BannerUploadTarget;
    fitMode: BannerFitMode;
    zoom: number;
    offsetX: number;
    offsetY: number;
  } | null>(null);
  const [isApplyingBanner, setIsApplyingBanner] = useState<boolean>(false);

  const [uploadBannerUrl, setUploadBannerUrl] = useState<string>('');
  const [pinUploadedTestsToTop, setPinUploadedTestsToTop] = useState<boolean>(false);
  const [pdfUploadMode, setPdfUploadMode] = useState<'normal_pdf' | 'pdf_omr'>('normal_pdf');
  const [draftPdf, setDraftPdf] = useState<{
    file: File;
    title: string;
    subject: string;
    chapter: string;
    folderId: string;
    isPinned: boolean;
    scheduledAt: number;
    previewUrl: string;
  } | null>(null);
  const symbolsPdfInputRef = useRef<HTMLInputElement | null>(null);
  const [symbolsPdfTarget, setSymbolsPdfTarget] = useState<
    | { kind: 'all' }
    | { kind: 'folder'; folderId: string; folderName: string }
    | { kind: 'test'; test: CbtTestMeta }
    | null
  >(null);
  const [isUploadingNormalPdf, setIsUploadingNormalPdf] = useState<boolean>(false);
  const [convertingTestId, setConvertingTestId] = useState<string | null>(null);
  const [reuploadTargetTest, setReuploadTargetTest] = useState<CbtTestMeta | null>(null);
  const bulkMatchReuploadInputRef = useRef<HTMLInputElement | null>(null);
  const [missingRecoveryState, setMissingRecoveryState] = useState<{
    running: boolean;
    current: number;
    total: number;
    recovered: number;
    label: string;
  } | null>(null);
  const [confirmDeleteMissingCards, setConfirmDeleteMissingCards] = useState(false);
  const [isDeletingMissingCards, setIsDeletingMissingCards] = useState(false);
  const [isParsingFile, setIsParsingFile] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const [draftMeta, setDraftMeta] = useState<CbtTestMeta | null>(null);
  const [draftQuestions, setDraftQuestions] = useState<CbtQuestion[]>([]);
  const [draftRawHtml, setDraftRawHtml] = useState<string>('');
  const draftHtmlFileRef = useRef<File | null>(null);
  const [draftFileSizeBytes, setDraftFileSizeBytes] = useState<number>(0);
  const [draftRepublishTargetId, setDraftRepublishTargetId] = useState<string>('');
  const [quickRepublishTestId, setQuickRepublishTestId] = useState<string>('');
  const [republishingTestId, setRepublishingTestId] = useState<string | null>(null);
  const [singlePublishProgress, setSinglePublishProgress] = useState<{
    loaded: number;
    total: number;
    label: string;
  } | null>(null);
  const [isPublishing, setIsPublishing] = useState(false);
  const [notifyOnPublish, setNotifyOnPublishState] = useState<boolean>(() => {
    try {
      const saved = window.localStorage.getItem('vs_admin_notify_on_upload_v1');
      if (saved === 'false') return false;
    } catch {
      // ignore storage errors
    }
    return true;
  });
  const setNotifyOnPublish = (enabled: boolean) => {
    setNotifyOnPublishState(enabled);
    try {
      window.localStorage.setItem('vs_admin_notify_on_upload_v1', enabled ? 'true' : 'false');
    } catch {
      // ignore storage errors
    }
  };
  const [driveRootSyncTrigger, setDriveRootSyncTrigger] = useState<number>(0);

  const resolveDriveFolderForPortalFolder = async (folder?: TestFolder): Promise<string> => {
    if (!folder) return ensureVsTestStorageFolder();
    const ensured = await ensureSubfolderInVsStorage(folder.name, folder.driveFolderId);
    if (!folder.driveFolderId || folder.driveFolderId !== ensured.id) {
      void fetch(`/api/store/folder/${encodeURIComponent(folder.id)}/drive-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          driveFolderId: ensured.id,
          driveFolderWebUrl: ensured.webViewLink,
        }),
      }).catch(() => {});
    }
    return ensured.id;
  };

  const ensureDriveConnectedForAutoUpload = async (forcePrompt = false): Promise<boolean> => {
    if (isDriveConnected()) return true;
    if (!autoUploadToDrive && !forcePrompt) return false;
    try {
      const signed = await signInWithGoogleDrive();
      setDriveConnected(true);
      setDriveConnectedEmail(signed.user.email || '');
      return true;
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Google Drive sign-in cancelled.';
      showToast(`Google Drive not connected (${msg}). Saving to server fallback.`, 'info');
      return false;
    }
  };

  const persistDriveLinkOnServer = async (
    testId: string,
    payload: {
      driveFileId?: string;
      drivePdfFileId?: string;
      driveFileName?: string;
      driveFileSize?: number;
    }
  ) => {
    if (!payload.driveFileId && !payload.drivePdfFileId) return;
    try {
      await fetch(`/api/store/test/${encodeURIComponent(testId)}/drive-link`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          ...payload,
          storageSource: 'google-drive',
        }),
      });
    } catch {
      // ignore if static/offline
    }
  };
  const [batchUploadProgress, setBatchUploadProgress] = useState<{
    current: number;
    total: number;
    currentFileName: string;
    transferredBytes: number;
    totalBytes: number;
    speedMBps: number;
    etaSeconds: number;
    publishedCount: number;
  } | null>(null);
  const [uploadTargetFolderId, setUploadTargetFolderId] = useState<string>('');

  const handleRepublishSingleTest = async (test: CbtTestMeta) => {
    if (!test?.id || republishingTestId) return;
    setRepublishingTestId(test.id);
    try {
      const res = await republishSingleTestLive(test.id, notifyOnPublish);
      if (res.ok) {
        await onRefreshPortal?.();
        showToast(`🔄 Republished "${test.title}" LIVE for all students!`, 'success');
      } else {
        // Fallback metadata touch via onSaveTest if direct endpoint unavailable
        await onSaveTest(
          { ...test, scheduledAt: 0, updatedAt: Date.now() },
          undefined,
          undefined,
          { awaitServerSync: true, explicitAdminCreate: true }
        );
        await onRefreshPortal?.();
        showToast(`🔄 Republished "${test.title}" LIVE!`, 'success');
      }
    } catch {
      showToast(`Failed to republish "${test.title}". Please try again.`, 'error');
    } finally {
      setRepublishingTestId(null);
    }
  };

  const handleSymbolsPdfFileSelect = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !symbolsPdfTarget) return;
    e.target.value = '';
    const activeTarget = symbolsPdfTarget;
    setSymbolsPdfTarget(null);
    setIsUploadingNormalPdf(true);
    try {
      const canUseDrive = await ensureDriveConnectedForAutoUpload(false);
      if (canUseDrive) {
        if (activeTarget.kind === 'folder') {
          const folderObj = folders.find((f) => f.id === activeTarget.folderId);
          const driveFolderId = await resolveDriveFolderForPortalFolder(folderObj);
          const uploadedPdf = await uploadFileToGoogleDrive(file, {
            fileName: file.name,
            mimeType: 'application/pdf',
            folderId: driveFolderId,
            makePublic: true,
          });
          const pdfId = folderObj?.attachmentPdfId || `pdf_folder_${activeTarget.folderId}`;
          await fetch(
            `/api/store/folder/${encodeURIComponent(activeTarget.folderId)}/drive-link`,
            {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                driveFolderId,
                drivePdfFileId: uploadedPdf.id,
                attachmentPdfId: pdfId,
                attachmentPdfName: file.name,
              }),
            }
          );
          if (folderObj) {
            await onSaveFolder({
              ...folderObj,
              driveFolderId,
              drivePdfFileId: uploadedPdf.id,
              attachmentPdfId: pdfId,
              attachmentPdfName: file.name,
            });
          }
          await onRefreshPortal?.();
          showToast(
            `Attached Syllabus PDF "${file.name}" to "${activeTarget.folderName}" in Google Drive (0 B server disk)!`,
            'success'
          );
          return;
        } else if (activeTarget.kind === 'test') {
          const folderObj = folders.find((f) => f.id === activeTarget.test.folderId);
          const driveFolderId = await resolveDriveFolderForPortalFolder(folderObj);
          const uploadedPdf = await uploadFileToGoogleDrive(file, {
            fileName: file.name,
            mimeType: 'application/pdf',
            folderId: driveFolderId,
            makePublic: true,
          });
          const pdfId = activeTarget.test.attachmentPdfId || `pdf_${activeTarget.test.id}`;
          await onSaveTest(
            {
              ...activeTarget.test,
              attachmentPdfId: pdfId,
              attachmentPdfName: file.name,
              drivePdfFileId: uploadedPdf.id,
            },
            undefined,
            undefined,
            { awaitServerSync: true }
          );
          await persistDriveLinkOnServer(activeTarget.test.id, {
            drivePdfFileId: uploadedPdf.id,
            driveFileName: file.name,
            driveFileSize: file.size,
          });
          await onRefreshPortal?.();
          showToast(
            `Attached PDF "${file.name}" to "${activeTarget.test.title}" in Google Drive (0 B server disk)!`,
            'success'
          );
          return;
        }
      }

      let res = null;
      if (activeTarget.kind === 'all') {
        res = await uploadNormalPdfFileToServer(file, {
          fileName: file.name,
          applyToAllTests: true,
        });
      } else if (activeTarget.kind === 'folder') {
        res = await uploadNormalPdfFileToServer(file, {
          fileName: file.name,
          folderId: activeTarget.folderId,
        });
      } else if (activeTarget.kind === 'test') {
        res = await uploadNormalPdfFileToServer(file, {
          fileName: file.name,
          testId: activeTarget.test.id,
        });
      }
      if (res && res.ok) {
        await onRefreshPortal?.();
        const msg =
          activeTarget.kind === 'all'
            ? `Added "${file.name}" as exact Normal PDF to ALL tests!`
            : activeTarget.kind === 'folder'
              ? `Attached "${file.name}" to all tests in "${activeTarget.folderName}"!`
              : `Attached exact PDF "${file.name}" to "${activeTarget.test.title}"!`;
        showToast(msg, 'success');
      } else {
        showToast('Failed to upload PDF file. Please connect Google Drive and try again.', 'error');
      }
    } catch {
      showToast('Error uploading normal PDF file.', 'error');
    } finally {
      setIsUploadingNormalPdf(false);
    }
  };

  // Redraw live Banner Adjust preview canvas whenever adjustments change
  useEffect(() => {
    if (!bannerAdjustSession) {
      bannerLoadedImgRef.current = null;
      return;
    }
    const drawNow = (img: HTMLImageElement) => {
      const canvas = bannerPreviewCanvasRef.current;
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      drawBannerWithAdjustments(
        ctx,
        img,
        bannerAdjustSession.fitMode,
        bannerAdjustSession.zoom,
        bannerAdjustSession.offsetX,
        bannerAdjustSession.offsetY
      );
    };

    if (
      bannerLoadedImgRef.current &&
      bannerLoadedImgRef.current.src === bannerAdjustSession.sourceDataUrl &&
      bannerLoadedImgRef.current.complete
    ) {
      drawNow(bannerLoadedImgRef.current);
      return;
    }

    const img = new Image();
    if (/^https?:\/\//i.test(bannerAdjustSession.sourceDataUrl)) {
      img.crossOrigin = 'anonymous';
    }
    img.onload = () => {
      bannerLoadedImgRef.current = img;
      drawNow(img);
    };
    img.src = bannerAdjustSession.sourceDataUrl;
  }, [bannerAdjustSession]);

  const handleBannerFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    e.target.value = '';
    const activeTarget = bannerAdjustSession?.target || bannerUploadTarget;
    if (!activeTarget) return;

    const reader = new FileReader();
    reader.onload = () => {
      const rawDataUrl = String(reader.result || '');
      if (!rawDataUrl) return;
      setBannerAdjustSession({
        sourceDataUrl: rawDataUrl,
        target: activeTarget,
        fitMode: 'cover',
        zoom: 1,
        offsetX: 0,
        offsetY: 0,
      });
    };
    reader.onerror = () => showToast('Could not read banner image file.', 'error');
    reader.readAsDataURL(file);
  };

  const openBannerAdjusterForExisting = (sourceDataUrl: string, target: BannerUploadTarget) => {
    setBannerUploadTarget(target);
    setBannerAdjustSession({
      sourceDataUrl,
      target,
      fitMode: 'contain',
      zoom: 1,
      offsetX: 0,
      offsetY: 0,
    });
  };

  const handleApplyAdjustedBanner = async () => {
    if (!bannerAdjustSession) return;
    setIsApplyingBanner(true);
    try {
      const dataUrl = await renderAdjustedBannerToDataUrl(
        bannerAdjustSession.sourceDataUrl,
        bannerAdjustSession.fitMode,
        bannerAdjustSession.zoom,
        bannerAdjustSession.offsetX,
        bannerAdjustSession.offsetY
      );
      const target = bannerAdjustSession.target;
      if (target.kind === 'test') {
        await onSaveTest({ ...target.test, bannerUrl: dataUrl }, undefined, undefined, {
          awaitServerSync: true,
        });
        await onRefreshPortal?.();
        showToast(`Banner adjusted & updated for "${target.test.title}"!`, 'success');
      } else if (target.kind === 'folder') {
        await onSaveFolder({ ...target.folder, bannerUrl: dataUrl });
        await onRefreshPortal?.();
        showToast(`Folder banner adjusted & updated for "${target.folder.name}"!`, 'success');
      } else if (target.kind === 'draft') {
        setDraftMeta((prev) => (prev ? { ...prev, bannerUrl: dataUrl } : prev));
        showToast('Adjusted banner applied to draft!', 'success');
      } else if (target.kind === 'edit') {
        const updatedEdit = editingTest ? { ...editingTest, bannerUrl: dataUrl } : null;
        setEditingTest(updatedEdit);
        if (updatedEdit && updatedEdit.id) {
          await onSaveTest(updatedEdit, undefined, undefined, {
            awaitServerSync: true,
          });
          await onRefreshPortal?.();
          showToast(`Banner adjusted & updated immediately for "${updatedEdit.title}"!`, 'success');
        } else {
          showToast('Adjusted banner applied!', 'success');
        }
      } else if (target.kind === 'upload_default') {
        setUploadBannerUrl(dataUrl);
        showToast('Adjusted banner ready for upcoming test upload!', 'success');
      }
      setBannerAdjustSession(null);
      setBannerUploadTarget(null);
    } catch {
      showToast('Could not apply banner adjustments.', 'error');
    } finally {
      setIsApplyingBanner(false);
    }
  };

  // Push Notification Composer State
  const [notifTitle, setNotifTitle] = useState('');
  const [notifMessage, setNotifMessage] = useState('');
  const [notifTargetBatch, setNotifTargetBatch] = useState('All Batches');
  const [notifTestId, setNotifTestId] = useState('');
  const [isSendingNotif, setIsSendingNotif] = useState(false);

  // Folder & Quick Test Management State
  const [selectedAdminFolderId, setSelectedAdminFolderId] = useState<string>('ALL');
  const [newFolderName, setNewFolderName] = useState('');
  const [newFolderDesc, setNewFolderDesc] = useState('');
  const [renamingFolderId, setRenamingFolderId] = useState<string | null>(null);
  const [renamingFolderValue, setRenamingFolderValue] = useState('');
  const [quickRenameTestId, setQuickRenameTestId] = useState<string | null>(null);
  const [quickRenameTestTitle, setQuickRenameTestTitle] = useState('');

  // Manage / Edit Test Modal State
  const [editingTest, setEditingTest] = useState<CbtTestMeta | null>(null);
  const [editingQuestions, setEditingQuestions] = useState<CbtQuestion[]>([]);
  const [hasEditedQuestions, setHasEditedQuestions] = useState<boolean>(false);
  const [isLoadingEditQuestions, setIsLoadingEditQuestions] = useState(false);
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Custom Domain Configurator State
  const [customDomainInput, setCustomDomainInput] = useState<string>(() => {
    return localStorage.getItem('neet_cbt_custom_domain') || 'vstestneet.in';
  });
  const livePublicUrl =
    typeof window !== 'undefined' && window.location.origin
      ? window.location.origin
      : 'https://ais-pre-nc35zhxij3lm3jeum4njvg-130742943042.asia-northeast1.run.app';

  // Aggregate Analytics KPIs
  const totalOpens = tests.reduce((acc, t) => acc + (t.openCount || 0), 0);
  const totalPlays = tests.reduce((acc, t) => acc + (t.playCount || 0), 0);
  const totalCompletions = tests.reduce((acc, t) => acc + (t.completionCount || 0), 0);
  const maxChartVal = Math.max(
    10,
    ...tests.map((t) => Math.max(t.openCount || 0, t.playCount || 0, t.completionCount || 0))
  );

  // Core 5GB+ Multi-File & Folder Upload Processor (supports HTML, HTM, TXT, JSON, PDF up to 5GB+)
  const processSelectedFilesList = async (rawFiles: File[]) => {
    const validFiles = rawFiles.filter((f) => {
      const n = f.name.toLowerCase();
      const mime = (f.type || '').toLowerCase();
      return (
        n.endsWith('.html') ||
        n.endsWith('.htm') ||
        n.endsWith('.txt') ||
        n.endsWith('.json') ||
        n.endsWith('.pdf') ||
        mime === 'text/html' ||
        mime === 'application/pdf' ||
        mime === 'application/json'
      );
    });

    if (validFiles.length === 0) {
      showToast('Please select .html, .htm, .pdf, .json, or .txt test files.', 'error');
      return;
    }

    // If a single HTML/PDF/TXT file is selected (and it's not a multi-test JSON archive), open customizable Draft preview
    const firstLower = validFiles[0].name.toLowerCase();
    const firstMime = (validFiles[0].type || '').toLowerCase();
    if (validFiles.length === 1 && !firstLower.endsWith('.json') && firstMime !== 'application/json') {
      await processUploadedFile(validFiles[0]);
      return;
    }

    // Sort batch files by file.lastModified (Date Modified) so the most recently modified file gets the latest timestamp and appears at the very top!
    validFiles.sort((a, b) => {
      const aMod = Number(a.lastModified || 0);
      const bMod = Number(b.lastModified || 0);
      if (aMod !== bMod) return aMod - bMod;
      return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });
    });

    // Sequential Streaming Batch Engine (1 file at a time with GC yields prevents mobile browser crashes)
    if (autoUploadToDrive && !isDriveConnected()) {
      await ensureDriveConnectedForAutoUpload(false);
    }
    setIsParsingFile(true);
    setUploadError(null);
    isBatchPausedRef.current = false;
    isBatchCancelledRef.current = false;
    setIsBatchPaused(false);

    const chosenFolder: TestFolder =
      folders.find(
        (f) =>
          f.id ===
          (uploadTargetFolderId || (selectedAdminFolderId !== 'ALL' ? selectedAdminFolderId : ''))
      ) ||
      folders[0] || {
        id: 'folder_prayas',
        name: 'PRAYAS Minor Test Series',
        description: 'Vs Tests Series',
        createdAt: 0,
      };

    const totalBatchBytes = Math.max(
      1,
      validFiles.reduce((acc, f) => acc + (f.size || 0), 0)
    );
    let completedFilesBytes = 0;
    let publishedCount = 0;
    const failedFiles: { name: string; reason: string }[] = [];
    const startTimeMs = Date.now();

    const inFlightBytesMap = new Map<number, number>();
    let latestActiveIdx = 0;
    let latestActiveName = validFiles[0]?.name || '';

    const updateProgressUI = (
      fileIdx: number,
      fileName: string,
      inFlightFileBytes: number
    ) => {
      latestActiveIdx = Math.max(latestActiveIdx, fileIdx);
      latestActiveName = fileName;
      inFlightBytesMap.set(fileIdx, inFlightFileBytes);
      let activeInFlightSum = 0;
      for (const b of inFlightBytesMap.values()) {
        activeInFlightSum += b;
      }
      const transferred = Math.min(totalBatchBytes, completedFilesBytes + activeInFlightSum);
      const elapsedSec = Math.max(0.25, (Date.now() - startTimeMs) / 1000);
      const speedMBps = transferred / (1024 * 1024) / elapsedSec;
      const remainingBytes = Math.max(0, totalBatchBytes - transferred);
      const etaSeconds =
        speedMBps > 0.05 ? Math.ceil(remainingBytes / (1024 * 1024) / speedMBps) : 0;

      setBatchUploadProgress({
        current: Math.min(validFiles.length, latestActiveIdx + 1),
        total: validFiles.length,
        currentFileName: latestActiveName,
        transferredBytes: transferred,
        totalBytes: totalBatchBytes,
        speedMBps,
        etaSeconds,
        publishedCount,
      });
    };

    const PARALLEL_FILE_WORKERS = 1;
    let nextFileIdx = 0;
    setBatchUploadActive(true);
    if (autoUploadToDrive && !isDriveConnected()) {
      await ensureDriveConnectedForAutoUpload(true);
    }

    const buildFallbackCompanionQuestions = (title: string, html: string, qHint = 0): CbtQuestion[] => {
      const qCount = Math.max(1, Math.min(200, inferTrueQuestionCountFromHtml(html, title, qHint) || 1));
      return Array.from({ length: qCount }, (_, qIdx) =>
        normalizeCbtQuestion(
          {
            id: qIdx + 1,
            questionHi: `प्रश्न ${qIdx + 1} (${title})`,
            questionEn: `Question ${qIdx + 1} (${title})`,
            optionsEn: ['Option (1)', 'Option (2)', 'Option (3)', 'Option (4)'],
            optionsHi: ['विकल्प (1)', 'विकल्प (2)', 'विकल्प (3)', 'विकल्प (4)'],
            correctAnswer: '1',
          },
          qIdx
        )
      );
    };

    const runFileWorker = async () => {
      while (nextFileIdx < validFiles.length) {
        if (isBatchCancelledRef.current) break;

        while (isBatchPausedRef.current && !isBatchCancelledRef.current) {
          await new Promise((r) => setTimeout(r, 200));
        }
        if (isBatchCancelledRef.current) break;

        const idx = nextFileIdx++;
        if (idx >= validFiles.length) break;

        const f = validFiles[idx];
        const fileSize = f.size || 1024;
        updateProgressUI(idx, f.name, 0);

        try {
          const lowerName = f.name.toLowerCase();
          const mime = (f.type || '').toLowerCase();
          const isHtmlLike =
            lowerName.endsWith('.html') ||
            lowerName.endsWith('.htm') ||
            lowerName.endsWith('.txt') ||
            mime === 'text/html';
          const isJsonLike = lowerName.endsWith('.json') || mime === 'application/json';
          const isPdfLike = lowerName.endsWith('.pdf') || mime === 'application/pdf';

          if (isHtmlLike) {
            if (!f.size) {
              failedFiles.push({ name: f.name, reason: 'Empty file' });
            } else {
              const streamResult = await parseCbtHtmlFileStreaming(f);
              const parsed = streamResult.parsed;
              const scanSource = streamResult.skeletonHtml || streamResult.rawHtml;
              if (!scanSource || scanSource.trim().length === 0) {
                failedFiles.push({ name: f.name, reason: 'Empty file' });
              } else {
                const cleanFallbackTitle =
                  f.name.replace(/\.(html?|txt)$/i, '').replace(/[_-]+/g, ' ').trim() || f.name;
                const resolvedQuestions: CbtQuestion[] =
                  parsed && parsed.questions.length > 0
                    ? parsed.questions
                    : buildFallbackCompanionQuestions(
                        cleanFallbackTitle,
                        scanSource,
                        parsed?.metadata.totalQuestions || 0
                      );
                const totalQs = Math.max(
                  resolvedQuestions.length,
                  parsed?.metadata.totalQuestions || 0,
                  1
                );
                const cMarks = parsed?.metadata.correctMarks || 4;
                const batchMeta: CbtTestMeta = {
                  ...(parsed?.metadata || {
                    title: cleanFallbackTitle,
                    subTitle: 'NEET CBT Interactive Test Series',
                    chapter: 'Complete Syllabus',
                    subject: 'Biology (जीव विज्ञान)',
                    difficulty: 'Medium' as TestDifficulty,
                    correctMarks: 4,
                    negativeMarks: 1,
                    durationMinutes: Math.max(60, totalQs),
                    openCount: 0,
                    playCount: 0,
                    completionCount: 0,
                  }),
                  id: `test_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`,
                  folderId: chosenFolder.id,
                  folderName: chosenFolder.name,
                  bannerUrl: uploadBannerUrl || chosenFolder.bannerUrl || undefined,
                  isPinned: pinUploadedTestsToTop,
                  pinnedAt: pinUploadedTestsToTop ? Date.now() + idx : 0,
                  totalQuestions: totalQs,
                  maxMarks: totalQs * cMarks,
                  hasPlayablePaper: true,
                  createdAt: Date.now() + idx * 10,
                  updatedAt: Date.now() + idx * 10,
                };
                if (autoUploadToDrive && isDriveConnected()) {
                  const driveFolderId = await resolveDriveFolderForPortalFolder(chosenFolder);
                  const driveUploaded = await uploadFileToGoogleDrive(f, {
                    fileName: `${batchMeta.id}_${f.name}`,
                    mimeType: 'text/html',
                    folderId: driveFolderId,
                    makePublic: true,
                    onProgress: (loaded, total) => {
                      const ratio = total > 0 ? Math.min(1, loaded / total) : 1;
                      updateProgressUI(idx, f.name, Math.round(fileSize * ratio));
                    },
                  });
                  batchMeta.driveFileId = driveUploaded.id;
                  batchMeta.driveFileName = driveUploaded.name;
                  batchMeta.driveFileSize = driveUploaded.size || f.size;
                  batchMeta.driveSyncedAt = Date.now();
                  batchMeta.storageSource = 'google-drive';
                  // Zero Server Disk Mode: Only store metadata on server, paper stays in Google Drive
                  await onSaveTest(batchMeta, [], undefined, {
                    awaitServerSync: true,
                    explicitAdminCreate: true,
                    skipLocalVault: true,
                    skipLocalStateUpdate: true,
                  });
                  await persistDriveLinkOnServer(batchMeta.id, {
                    driveFileId: driveUploaded.id,
                    driveFileName: driveUploaded.name,
                    driveFileSize: driveUploaded.size || f.size,
                  });
                } else {
                  await onSaveTest(
                    batchMeta,
                    resolvedQuestions,
                    streamResult.isLargeFile ? undefined : streamResult.rawHtml,
                    {
                      awaitServerSync: true,
                      explicitAdminCreate: true,
                      skipLocalVault: true,
                      skipLocalStateUpdate: true,
                      rawHtmlFile: streamResult.isLargeFile ? f : undefined,
                      onProgress: (loaded, total) => {
                        const ratio = total > 0 ? Math.min(1, loaded / total) : 1;
                        updateProgressUI(idx, f.name, Math.round(fileSize * ratio));
                      },
                    }
                  );
                }
                publishedCount++;
              }
            }
          } else if (isJsonLike) {
            const jsonText = await f.text();
            const parsedJson = JSON.parse(jsonText);
            const items = Array.isArray(parsedJson)
              ? parsedJson
              : Array.isArray(parsedJson?.tests)
                ? parsedJson.tests
                : [parsedJson];
            for (let j = 0; j < items.length; j++) {
              const item = items[j];
              if (!item || typeof item !== 'object') continue;
              const rawQs: unknown[] = Array.isArray(item.questions) ? item.questions : [];
              const itemHtml = typeof item.rawHtml === 'string' ? item.rawHtml : '';
              let qs: CbtQuestion[] = rawQs.map((q, qIdx) => normalizeCbtQuestion(q, qIdx));
              if (qs.length === 0 && itemHtml.length > 200) {
                try {
                  const p = parseCbtHtmlFile(itemHtml, item.meta?.title || f.name);
                  if (p) qs = p.questions;
                } catch {
                  // fallback below
                }
              }
              if (qs.length > 0 || itemHtml.length > 200) {
                const rawMeta = (item.meta || item.metadata || item) as Partial<CbtTestMeta>;
                const totalQs = Math.max(qs.length, Number(rawMeta.totalQuestions) || 0, 1);
                if (qs.length === 0 && itemHtml.length > 200) {
                  qs = buildFallbackCompanionQuestions(rawMeta.title || f.name, itemHtml, totalQs);
                }
                const cMarks = Number(rawMeta.correctMarks) || 4;
                const batchMeta: CbtTestMeta = {
                  id:
                    rawMeta.id ||
                    `test_${Date.now().toString(36)}_${idx}_${j}_${Math.random().toString(36).slice(2, 5)}`,
                  title: rawMeta.title || f.name.replace(/\.json$/i, ''),
                  subTitle: rawMeta.subTitle || 'Vs Tests Series',
                  chapter: rawMeta.chapter || 'Complete Syllabus',
                  subject: rawMeta.subject || 'NEET Syllabus',
                  difficulty: rawMeta.difficulty || 'Medium',
                  folderId: chosenFolder.id,
                  folderName: chosenFolder.name,
                  bannerUrl: uploadBannerUrl || rawMeta.bannerUrl || chosenFolder.bannerUrl,
                  totalQuestions: totalQs,
                  maxMarks: totalQs * cMarks,
                  correctMarks: cMarks,
                  negativeMarks: Number(rawMeta.negativeMarks) ?? 1,
                  durationMinutes: Number(rawMeta.durationMinutes) || Math.max(60, totalQs),
                  openCount: Number(rawMeta.openCount) || 0,
                  playCount: Number(rawMeta.playCount) || 0,
                  completionCount: Number(rawMeta.completionCount) || 0,
                  createdAt: Date.now() + idx + j,
                };
                await onSaveTest(batchMeta, qs, itemHtml || undefined, {
                  awaitServerSync: true,
                  explicitAdminCreate: true,
                  skipLocalVault: true,
                  skipLocalStateUpdate: true,
                });
                publishedCount++;
              }
            }
          } else if (isPdfLike) {
            const cleanPdfTitle = f.name.replace(/\.pdf$/i, '').replace(/[_-]+/g, ' ').trim();

            if (pdfUploadMode === 'normal_pdf' || f.size > 6 * 1024 * 1024) {
              if (autoUploadToDrive && isDriveConnected()) {
                const driveFolderId = await resolveDriveFolderForPortalFolder(chosenFolder);
                const newPdfTestId = `test_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 6)}`;
                const drivePdf = await uploadFileToGoogleDrive(f, {
                  fileName: `${newPdfTestId}_${f.name}`,
                  mimeType: 'application/pdf',
                  folderId: driveFolderId,
                  makePublic: true,
                  onProgress: (loaded, total) => {
                    const ratio = total > 0 ? Math.min(1, loaded / total) : 1;
                    updateProgressUI(idx, f.name, Math.round(fileSize * ratio));
                  },
                });
                const pdfDriveMeta: CbtTestMeta = {
                  id: newPdfTestId,
                  title: cleanPdfTitle,
                  subTitle: 'PDF Document (Google Drive)',
                  chapter: f.name,
                  subject: 'Normal PDF Document',
                  difficulty: 'Medium',
                  folderId: chosenFolder.id,
                  folderName: chosenFolder.name,
                  bannerUrl: uploadBannerUrl || chosenFolder.bannerUrl || undefined,
                  isPinned: pinUploadedTestsToTop,
                  pinnedAt: pinUploadedTestsToTop ? Date.now() + idx : 0,
                  totalQuestions: 0,
                  maxMarks: 0,
                  correctMarks: 4,
                  negativeMarks: 1,
                  durationMinutes: 180,
                  openCount: 0,
                  playCount: 0,
                  completionCount: 0,
                  isPdfOnly: true,
                  attachmentPdfId: `pdf_${newPdfTestId}`,
                  attachmentPdfName: f.name,
                  drivePdfFileId: drivePdf.id,
                  driveFileName: drivePdf.name,
                  driveFileSize: drivePdf.size || f.size,
                  driveSyncedAt: Date.now(),
                  storageSource: 'google-drive',
                  hasPlayablePaper: true,
                  createdAt: Date.now() + idx * 10,
                  updatedAt: Date.now() + idx * 10,
                };
                await onSaveTest(pdfDriveMeta, [], undefined, {
                  awaitServerSync: true,
                  explicitAdminCreate: true,
                  skipLocalVault: true,
                  skipLocalStateUpdate: true,
                });
                publishedCount++;
              } else {
                const pdfRes = await uploadNormalPdfFileToServer(f, {
                  fileName: f.name,
                  folderId: chosenFolder.id,
                  asStandaloneCard: true,
                  title: cleanPdfTitle,
                  subject: 'Normal PDF Document',
                  chapter: f.name,
                  isPinned: pinUploadedTestsToTop,
                  onProgress: (loaded, total) => {
                    const ratio = total > 0 ? Math.min(1, loaded / total) : 1;
                    updateProgressUI(idx, f.name, Math.round(fileSize * ratio));
                  },
                });
                if (pdfRes && pdfRes.ok) {
                  publishedCount++;
                } else {
                  failedFiles.push({ name: f.name, reason: 'PDF upload failed' });
                }
              }
            } else {
              const arrayBuffer = await f.arrayBuffer();
              const fileBase64 = arrayBufferToBase64Chunked(arrayBuffer);
              let qs: CbtQuestion[] = [];
              let apiMeta: Record<string, any> = {};

              try {
                const response = await fetch('/api/convert-test', {
                  method: 'POST',
                  headers: { 'Content-Type': 'application/json' },
                  body: JSON.stringify({
                    fileName: f.name,
                    mimeType: 'application/pdf',
                    fileBase64,
                  }),
                });
                if (response.ok) {
                  const data = await response.json();
                  apiMeta = data.metadata || {};
                  qs = (data.questions || []).map((q: unknown, qIdx: number) =>
                    normalizeCbtQuestion(q, qIdx)
                  );
                }
              } catch {
                // Fallback to direct interactive PDF + OMR mode below
              }

              if (qs.length === 0) {
                qs = createDefaultPdfQuestions(cleanPdfTitle, 'Biology (जीव विज्ञान)', 45);
              }

              const cMarks = apiMeta.correctMarks ?? 4;
              const durMins = apiMeta.durationMinutes || Math.max(60, qs.length);
              const subjectName = apiMeta.subject || 'Biology (जीव विज्ञान)';
              const interactivePdfHtml = buildInteractivePdfOmrHtml(
                apiMeta.title || cleanPdfTitle,
                subjectName,
                fileBase64,
                qs.length,
                durMins
              );

              const batchMeta: CbtTestMeta = {
                id: `test_${Date.now().toString(36)}_${idx}_${Math.random().toString(36).slice(2, 5)}`,
                title: apiMeta.title || cleanPdfTitle,
                subTitle: apiMeta.subTitle || 'PDF Paper + Live OMR Test',
                chapter: apiMeta.chapter || 'Complete Syllabus',
                subject: subjectName,
                folderId: chosenFolder.id,
                folderName: chosenFolder.name,
                isPinned: pinUploadedTestsToTop,
                pinnedAt: pinUploadedTestsToTop ? Date.now() + idx : 0,
                totalQuestions: qs.length,
                maxMarks: qs.length * cMarks,
                correctMarks: cMarks,
                negativeMarks: apiMeta.negativeMarks ?? 1,
                durationMinutes: durMins,
                openCount: 0,
                playCount: 0,
                completionCount: 0,
                createdAt: Date.now() + idx * 10,
                updatedAt: Date.now() + idx * 10,
              };
              await onSaveTest(batchMeta, qs, interactivePdfHtml, {
                awaitServerSync: true,
                explicitAdminCreate: true,
                skipLocalVault: true,
                skipLocalStateUpdate: true,
              });
              publishedCount++;
            }
          }
        } catch (err) {
          failedFiles.push({
            name: f.name,
            reason: err instanceof Error ? err.message : 'Upload failed',
          });
        }

        inFlightBytesMap.delete(idx);
        completedFilesBytes += fileSize;
        updateProgressUI(idx, f.name, 0);
        // Yield briefly between files so mobile browsers can GC large HTML strings/blobs
        await new Promise((r) => setTimeout(r, 25));
      }
    };

    try {
      await Promise.all(Array.from({ length: PARALLEL_FILE_WORKERS }, () => runFileWorker()));
    } finally {
      setBatchUploadActive(false);
    }

    const wasCancelled = isBatchCancelledRef.current;
    setBatchUploadProgress(null);
    setIsParsingFile(false);
    setIsBatchPaused(false);

    if (failedFiles.length > 0) {
      const sampleErrs = failedFiles
        .slice(0, 5)
        .map((x) => `${x.name} (${x.reason})`)
        .join(', ');
      setUploadError(
        `${failedFiles.length} file(s) failed to upload: ${sampleErrs}${
          failedFiles.length > 5 ? ` and ${failedFiles.length - 5} more` : ''
        }`
      );
    }

    if (publishedCount > 0) {
      if (notifyOnPublish) {
        void onSendNotification({
          title:
            publishedCount === 1
              ? `🔥 New Test Live in ${chosenFolder.name}`
              : `🔥 ${publishedCount} New Tests Live in ${chosenFolder.name}`,
          message: `${publishedCount} new test paper${publishedCount > 1 ? 's are' : ' is'} now LIVE in "${chosenFolder.name}" on Vs Tests! Open the app to attempt now.`,
          targetBatch: 'All Batches',
        }).catch(() => {});
      }
      await onRefreshPortal?.();
      showToast(
        wasCancelled
          ? `Upload stopped. Saved ${publishedCount} items (${formatDataSize(completedFilesBytes)}) into "${chosenFolder.name}".`
          : failedFiles.length > 0
            ? `Uploaded ${publishedCount} files (${failedFiles.length} failed — check banner below).`
            : `Successfully uploaded & published ${publishedCount} items (${formatDataSize(completedFilesBytes)}) into "${chosenFolder.name}"${
                notifyOnPublish ? ' (Notification sent)' : ' (Silent — Notification OFF)'
              }!`,
        failedFiles.length > 0 ? 'info' : 'success'
      );
      if (failedFiles.length === 0) {
        setActiveSubTab('manage');
      }
    } else if (!wasCancelled) {
      showToast(
        failedFiles.length > 0
          ? `Upload failed for all ${failedFiles.length} files: ${failedFiles[0].reason}`
          : 'Could not parse selected files.',
        'error'
      );
    }
  };

  // Handle single or batch multi-file HTML / PDF / JSON upload
  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const fileList = e.target.files ? Array.from(e.target.files) : [];
    if (fileList.length === 0) return;
    e.target.value = '';
    await processSelectedFilesList(fileList);
  };

  // Handle Re-uploading HTML file into an existing test card (supports 20MB–100MB+ streaming)
  const handleReuploadFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file || !reuploadTargetTest) return;
    e.target.value = '';
    setIsParsingFile(true);
    try {
      if (!file.size) {
        showToast('Selected HTML file is empty.', 'error');
        return;
      }
      const streamResult = await parseCbtHtmlFileStreaming(file);
      const parsed = streamResult.parsed;
      const scanSource = streamResult.skeletonHtml || streamResult.rawHtml;
      if (!scanSource || !scanSource.trim()) {
        showToast('Selected HTML file is empty.', 'error');
        return;
      }
      const cleanName =
        file.name.replace(/\.html?$/i, '').replace(/[_-]+/g, ' ').trim() || reuploadTargetTest.title;
      const resolvedQuestions =
        parsed && parsed.questions.length > 0
          ? parsed.questions
          : Array.from(
              {
                length: Math.max(
                  1,
                  Math.min(
                    200,
                    inferTrueQuestionCountFromHtml(
                      scanSource,
                      cleanName,
                      reuploadTargetTest.totalQuestions
                    ) || 1
                  )
                ),
              },
              (_, qIdx) =>
                normalizeCbtQuestion(
                  {
                    id: qIdx + 1,
                    questionHi: `प्रश्न ${qIdx + 1} (${cleanName})`,
                    questionEn: `Question ${qIdx + 1} (${cleanName})`,
                    optionsEn: ['Option (1)', 'Option (2)', 'Option (3)', 'Option (4)'],
                    optionsHi: ['विकल्प (1)', 'विकल्प (2)', 'विकल्प (3)', 'विकल्प (4)'],
                    correctAnswer: '1',
                  },
                  qIdx
                )
            );

      const totalQ = Math.max(resolvedQuestions.length, parsed?.metadata.totalQuestions || 0, 1);
      const updatedMeta: CbtTestMeta = {
        ...reuploadTargetTest,
        totalQuestions: totalQ,
        maxMarks: totalQ * reuploadTargetTest.correctMarks,
        chapter: parsed?.metadata.chapter || reuploadTargetTest.chapter,
        updatedAt: Date.now(),
        hasPlayablePaper: true,
      };
      const useDriveNow = autoUploadToDrive && (await ensureDriveConnectedForAutoUpload(false));
      if (useDriveNow) {
        const targetFolderObj = folders.find((f) => f.id === updatedMeta.folderId);
        const driveFolderId = await resolveDriveFolderForPortalFolder(targetFolderObj);
        setSinglePublishProgress({
          loaded: 0,
          total: file.size,
          label: `Uploading "${reuploadTargetTest.title}" to Google Drive...`,
        });
        const driveUploaded = await uploadFileToGoogleDrive(file, {
          fileName: `${updatedMeta.id}_${file.name}`,
          mimeType: 'text/html',
          folderId: driveFolderId,
          existingFileId: reuploadTargetTest.driveFileId,
          makePublic: true,
          onProgress: (loaded, total) => {
            setSinglePublishProgress({
              loaded,
              total: Math.max(1, total),
              label: `Uploading "${reuploadTargetTest.title}" to Google Drive...`,
            });
          },
        });
        updatedMeta.driveFileId = driveUploaded.id;
        updatedMeta.driveFileName = driveUploaded.name;
        updatedMeta.driveFileSize = driveUploaded.size || file.size;
        updatedMeta.driveSyncedAt = Date.now();
        updatedMeta.storageSource = 'google-drive';
        // Zero Server Disk Mode: Do not save rawHtmlFile on server disk
        await onSaveTest(updatedMeta, [], undefined, {
          awaitServerSync: true,
          explicitAdminCreate: true,
          skipLocalVault: true,
        });
        await persistDriveLinkOnServer(updatedMeta.id, {
          driveFileId: driveUploaded.id,
          driveFileName: driveUploaded.name,
          driveFileSize: driveUploaded.size || file.size,
        });
      } else {
        if (streamResult.isLargeFile) {
          setSinglePublishProgress({
            loaded: 0,
            total: file.size,
            label: `Re-uploading ${formatDataSize(file.size)} into "${reuploadTargetTest.title}"...`,
          });
        }
        await onSaveTest(
          updatedMeta,
          resolvedQuestions,
          streamResult.isLargeFile ? undefined : streamResult.rawHtml,
          {
            awaitServerSync: true,
            explicitAdminCreate: true,
            skipLocalVault: streamResult.isLargeFile,
            rawHtmlFile: streamResult.isLargeFile ? file : undefined,
            onProgress: (loaded, total) => {
              setSinglePublishProgress({
                loaded,
                total: Math.max(1, total),
                label: `Re-uploading "${reuploadTargetTest.title}" (${formatDataSize(file.size)})...`,
              });
            },
          }
        );
      }
      await onRefreshPortal?.();
      showToast(
        `Synced ${totalQ} questions & exact HTML (${formatDataSize(file.size)}) into "${reuploadTargetTest.title}"${
          autoUploadToDrive && isDriveConnected() ? ' (Google Drive — 0 MB server disk)' : ''
        }!`,
        'success'
      );
    } catch {
      showToast('Failed to re-upload HTML file.', 'error');
    } finally {
      setSinglePublishProgress(null);
      setIsParsingFile(false);
      setReuploadTargetTest(null);
    }
  };

  // Helper: normalize title / filename tokens for smart auto-matching missing HTML tests
  const tokenizeForTitleMatch = (text: string): string[] =>
    text
      .toLowerCase()
      .replace(/\.(html?|pdf|gz)$/i, '')
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((tok) => tok.length >= 2 && !['neet', 'cbt', 'test', '2026', '2027', 'english', 'hindi', 'series', 'all', 'india', 'paper'].includes(tok));

  const extractTestNumberTokens = (text: string): string[] => {
    const matches = text.toLowerCase().match(/(?:^|[^0-9])0*([1-9][0-9]?)(?:[^0-9]|$)/g) || [];
    return Array.from(
      new Set(
        matches
          .map((m) => m.replace(/[^0-9]/g, '').replace(/^0+/, ''))
          .filter((n) => n.length > 0 && Number(n) <= 99)
      )
    );
  };

  const scoreNameMatch = (candidateName: string, targetTest: CbtTestMeta): number => {
    const lowerCand = candidateName.toLowerCase();
    if (lowerCand.includes(targetTest.id.toLowerCase())) return 1000;
    const candTokens = new Set(tokenizeForTitleMatch(candidateName));
    const titleTokens = tokenizeForTitleMatch(targetTest.title);
    if (titleTokens.length === 0 || candTokens.size === 0) return 0;

    // Require matching test number if target title contains a number (e.g. BTS-01 vs BTS-02)
    const targetNums = extractTestNumberTokens(targetTest.title);
    const candNums = extractTestNumberTokens(candidateName);
    if (targetNums.length > 0 && candNums.length > 0) {
      const hasNumOverlap = targetNums.some((n) => candNums.includes(n));
      if (!hasNumOverlap) return 0;
    }

    let overlap = 0;
    for (const tok of titleTokens) {
      if (candTokens.has(tok)) overlap++;
    }
    return overlap / Math.max(1, Math.min(titleTokens.length, candTokens.size));
  };

  const missingHtmlTests = useMemo(
    () => tests.filter((t) => !t.isBuiltIn && !t.isPdfOnly && t.hasPlayablePaper === false),
    [tests]
  );

  // 1-Click Auto-Recover Missing HTML from Device Cache (IndexedDB / SW), Cloud Firestore, and Google Drive
  const handleAutoRecoverMissingHtml = async () => {
    if (missingRecoveryState?.running || missingHtmlTests.length === 0) return;
    setMissingRecoveryState({
      running: true,
      current: 0,
      total: missingHtmlTests.length,
      recovered: 0,
      label: 'Scanning device cache, Firestore & Google Drive...',
    });

    let recovered = 0;
    const driveConnectedNow = await ensureDriveConnectedForAutoUpload(true);
    let driveCandidates: Array<{ id: string; name: string; size: number }> = [];

    if (driveConnectedNow) {
      try {
        const allDriveFiles = await listAllDriveTestFiles(500);
        driveCandidates = allDriveFiles.filter(
          (f) => f.mimeType === 'text/html' || /\.html?$/i.test(f.name)
        );
      } catch {
        driveCandidates = [];
      }
    }

    try {
      for (let i = 0; i < missingHtmlTests.length; i++) {
        const test = missingHtmlTests[i];
        setMissingRecoveryState({
          running: true,
          current: i + 1,
          total: missingHtmlTests.length,
          recovered,
          label: `Checking "${test.title}"...`,
        });

        try {
          // 1. Check Google Drive match first (instant 0-byte server link!)
          if (driveConnectedNow && driveCandidates.length > 0) {
            let bestFile: { id: string; name: string; size: number } | null = null;
            let bestScore = 0;
            for (const df of driveCandidates) {
              const sc = scoreNameMatch(df.name, test);
              if (sc > bestScore) {
                bestScore = sc;
                bestFile = df;
              }
            }
            if (bestFile && bestScore >= 0.6) {
              await setDriveFilePublicReader(bestFile.id);
              const linkRes = await fetch(`/api/store/test/${encodeURIComponent(test.id)}/drive-link`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  driveFileId: bestFile.id,
                  driveFileName: bestFile.name,
                  driveFileSize: bestFile.size,
                  storageSource: 'google-drive',
                }),
              });
              if (linkRes.ok) {
                recovered++;
                continue;
              }
            }
          }

          // 2. Check local device IndexedDB Vault, Service Worker Cache, and Cloud Firestore
          const safeId = test.id.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 100);
          let foundHtml = '';
          const vaultHtml = await getVaultTestHtml(safeId).catch(() => '');
          if (vaultHtml && vaultHtml.trim().length > 250 && !isPoisonedOrErrorHtml(vaultHtml)) {
            foundHtml = vaultHtml;
          }
          if (!foundHtml) {
            const swHtml = await readCachedTestHtmlFromSwCache(test.id).catch(() => '');
            if (swHtml && swHtml.trim().length > 250 && !isPoisonedOrErrorHtml(swHtml)) {
              foundHtml = swHtml;
            }
          }
          if (!foundHtml) {
            const bundle = await loadTestBundleFromFirestore(test.id).catch(() => ({
              questions: [],
              rawHtml: '',
            }));
            if (
              bundle.rawHtml &&
              bundle.rawHtml.trim().length > 250 &&
              !isPoisonedOrErrorHtml(bundle.rawHtml)
            ) {
              foundHtml = bundle.rawHtml;
            }
          }

          if (foundHtml) {
            const htmlBlob = new Blob([foundHtml], { type: 'text/html' });
            const updatedMeta: CbtTestMeta = {
              ...test,
              hasPlayablePaper: true,
              updatedAt: Date.now(),
            };
            if (autoUploadToDrive && driveConnectedNow) {
              const targetFolderObj = folders.find((f) => f.id === test.folderId);
              const driveFolderId = await resolveDriveFolderForPortalFolder(targetFolderObj);
              const uploaded = await uploadFileToGoogleDrive(htmlBlob, {
                fileName: `${test.id}_${test.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60)}.html`,
                mimeType: 'text/html',
                folderId: driveFolderId,
                makePublic: true,
              });
              updatedMeta.driveFileId = uploaded.id;
              updatedMeta.driveFileName = uploaded.name;
              updatedMeta.driveFileSize = uploaded.size || htmlBlob.size;
              updatedMeta.driveSyncedAt = Date.now();
              updatedMeta.storageSource = 'google-drive';
              await onSaveTest(updatedMeta, undefined, undefined, {
                awaitServerSync: true,
                explicitAdminCreate: true,
                skipLocalVault: true,
                skipLocalStateUpdate: true,
              });
            } else {
              await onSaveTest(updatedMeta, undefined, foundHtml, {
                awaitServerSync: true,
                explicitAdminCreate: true,
                skipLocalVault: true,
                skipLocalStateUpdate: true,
              });
            }
            recovered++;
          }
        } catch {
          // continue checking remaining tests
        }
      }
    } finally {
      setMissingRecoveryState(null);
    }

    await onRefreshPortal?.();
    if (recovered > 0) {
      showToast(
        `Recovered ${recovered} missing HTML test paper${recovered > 1 ? 's' : ''} LIVE!`,
        'success'
      );
    } else {
      showToast(
        'No cached copies found on this browser/Drive yet. Use "Bulk Match & Upload HTML Files" below to restore multiple HTML files at once!',
        'info'
      );
    }
  };

  // Multi-file Bulk Match & Re-upload HTML files straight into their matching Missing-HTML cards (uses Google Drive when connected!)
  const handleBulkMatchReuploadFiles = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = e.target.files ? Array.from(e.target.files) : [];
    e.target.value = '';
    if (files.length === 0) return;

    if (autoUploadToDrive && !isDriveConnected()) {
      await ensureDriveConnectedForAutoUpload(false);
    }

    setMissingRecoveryState({
      running: true,
      current: 0,
      total: files.length,
      recovered: 0,
      label: `Matching & uploading ${files.length} HTML file(s)...`,
    });

    const remainingMissing = [...missingHtmlTests];
    let matchedAndRestored = 0;
    const unmatchedFiles: File[] = [];

    try {
      for (let i = 0; i < files.length; i++) {
        const file = files[i];
        setMissingRecoveryState({
          running: true,
          current: i + 1,
          total: files.length,
          recovered: matchedAndRestored,
          label: `Matching "${file.name}"...`,
        });

        let bestIdx = -1;
        let bestScore = 0;
        for (let m = 0; m < remainingMissing.length; m++) {
          const sc = scoreNameMatch(file.name, remainingMissing[m]);
          if (sc > bestScore) {
            bestScore = sc;
            bestIdx = m;
          }
        }

        if (bestIdx === -1 || bestScore < 0.45) {
          unmatchedFiles.push(file);
          continue;
        }

        const targetTest = remainingMissing.splice(bestIdx, 1)[0];
        try {
          const streamResult = await parseCbtHtmlFileStreaming(file);
          const parsed = streamResult.parsed;
          const totalQ = Math.max(
            parsed?.questions.length || 0,
            parsed?.metadata.totalQuestions || 0,
            targetTest.totalQuestions || 90
          );
          const updatedMeta: CbtTestMeta = {
            ...targetTest,
            totalQuestions: totalQ,
            maxMarks: totalQ * (targetTest.correctMarks || 4),
            hasPlayablePaper: true,
            updatedAt: Date.now(),
          };
          if (autoUploadToDrive && isDriveConnected()) {
            const targetFolderObj = folders.find((f) => f.id === targetTest.folderId);
            const driveFolderId = await resolveDriveFolderForPortalFolder(targetFolderObj);
            const uploaded = await uploadFileToGoogleDrive(file, {
              fileName: `${targetTest.id}_${file.name}`,
              mimeType: 'text/html',
              folderId: driveFolderId,
              existingFileId: targetTest.driveFileId,
              makePublic: true,
            });
            updatedMeta.driveFileId = uploaded.id;
            updatedMeta.driveFileName = uploaded.name;
            updatedMeta.driveFileSize = uploaded.size || file.size;
            updatedMeta.driveSyncedAt = Date.now();
            updatedMeta.storageSource = 'google-drive';
            await onSaveTest(updatedMeta, parsed?.questions || [], undefined, {
              awaitServerSync: true,
              explicitAdminCreate: true,
              skipLocalVault: true,
              skipLocalStateUpdate: true,
            });
            await persistDriveLinkOnServer(updatedMeta.id, {
              driveFileId: uploaded.id,
              driveFileName: uploaded.name,
              driveFileSize: uploaded.size || file.size,
            });
          } else {
            await onSaveTest(
              updatedMeta,
              parsed?.questions || [],
              streamResult.isLargeFile ? undefined : streamResult.rawHtml,
              {
                awaitServerSync: true,
                explicitAdminCreate: true,
                skipLocalVault: true,
                skipLocalStateUpdate: true,
                rawHtmlFile: streamResult.isLargeFile ? file : undefined,
              }
            );
          }
          matchedAndRestored++;
        } catch {
          // continue
        }
      }
    } finally {
      setMissingRecoveryState(null);
    }

    if (unmatchedFiles.length > 0) {
      await processSelectedFilesList(unmatchedFiles);
    } else if (matchedAndRestored > 0) {
      await onRefreshPortal?.();
      showToast(
        `Matched & restored ${matchedAndRestored} missing HTML test${matchedAndRestored > 1 ? 's' : ''} LIVE${
          autoUploadToDrive && isDriveConnected() ? ' via Google Drive (0 MB server disk)' : ''
        }!`,
        'success'
      );
    }
  };

  const handleDeleteAllMissingHtmlCards = async () => {
    if (missingHtmlTests.length === 0 || isDeletingMissingCards) return;
    setIsDeletingMissingCards(true);
    let deleted = 0;
    try {
      if (
        missingHtmlTests.some((t) => Boolean(t.driveFileId || t.drivePdfFileId)) &&
        !isDriveConnected()
      ) {
        await ensureDriveConnectedForAutoUpload(true);
      }
      for (const t of missingHtmlTests) {
        await onDeleteTest(t.id);
        deleted++;
      }
      setConfirmDeleteMissingCards(false);
      await onRefreshPortal?.();
      showToast(`Deleted ${deleted} empty missing-HTML test cards cleanly.`, 'success');
    } catch {
      showToast('Failed to delete some empty test cards.', 'error');
    } finally {
      setIsDeletingMissingCards(false);
    }
  };

  const processUploadedFile = async (file: File) => {
    setIsParsingFile(true);
    setUploadError(null);
    setSinglePublishProgress(null);

    try {
      const lowerName = file.name.toLowerCase();
      const mime = (file.type || '').toLowerCase();
      const isHtmlFile = lowerName.endsWith('.html') || lowerName.endsWith('.htm') || mime === 'text/html';

      // 1. If HTML file -> use zero-RAM streaming parser (handles 20MB–100MB+ files with <3MB browser RAM!)
      if (isHtmlFile) {
        if (!file.size) {
          throw new Error('The selected HTML file is empty.');
        }

        const streamResult = await parseCbtHtmlFileStreaming(file, (scanned, total) => {
          if (file.size > 3 * 1024 * 1024) {
            setSinglePublishProgress({
              loaded: scanned,
              total,
              label: `Scanning ${formatDataSize(file.size)} HTML safely...`,
            });
          }
        });
        setSinglePublishProgress(null);

        const scanSource = streamResult.skeletonHtml || streamResult.rawHtml;
        if (!scanSource || !scanSource.trim()) {
          throw new Error('The selected HTML file is empty.');
        }

        // CRITICAL ZERO-CRASH DESIGN: For files > 3MB (like 20MB HTML), NEVER hold the 20MB string in React state!
        // Keep only the zero-RAM native File handle in draftHtmlFileRef.current and stream it in 1.5MB slices on Publish.
        if (streamResult.isLargeFile) {
          draftHtmlFileRef.current = file;
          setDraftRawHtml('');
        } else {
          draftHtmlFileRef.current = null;
          setDraftRawHtml(streamResult.rawHtml);
        }
        setDraftFileSizeBytes(file.size);
        setDraftRepublishTargetId('');

        const parsed = streamResult.parsed;
        const cleanTitle = file.name.replace(/\.html?$/i, '').replace(/[_-]+/g, ' ').trim() || file.name;
        const targetFolder =
          (uploadTargetFolderId ? folders.find((f) => f.id === uploadTargetFolderId) : undefined) ||
          (selectedAdminFolderId !== 'ALL'
            ? folders.find((f) => f.id === selectedAdminFolderId)
            : folders[0]);

        const fallbackQCount = Math.max(
          1,
          Math.min(200, inferTrueQuestionCountFromHtml(scanSource, cleanTitle, parsed?.metadata.totalQuestions || 0) || 1)
        );
        const resolvedQuestions =
          parsed && parsed.questions.length > 0
            ? parsed.questions
            : Array.from({ length: fallbackQCount }, (_, idx) =>
                normalizeCbtQuestion(
                  {
                    id: idx + 1,
                    questionHi: `प्रश्न ${idx + 1} (${cleanTitle})`,
                    questionEn: `Question ${idx + 1} (${cleanTitle})`,
                    optionsEn: ['Option (1)', 'Option (2)', 'Option (3)', 'Option (4)'],
                    optionsHi: ['विकल्प (1)', 'विकल्प (2)', 'विकल्प (3)', 'विकल्प (4)'],
                    correctAnswer: '1',
                  },
                  idx
                )
              );

        const totalQs = Math.max(
          resolvedQuestions.length,
          parsed?.metadata.totalQuestions || 0,
          1
        );
        const cMarks = parsed?.metadata.correctMarks || 4;
        const nextDraftMeta: CbtTestMeta = {
          ...(parsed?.metadata || {
            id: `test_${Date.now().toString(36)}`,
            title: cleanTitle,
            subTitle: 'NEET CBT Interactive Test Series',
            chapter: 'Complete Syllabus',
            subject: 'Biology (जीव विज्ञान)',
            difficulty: totalQs >= 120 ? 'Hard' : totalQs >= 45 ? 'Medium' : 'Easy',
            correctMarks: 4,
            negativeMarks: 1,
            durationMinutes: Math.max(60, totalQs),
            openCount: 0,
            playCount: 0,
            completionCount: 0,
            totalScoreSum: 0,
            highScore: 0,
            createdAt: Date.now(),
          }),
          totalQuestions: totalQs,
          maxMarks: totalQs * cMarks,
          folderId: targetFolder?.id || parsed?.metadata.folderId || 'folder_prayas',
          folderName: targetFolder?.name || parsed?.metadata.folderName || 'PRAYAS Minor Test Series',
          bannerUrl: uploadBannerUrl || targetFolder?.bannerUrl || parsed?.metadata.bannerUrl,
          hasPlayablePaper: true,
        };
        setDraftMeta(nextDraftMeta);
        setDraftQuestions(resolvedQuestions);
        // Only background pre-stage small (<= 3MB) HTML files; large 20MB+ files stream cleanly on Publish with progress bar
        if (!streamResult.isLargeFile && streamResult.rawHtml) {
          prestageTestHtmlOnServer(nextDraftMeta, resolvedQuestions, streamResult.rawHtml);
        }
        showToast(
          streamResult.isLargeFile
            ? `Loaded large ${formatDataSize(file.size)} HTML test (${totalQs} Qs) in Zero-Crash Stream Mode! Click Publish or Republish below.`
            : parsed && parsed.questions.length > 0
              ? `Extracted ${totalQs} bilingual NEET questions + Exact HTML (${formatDataSize(file.size)}) from ${file.name}!`
              : `Loaded Exact HTML interactive test (${totalQs} Qs · ${formatDataSize(file.size)}) from ${file.name}!`,
          'success'
        );
        setIsParsingFile(false);
        return;
      } else {
        draftHtmlFileRef.current = null;
        setDraftFileSizeBytes(file.size);
        setDraftRawHtml('');
      }

      // 2. If PDF file in default Normal PDF mode (or large >8MB PDF where base64 OMR would OOM browser) -> keep 100% as exact original PDF!
      const isPdfFile = lowerName.endsWith('.pdf') || mime === 'application/pdf';
      const cleanTitle = file.name.replace(/\.(pdf|html?)$/i, '').replace(/[_-]+/g, ' ').trim();
      const targetFolder =
        (uploadTargetFolderId ? folders.find((f) => f.id === uploadTargetFolderId) : undefined) ||
        (selectedAdminFolderId !== 'ALL'
          ? folders.find((f) => f.id === selectedAdminFolderId)
          : folders[0]);

      if (isPdfFile && (pdfUploadMode === 'normal_pdf' || file.size > 6 * 1024 * 1024)) {
        if (draftPdf?.previewUrl) {
          URL.revokeObjectURL(draftPdf.previewUrl);
        }
        const previewUrl = file.size <= 12 * 1024 * 1024 ? URL.createObjectURL(file) : '';
        setDraftMeta(null);
        setDraftQuestions([]);
        setDraftPdf({
          file,
          title: cleanTitle || file.name,
          subject: 'Normal PDF Document',
          chapter: file.name,
          folderId: targetFolder?.id || folders[0]?.id || 'folder_prayas',
          isPinned: pinUploadedTestsToTop,
          scheduledAt: 0,
          previewUrl,
        });
        showToast(
          file.size > 6 * 1024 * 1024 && pdfUploadMode !== 'normal_pdf'
            ? `Large ${formatDataSize(file.size)} PDF switched to Zero-Crash Exact PDF Stream mode! Confirm folder & publish.`
            : `Exact PDF "${file.name}" (${formatDataSize(file.size)}) ready! Confirm folder & publish as Same PDF.`,
          'success'
        );
        setIsParsingFile(false);
        return;
      }

      if (file.size > 10 * 1024 * 1024) {
        throw new Error(
          `Large ${formatDataSize(file.size)} file must be an .html or .pdf file for Zero-Crash Streaming Upload.`
        );
      }

      const arrayBuffer = await file.arrayBuffer();
      const fileBase64 = isPdfFile
        ? arrayBufferToBase64Chunked(arrayBuffer)
        : undefined;

      let textContent = '';
      if (!isPdfFile) {
        textContent = await file.text();
      }

      let qs: CbtQuestion[] = [];
      let apiMeta: Record<string, any> = {};

      try {
        const response = await fetch('/api/convert-test', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            fileName: file.name,
            mimeType: file.type || (isPdfFile ? 'application/pdf' : 'text/plain'),
            fileBase64,
            textContent: textContent || undefined,
          }),
        });
        const data = await response.json();
        if (response.ok && !data.error) {
          apiMeta = data.metadata || {};
          qs = (data.questions || []).map((q: unknown, idx: number) =>
            normalizeCbtQuestion(q, idx)
          );
        }
      } catch {
        // Fallback handled below
      }

      if (qs.length === 0 && isPdfFile) {
        qs = createDefaultPdfQuestions(cleanTitle, 'Biology (जीव विज्ञान)', 45);
      }

      if (qs.length === 0) {
        throw new Error('No multiple-choice questions could be found in the uploaded file.');
      }

      const correctMarks = apiMeta.correctMarks ?? 4;
      const negativeMarks = apiMeta.negativeMarks ?? 1;
      const durationMinutes = apiMeta.durationMinutes || Math.max(45, qs.length);
      const subjectName = apiMeta.subject || 'Biology (जीव विज्ञान)';

      if (isPdfFile && fileBase64) {
        const pdfHtml = buildInteractivePdfOmrHtml(
          apiMeta.title || cleanTitle,
          subjectName,
          fileBase64,
          qs.length,
          durationMinutes
        );
        setDraftRawHtml(pdfHtml);
      }

      const newMeta: CbtTestMeta = {
        id: `test_${Date.now().toString(36)}`,
        title: apiMeta.title || cleanTitle,
        subTitle: apiMeta.subTitle || (isPdfFile ? 'PDF Paper + Live OMR Test' : 'Uploaded NEET CBT Test Series'),
        chapter:
          apiMeta.chapter ||
          Array.from(new Set(qs.map((q) => q.chapter).filter(Boolean))).join(', ') ||
          'Full Syllabus',
        subject: subjectName,
        folderId: targetFolder?.id || 'folder_prayas',
        folderName: targetFolder?.name || 'PRAYAS Minor Test Series',
        isPinned: pinUploadedTestsToTop,
        pinnedAt: pinUploadedTestsToTop ? Date.now() : 0,
        totalQuestions: qs.length,
        maxMarks: qs.length * correctMarks,
        correctMarks,
        negativeMarks,
        durationMinutes,
        openCount: 0,
        playCount: 0,
        completionCount: 0,
        totalScoreSum: 0,
        highScore: 0,
        createdAt: Date.now(),
      };

      setDraftMeta(newMeta);
      setDraftQuestions(qs);
      showToast(
        isPdfFile
          ? `PDF "${file.name}" ready with Full-Screen PDF + Live OMR Sheet (${qs.length} Qs)!`
          : `Converted ${qs.length} bilingual questions from ${file.name}!`,
        'success'
      );
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Failed to parse file';
      setUploadError(msg);
      showToast(msg, 'error');
    } finally {
      setIsParsingFile(false);
    }
  };

  const handleLoadAttachedSampleHtml = async () => {
    setIsParsingFile(true);
    setUploadError(null);
    try {
      const res = await fetch(BUILT_IN_PRAYAS_06_ASSET);
      const htmlText = await res.text();
      const parsed = parseCbtHtmlFile(htmlText, 'PRAYAS Minor Test-06 (Clone)');
      if (parsed) {
        setDraftRawHtml(htmlText);
        setDraftMeta({
          ...parsed.metadata,
          id: `prayas_${Date.now().toString(36)}`,
          title: `${parsed.metadata.title} (Custom Edition)`,
        });
        setDraftQuestions(parsed.questions);
        showToast('Loaded attached PRAYAS Minor Test-06 HTML template (90 Questions)!', 'success');
      }
    } catch {
      showToast('Failed to load sample HTML asset', 'error');
    } finally {
      setIsParsingFile(false);
    }
  };

  const handlePublishDraft = async (overrideRepublishTargetId?: string) => {
    if (!draftMeta || draftQuestions.length === 0) return;
    setIsPublishing(true);
    const activeRepublishId =
      overrideRepublishTargetId !== undefined ? overrideRepublishTargetId : draftRepublishTargetId;
    const existingTarget = activeRepublishId
      ? tests.find((t) => t.id === activeRepublishId)
      : undefined;
    const streamFile = draftHtmlFileRef.current;

    if (streamFile && streamFile.size > 0) {
      setSinglePublishProgress({
        loaded: 0,
        total: streamFile.size,
        label: existingTarget
          ? `Republishing ${formatDataSize(streamFile.size)} live...`
          : `Uploading ${formatDataSize(streamFile.size)} safely...`,
      });
    }

    try {
      const totalQs = Math.max(draftQuestions.length, draftMeta.totalQuestions || 0);
      const updatedMeta: CbtTestMeta = {
        ...draftMeta,
        ...(existingTarget
          ? {
              id: existingTarget.id,
              openCount: existingTarget.openCount || 0,
              playCount: existingTarget.playCount || 0,
              completionCount: existingTarget.completionCount || 0,
              totalScoreSum: existingTarget.totalScoreSum || 0,
              highScore: existingTarget.highScore || 0,
              createdAt: existingTarget.createdAt || Date.now(),
            }
          : {}),
        difficulty: draftMeta.difficulty || 'Medium',
        folderId: draftMeta.folderId || folders[0]?.id || 'folder_prayas',
        folderName:
          folders.find((f) => f.id === draftMeta.folderId)?.name ||
          draftMeta.folderName ||
          folders[0]?.name ||
          'PRAYAS Minor Test Series',
        isPinned: Boolean(draftMeta.isPinned || pinUploadedTestsToTop),
        pinnedAt:
          draftMeta.isPinned || pinUploadedTestsToTop
            ? draftMeta.pinnedAt || Date.now()
            : 0,
        totalQuestions: totalQs,
        maxMarks: totalQs * draftMeta.correctMarks,
        scheduledAt:
          draftMeta.scheduledAt && draftMeta.scheduledAt > 0 ? draftMeta.scheduledAt : 0,
        hasPlayablePaper: true,
        updatedAt: Date.now(),
      };
      const shouldUploadToDrive =
        autoUploadToDrive &&
        Boolean(streamFile || (draftRawHtml && draftRawHtml.length > 200)) &&
        (await ensureDriveConnectedForAutoUpload(false));
      if (shouldUploadToDrive) {
        const htmlBlob = streamFile || new Blob([draftRawHtml], { type: 'text/html' });
        const targetFolderObj = folders.find((f) => f.id === updatedMeta.folderId) || folders[0];
        const driveFolderId = await resolveDriveFolderForPortalFolder(targetFolderObj);
        const driveUploaded = await uploadFileToGoogleDrive(htmlBlob, {
          fileName: `${updatedMeta.id}_${updatedMeta.title.replace(/[^a-zA-Z0-9_-]+/g, '_').slice(0, 60)}.html`,
          mimeType: 'text/html',
          folderId: driveFolderId,
          existingFileId: existingTarget?.driveFileId,
          makePublic: true,
          onProgress: (loaded, total) => {
            setSinglePublishProgress({
              loaded,
              total: Math.max(1, total),
              label: `Uploading "${updatedMeta.title}" to Google Drive...`,
            });
          },
        });
        updatedMeta.driveFileId = driveUploaded.id;
        updatedMeta.driveFileName = driveUploaded.name;
        updatedMeta.driveFileSize = driveUploaded.size || htmlBlob.size;
        updatedMeta.driveSyncedAt = Date.now();
        updatedMeta.storageSource = 'google-drive';
        // Zero Server Disk Mode: Save only metadata on server, paper stays in Google Drive
        await onSaveTest(updatedMeta, [], undefined, {
          awaitServerSync: true,
          explicitAdminCreate: true,
          skipLocalVault: true,
        });
        await persistDriveLinkOnServer(updatedMeta.id, {
          driveFileId: driveUploaded.id,
          driveFileName: driveUploaded.name,
          driveFileSize: driveUploaded.size || htmlBlob.size,
        });
      } else {
        await onSaveTest(updatedMeta, draftQuestions, streamFile ? undefined : draftRawHtml || undefined, {
          awaitServerSync: true,
          explicitAdminCreate: true,
          skipLocalVault: Boolean(streamFile),
          rawHtmlFile: streamFile || undefined,
          onProgress: (loaded, total) => {
            setSinglePublishProgress({
              loaded,
              total: Math.max(1, total),
              label: existingTarget
                ? `Republishing "${updatedMeta.title}"...`
                : `Publishing "${updatedMeta.title}"...`,
            });
          },
        });
      }

      await onRefreshPortal?.();

      if (notifyOnPublish) {
        const isScheduledFuture =
          updatedMeta.scheduledAt && updatedMeta.scheduledAt > Date.now();
        const schedStr = isScheduledFuture
          ? new Date(updatedMeta.scheduledAt!).toLocaleString('en-IN', {
              day: '2-digit',
              month: 'short',
              hour: '2-digit',
              minute: '2-digit',
            })
          : '';
        void onSendNotification({
          title: existingTarget
            ? `🔄 Republished LIVE: ${updatedMeta.title}`
            : isScheduledFuture
              ? `📅 Test Scheduled: ${updatedMeta.title}`
              : `🔥 New Test Live: ${updatedMeta.title}`,
          message: existingTarget
            ? `"${updatedMeta.title}" (${updatedMeta.totalQuestions} Qs · ${updatedMeta.maxMarks} Marks) has been republished & updated LIVE on Vs Test!`
            : isScheduledFuture
              ? `${updatedMeta.subject} (${updatedMeta.totalQuestions} Qs · ${updatedMeta.maxMarks} Marks) is scheduled for ${schedStr}. Be ready on Vs Test!`
              : `${updatedMeta.subject} (${updatedMeta.totalQuestions} Qs · ${updatedMeta.maxMarks} Marks) is now LIVE on Vs Test! Open the app to attempt now.`,
          targetBatch: 'All Batches',
          testId: updatedMeta.id,
          testTitle: updatedMeta.title,
        }).catch(() => {});
      }

      draftHtmlFileRef.current = null;
      setDraftFileSizeBytes(0);
      setDraftRepublishTargetId('');
      setDraftMeta(null);
      setDraftQuestions([]);
      setDraftRawHtml('');
      setActiveSubTab('manage');
      showToast(
        existingTarget
          ? `🔄 Republished "${updatedMeta.title}" LIVE & synced to all student phones!`
          : updatedMeta.scheduledAt && updatedMeta.scheduledAt > Date.now()
            ? `Scheduled "${updatedMeta.title}" & synced to all student phones!`
            : `Published "${updatedMeta.title}" & synced to all student phones!`,
        'success'
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Error saving test to database';
      setUploadError(msg);
      showToast(msg, 'error');
    } finally {
      setSinglePublishProgress(null);
      setIsPublishing(false);
    }
  };

  const handleSendCustomNotification = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!notifTitle.trim() || !notifMessage.trim()) {
      showToast('Please enter both Notification Title and Message.', 'error');
      return;
    }
    setIsSendingNotif(true);
    try {
      const linkedTest = tests.find((t) => t.id === notifTestId);
      await onSendNotification({
        title: notifTitle.trim(),
        message: notifMessage.trim(),
        targetBatch: notifTargetBatch,
        testId: linkedTest?.id,
        testTitle: linkedTest?.title,
      });
      setNotifTitle('');
      setNotifMessage('');
      showToast('Push Notification sent to all students’ phones!', 'success');
    } catch {
      showToast('Failed to send notification', 'error');
    } finally {
      setIsSendingNotif(false);
    }
  };

  const handlePublishDraftPdf = async () => {
    if (!draftPdf) return;
    setIsPublishing(true);
    setSinglePublishProgress({
      loaded: 0,
      total: Math.max(1, draftPdf.file.size),
      label: `Uploading PDF "${draftPdf.title || draftPdf.file.name}" (${formatDataSize(draftPdf.file.size)}) to Google Drive...`,
    });
    try {
      const targetFolderObj = folders.find((f) => f.id === draftPdf.folderId) || folders[0];
      const canUseDrive = await ensureDriveConnectedForAutoUpload(false);
      if (canUseDrive) {
        const driveFolderId = await resolveDriveFolderForPortalFolder(targetFolderObj);
        const newPdfTestId = `drv_pdf_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
        const uploadedPdf = await uploadFileToGoogleDrive(draftPdf.file, {
          fileName: draftPdf.file.name,
          mimeType: 'application/pdf',
          folderId: driveFolderId,
          makePublic: true,
          onProgress: (loaded, total) => {
            setSinglePublishProgress({
              loaded,
              total: Math.max(1, total),
              label: `Uploading PDF "${draftPdf.title || draftPdf.file.name}" to Google Drive...`,
            });
          },
        });
        const pdfDriveMeta: CbtTestMeta = {
          id: newPdfTestId,
          title: draftPdf.title.trim() || draftPdf.file.name.replace(/\.pdf$/i, ''),
          subTitle: `${targetFolderObj?.name || 'Google Drive'} · PDF Document`,
          chapter: draftPdf.chapter.trim() || draftPdf.file.name,
          subject: draftPdf.subject.trim() || 'Normal PDF Document',
          difficulty: 'Medium',
          folderId: targetFolderObj?.id || 'folder_prayas',
          folderName: targetFolderObj?.name || 'Google Drive Tests',
          bannerUrl: uploadBannerUrl || targetFolderObj?.bannerUrl || undefined,
          isPinned: draftPdf.isPinned,
          pinnedAt: draftPdf.isPinned ? Date.now() : 0,
          totalQuestions: 0,
          maxMarks: 0,
          correctMarks: 4,
          negativeMarks: 1,
          durationMinutes: 180,
          openCount: 0,
          playCount: 0,
          completionCount: 0,
          isPdfOnly: true,
          attachmentPdfId: `pdf_${newPdfTestId}`,
          attachmentPdfName: draftPdf.file.name,
          drivePdfFileId: uploadedPdf.id,
          driveFileName: uploadedPdf.name,
          driveFileSize: uploadedPdf.size || draftPdf.file.size,
          driveSyncedAt: Date.now(),
          storageSource: 'google-drive',
          hasPlayablePaper: true,
          scheduledAt: draftPdf.scheduledAt > 0 ? draftPdf.scheduledAt : 0,
          createdAt: Date.now(),
        };
        await onSaveTest(pdfDriveMeta, [], undefined, {
          awaitServerSync: true,
          explicitAdminCreate: true,
          skipLocalVault: true,
        });
        await persistDriveLinkOnServer(pdfDriveMeta.id, {
          drivePdfFileId: uploadedPdf.id,
          driveFileName: uploadedPdf.name,
          driveFileSize: uploadedPdf.size || draftPdf.file.size,
        });
        if (notifyOnPublish) {
          await onSendNotification({
            title: `📄 New PDF Uploaded: ${pdfDriveMeta.title}`,
            message: `${pdfDriveMeta.title} (Exact PDF) is now available in "${targetFolderObj?.name || 'Vs Tests'}" folder!`,
            targetBatch: 'All Batches',
            testId: pdfDriveMeta.id,
            testTitle: pdfDriveMeta.title,
          });
        }
        if (draftPdf.previewUrl) {
          URL.revokeObjectURL(draftPdf.previewUrl);
        }
        setDraftPdf(null);
        await onRefreshPortal?.();
        setActiveSubTab('manage');
        showToast(
          `Exact PDF "${pdfDriveMeta.title}" uploaded to Google Drive in "${targetFolderObj?.name || 'Folder'}" (0 B server disk)!`,
          'success'
        );
        return;
      }

      throw new Error('Please connect Google Drive first so PDFs are stored in your Google Drive folder with 0 B server disk usage.');
    } catch (err) {
      showToast(
        err instanceof Error ? err.message : 'Failed to upload PDF file. Please try again.',
        'error'
      );
    } finally {
      setSinglePublishProgress(null);
      setIsPublishing(false);
    }
  };

  const openEditModal = async (test: CbtTestMeta) => {
    setEditingTest({ ...test });
    setHasEditedQuestions(false);
    if (test.isPdfOnly) {
      setEditingQuestions([]);
      setIsLoadingEditQuestions(false);
      return;
    }
    setIsLoadingEditQuestions(true);
    try {
      const qs = await onLoadQuestionsForTest(test);
      setEditingQuestions(qs);
    } catch {
      setEditingQuestions([]);
    } finally {
      setIsLoadingEditQuestions(false);
    }
  };

  const handleSaveEditedTest = async () => {
    if (!editingTest) return;
    setIsPublishing(true);
    try {
      const originalTest = tests.find((t) => t.id === editingTest.id);
      const matchedFolder = folders.find((f) => f.id === editingTest.folderId);
      const driveIdToMove = editingTest.driveFileId || editingTest.drivePdfFileId;
      if (
        driveIdToMove &&
        originalTest &&
        originalTest.folderId !== editingTest.folderId &&
        matchedFolder &&
        isDriveConnected()
      ) {
        try {
          const oldFolder = folders.find((f) => f.id === originalTest.folderId);
          const newDriveFolderId = await resolveDriveFolderForPortalFolder(matchedFolder);
          await moveDriveFile(driveIdToMove, newDriveFolderId, oldFolder?.driveFolderId);
        } catch {
          // continue metadata update even if Drive folder move is skipped
        }
      }

      if (editingTest.isPdfOnly) {
        const finalPdfMeta: CbtTestMeta = {
          ...editingTest,
          folderName: matchedFolder?.name || editingTest.folderName || 'Google Drive Tests',
          totalQuestions: 0,
          maxMarks: 0,
          isPdfOnly: true,
        };
        await onSaveTest(finalPdfMeta, undefined, undefined, {
          explicitAdminCreate: true,
          awaitServerSync: true,
        });
        await onRefreshPortal?.();
        setEditingTest(null);
        showToast(`Updated Normal PDF "${finalPdfMeta.title}" successfully!`, 'success');
        return;
      }

      const resolvedQuestionsCount = Math.max(
        editingQuestions.length,
        Number(editingTest.totalQuestions) || 0,
        1
      );
      const finalMeta: CbtTestMeta = {
        ...editingTest,
        folderName: matchedFolder?.name || editingTest.folderName || 'Google Drive Tests',
        totalQuestions: resolvedQuestionsCount,
        maxMarks: resolvedQuestionsCount * (editingTest.correctMarks || 4),
      };
      await onSaveTest(
        finalMeta,
        !editingTest.isBuiltIn && hasEditedQuestions ? editingQuestions : undefined,
        undefined,
        {
          explicitAdminCreate: true,
          awaitServerSync: true,
        }
      );
      await onRefreshPortal?.();
      setEditingTest(null);
      showToast(`Updated "${finalMeta.title}" successfully!`, 'success');
    } catch {
      showToast('Failed to update test', 'error');
    } finally {
      setIsPublishing(false);
    }
  };

  const handleAddBlankQuestionToEdit = () => {
    setHasEditedQuestions(true);
    const nextId = editingQuestions.length + 1;
    const newQ: CbtQuestion = {
      id: nextId,
      chapter: editingTest?.chapter.split(',')[0] || 'NEET Topic',
      questionHi: 'नया प्रश्न यहाँ लिखें...',
      questionEn: 'Enter new question text here...',
      optionsHi: [
        { id: '1', text: 'विकल्प 1' },
        { id: '2', text: 'विकल्प 2' },
        { id: '3', text: 'विकल्प 3' },
        { id: '4', text: 'विकल्प 4' },
      ],
      optionsEn: [
        { id: '1', text: 'Option 1' },
        { id: '2', text: 'Option 2' },
        { id: '3', text: 'Option 3' },
        { id: '4', text: 'Option 4' },
      ],
      correctAnswer: '1',
      explanation: {
        hi: 'व्याख्या यहाँ लिखें...',
        en: 'Enter NCERT explanation here...',
      },
    };
    setEditingQuestions((prev) => [...prev, newQ]);
  };

  return (
    <div className="space-y-6 text-black dark:text-white">
      {singlePublishProgress && activeSubTab !== 'upload' && (
        <div className="fixed bottom-4 left-1/2 -translate-x-1/2 z-[75] w-[min(92vw,480px)] ice-glass-strong rounded-2xl p-4 shadow-2xl border-2 border-sky-400/70">
          <div className="flex items-center justify-between gap-2 text-xs font-extrabold text-sky-900 dark:text-sky-200 mb-2">
            <span className="inline-flex items-center gap-1.5 truncate">
              <Loader2 className="w-4 h-4 animate-spin text-sky-600 shrink-0" />
              <span className="truncate">{singlePublishProgress.label}</span>
            </span>
            <span className="shrink-0 font-mono-tabular">
              {formatDataSize(singlePublishProgress.loaded)} / {formatDataSize(singlePublishProgress.total)} (
              {Math.min(
                100,
                Math.round(
                  (singlePublishProgress.loaded / Math.max(1, singlePublishProgress.total)) * 100
                )
              )}
              %)
            </span>
          </div>
          <div className="w-full h-2.5 rounded-full bg-sky-100 dark:bg-slate-800 overflow-hidden">
            <div
              style={{
                width: `${Math.min(
                  100,
                  Math.max(
                    4,
                    Math.round(
                      (singlePublishProgress.loaded / Math.max(1, singlePublishProgress.total)) * 100
                    )
                  )
                )}%`,
              }}
              className="h-full rounded-full bg-gradient-to-r from-sky-500 via-cyan-500 to-emerald-500 transition-all duration-150"
            />
          </div>
        </div>
      )}
      <input
        ref={reuploadInputRef}
        type="file"
        accept=".html,.htm"
        onChange={handleReuploadFileChange}
        className="hidden"
      />
      <input
        ref={bulkMatchReuploadInputRef}
        type="file"
        accept=".html,.htm,text/html"
        multiple
        onChange={(e) => void handleBulkMatchReuploadFiles(e)}
        className="hidden"
      />
      <input
        ref={logoFileInputRef}
        type="file"
        accept="image/*"
        onChange={handlePortalLogoFileSelect}
        className="hidden"
      />
      <input
        ref={bannerFileInputRef}
        type="file"
        accept="image/*"
        onChange={handleBannerFileSelect}
        className="hidden"
      />
      <input
        ref={symbolsPdfInputRef}
        type="file"
        accept=".pdf,application/pdf"
        onChange={handleSymbolsPdfFileSelect}
        className="hidden"
      />

      {/* Studio Header & Sub-Navigation */}
      <div className="ice-glass-strong rounded-3xl p-5 md:p-7 flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div className="flex items-center gap-4">
          {/* Quick Clickable Logo Preview & Change Button */}
          <div className="relative group shrink-0">
            <img
              src={
                portalLogoUrl ||
                '/assets/aistudio/Screenshot_2026-11-11-14-19-47-09_40deb401b9ffe8e1df2f1cc5ba480b12_d6e28b87.jpg'
              }
              alt="Portal Logo"
              onClick={() => logoFileInputRef.current?.click()}
              className="w-16 h-16 rounded-2xl object-cover border-2 border-sky-400 shadow-md cursor-pointer"
              title="Click to upload a new Website Logo"
            />
            <button
              type="button"
              onClick={() => logoFileInputRef.current?.click()}
              className="mt-1.5 w-full px-2 py-1 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-[10px] font-extrabold text-center block shadow-sm"
            >
              Change Logo
            </button>
          </div>

          <div>
            <div className="inline-flex items-center gap-2 text-xs font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400 mb-1">
              <ShieldCheck className="w-4 h-4 text-sky-500" /> Admin Control Center · Vs Test Studio
            </div>
            <h2 className="text-2xl md:text-3xl font-extrabold text-black dark:text-white">
              Admin Studio &amp; Student Control
            </h2>
            <p className="text-xs sm:text-sm text-black/75 dark:text-white/80 mt-0.5">
              Upload &amp; schedule tests, change website logo, send live push notifications, and monitor students.
            </p>
          </div>
        </div>

        {/* Studio Navigation Tabs */}
        <div className="flex flex-wrap items-center gap-2">
          <div className="inline-flex flex-wrap items-center gap-1.5 p-1.5 rounded-2xl ice-glass">
            <button
              type="button"
              onClick={() => setActiveSubTab('analytics')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition ${
                activeSubTab === 'analytics'
                  ? 'ice-glow-btn'
                  : 'text-black dark:text-white hover:bg-white/75 dark:hover:bg-slate-800'
              }`}
            >
              <BarChart3 className="w-4 h-4" />
              Analytics
            </button>

            <button
              type="button"
              onClick={() => setActiveSubTab('upload')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition ${
                activeSubTab === 'upload'
                  ? 'ice-glow-btn'
                  : 'text-black dark:text-white hover:bg-white/75 dark:hover:bg-slate-800'
              }`}
            >
              <Upload className="w-4 h-4" />
              Upload &amp; Schedule
            </button>

            <button
              type="button"
              onClick={() => setActiveSubTab('manage')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition ${
                activeSubTab === 'manage'
                  ? 'ice-glow-btn'
                  : 'text-black dark:text-white hover:bg-white/75 dark:hover:bg-slate-800'
              }`}
            >
              <Settings2 className="w-4 h-4" />
              Tests ({tests.length})
            </button>

            <button
              type="button"
              onClick={() => setActiveSubTab('drive')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition ${
                activeSubTab === 'drive'
                  ? 'ice-glow-btn'
                  : 'text-black dark:text-white hover:bg-white/75 dark:hover:bg-slate-800'
              }`}
            >
              <Cloud className="w-4 h-4 text-sky-500" />
              Google Drive
              {driveConnected && (
                <span className="w-2 h-2 rounded-full bg-emerald-500 inline-block" />
              )}
            </button>

            <button
              type="button"
              onClick={() => setActiveSubTab('notifications')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition ${
                activeSubTab === 'notifications'
                  ? 'ice-glow-btn'
                  : 'text-black dark:text-white hover:bg-white/75 dark:hover:bg-slate-800'
              }`}
            >
              <Bell className="w-4 h-4 text-amber-500" />
              Send Notification ({notifications.length})
            </button>

            <button
              type="button"
              onClick={() => {
                setActiveSubTab('students');
                if (onSyncAllStudents) void onSyncAllStudents();
              }}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition ${
                activeSubTab === 'students'
                  ? 'ice-glow-btn'
                  : 'text-black dark:text-white hover:bg-white/75 dark:hover:bg-slate-800'
              }`}
            >
              <Users className="w-4 h-4 text-emerald-500" />
              <span>Logged-In Users ({unifiedStudentsWithAttempts.length})</span>
            </button>

            <button
              type="button"
              onClick={() => setActiveSubTab('domain')}
              className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl text-xs sm:text-sm font-bold transition ${
                activeSubTab === 'domain'
                  ? 'ice-glow-btn'
                  : 'text-black dark:text-white hover:bg-white/75 dark:hover:bg-slate-800'
              }`}
            >
              <Globe className="w-4 h-4" />
              Logo &amp; Domain
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              disabled={isRepostingAllLive}
              onClick={() => void handleRepostAllTestsLive()}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-2xl bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 disabled:opacity-60 text-white shadow-md text-xs font-extrabold transition cursor-pointer"
              title="Unlock any scheduled tests, refresh all papers, and publish all tests LIVE to all students"
            >
              {isRepostingAllLive ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin" />
              ) : (
                <Sparkles className="w-3.5 h-3.5" />
              )}
              <span>{isRepostingAllLive ? 'Going Live...' : 'Repost & Live All'}</span>
            </button>
            {onBackToStudentPortal && (
              <button
                type="button"
                onClick={onBackToStudentPortal}
                className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-2xl ice-glass hover:bg-white/90 dark:hover:bg-slate-800 text-sky-900 dark:text-sky-200 border border-sky-200/80 dark:border-slate-700 text-xs font-bold transition"
                title="Switch to Student Portal without locking Admin"
              >
                <ArrowLeft className="w-3.5 h-3.5" /> Student Portal
              </button>
            )}
            <button
              type="button"
              onClick={onLockStudio}
              className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-2xl bg-rose-50/90 hover:bg-rose-100 text-rose-800 border border-rose-200 text-xs font-bold transition"
              title="Lock Admin Studio & Return to Student View"
            >
              <Lock className="w-3.5 h-3.5" /> Lock Admin
            </button>
          </div>
        </div>
      </div>

      {/* 1-Click Master Google Drive Folder (1o-fFHj9Nmiy7CI1aMiENsmbcWmRJM_P-) Import & Auto-Sync Bar */}
      {activeSubTab !== 'drive' && (
        <div className="ice-glass-strong rounded-2xl p-3.5 sm:p-4 border-2 border-emerald-300/90 dark:border-emerald-700/80 flex flex-col lg:flex-row lg:items-center justify-between gap-3 shadow-sm">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-emerald-100 dark:bg-emerald-900/50 text-emerald-700 dark:text-emerald-300 flex items-center justify-center shrink-0">
              <Cloud className="w-5 h-5" />
            </div>
            <div className="text-xs sm:text-sm">
              <div className="font-black text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                <span>
                  Google Drive Master Folder Linked (1o-fFHj9Nmiy7CI1aMiENsmbcWmRJM_P-)
                </span>
                <span className="px-2 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200 text-[11px] font-extrabold">
                  {tests.length} Tests Live · {folders.length} Folders
                </span>
              </div>
              <p className="text-slate-600 dark:text-slate-300 text-xs mt-0.5">
                Import all folders, HTML/PDF tests &amp; syllabus PDFs directly from your Google Drive folder in 1 click. All new tests uploaded here also save into their matching Drive subfolder automatically.
              </p>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <a
              href="https://drive.google.com/drive/folders/1o-fFHj9Nmiy7CI1aMiENsmbcWmRJM_P-"
              target="_blank"
              rel="noopener noreferrer"
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-white dark:bg-slate-800 hover:bg-slate-50 text-slate-800 dark:text-slate-100 border border-slate-200 dark:border-slate-700 text-xs font-extrabold shadow-sm transition"
            >
              <ExternalLink className="w-3.5 h-3.5 text-sky-600" />
              Open Drive Folder
            </a>
            <button
              type="button"
              onClick={() => {
                setActiveSubTab('drive');
                setDriveRootSyncTrigger((c) => c + 1);
              }}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gradient-to-r from-emerald-600 to-sky-600 hover:from-emerald-500 hover:to-sky-500 text-white text-xs font-black shadow-md transition cursor-pointer"
            >
              <RefreshCw className="w-3.5 h-3.5" />
              {driveConnected
                ? 'Import & Activate All Tests + Syllabus from Drive'
                : 'Connect Drive & Import All Folders, Tests + Syllabus'}
            </button>
          </div>
        </div>
      )}

      {/* Global Missing HTML Quick-Fix Bar (visible on Analytics / Upload / Drive tabs too!) */}
      {missingHtmlTests.length > 0 && activeSubTab !== 'manage' && (
        <div className="ice-glass-strong rounded-2xl p-3.5 sm:p-4 border-2 border-amber-300/90 dark:border-amber-700/80 flex flex-col lg:flex-row lg:items-center justify-between gap-3 shadow-sm">
          <div className="flex items-start sm:items-center gap-3">
            <div className="w-9 h-9 rounded-xl bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
              <AlertCircle className="w-5 h-5" />
            </div>
            <div className="text-xs sm:text-sm">
              <div className="font-black text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                <span>
                  ⚠️ {missingHtmlTests.length} Test{missingHtmlTests.length > 1 ? 's' : ''} Missing HTML
                </span>
                <span className="px-2 py-0.5 rounded-md bg-emerald-100 dark:bg-emerald-900/50 text-emerald-800 dark:text-emerald-200 text-[11px] font-extrabold">
                  {Math.max(0, tests.length - missingHtmlTests.length)} Playable
                </span>
              </div>
              <div className="text-slate-600 dark:text-slate-300 text-xs mt-0.5">
                {missingRecoveryState?.running
                  ? `${missingRecoveryState.label} (${missingRecoveryState.current}/${missingRecoveryState.total}, ${missingRecoveryState.recovered} recovered)`
                  : '1 click me Google Drive / Cache se auto-recover karein ya apni .html files bulk upload karke Google Drive par fix karein.'}
              </div>
            </div>
          </div>
          <div className="flex flex-wrap items-center gap-2 shrink-0">
            <button
              type="button"
              disabled={Boolean(missingRecoveryState?.running)}
              onClick={() => void handleAutoRecoverMissingHtml()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-extrabold shadow-sm transition cursor-pointer"
            >
              <Sparkles className="w-3.5 h-3.5" />
              Auto-Recover (Drive / Cache)
            </button>
            <button
              type="button"
              disabled={Boolean(missingRecoveryState?.running)}
              onClick={() => bulkMatchReuploadInputRef.current?.click()}
              className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white text-xs font-extrabold shadow-sm transition cursor-pointer"
            >
              <Upload className="w-3.5 h-3.5" />
              Bulk Upload HTML → Drive
            </button>
            <button
              type="button"
              onClick={() => setActiveSubTab('manage')}
              className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-amber-100 hover:bg-amber-200 dark:bg-amber-900/50 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700 text-xs font-extrabold transition cursor-pointer"
            >
              Manage ({missingHtmlTests.length})
            </button>
          </div>
        </div>
      )}

      {/* =====================================================================
          TAB 1: ANALYTICS TAB (Simple Chart of Test Opens & Plays by Students)
         ===================================================================== */}
      {activeSubTab === 'analytics' && (
        <div className="space-y-6">
          {/* 4 KPI Summary Cards */}
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
            <div className="ice-glass rounded-2xl p-5">
              <div className="flex items-center justify-between text-xs font-bold uppercase tracking-wider text-sky-800">
                <span>Total Test Opens</span>
                <Eye className="w-4 h-4 text-sky-600" />
              </div>
              <div className="text-3xl font-extrabold text-slate-900 font-mono-tabular mt-2">
                {totalOpens}
              </div>
              <p className="text-xs text-slate-600 mt-1">
                Times students opened a test card
              </p>
            </div>

            <div className="ice-glass rounded-2xl p-5">
              <div className="flex items-center justify-between text-xs font-bold uppercase tracking-wider text-cyan-800">
                <span>Total Tests Played</span>
                <Play className="w-4 h-4 text-cyan-600" />
              </div>
              <div className="text-3xl font-extrabold text-slate-900 font-mono-tabular mt-2">
                {totalPlays}
              </div>
              <p className="text-xs text-slate-600 mt-1">
                Active CBT exam sessions started
              </p>
            </div>

            <div className="ice-glass rounded-2xl p-5">
              <div className="flex items-center justify-between text-xs font-bold uppercase tracking-wider text-emerald-800">
                <span>Completed Submissions</span>
                <CheckCircle2 className="w-4 h-4 text-emerald-600" />
              </div>
              <div className="text-3xl font-extrabold text-slate-900 font-mono-tabular mt-2">
                {totalCompletions}
              </div>
              <p className="text-xs text-slate-600 mt-1">
                Play-to-finish rate:{' '}
                <span className="font-mono-tabular font-bold text-emerald-700">
                  {totalPlays > 0 ? Math.round((totalCompletions / totalPlays) * 100) : 0}%
                </span>
              </p>
            </div>

            <button
              type="button"
              onClick={() => {
                setActiveSubTab('students');
                setStudentTrackTestFilter('ALL');
                setStudentTrackStatusFilter('all');
                if (onSyncAllStudents) void onSyncAllStudents();
              }}
              className="ice-glass rounded-2xl p-5 text-left hover:ring-2 hover:ring-indigo-400 transition cursor-pointer"
              title="Click to view all logged-in users & students"
            >
              <div className="flex items-center justify-between text-xs font-bold uppercase tracking-wider text-indigo-800">
                <span>All Logged-In Users</span>
                <Users className="w-4 h-4 text-indigo-600" />
              </div>
              <div className="text-3xl font-extrabold text-slate-900 font-mono-tabular mt-2 flex items-center gap-2">
                <span>{unifiedStudentsWithAttempts.length}</span>
                <span className="text-xs font-extrabold px-2 py-0.5 rounded-full bg-emerald-500/15 text-emerald-700 border border-emerald-500/40">
                  🟢{' '}
                  {
                    unifiedStudentsWithAttempts.filter(
                      (s) =>
                        Date.now() -
                          Number(s.lastOnlineAt || s.lastLoginAt || s.createdAt || 0) <
                        120000
                    ).length
                  }{' '}
                  Online
                </span>
              </div>
              <p className="text-xs text-indigo-700 font-bold mt-1">
                Tap to view full login list &amp; details →
              </p>
            </button>
          </div>

          {/* Quick Preview of All Logged-In Users right on the Admin Dashboard */}
          <div className="ice-glass-strong rounded-3xl p-5 sm:p-6 border border-indigo-200/80 dark:border-slate-700 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h3 className="text-base sm:text-lg font-extrabold text-slate-900 dark:text-white flex items-center gap-2">
                  <Users className="w-5 h-5 text-indigo-600 dark:text-indigo-400" />
                  <span>
                    👥 Logged-In Users &amp; Students ({unifiedStudentsWithAttempts.length})
                  </span>
                </h3>
                <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5">
                  जितने भी लोगों ने पोर्टल पर Login किया है (Google / Email / Roll No), वे सभी यहाँ लाइव दिख रहे हैं।
                </p>
              </div>
              <div className="flex items-center gap-2">
                {onSyncAllStudents && (
                  <button
                    type="button"
                    disabled={Boolean(studentsSyncStatus?.syncing)}
                    onClick={() => void onSyncAllStudents()}
                    className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-60 text-white text-xs font-extrabold cursor-pointer"
                  >
                    <RefreshCw
                      className={`w-3.5 h-3.5 ${studentsSyncStatus?.syncing ? 'animate-spin' : ''}`}
                    />
                    <span>{studentsSyncStatus?.syncing ? 'Syncing...' : 'Refresh Logins'}</span>
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => {
                    setActiveSubTab('students');
                    setStudentTrackTestFilter('ALL');
                    setStudentTrackStatusFilter('all');
                    if (onSyncAllStudents) void onSyncAllStudents();
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-extrabold shadow-sm cursor-pointer"
                >
                  <span>Open Full Logged-In Directory ({unifiedStudentsWithAttempts.length}) →</span>
                </button>
              </div>
            </div>

            {unifiedStudentsWithAttempts.length > 0 && (
              <div className="flex flex-wrap gap-2 pt-1 max-h-40 overflow-y-auto">
                {unifiedStudentsWithAttempts.slice(0, 24).map((st) => {
                  const lastTs = Number(
                    st.lastOnlineAt || st.lastLoginAt || st.createdAt || Date.now()
                  );
                  const online = Date.now() - lastTs < 120000;
                  return (
                    <button
                      key={st.id}
                      type="button"
                      onClick={() => {
                        setActiveSubTab('students');
                        setStudentTrackTestFilter('ALL');
                        setStudentTrackStatusFilter('all');
                      }}
                      className="inline-flex items-center gap-2 px-3 py-1.5 rounded-xl bg-white/90 dark:bg-slate-800/90 border border-sky-200/80 dark:border-slate-700 text-left text-xs hover:border-indigo-400 transition cursor-pointer"
                    >
                      <span
                        className={`w-2 h-2 rounded-full shrink-0 ${
                          online ? 'bg-emerald-500 animate-ping' : 'bg-slate-400'
                        }`}
                      />
                      <span className="font-extrabold text-black dark:text-white truncate max-w-[140px]">
                        {st.fullName || 'Student'}
                      </span>
                      <span className="font-mono-tabular text-[11px] text-sky-700 dark:text-sky-300 truncate max-w-[160px]">
                        ({st.emailOrRoll})
                      </span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>

          {/* Interactive Simple Bar Chart: Test Opens & Plays by Students */}
          <div className="ice-glass-strong rounded-3xl p-6 md:p-8">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4 pb-6 border-b border-sky-200/80">
              <div>
                <h3 className="text-lg md:text-xl font-extrabold text-slate-900 flex items-center gap-2">
                  <BarChart3 className="w-5 h-5 text-sky-600" />
                  Student Test Opens & Plays Chart
                </h3>
                <p className="text-xs sm:text-sm text-slate-600 mt-0.5">
                  Visual comparison of how many times each NEET CBT test has been opened and played by students
                </p>
              </div>

              {/* Metric Filter Toggle */}
              <div className="inline-flex flex-wrap items-center gap-1 p-1 rounded-xl ice-glass self-start">
                {(
                  [
                    { id: 'both', label: 'Opens + Plays' },
                    { id: 'openCount', label: 'Opened Only' },
                    { id: 'playCount', label: 'Played Only' },
                    { id: 'completionCount', label: 'Completed' },
                  ] as const
                ).map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => setChartFilter(item.id)}
                    className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                      chartFilter === item.id
                        ? 'bg-sky-600 text-white shadow-xs'
                        : 'text-slate-700 hover:bg-white/70'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Chart Legend */}
            <div className="flex flex-wrap items-center gap-5 pt-4 pb-2 text-xs font-semibold text-slate-700">
              {(chartFilter === 'both' || chartFilter === 'openCount') && (
                <div className="flex items-center gap-2">
                  <span className="w-3.5 h-3.5 rounded-sm bg-gradient-to-t from-sky-500 to-sky-300 border border-sky-600 shadow-[0_0_10px_rgba(14,165,233,0.4)]" />
                  <span>Opened by Students</span>
                </div>
              )}
              {(chartFilter === 'both' || chartFilter === 'playCount') && (
                <div className="flex items-center gap-2">
                  <span className="w-3.5 h-3.5 rounded-sm bg-gradient-to-t from-cyan-600 to-teal-400 border border-cyan-700 shadow-[0_0_10px_rgba(6,182,212,0.4)]" />
                  <span>Played / Started Exam</span>
                </div>
              )}
              {chartFilter === 'completionCount' && (
                <div className="flex items-center gap-2">
                  <span className="w-3.5 h-3.5 rounded-sm bg-gradient-to-t from-emerald-600 to-emerald-400 border border-emerald-700" />
                  <span>Completed Exam</span>
                </div>
              )}
            </div>

            {/* Responsive Vertical Bar Chart Canvas */}
            {tests.length === 0 ? (
              <div className="py-12 text-center text-slate-500 text-sm">
                No tests available yet. Upload an HTML or PDF test to view student play analytics.
              </div>
            ) : (
              <div className="mt-4 pt-6 pb-2 overflow-x-auto">
                <div className="min-w-[520px]">
                  <div className="relative h-64 flex items-end justify-around gap-6 px-6 border-b border-sky-300/90 bg-gradient-to-b from-white/30 to-sky-50/40 rounded-t-2xl pt-8">
                    {[0.25, 0.5, 0.75, 1].map((ratio) => (
                      <div
                        key={ratio}
                        style={{ bottom: `${ratio * 82}%` }}
                        className="absolute inset-x-4 border-t border-dashed border-sky-200/80 pointer-events-none flex items-center"
                      >
                        <span className="text-[10px] font-mono-tabular text-slate-400 -mt-4 bg-white/70 px-1 rounded">
                          {Math.round(maxChartVal * ratio)}
                        </span>
                      </div>
                    ))}

                    {tests.map((test) => {
                      const opens = test.openCount || 0;
                      const plays = test.playCount || 0;
                      const completions = test.completionCount || 0;

                      const openHeightPct = Math.max(6, Math.round((opens / maxChartVal) * 82));
                      const playHeightPct = Math.max(6, Math.round((plays / maxChartVal) * 82));
                      const compHeightPct = Math.max(6, Math.round((completions / maxChartVal) * 82));
                      const isHovered = hoveredBarId === test.id;

                      return (
                        <div
                          key={test.id}
                          onMouseEnter={() => setHoveredBarId(test.id)}
                          onMouseLeave={() => setHoveredBarId(null)}
                          className="relative flex-1 max-w-[180px] h-full flex flex-col justify-end items-center group"
                        >
                          {isHovered && (
                            <div className="absolute -top-2 z-20 ice-glass-strong rounded-xl px-3 py-2 text-[11px] shadow-lg border border-sky-300 whitespace-nowrap pointer-events-none">
                              <div className="font-bold text-slate-900 truncate max-w-[180px]">
                                {test.title}
                              </div>
                              <div className="text-sky-700 font-mono-tabular">
                                Opened: <strong>{opens}</strong> · Played: <strong>{plays}</strong> · Done:{' '}
                                <strong>{completions}</strong>
                              </div>
                            </div>
                          )}

                          <div className="w-full h-full flex items-end justify-center gap-2 sm:gap-3 px-2">
                            {(chartFilter === 'both' || chartFilter === 'openCount') && (
                              <div
                                style={{ height: `${openHeightPct}%` }}
                                className="w-7 sm:w-10 rounded-t-xl bg-gradient-to-t from-sky-600 via-sky-500 to-sky-300 border border-sky-400 shadow-[0_0_16px_rgba(14,165,233,0.35)] transition-all duration-500 flex flex-col items-center justify-start pt-1"
                              >
                                <span className="-mt-6 text-xs font-extrabold font-mono-tabular text-sky-900 bg-white/85 px-1.5 py-0.5 rounded-md border border-sky-200 shadow-2xs">
                                  {opens}
                                </span>
                              </div>
                            )}

                            {(chartFilter === 'both' || chartFilter === 'playCount') && (
                              <div
                                style={{ height: `${playHeightPct}%` }}
                                className="w-7 sm:w-10 rounded-t-xl bg-gradient-to-t from-cyan-700 via-cyan-500 to-teal-300 border border-cyan-400 shadow-[0_0_16px_rgba(6,182,212,0.35)] transition-all duration-500 flex flex-col items-center justify-start pt-1"
                              >
                                <span className="-mt-6 text-xs font-extrabold font-mono-tabular text-cyan-950 bg-white/85 px-1.5 py-0.5 rounded-md border border-cyan-200 shadow-2xs">
                                  {plays}
                                </span>
                              </div>
                            )}

                            {chartFilter === 'completionCount' && (
                              <div
                                style={{ height: `${compHeightPct}%` }}
                                className="w-8 sm:w-12 rounded-t-xl bg-gradient-to-t from-emerald-700 via-emerald-500 to-emerald-300 border border-emerald-400 shadow-[0_0_16px_rgba(16,185,129,0.35)] transition-all duration-500 flex flex-col items-center justify-start pt-1"
                              >
                                <span className="-mt-6 text-xs font-extrabold font-mono-tabular text-emerald-950 bg-white/85 px-1.5 py-0.5 rounded-md border border-emerald-200 shadow-2xs">
                                  {completions}
                                </span>
                              </div>
                            )}
                          </div>
                        </div>
                      );
                    })}
                  </div>

                  {/* X-Axis Test Labels */}
                  <div className="flex items-start justify-around gap-6 px-6 pt-3">
                    {tests.map((test) => (
                      <div key={test.id} className="flex-1 max-w-[180px] text-center">
                        <div className="text-xs font-bold text-slate-900 line-clamp-1" title={test.title}>
                          {test.title}
                        </div>
                        <div className="text-[11px] text-slate-500 truncate">{test.subject}</div>
                      </div>
                    ))}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Per-Test Analytics Breakdown Table */}
          <div className="ice-glass rounded-3xl p-6">
            <div className="flex flex-wrap items-center justify-between gap-2 mb-4">
              <h3 className="text-base md:text-lg font-bold text-slate-900">
                Per-Test Engagement & Score Breakdown
              </h3>
              <span className="text-xs text-slate-600">
                Click <strong>+1 Play</strong> to test real-time chart updates
              </span>
            </div>

            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs sm:text-sm">
                <thead>
                  <tr className="border-b border-sky-200/90 text-slate-600">
                    <th className="py-3 px-3 font-semibold">Test Name</th>
                    <th className="py-3 px-3 font-semibold">Subject</th>
                    <th className="py-3 px-3 font-semibold text-right">Questions</th>
                    <th className="py-3 px-3 font-semibold text-right text-sky-800">Opened</th>
                    <th className="py-3 px-3 font-semibold text-right text-cyan-800">Played</th>
                    <th className="py-3 px-3 font-semibold text-right text-emerald-800">Completed</th>
                    <th className="py-3 px-3 font-semibold text-right">Avg Score</th>
                    <th className="py-3 px-3 font-semibold text-right">Quick Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-sky-100">
                  {tests.map((t) => {
                    const avgScore =
                      t.completionCount && t.totalScoreSum
                        ? Math.round(t.totalScoreSum / t.completionCount)
                        : 0;
                    return (
                      <tr key={t.id} className="hover:bg-white/60 transition">
                        <td className="py-3 px-3 font-bold text-slate-900">{t.title}</td>
                        <td className="py-3 px-3 text-slate-600">{t.subject}</td>
                        <td className="py-3 px-3 text-right font-mono-tabular">{t.totalQuestions}</td>
                        <td className="py-3 px-3 text-right font-mono-tabular font-bold text-sky-700">
                          {t.openCount || 0}
                        </td>
                        <td className="py-3 px-3 text-right font-mono-tabular font-bold text-cyan-700">
                          {t.playCount || 0}
                        </td>
                        <td className="py-3 px-3 text-right font-mono-tabular font-bold text-emerald-700">
                          {t.completionCount || 0}
                        </td>
                        <td className="py-3 px-3 text-right font-mono-tabular text-slate-800">
                          {avgScore} / {t.maxMarks}
                        </td>
                        <td className="py-3 px-3 text-right">
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={() => onSimulateEngagement(t.id, 'openCount')}
                              className="px-2.5 py-1 rounded-lg ice-glass hover:bg-white text-[11px] font-bold text-sky-800"
                            >
                              +1 Open
                            </button>
                            <button
                              type="button"
                              onClick={() => onSimulateEngagement(t.id, 'playCount')}
                              className="px-2.5 py-1 rounded-lg ice-glass hover:bg-white text-[11px] font-bold text-cyan-800"
                            >
                              +1 Play
                            </button>
                          </div>
                        </td>
                      </tr>
                    );
                  })}
                </tbody>
              </table>
            </div>
          </div>

          {/* Recent Student Attempts Feed */}
          {attempts.length > 0 && (
            <div className="ice-glass rounded-3xl p-6">
              <h3 className="text-base md:text-lg font-bold text-slate-900 mb-4 flex items-center gap-2">
                <Trophy className="w-5 h-5 text-sky-600" /> Recent Student Submissions ({attempts.length})
              </h3>
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs sm:text-sm">
                  <thead>
                    <tr className="border-b border-sky-200/80 text-slate-600">
                      <th className="py-2.5 px-3 font-semibold">Student</th>
                      <th className="py-2.5 px-3 font-semibold">Email / ID</th>
                      <th className="py-2.5 px-3 font-semibold">Test Name</th>
                      <th className="py-2.5 px-3 font-semibold text-right">Score</th>
                      <th className="py-2.5 px-3 font-semibold text-right">Accuracy</th>
                      <th className="py-2.5 px-3 font-semibold text-right">Time Taken</th>
                      <th className="py-2.5 px-3 font-semibold text-right">Date &amp; Time</th>
                      {onDeleteAttempt && <th className="py-2.5 px-3 font-semibold text-right">Action</th>}
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-sky-100">
                    {attempts.slice(0, 40).map((att, i) => (
                      <tr key={att.id || i} className="hover:bg-white/50">
                        <td className="py-2.5 px-3 font-bold text-slate-900">
                          {att.studentName}
                          {att.studentBatch && (
                            <span className="ml-2 text-[10px] px-2 py-0.5 rounded bg-sky-100 text-sky-800">
                              {att.studentBatch}
                            </span>
                          )}
                        </td>
                        <td className="py-2.5 px-3 font-mono-tabular text-xs text-sky-800">
                          {att.studentEmail || '—'}
                        </td>
                        <td className="py-2.5 px-3 font-semibold text-slate-800">{att.testTitle}</td>
                        <td className="py-2.5 px-3 text-right font-mono-tabular font-extrabold text-emerald-700">
                          {att.score} / {att.maxMarks}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-tabular text-sky-700 font-semibold">
                          {att.accuracy}%
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-tabular text-slate-600">
                          {Math.floor(att.timeTakenSeconds / 60)}m {att.timeTakenSeconds % 60}s
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono-tabular text-xs font-semibold text-slate-700">
                          {new Date(att.completedAt).toLocaleString('en-IN', {
                            day: '2-digit',
                            month: 'short',
                            year: 'numeric',
                            hour: '2-digit',
                            minute: '2-digit',
                          })}
                        </td>
                        {onDeleteAttempt && att.id && (
                          <td className="py-2.5 px-3 text-right">
                            <button
                              type="button"
                              onClick={() => onDeleteAttempt(att.id!)}
                              className="px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold inline-flex items-center gap-1"
                            >
                              <Trash2 className="w-3 h-3" /> Delete
                            </button>
                          </td>
                        )}
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          TAB 2: ADVANCED 10,000 MB (10 GB) HIGH-SPEED UPLOAD ENGINE (FILES + FOLDERS + DRAG & DROP)
         ===================================================================== */}
      {activeSubTab === 'upload' && (
        <div className="space-y-6">
          {/* Google Drive Storage Quick Status Bar */}
          <div className="ice-glass rounded-2xl p-3.5 sm:p-4 border border-sky-200/80 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div className="w-9 h-9 rounded-xl bg-sky-100 dark:bg-sky-900/40 text-sky-600 dark:text-sky-400 flex items-center justify-center shrink-0">
                <Cloud className="w-5 h-5" />
              </div>
              <div className="text-xs sm:text-sm">
                <div className="font-extrabold text-slate-900 dark:text-white">
                  {driveConnected
                    ? `Google Drive Connected (${driveConnectedEmail || 'Active'})`
                    : 'Use Google Drive Storage to avoid app storage limits'}
                </div>
                <div className="text-slate-600 dark:text-slate-400 text-xs">
                  {driveConnected && autoUploadToDrive
                    ? 'New HTML & PDF uploads will save straight to your Google Drive folder (0 MB server disk used).'
                    : 'Connect your Google Drive to store unlimited large test papers in your own Drive.'}
                </div>
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-2 shrink-0">
              <label className="inline-flex items-center gap-1.5 text-xs font-bold text-slate-700 dark:text-slate-200 px-2.5 py-1.5 rounded-lg bg-white/80 dark:bg-slate-800 border border-slate-200 dark:border-slate-700 cursor-pointer">
                <input
                  type="checkbox"
                  checked={autoUploadToDrive}
                  onChange={(e) => setAutoUploadToDrive(e.target.checked)}
                  className="w-3.5 h-3.5 accent-sky-600"
                />
                Auto-Save to Drive
              </label>
              {!driveConnected && (
                <button
                  type="button"
                  onClick={() => void ensureDriveConnectedForAutoUpload(true)}
                  className="px-3.5 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold transition cursor-pointer shadow-sm"
                >
                  Sign in with Google Drive
                </button>
              )}
              <button
                type="button"
                onClick={() => setActiveSubTab('drive')}
                className="px-3.5 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold transition cursor-pointer"
              >
                {driveConnected ? 'Manage Drive' : 'Drive Panel'}
              </button>
            </div>
          </div>

          {/* Student Upload Notification ON/OFF Switch (Applies to Single, Bulk, PDF & Drive Auto-Publish) */}
          <div className="ice-glass rounded-2xl p-3.5 sm:p-4 border border-slate-200/80 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
            <div className="flex items-center gap-3">
              <div
                className={`w-9 h-9 rounded-xl flex items-center justify-center shrink-0 ${
                  notifyOnPublish
                    ? 'bg-emerald-100 dark:bg-emerald-900/40 text-emerald-700 dark:text-emerald-300'
                    : 'bg-amber-100 dark:bg-amber-900/40 text-amber-700 dark:text-amber-300'
                }`}
              >
                {notifyOnPublish ? <Bell className="w-5 h-5" /> : <BellOff className="w-5 h-5" />}
              </div>
              <div className="text-xs sm:text-sm">
                <div className="font-extrabold text-slate-900 dark:text-white">
                  Upload Notification to Students (टेस्ट अपलोड नोटिफिकेशन)
                </div>
                <div className="text-slate-600 dark:text-slate-400 text-xs">
                  {notifyOnPublish
                    ? 'ON · Test upload/publish hote hi sabhi students ko notification jayega.'
                    : 'OFF · Silent upload mode — students ko koi notification nahi bheja jayega.'}
                </div>
              </div>
            </div>
            <div className="flex items-center gap-2 shrink-0">
              <button
                type="button"
                onClick={() => setNotifyOnPublish(!notifyOnPublish)}
                className={`inline-flex items-center gap-2 px-4 py-2 rounded-xl text-xs font-extrabold transition cursor-pointer shadow-sm ${
                  notifyOnPublish
                    ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                    : 'bg-amber-100 hover:bg-amber-200 dark:bg-amber-900/50 text-amber-900 dark:text-amber-200 border border-amber-300 dark:border-amber-700'
                }`}
              >
                {notifyOnPublish ? <Bell className="w-3.5 h-3.5" /> : <BellOff className="w-3.5 h-3.5" />}
                {notifyOnPublish ? 'Notification: ON' : 'Notification: OFF'}
              </button>
            </div>
          </div>

          {/* 10,000 MB (10 GB) High-Speed Engine Telemetry Banner */}
          <div className="ice-glass-strong rounded-3xl p-4 sm:p-5 border border-sky-300/80 dark:border-slate-700">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
              <div className="flex items-start sm:items-center gap-3.5">
                <div className="w-11 h-11 rounded-2xl bg-sky-600 text-white flex items-center justify-center shrink-0 shadow-md">
                  <Upload className="w-5 h-5" />
                </div>
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="px-2.5 py-0.5 rounded-lg bg-emerald-100 text-emerald-900 border border-emerald-300 text-[11px] font-extrabold">
                      ● 10 GB RAM + 10,000 MB (10 GB) Storage Ready
                    </span>
                    <span className="px-2.5 py-0.5 rounded-lg bg-sky-100 text-sky-900 border border-sky-300 text-[11px] font-extrabold">
                      6x Parallel Chunk Stream
                    </span>
                    <span className="px-2.5 py-0.5 rounded-lg bg-cyan-100 text-cyan-900 border border-cyan-300 text-[11px] font-extrabold">
                      Unlimited Tests Upload
                    </span>
                  </div>
                  <h4 className="text-sm sm:text-base font-extrabold text-black dark:text-white mt-1">
                    Advanced 10 GB RAM &amp; 10,000 MB (10 GB) Bulk &amp; Folder Upload Engine (Zero Lag · Unlimited Tests)
                  </h4>
                </div>
              </div>

              <div className="flex flex-col sm:items-end justify-center text-xs font-mono-tabular">
                <div className="font-extrabold text-black dark:text-white">
                  Used: {formatDataSize(storageStats.usedDiskBytes)} / 10,000 MB (10 GB)
                </div>
                <div className="w-full sm:w-52 h-2 rounded-full bg-sky-100 dark:bg-slate-800 overflow-hidden mt-1.5 border border-sky-200 dark:border-slate-700">
                  <div
                    style={{
                      width: `${Math.min(
                        100,
                        Math.max(
                          2,
                          (storageStats.usedDiskBytes /
                            Math.max(1, storageStats.maxCapacityBytes)) *
                            100
                        )
                      )}%`,
                    }}
                    className="h-full bg-gradient-to-r from-sky-500 to-emerald-500 transition-all duration-300"
                  />
                </div>
                <span className="text-[11px] text-black/70 dark:text-white/75 mt-1">
                  {tests.length} Tests Active · 20MB–100MB+ Zero-Crash Stream Ready
                </span>
              </div>
            </div>
          </div>

          {/* Republish & Go Live Control Panel (Always Visible in Publish Tab!) */}
          {tests.length > 0 && (
            <div className="ice-glass-strong rounded-3xl p-4 sm:p-5 border-2 border-emerald-300/80 dark:border-emerald-700/70">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div>
                  <div className="inline-flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                    <RefreshCw className="w-3.5 h-3.5" />
                    Republish &amp; Live Controls (टेस्ट रीपब्लिश / लाइव करें)
                  </div>
                  <p className="text-xs text-black/75 dark:text-white/80 mt-0.5">
                    Instantly republish any existing test live (unlocks schedule, refreshes paper cache &amp; notifies students) or republish all {tests.length} tests at once.
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <select
                    value={quickRepublishTestId || tests[0]?.id || ''}
                    onChange={(e) => setQuickRepublishTestId(e.target.value)}
                    className="px-3 py-2 rounded-xl bg-white dark:bg-slate-800 border border-emerald-300 dark:border-slate-600 text-xs font-bold text-black dark:text-white max-w-[260px] truncate"
                  >
                    {tests.map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.title} ({t.totalQuestions} Qs)
                      </option>
                    ))}
                  </select>
                  <button
                    type="button"
                    disabled={Boolean(republishingTestId)}
                    onClick={() => {
                      const target = tests.find((t) => t.id === (quickRepublishTestId || tests[0]?.id));
                      if (target) void handleRepublishSingleTest(target);
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-extrabold shadow-sm transition cursor-pointer"
                  >
                    {republishingTestId ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    <span>{republishingTestId ? 'Republishing...' : 'Republish Selected Test'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={isRepostingAllLive}
                    onClick={() => void handleRepostAllTestsLive()}
                    className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-gradient-to-r from-sky-600 to-emerald-600 hover:from-sky-500 hover:to-emerald-500 disabled:opacity-60 text-white text-xs font-extrabold shadow-sm transition cursor-pointer"
                  >
                    {isRepostingAllLive ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <Sparkles className="w-3.5 h-3.5" />
                    )}
                    <span>{isRepostingAllLive ? 'Republishing All...' : `Republish All (${tests.length}) Live`}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          <div
            onDragOver={(e) => {
              e.preventDefault();
              e.stopPropagation();
              if (!isDraggingOverUpload) setIsDraggingOverUpload(true);
            }}
            onDragLeave={(e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingOverUpload(false);
            }}
            onDrop={async (e) => {
              e.preventDefault();
              e.stopPropagation();
              setIsDraggingOverUpload(false);
              if (isParsingFile) return;
              const droppedFiles = e.dataTransfer?.files
                ? Array.from(e.dataTransfer.files)
                : [];
              if (droppedFiles.length > 0) {
                await processSelectedFilesList(droppedFiles);
              }
            }}
            className={`ice-glass-strong rounded-3xl p-6 md:p-8 transition border-2 ${
              isDraggingOverUpload
                ? 'border-sky-500 bg-sky-50/90 dark:bg-slate-800/90 scale-[1.005]'
                : 'border-dashed border-sky-300/90 dark:border-slate-700'
            }`}
          >
            <div className="max-w-3xl mx-auto text-center space-y-4">
              <div className="w-14 h-14 rounded-2xl ice-glow-btn mx-auto flex items-center justify-center shadow-lg">
                <Upload className="w-7 h-7" />
              </div>
              <h3 className="text-xl md:text-2xl font-extrabold text-black dark:text-white">
                Upload Up to 10,000 MB (10 GB) of HTML / PDF / JSON Tests or Full Folders
              </h3>
              <p className="text-xs sm:text-sm text-black/80 dark:text-white/80">
                Select <strong>1 file</strong> to customize before publishing, select{' '}
                <strong>hundreds of HTML/PDF/JSON test files at once (10,000 MB तक डेटा एक साथ अपलोड करें)</strong>,
                or upload an <strong>entire folder</strong> directly into your chosen series!
              </p>

              {/* Target Folder Selector & Optional Default Banner Row */}
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 max-w-2xl mx-auto text-left pt-1">
                {folders.length > 0 && (
                  <div className="p-3 rounded-2xl ice-glass">
                    <label className="block text-xs font-extrabold text-black dark:text-white mb-1.5">
                      1. Select Target Folder (किस फ़ोल्डर में अपलोड करना है):
                    </label>
                    <select
                      value={
                        uploadTargetFolderId ||
                        (selectedAdminFolderId !== 'ALL'
                          ? selectedAdminFolderId
                          : folders[0]?.id || '')
                      }
                      onChange={(e) => setUploadTargetFolderId(e.target.value)}
                      className="w-full px-3 py-2 rounded-xl bg-white dark:bg-slate-800 border border-sky-200 dark:border-slate-700 text-xs sm:text-sm font-bold text-black dark:text-white"
                    >
                      {folders.map((f) => (
                        <option key={f.id} value={f.id}>
                          📁 {f.name}
                        </option>
                      ))}
                    </select>
                  </div>
                )}

                <div className="p-3 rounded-2xl ice-glass flex flex-col justify-between">
                  <label className="block text-xs font-extrabold text-black dark:text-white mb-1.5">
                    2. Pin Test / PDF to Top of Folder (टेस्ट या PDF को सबसे ऊपर पिन करें):
                  </label>
                  <button
                    type="button"
                    onClick={() => setPinUploadedTestsToTop((prev) => !prev)}
                    className={`w-full inline-flex items-center justify-center gap-2 px-3 py-2 rounded-xl border text-xs font-extrabold transition ${
                      pinUploadedTestsToTop
                        ? 'bg-amber-400 text-slate-950 border-amber-500 shadow-sm'
                        : 'bg-white dark:bg-slate-800 border-sky-200 dark:border-slate-700 text-black dark:text-white hover:bg-sky-50'
                    }`}
                  >
                    <Pin className="w-4 h-4" />
                    <span>
                      {pinUploadedTestsToTop
                        ? '📌 Pinned to Top of Folder (Active)'
                        : '📌 Pin Uploaded PDF / Test to Top'}
                    </span>
                  </button>
                </div>

                <div className="sm:col-span-2 p-3 rounded-2xl ice-glass space-y-2">
                  <label className="block text-xs font-extrabold text-black dark:text-white">
                    3. When Uploading a .PDF File (PDF कैसे अपलोड करें — Same PDF में रहे):
                  </label>
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <button
                      type="button"
                      onClick={() => setPdfUploadMode('normal_pdf')}
                      className={`px-3 py-2 rounded-xl border text-xs font-extrabold transition text-left ${
                        pdfUploadMode === 'normal_pdf'
                          ? 'bg-emerald-600 text-white border-emerald-500 shadow-sm'
                          : 'bg-white dark:bg-slate-800 border-sky-200 dark:border-slate-700 text-black dark:text-white'
                      }`}
                    >
                      📄 Same Exact PDF (Original PDF बिना बदले View &amp; Download — Recommended)
                    </button>
                    <button
                      type="button"
                      onClick={() => setPdfUploadMode('pdf_omr')}
                      className={`px-3 py-2 rounded-xl border text-xs font-extrabold transition text-left ${
                        pdfUploadMode === 'pdf_omr'
                          ? 'bg-sky-600 text-white border-sky-500 shadow-sm'
                          : 'bg-white dark:bg-slate-800 border-sky-200 dark:border-slate-700 text-black dark:text-white'
                      }`}
                    >
                      📝 PDF + Live OMR Exam (Only if OMR Bubbles needed)
                    </button>
                  </div>
                </div>

                <div className="sm:col-span-2 p-3 rounded-2xl ice-glass flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-xs font-extrabold text-black dark:text-white">
                      4. Optional Card Banner for Uploaded Tests (अपलोड होने वाले टेस्ट के लिए बैनर):
                    </div>
                    <div className="text-[11px] text-black/75 dark:text-white/75">
                      Upload &amp; adjust a custom banner image for upcoming test uploads
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {uploadBannerUrl && (
                      <img
                        src={uploadBannerUrl}
                        alt="Upload Banner"
                        className="h-9 w-20 rounded-lg object-cover border border-sky-300"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setBannerUploadTarget({ kind: 'upload_default' });
                        bannerFileInputRef.current?.click();
                      }}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl ice-glow-btn text-xs font-bold"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>{uploadBannerUrl ? 'Change Banner' : 'Upload Banner'}</span>
                    </button>
                    {uploadBannerUrl && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            openBannerAdjusterForExisting(uploadBannerUrl, {
                              kind: 'upload_default',
                            })
                          }
                          className="px-2.5 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold"
                        >
                          Adjust
                        </button>
                        <button
                          type="button"
                          onClick={() => setUploadBannerUrl('')}
                          className="px-2.5 py-1.5 rounded-xl bg-rose-100 text-rose-800 text-xs font-bold"
                        >
                          Remove
                        </button>
                      </>
                    )}
                  </div>
                </div>
              </div>

              {/* Hidden File & Folder Inputs */}
              <input
                ref={fileInputRef}
                type="file"
                multiple
                accept=".html,.htm,.pdf,.txt,.json"
                onChange={handleFileChange}
                className="hidden"
              />
              <input
                ref={(el) => {
                  folderInputRef.current = el;
                  if (el) {
                    el.setAttribute('webkitdirectory', '');
                    el.setAttribute('directory', '');
                  }
                }}
                type="file"
                multiple
                onChange={handleFileChange}
                className="hidden"
              />

              {/* Primary Action Buttons */}
              <div className="pt-2 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  disabled={isParsingFile}
                  onClick={() => fileInputRef.current?.click()}
                  className="inline-flex items-center gap-2 px-6 py-3.5 rounded-2xl ice-glow-btn text-sm font-extrabold disabled:opacity-50"
                >
                  {isParsingFile ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      {batchUploadProgress
                        ? `Uploading (${batchUploadProgress.current}/${batchUploadProgress.total})...`
                        : 'Processing Test File...'}
                    </>
                  ) : (
                    <>
                      <FileCode2 className="w-4 h-4" />
                      Select 1 or Multiple Files (Up to 10,000 MB)
                    </>
                  )}
                </button>

                <button
                  type="button"
                  disabled={isParsingFile}
                  onClick={() => folderInputRef.current?.click()}
                  className="inline-flex items-center gap-2 px-5 py-3.5 rounded-2xl bg-sky-600 hover:bg-sky-500 text-white text-sm font-extrabold shadow-sm transition disabled:opacity-50"
                >
                  <FolderOpen className="w-4 h-4" />
                  Upload Full Folder (10,000 MB Batch)
                </button>

                <button
                  type="button"
                  disabled={isParsingFile}
                  onClick={handleLoadAttachedSampleHtml}
                  className="inline-flex items-center gap-2 px-4 py-3.5 rounded-2xl ice-glass hover:bg-white dark:hover:bg-slate-800 text-black dark:text-white text-xs sm:text-sm font-bold transition"
                >
                  <FileText className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                  Sample HTML Template
                </button>
              </div>

              <p className="text-[11px] font-semibold text-black/65 dark:text-white/70">
                Supports Drag &amp; Drop · .HTML · .HTM · .PDF · .JSON · .TXT · Exact Original HTML UI Preserved
              </p>

              {/* Live Large-File Scan Progress Bar (while reading 20MB–100MB+ HTML safely in 1MB slices) */}
              {!draftMeta && singlePublishProgress && (
                <div className="mt-4 p-4 rounded-2xl bg-sky-50/95 dark:bg-slate-900/95 border-2 border-sky-400 text-left space-y-2 shadow-sm">
                  <div className="flex items-center justify-between text-xs font-extrabold text-sky-950 dark:text-sky-200">
                    <span className="flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin text-sky-600" />
                      {singlePublishProgress.label}
                    </span>
                    <span className="font-mono-tabular">
                      {formatDataSize(singlePublishProgress.loaded)} /{' '}
                      {formatDataSize(singlePublishProgress.total)} (
                      {Math.min(
                        100,
                        Math.round(
                          (singlePublishProgress.loaded / Math.max(1, singlePublishProgress.total)) *
                            100
                        )
                      )}
                      %)
                    </span>
                  </div>
                  <div className="w-full h-3 rounded-full bg-sky-200/80 dark:bg-slate-800 overflow-hidden p-0.5">
                    <div
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(
                            4,
                            Math.round(
                              (singlePublishProgress.loaded /
                                Math.max(1, singlePublishProgress.total)) *
                                100
                            )
                          )
                        )}%`,
                      }}
                      className="h-full rounded-full bg-gradient-to-r from-sky-500 via-cyan-500 to-emerald-500 transition-all duration-150"
                    />
                  </div>
                </div>
              )}

              {/* Live 10,000 MB Batch Transfer Console (Progress Bar, MB/GB Counter, Speed, ETA, Pause/Resume/Cancel) */}
              {batchUploadProgress && (
                <div className="mt-4 p-5 rounded-2xl bg-sky-50/95 dark:bg-slate-900/95 border-2 border-sky-400 dark:border-sky-500 text-left space-y-3 shadow-md">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Loader2
                        className={`w-4 h-4 text-sky-600 dark:text-sky-400 ${
                          isBatchPaused ? '' : 'animate-spin'
                        }`}
                      />
                      <span className="text-xs sm:text-sm font-extrabold text-black dark:text-white">
                        {isBatchPaused ? '⏸ Upload Paused' : '⚡ High-Speed 10,000 MB Stream Active'} · File{' '}
                        {batchUploadProgress.current} of {batchUploadProgress.total}
                      </span>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        onClick={() => {
                          const next = !isBatchPausedRef.current;
                          isBatchPausedRef.current = next;
                          setIsBatchPaused(next);
                        }}
                        className="px-3 py-1 rounded-lg bg-amber-500 hover:bg-amber-600 text-white text-xs font-extrabold"
                      >
                        {isBatchPaused ? '▶ Resume' : '⏸ Pause'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          isBatchCancelledRef.current = true;
                          isBatchPausedRef.current = false;
                        }}
                        className="px-3 py-1 rounded-lg bg-rose-600 hover:bg-rose-700 text-white text-xs font-extrabold"
                      >
                        ✕ Stop
                      </button>
                    </div>
                  </div>

                  {/* Progress Bar */}
                  <div className="w-full h-3.5 rounded-full bg-sky-200/80 dark:bg-slate-800 overflow-hidden p-0.5">
                    <div
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(
                            3,
                            Math.round(
                              (batchUploadProgress.transferredBytes /
                                Math.max(1, batchUploadProgress.totalBytes)) *
                                100
                            )
                          )
                        )}%`,
                      }}
                      className="h-full rounded-full bg-gradient-to-r from-sky-500 via-cyan-500 to-emerald-500 transition-all duration-200"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs font-mono-tabular">
                    <span className="font-bold text-black dark:text-white truncate max-w-xs sm:max-w-md">
                      📄 {batchUploadProgress.currentFileName}
                    </span>
                    <div className="flex flex-wrap items-center gap-3 font-extrabold text-sky-900 dark:text-sky-300">
                      <span>
                        {formatDataSize(batchUploadProgress.transferredBytes)} /{' '}
                        {formatDataSize(batchUploadProgress.totalBytes)}
                      </span>
                      <span>·</span>
                      <span>{batchUploadProgress.speedMBps.toFixed(1)} MB/s</span>
                      {batchUploadProgress.etaSeconds > 0 && (
                        <>
                          <span>·</span>
                          <span>ETA: {batchUploadProgress.etaSeconds}s</span>
                        </>
                      )}
                    </div>
                  </div>
                </div>
              )}

              {uploadError && (
                <div className="mt-4 p-4 rounded-2xl bg-rose-50/90 border border-rose-300 text-rose-900 text-xs sm:text-sm flex items-center justify-center gap-2">
                  <AlertCircle className="w-4 h-4 shrink-0 text-rose-600" />
                  <span>{uploadError}</span>
                </div>
              )}
            </div>
          </div>

          {/* Exact Normal PDF Draft Confirmation Panel (No Conversion — Same PDF Preserved Byte-for-Byte) */}
          {draftPdf && (
            <div className="ice-glass-strong rounded-3xl p-6 md:p-8 space-y-5 border-2 border-emerald-400/70">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-emerald-200 dark:border-slate-700 pb-4">
                <div>
                  <span className="inline-flex items-center gap-1.5 text-xs font-extrabold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                    <FileText className="w-4 h-4" />
                    Exact Original PDF · Zero Conversion · {formatDataSize(draftPdf.file.size)}
                  </span>
                  <h4 className="text-xl font-extrabold text-black dark:text-white mt-0.5">
                    Publish as Same PDF ({draftPdf.file.name})
                  </h4>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => {
                      let url = draftPdf.previewUrl;
                      if (!url) {
                        url = URL.createObjectURL(draftPdf.file);
                        setDraftPdf((prev) => (prev ? { ...prev, previewUrl: url } : prev));
                      }
                      onPreviewNormalPdf?.(url, draftPdf.title || draftPdf.file.name);
                    }}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs sm:text-sm font-extrabold"
                  >
                    <Eye className="w-4 h-4" /> Preview Exact PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      if (draftPdf.previewUrl) URL.revokeObjectURL(draftPdf.previewUrl);
                      setDraftPdf(null);
                    }}
                    className="px-4 py-2.5 rounded-xl ice-glass text-black dark:text-white text-xs sm:text-sm font-semibold"
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    disabled={isPublishing}
                    onClick={handlePublishDraftPdf}
                    className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-extrabold shadow-md disabled:opacity-50"
                  >
                    {isPublishing ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" /> Uploading PDF...
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4" /> Publish Same PDF
                      </>
                    )}
                  </button>
                </div>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">
                    PDF Title (कार्ड का नाम)
                  </label>
                  <input
                    type="text"
                    value={draftPdf.title}
                    onChange={(e) => setDraftPdf({ ...draftPdf, title: e.target.value })}
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm font-bold text-black dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">
                    Assign to Folder (फ़ोल्डर चुनें)
                  </label>
                  <select
                    value={draftPdf.folderId}
                    onChange={(e) => setDraftPdf({ ...draftPdf, folderId: e.target.value })}
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm font-bold text-black dark:text-white"
                  >
                    {folders.map((f) => (
                      <option key={f.id} value={f.id}>
                        📁 {f.name}
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">
                    Document Note / Filename
                  </label>
                  <input
                    type="text"
                    value={draftPdf.chapter}
                    onChange={(e) => setDraftPdf({ ...draftPdf, chapter: e.target.value })}
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm text-black dark:text-white"
                  />
                </div>
                <div className="flex flex-wrap items-end gap-3">
                  <div className="flex-1 min-w-[180px]">
                    <label className="block text-xs font-bold text-black dark:text-white mb-1">
                      Schedule Unlock (Optional)
                    </label>
                    <input
                      type="datetime-local"
                      value={toDatetimeLocalValue(draftPdf.scheduledAt)}
                      onChange={(e) => {
                        const ts = e.target.value ? new Date(e.target.value).getTime() : 0;
                        setDraftPdf({ ...draftPdf, scheduledAt: ts > 0 ? ts : 0 });
                      }}
                      className="w-full px-3 py-2 rounded-xl ice-glass text-xs font-mono-tabular font-bold text-black dark:text-white"
                    />
                  </div>
                  <button
                    type="button"
                    onClick={() => setDraftPdf({ ...draftPdf, isPinned: !draftPdf.isPinned })}
                    className={`px-4 py-2.5 rounded-xl border text-xs font-extrabold inline-flex items-center gap-1.5 ${
                      draftPdf.isPinned
                        ? 'bg-amber-400 text-slate-950 border-amber-500'
                        : 'ice-glass text-black dark:text-white border-sky-200 dark:border-slate-700'
                    }`}
                  >
                    <Pin className="w-3.5 h-3.5" />
                    <span>{draftPdf.isPinned ? '📌 Pinned to Top' : 'Pin to Top'}</span>
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* Draft Preview & Customization Panel before Publishing */}
          {draftMeta && (
            <div className="ice-glass-strong rounded-3xl p-6 md:p-8 space-y-6 border-2 border-sky-400/70">
              <div className="flex flex-wrap items-center justify-between gap-4 border-b border-sky-200 dark:border-slate-700 pb-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold uppercase tracking-wider text-emerald-700 dark:text-emerald-400">
                      Verified &amp; Normalized · {draftQuestions.length} Questions Ready
                    </span>
                    {draftFileSizeBytes > 0 && (
                      <span className="px-2 py-0.5 rounded-lg bg-sky-100 text-sky-900 border border-sky-300 text-[11px] font-extrabold font-mono-tabular">
                        {formatDataSize(draftFileSizeBytes)}
                        {draftFileSizeBytes > 3 * 1024 * 1024 ? ' · Zero-Crash Stream' : ''}
                      </span>
                    )}
                  </div>
                  <h4 className="text-xl font-extrabold text-slate-900 dark:text-white mt-0.5">
                    Configure Test Details &amp; Publish / Republish
                  </h4>
                </div>

                <div className="flex flex-wrap items-center gap-2.5">
                  <button
                    type="button"
                    disabled={isPublishing}
                    onClick={() => {
                      draftHtmlFileRef.current = null;
                      setDraftFileSizeBytes(0);
                      setDraftRepublishTargetId('');
                      setDraftMeta(null);
                      setDraftQuestions([]);
                      setDraftRawHtml('');
                    }}
                    className="px-4 py-2.5 rounded-xl ice-glass text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold"
                  >
                    Discard
                  </button>
                  <button
                    type="button"
                    disabled={isPublishing}
                    onClick={() => void handlePublishDraft()}
                    className={`inline-flex items-center gap-2 px-6 py-2.5 rounded-xl text-xs sm:text-sm font-extrabold shadow-md transition disabled:opacity-50 ${
                      draftRepublishTargetId
                        ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                        : 'ice-glow-btn'
                    }`}
                  >
                    {isPublishing ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        {singlePublishProgress
                          ? `${Math.min(100, Math.round((singlePublishProgress.loaded / Math.max(1, singlePublishProgress.total)) * 100))}%`
                          : 'Saving...'}
                      </>
                    ) : draftRepublishTargetId ? (
                      <>
                        <RefreshCw className="w-4 h-4" /> Republish &amp; Replace Live
                      </>
                    ) : (
                      <>
                        <CheckCircle2 className="w-4 h-4" /> Publish Test to Student Portal
                      </>
                    )}
                  </button>
                </div>
              </div>

              {/* Publish Mode Selector: Publish New Test vs Republish / Replace Existing Test */}
              {tests.length > 0 && (
                <div className="p-4 rounded-2xl bg-emerald-50/80 dark:bg-slate-900/90 border border-emerald-300/80 dark:border-emerald-700/70 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="text-xs font-extrabold uppercase tracking-wider text-emerald-800 dark:text-emerald-300 flex items-center gap-1.5">
                      <RefreshCw className="w-3.5 h-3.5" />
                      Publish Action (नया पब्लिश या पुराना टेस्ट रीपब्लिश करें)
                    </span>
                    <div className="flex flex-wrap items-center gap-2">
                      <button
                        type="button"
                        onClick={() => setDraftRepublishTargetId('')}
                        className={`px-3 py-1.5 rounded-xl text-xs font-extrabold border transition ${
                          !draftRepublishTargetId
                            ? 'bg-sky-600 text-white border-sky-500 shadow-sm'
                            : 'bg-white dark:bg-slate-800 text-black dark:text-white border-sky-200 dark:border-slate-700'
                        }`}
                      >
                        ✨ Publish as New Test
                      </button>
                      <button
                        type="button"
                        onClick={() => setDraftRepublishTargetId(draftRepublishTargetId || tests[0]?.id || '')}
                        className={`px-3 py-1.5 rounded-xl text-xs font-extrabold border transition ${
                          draftRepublishTargetId
                            ? 'bg-emerald-600 text-white border-emerald-500 shadow-sm'
                            : 'bg-white dark:bg-slate-800 text-black dark:text-white border-emerald-200 dark:border-slate-700'
                        }`}
                      >
                        🔄 Republish / Replace Existing Test
                      </button>
                    </div>
                  </div>
                  {draftRepublishTargetId && (
                    <div className="flex flex-col sm:flex-row sm:items-center gap-2">
                      <label className="text-xs font-bold text-black dark:text-white shrink-0">
                        Select Test to Republish:
                      </label>
                      <select
                        value={draftRepublishTargetId}
                        onChange={(e) => {
                          const targetId = e.target.value;
                          setDraftRepublishTargetId(targetId);
                          const match = tests.find((t) => t.id === targetId);
                          if (match && draftMeta) {
                            setDraftMeta({
                              ...draftMeta,
                              title: match.title,
                              folderId: match.folderId || draftMeta.folderId,
                              folderName: match.folderName || draftMeta.folderName,
                            });
                          }
                        }}
                        className="flex-1 px-3 py-2 rounded-xl bg-white dark:bg-slate-800 border border-emerald-300 dark:border-slate-600 text-xs sm:text-sm font-bold text-black dark:text-white"
                      >
                        {tests.map((t) => (
                          <option key={t.id} value={t.id}>
                            🔄 {t.title} ({t.totalQuestions} Qs)
                          </option>
                        ))}
                      </select>
                    </div>
                  )}
                </div>
              )}

              {/* Live Streaming Progress Bar for 20MB+ Single Test Publish */}
              {singlePublishProgress && (
                <div className="p-4 rounded-2xl bg-sky-50/95 dark:bg-slate-900 border-2 border-sky-400 space-y-2">
                  <div className="flex items-center justify-between text-xs font-extrabold text-sky-950 dark:text-sky-200">
                    <span className="flex items-center gap-2">
                      <Loader2 className="w-4 h-4 animate-spin text-sky-600" />
                      {singlePublishProgress.label}
                    </span>
                    <span className="font-mono-tabular">
                      {formatDataSize(singlePublishProgress.loaded)} / {formatDataSize(singlePublishProgress.total)} (
                      {Math.min(
                        100,
                        Math.round(
                          (singlePublishProgress.loaded / Math.max(1, singlePublishProgress.total)) * 100
                        )
                      )}
                      %)
                    </span>
                  </div>
                  <div className="w-full h-3 rounded-full bg-sky-200/80 dark:bg-slate-800 overflow-hidden p-0.5">
                    <div
                      style={{
                        width: `${Math.min(
                          100,
                          Math.max(
                            4,
                            Math.round(
                              (singlePublishProgress.loaded / Math.max(1, singlePublishProgress.total)) *
                                100
                            )
                          )
                        )}%`,
                      }}
                      className="h-full rounded-full bg-gradient-to-r from-sky-500 via-cyan-500 to-emerald-500 transition-all duration-150"
                    />
                  </div>
                </div>
              )}

              {/* Metadata Form */}
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Test Title</label>
                  <input
                    type="text"
                    value={draftMeta.title}
                    onChange={(e) => setDraftMeta({ ...draftMeta, title: e.target.value })}
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm font-semibold text-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-400"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Subtitle / Series</label>
                  <input
                    type="text"
                    value={draftMeta.subTitle}
                    onChange={(e) => setDraftMeta({ ...draftMeta, subTitle: e.target.value })}
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-400"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Subject</label>
                  <input
                    type="text"
                    value={draftMeta.subject}
                    onChange={(e) => setDraftMeta({ ...draftMeta, subject: e.target.value })}
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-400"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Chapters Covered</label>
                  <input
                    type="text"
                    value={draftMeta.chapter}
                    onChange={(e) => setDraftMeta({ ...draftMeta, chapter: e.target.value })}
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm text-slate-800 focus:outline-none focus:ring-2 focus:ring-sky-400"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-slate-700 mb-1">Duration (Minutes)</label>
                  <input
                    type="number"
                    min={5}
                    max={300}
                    value={draftMeta.durationMinutes}
                    onChange={(e) =>
                      setDraftMeta({ ...draftMeta, durationMinutes: Number(e.target.value) || 60 })
                    }
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm font-mono-tabular text-slate-900 focus:outline-none focus:ring-2 focus:ring-sky-400"
                  />
                </div>

                <div className="grid grid-cols-2 gap-2">
                  <div>
                    <label className="block text-xs font-bold text-emerald-700 mb-1">Correct (+)</label>
                    <input
                      type="number"
                      value={draftMeta.correctMarks}
                      onChange={(e) =>
                        setDraftMeta({ ...draftMeta, correctMarks: Number(e.target.value) || 4 })
                      }
                      className="w-full px-3 py-2.5 rounded-xl ice-glass text-sm font-mono-tabular font-bold text-emerald-800"
                    />
                  </div>
                  <div>
                    <label className="block text-xs font-bold text-rose-700 mb-1">Negative (-)</label>
                    <input
                      type="number"
                      value={draftMeta.negativeMarks}
                      onChange={(e) =>
                        setDraftMeta({ ...draftMeta, negativeMarks: Number(e.target.value) ?? 1 })
                      }
                      className="w-full px-3 py-2.5 rounded-xl ice-glass text-sm font-mono-tabular font-bold text-rose-800"
                    />
                  </div>
                </div>

                <div className="md:col-span-3">
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">
                    Assign to Folder (फ़ोल्डर चुनें)
                  </label>
                  <select
                    value={draftMeta.folderId || folders[0]?.id || 'folder_prayas'}
                    onChange={(e) => {
                      const f = folders.find((item) => item.id === e.target.value);
                      setDraftMeta({
                        ...draftMeta,
                        folderId: e.target.value,
                        folderName: f?.name || 'PRAYAS Minor Test Series',
                      });
                    }}
                    className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-sm font-bold text-black dark:text-white"
                  >
                    {folders.map((f) => (
                      <option key={f.id} value={f.id}>
                        📁 {f.name}
                      </option>
                    ))}
                  </select>
                </div>

                {/* Test Banner Upload inside Draft Configuration */}
                <div className="md:col-span-3 p-3.5 rounded-2xl ice-glass flex flex-wrap items-center justify-between gap-3">
                  <div>
                    <label className="block text-xs font-extrabold text-black dark:text-white">
                      Test Banner inside Folder (फ़ोल्डर में इस टेस्ट का बैनर — Adjust &amp; Update)
                    </label>
                    <p className="text-[11px] text-black/70 dark:text-white/75">
                      Displayed at the top of this test card when students open the folder.
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {draftMeta.bannerUrl && (
                      <img
                        src={draftMeta.bannerUrl}
                        alt="Draft Banner"
                        className="h-11 w-24 rounded-xl object-cover border border-sky-300"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setBannerUploadTarget({ kind: 'draft' });
                        bannerFileInputRef.current?.click();
                      }}
                      className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl ice-glow-btn text-xs font-bold"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>{draftMeta.bannerUrl ? 'New Banner Image' : 'Upload & Adjust Banner'}</span>
                    </button>
                    {draftMeta.bannerUrl && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            openBannerAdjusterForExisting(draftMeta.bannerUrl!, { kind: 'draft' })
                          }
                          className="px-3 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold"
                        >
                          Adjust &amp; Update
                        </button>
                        <button
                          type="button"
                          onClick={() => setDraftMeta({ ...draftMeta, bannerUrl: undefined })}
                          className="px-2.5 py-2 rounded-xl bg-rose-100 text-rose-800 text-xs font-bold"
                        >
                          Remove
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Schedule Test Date & Time + Auto Notification Checkbox */}
                <div className="md:col-span-3 p-4 rounded-2xl bg-sky-50/80 dark:bg-slate-900/90 border border-sky-200 dark:border-slate-700 grid grid-cols-1 md:grid-cols-2 gap-4 items-center">
                  <div>
                    <label className="block text-xs font-extrabold text-black dark:text-white mb-1 flex items-center gap-1.5">
                      <Calendar className="w-4 h-4 text-sky-600 dark:text-sky-400" />
                      Schedule Test Start Date &amp; Time (टेस्ट शेड्यूल करें — Optional)
                    </label>
                    <div className="flex items-center gap-2">
                      <input
                        type="datetime-local"
                        value={toDatetimeLocalValue(draftMeta.scheduledAt)}
                        onChange={(e) => {
                          const ts = e.target.value ? new Date(e.target.value).getTime() : 0;
                          setDraftMeta({ ...draftMeta, scheduledAt: ts > 0 ? ts : 0 });
                        }}
                        className="flex-1 px-3.5 py-2 rounded-xl bg-white dark:bg-slate-800 border border-sky-300 dark:border-slate-600 text-xs sm:text-sm font-mono-tabular font-bold text-black dark:text-white"
                      />
                      {Boolean(draftMeta.scheduledAt && draftMeta.scheduledAt > 0) && (
                        <button
                          type="button"
                          onClick={() => setDraftMeta({ ...draftMeta, scheduledAt: 0 })}
                          className="px-3 py-2 rounded-xl bg-rose-100 text-rose-800 text-xs font-bold shrink-0"
                        >
                          Clear (Live Now)
                        </button>
                      )}
                    </div>
                    <p className="text-[11px] text-black/70 dark:text-white/75 mt-1">
                      Leave empty to make the test Live immediately, or pick a future date/time so it unlocks automatically on all students’ phones at that exact moment.
                    </p>
                  </div>

                  <div className="flex items-start gap-3 p-3 rounded-xl bg-white/90 dark:bg-slate-800 border border-sky-200 dark:border-slate-700">
                    <input
                      id="notifyOnPublishCheck"
                      type="checkbox"
                      checked={notifyOnPublish}
                      onChange={(e) => setNotifyOnPublish(e.target.checked)}
                      className="mt-1 w-4 h-4 accent-sky-600 rounded cursor-pointer"
                    />
                    <label
                      htmlFor="notifyOnPublishCheck"
                      className="text-xs sm:text-sm font-bold text-black dark:text-white cursor-pointer"
                    >
                      🔔 Send Push Notification to All Students’ Phones on Publish
                      <span className="block text-[11px] font-normal text-black/75 dark:text-white/80 mt-0.5">
                        Automatically alerts students on their phone notification bar when this test is published or scheduled.
                      </span>
                    </label>
                  </div>
                </div>
              </div>

              {/* Preview first 6 extracted questions with options */}
              <div>
                <h5 className="text-xs font-bold uppercase tracking-wider text-black/75 dark:text-white/80 mb-3">
                  Live Question &amp; Option Verification (Showing first {Math.min(6, draftQuestions.length)} of{' '}
                  {draftQuestions.length} extracted questions)
                </h5>
                <div className="space-y-3 max-h-96 overflow-y-auto pr-1">
                  {draftQuestions.slice(0, 6).map((q, idx) => (
                    <div key={idx} className="ice-glass rounded-2xl p-4 text-xs sm:text-sm space-y-2">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-sky-800 dark:text-sky-300 font-mono-tabular">
                          Q.{q.id} · {q.chapter}
                        </span>
                        <span className="text-emerald-700 dark:text-emerald-400 font-semibold font-mono-tabular">
                          Ans: Option ({q.correctAnswer})
                        </span>
                      </div>
                      <p className="font-semibold text-black dark:text-white">{q.questionHi}</p>
                      {q.questionEn !== q.questionHi && (
                        <p className="text-black/80 dark:text-white/85">{q.questionEn}</p>
                      )}
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 pt-1">
                        {q.optionsEn.map((o, oi) => (
                          <div
                            key={oi}
                            className="px-2.5 py-1.5 rounded-lg bg-white/80 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 text-xs truncate text-black dark:text-white"
                          >
                            <strong>({o.id})</strong> {q.optionsHi[oi]?.text || o.text}
                          </div>
                        ))}
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Bottom Sticky/Visible Publish & Republish Action Bar */}
              <div className="pt-4 border-t border-sky-200 dark:border-slate-700 flex flex-wrap items-center justify-end gap-3">
                <button
                  type="button"
                  disabled={isPublishing}
                  onClick={() => {
                    draftHtmlFileRef.current = null;
                    setDraftFileSizeBytes(0);
                    setDraftRepublishTargetId('');
                    setDraftMeta(null);
                    setDraftQuestions([]);
                    setDraftRawHtml('');
                  }}
                  className="px-4 py-2.5 rounded-xl ice-glass text-slate-700 dark:text-slate-200 text-xs sm:text-sm font-semibold"
                >
                  Discard Draft
                </button>
                <button
                  type="button"
                  disabled={isPublishing}
                  onClick={() => void handlePublishDraft()}
                  className={`inline-flex items-center gap-2 px-6 py-3 rounded-xl text-xs sm:text-sm font-extrabold shadow-md transition disabled:opacity-50 ${
                    draftRepublishTargetId
                      ? 'bg-emerald-600 hover:bg-emerald-500 text-white'
                      : 'ice-glow-btn'
                  }`}
                >
                  {isPublishing ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" />
                      {singlePublishProgress
                        ? `Uploading ${Math.min(100, Math.round((singlePublishProgress.loaded / Math.max(1, singlePublishProgress.total)) * 100))}%...`
                        : 'Publishing...'}
                    </>
                  ) : draftRepublishTargetId ? (
                    <>
                      <RefreshCw className="w-4 h-4" /> Republish &amp; Replace Test Live
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" /> Publish Test Live Now
                    </>
                  )}
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          TAB 3: MANAGE FOLDERS & ALL TESTS (Create/Rename Folder, Move Test, Schedule Test, Difficulty)
         ===================================================================== */}
      {activeSubTab === 'manage' && (
        <div className="space-y-6">
          {/* Folder Manager Panel */}
          <div className="ice-glass-strong rounded-3xl p-5 md:p-6 space-y-4">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3 border-b border-sky-200/80 dark:border-slate-700 pb-4">
              <div>
                <h3 className="text-lg font-extrabold text-black dark:text-white flex items-center gap-2">
                  <FolderOpen className="w-5 h-5 text-sky-600 dark:text-sky-400" />
                  Test Folders &amp; Organization (फ़ोल्डर बनाएं, नाम बदलें और टेस्ट मूव करें)
                </h3>
                <p className="text-xs text-black/75 dark:text-white/80 mt-0.5">
                  Create custom folders for test series, rename folders, or click any folder to add/manage tests inside it.
                </p>
              </div>

              {/* Create New Folder Inline Form */}
              <form
                onSubmit={async (e) => {
                  e.preventDefault();
                  const cleanName = newFolderName.trim();
                  if (!cleanName) return;
                  let driveFolderId: string | undefined;
                  let driveFolderWebUrl: string | undefined;
                  if (isDriveConnected()) {
                    try {
                      const ensured = await ensureSubfolderInVsStorage(cleanName, undefined, true);
                      driveFolderId = ensured.id;
                      driveFolderWebUrl = ensured.webViewLink;
                    } catch {
                      // non-fatal
                    }
                  }
                  const newFolder: TestFolder = {
                    id: `folder_${Date.now().toString(36)}`,
                    name: cleanName,
                    description: newFolderDesc.trim() || 'NEET Test Series Folder',
                    ...(driveFolderId ? { driveFolderId } : {}),
                    ...(driveFolderWebUrl ? { driveFolderWebUrl } : {}),
                    createdAt: Date.now(),
                  };
                  await onSaveFolder(newFolder);
                  setNewFolderName('');
                  setNewFolderDesc('');
                  setSelectedAdminFolderId(newFolder.id);
                  showToast(
                    driveFolderId
                      ? `Created folder "${cleanName}" & synced inside Google Drive!`
                      : `Created folder "${cleanName}"!`,
                    'success'
                  );
                }}
                className="flex flex-wrap items-center gap-2"
              >
                <input
                  type="text"
                  value={newFolderName}
                  onChange={(e) => setNewFolderName(e.target.value)}
                  placeholder="New folder name (e.g. PRAYAS Phase-2)..."
                  className="px-3.5 py-2 rounded-xl ice-glass text-xs sm:text-sm font-semibold text-black dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-400"
                />
                <button
                  type="submit"
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl ice-glow-btn text-xs sm:text-sm font-extrabold"
                >
                  <FolderPlus className="w-4 h-4" /> Create Folder
                </button>
              </form>
            </div>

            {/* Folders Grid / Pills */}
            <div className="flex flex-wrap items-center gap-2.5">
              <button
                type="button"
                onClick={() => setSelectedAdminFolderId('ALL')}
                className={`inline-flex items-center gap-2 px-4 py-2.5 rounded-2xl text-xs sm:text-sm font-extrabold transition ${
                  selectedAdminFolderId === 'ALL'
                    ? 'ice-glow-btn'
                    : 'ice-glass text-black dark:text-white hover:bg-white dark:hover:bg-slate-800'
                }`}
              >
                <Folder className="w-4 h-4" />
                <span>All Folders ({tests.length})</span>
              </button>

              {folders.map((folder, folderIdx) => {
                const countInFolder = tests.filter((t) => t.folderId === folder.id).length;
                const isSelected = selectedAdminFolderId === folder.id;
                const isRenaming = renamingFolderId === folder.id;

                return (
                  <div
                    key={folder.id}
                    className={`inline-flex items-center gap-1.5 px-3.5 py-2 rounded-2xl border transition ${
                      isSelected
                        ? 'bg-sky-600 text-white border-sky-500 shadow-sm'
                        : 'ice-glass text-black dark:text-white border-sky-200 dark:border-slate-700 hover:bg-white dark:hover:bg-slate-800'
                    }`}
                  >
                    {isRenaming ? (
                      <div className="inline-flex items-center gap-1">
                        <input
                          type="text"
                          autoFocus
                          value={renamingFolderValue}
                          onChange={(e) => setRenamingFolderValue(e.target.value)}
                          className="px-2 py-0.5 rounded bg-white text-black text-xs font-bold w-36"
                        />
                        <button
                          type="button"
                          onClick={async () => {
                            if (renamingFolderValue.trim()) {
                              const updatedName = renamingFolderValue.trim();
                              await onSaveFolder({ ...folder, name: updatedName });
                              for (const t of tests.filter((item) => item.folderId === folder.id)) {
                                await onSaveTest({ ...t, folderName: updatedName });
                              }
                              showToast(`Renamed folder to "${updatedName}"`, 'success');
                            }
                            setRenamingFolderId(null);
                          }}
                          className="p-1 rounded bg-emerald-600 text-white"
                          title="Save Folder Name"
                        >
                          <Check className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={() => setRenamingFolderId(null)}
                          className="p-1 rounded bg-slate-200 text-black"
                        >
                          <X className="w-3 h-3" />
                        </button>
                      </div>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => setSelectedAdminFolderId(folder.id)}
                          className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-extrabold"
                        >
                          {folder.bannerUrl ? (
                            <img
                              src={folder.bannerUrl}
                              alt={folder.name}
                              className="w-9 h-5 rounded object-cover border border-sky-300 shrink-0"
                            />
                          ) : (
                            <Folder className="w-4 h-4" />
                          )}
                          <span>{folder.name}</span>
                          <span
                            className={`px-1.5 py-0.5 rounded-md text-[10px] font-mono-tabular ${
                              isSelected ? 'bg-white/25 text-white' : 'bg-sky-100 text-sky-900'
                            }`}
                          >
                            {countInFolder}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setBannerUploadTarget({ kind: 'folder', folder });
                            bannerFileInputRef.current?.click();
                          }}
                          className={`px-1.5 py-0.5 rounded-md text-[10px] font-extrabold inline-flex items-center gap-1 transition ${
                            isSelected
                              ? 'bg-white/20 text-white hover:bg-white/30'
                              : 'bg-sky-100 text-sky-800 hover:bg-sky-200 dark:bg-sky-950 dark:text-sky-300'
                          }`}
                          title={folder.bannerUrl ? 'Upload New Folder Banner' : 'Upload Folder Banner'}
                        >
                          <ImageIcon className="w-3 h-3" />
                          <span>{folder.bannerUrl ? 'Change Banner' : 'Banner'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setSymbolsPdfTarget({
                              kind: 'folder',
                              folderId: folder.id,
                              folderName: folder.name,
                            });
                            symbolsPdfInputRef.current?.click();
                          }}
                          className={`px-1.5 py-0.5 rounded-md text-[10px] font-extrabold inline-flex items-center gap-0.5 transition ${
                            folder.attachmentPdfId
                              ? 'bg-emerald-600 text-white hover:bg-emerald-500'
                              : isSelected
                                ? 'bg-white/20 text-white hover:bg-white/30'
                                : 'bg-emerald-100 text-emerald-800 hover:bg-emerald-200 dark:bg-emerald-950 dark:text-emerald-300'
                          }`}
                          title={
                            folder.attachmentPdfName
                              ? `Folder Syllabus PDF: ${folder.attachmentPdfName} (Click to Update for All Tests in Folder)`
                              : 'Attach Syllabus PDF to All Tests in This Folder'
                          }
                        >
                          <FileText className="w-3 h-3" />
                          <span>Syllabus PDF</span>
                        </button>
                        {folder.bannerUrl && (
                          <>
                            <button
                              type="button"
                              onClick={() =>
                                openBannerAdjusterForExisting(folder.bannerUrl!, {
                                  kind: 'folder',
                                  folder,
                                })
                              }
                              className={`px-1.5 py-0.5 rounded-md text-[10px] font-extrabold transition ${
                                isSelected
                                  ? 'bg-white text-sky-800 hover:bg-sky-50'
                                  : 'bg-sky-600 text-white hover:bg-sky-500'
                              }`}
                              title="Adjust & Update Folder Banner"
                            >
                              Adjust
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                await onSaveFolder({ ...folder, bannerUrl: '' });
                                await onRefreshPortal?.();
                                showToast(`Removed banner from folder "${folder.name}"`, 'info');
                              }}
                              className={`p-1 rounded-lg transition ${
                                isSelected ? 'hover:bg-white/20 text-white' : 'hover:bg-amber-100 text-amber-700'
                              }`}
                              title="Remove Folder Banner"
                            >
                              <X className="w-3 h-3" />
                            </button>
                          </>
                        )}
                        {onMoveFolder && (
                          <div className="inline-flex items-center gap-0.5">
                            <button
                              type="button"
                              disabled={folderIdx === 0}
                              onClick={() => onMoveFolder(folder.id, 'up')}
                              className={`px-1.5 py-0.5 rounded-md text-[10px] font-black disabled:opacity-35 transition cursor-pointer ${
                                isSelected
                                  ? 'bg-white/20 text-white hover:bg-white/30'
                                  : 'bg-sky-100 text-sky-900 hover:bg-sky-200 dark:bg-slate-800 dark:text-slate-200'
                              }`}
                              title="Move Folder Left / Up"
                            >
                              ⬅️
                            </button>
                            <button
                              type="button"
                              disabled={folderIdx === folders.length - 1}
                              onClick={() => onMoveFolder(folder.id, 'down')}
                              className={`px-1.5 py-0.5 rounded-md text-[10px] font-black disabled:opacity-35 transition cursor-pointer ${
                                isSelected
                                  ? 'bg-white/20 text-white hover:bg-white/30'
                                  : 'bg-sky-100 text-sky-900 hover:bg-sky-200 dark:bg-slate-800 dark:text-slate-200'
                              }`}
                              title="Move Folder Right / Down"
                            >
                              ➡️
                            </button>
                            {folderIdx > 0 && (
                              <button
                                type="button"
                                onClick={() => onMoveFolder(folder.id, 'top')}
                                className={`px-1.5 py-0.5 rounded-md text-[10px] font-black transition cursor-pointer ${
                                  isSelected
                                    ? 'bg-amber-400 text-slate-950'
                                    : 'bg-amber-500/20 text-amber-900 dark:text-amber-300'
                                }`}
                                title="Move Folder to #1 Top"
                              >
                                ⏫
                              </button>
                            )}
                          </div>
                        )}
                        <button
                          type="button"
                          onClick={() => {
                            setRenamingFolderId(folder.id);
                            setRenamingFolderValue(folder.name);
                          }}
                          className={`p-1 rounded-lg transition ${
                            isSelected ? 'hover:bg-white/20 text-white' : 'hover:bg-sky-100 text-black dark:text-white'
                          }`}
                          title="Rename Folder"
                        >
                          <Edit3 className="w-3 h-3" />
                        </button>
                        <button
                          type="button"
                          onClick={async () => {
                            await onDeleteFolder(folder.id);
                            if (selectedAdminFolderId === folder.id) {
                              setSelectedAdminFolderId('ALL');
                            }
                            showToast(`Deleted folder "${folder.name}"`, 'info');
                          }}
                          className={`p-1 rounded-lg transition ${
                            isSelected ? 'hover:bg-rose-500 text-white' : 'hover:bg-rose-100 text-rose-600'
                          }`}
                          title="Delete Folder"
                        >
                          <Trash2 className="w-3.5 h-3.5" />
                        </button>
                      </>
                    )}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Normal Syllabus / Symbols PDF Manager (Attach to ALL Tests, Folder, or Single Test) */}
          <div className="ice-glass-strong rounded-3xl p-5 md:p-6 space-y-4 border border-emerald-300/70 dark:border-emerald-800/70">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div>
                <h3 className="text-base sm:text-lg font-extrabold text-black dark:text-white flex items-center gap-2">
                  <FileText className="w-5 h-5 text-emerald-600 dark:text-emerald-400" />
                  Test Symbols / Syllabus Normal PDF (सभी टेस्ट के लिए Normal PDF जोड़ें)
                </h3>
                <p className="text-xs text-black/75 dark:text-white/80 mt-0.5">
                  Attach a normal PDF (Syllabus, Symbols, or Formula Sheet) to <strong>ALL tests at once</strong>, a selected folder, or individual tests below.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  disabled={isUploadingNormalPdf}
                  onClick={() => {
                    setSymbolsPdfTarget({ kind: 'all' });
                    symbolsPdfInputRef.current?.click();
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold shadow-sm disabled:opacity-50"
                >
                  {isUploadingNormalPdf ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <Upload className="w-3.5 h-3.5" />
                  )}
                  <span>📄 Add Symbols PDF to ALL Tests</span>
                </button>

                {selectedAdminFolderId !== 'ALL' && (
                  <button
                    type="button"
                    disabled={isUploadingNormalPdf}
                    onClick={() => {
                      const fName =
                        folders.find((f) => f.id === selectedAdminFolderId)?.name || 'Folder';
                      setSymbolsPdfTarget({
                        kind: 'folder',
                        folderId: selectedAdminFolderId,
                        folderName: fName,
                      });
                      symbolsPdfInputRef.current?.click();
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold shadow-sm disabled:opacity-50"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    <span>Add PDF to Selected Folder</span>
                  </button>
                )}
              </div>
            </div>

            {globalAttachmentPdf && (
              <div className="p-3 rounded-2xl bg-emerald-500/10 dark:bg-emerald-950/60 border border-emerald-500/40 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 min-w-0">
                  <FileText className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                  <span className="text-xs sm:text-sm font-extrabold text-black dark:text-white truncate">
                    Active Global PDF (All Tests): {globalAttachmentPdf.name}
                  </span>
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      onPreviewNormalPdf?.(
                        `/api/store/pdf/${encodeURIComponent(globalAttachmentPdf.id)}`,
                        globalAttachmentPdf.name
                      )
                    }
                    className="px-3 py-1.5 rounded-lg bg-sky-600 hover:bg-sky-500 text-white text-xs font-bold inline-flex items-center gap-1"
                  >
                    <Eye className="w-3.5 h-3.5" /> View PDF
                  </button>
                  <button
                    type="button"
                    onClick={async () => {
                      await deleteNormalPdfFromServer(globalAttachmentPdf.id);
                      await onRefreshPortal?.();
                      showToast('Removed global Symbols PDF from tests.', 'info');
                    }}
                    className="px-3 py-1.5 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold inline-flex items-center gap-1"
                  >
                    <Trash2 className="w-3.5 h-3.5" /> Remove
                  </button>
                </div>
              </div>
            )}
          </div>

          {/* Missing HTML Recovery & Bulk Restore Center */}
          {missingHtmlTests.length > 0 && (
            <div className="ice-glass-strong rounded-3xl p-4 sm:p-5 border-2 border-amber-300/90 dark:border-amber-700/80 space-y-3.5 shadow-md">
              <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-3">
                <div className="flex items-start gap-3">
                  <div className="w-10 h-10 rounded-2xl bg-amber-100 dark:bg-amber-900/50 text-amber-700 dark:text-amber-300 flex items-center justify-center shrink-0">
                    <AlertCircle className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="text-sm sm:text-base font-black text-slate-900 dark:text-white flex items-center gap-2 flex-wrap">
                      <span>Missing HTML Recovery Center</span>
                      <span className="px-2 py-0.5 rounded-lg bg-rose-100 dark:bg-rose-950/60 text-rose-700 dark:text-rose-300 text-xs font-extrabold">
                        {missingHtmlTests.length} Tests Missing HTML
                      </span>
                    </div>
                    <p className="text-xs text-slate-600 dark:text-slate-300 mt-0.5 leading-relaxed">
                      In tests ka HTML file server storage 250 MB limit ke karan remove hua tha. Niche ek click se apne device/Drive se auto-recover karein, ya saare HTML files ek saath select karke auto-match upload karein{' '}
                      {driveConnected ? '(Google Drive connected — 0 MB server space use hoga!)' : '(pehle Google Drive connect kar lein taaki storage full na ho)'}.
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={Boolean(missingRecoveryState?.running)}
                    onClick={() => void handleAutoRecoverMissingHtml()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white text-xs font-extrabold shadow-sm transition cursor-pointer"
                  >
                    {missingRecoveryState?.running ? (
                      <Loader2 className="w-3.5 h-3.5 animate-spin" />
                    ) : (
                      <RefreshCw className="w-3.5 h-3.5" />
                    )}
                    Auto-Recover (Cache / Drive)
                  </button>

                  <button
                    type="button"
                    disabled={Boolean(missingRecoveryState?.running)}
                    onClick={() => bulkMatchReuploadInputRef.current?.click()}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-xs font-extrabold shadow-sm transition cursor-pointer"
                  >
                    <Upload className="w-3.5 h-3.5" />
                    Bulk Match &amp; Upload HTML
                  </button>

                  {!driveConnected && (
                    <button
                      type="button"
                      onClick={() => setActiveSubTab('drive')}
                      className="inline-flex items-center gap-1.5 px-3 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-extrabold shadow-sm transition cursor-pointer"
                    >
                      <Cloud className="w-3.5 h-3.5" />
                      Connect Drive
                    </button>
                  )}

                  {!confirmDeleteMissingCards ? (
                    <button
                      type="button"
                      disabled={Boolean(missingRecoveryState?.running) || isDeletingMissingCards}
                      onClick={() => setConfirmDeleteMissingCards(true)}
                      className="inline-flex items-center gap-1 px-3 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 text-xs font-extrabold transition cursor-pointer"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Clean Empty Cards
                    </button>
                  ) : (
                    <div className="inline-flex items-center gap-1.5 bg-rose-50 dark:bg-rose-950/60 border border-rose-300 dark:border-rose-700 rounded-xl px-2.5 py-1">
                      <span className="text-[11px] font-extrabold text-rose-800 dark:text-rose-200">
                        Delete {missingHtmlTests.length} empty cards?
                      </span>
                      <button
                        type="button"
                        disabled={isDeletingMissingCards}
                        onClick={() => void handleDeleteAllMissingHtmlCards()}
                        className="px-2.5 py-1 rounded-lg bg-rose-600 hover:bg-rose-500 text-white text-[11px] font-extrabold cursor-pointer"
                      >
                        {isDeletingMissingCards ? 'Deleting...' : 'Confirm'}
                      </button>
                      <button
                        type="button"
                        onClick={() => setConfirmDeleteMissingCards(false)}
                        className="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-[11px] font-bold cursor-pointer"
                      >
                        Cancel
                      </button>
                    </div>
                  )}
                </div>
              </div>

              {missingRecoveryState?.running && (
                <div className="rounded-2xl bg-sky-50 dark:bg-sky-950/40 border border-sky-200 dark:border-sky-800 p-3 space-y-1.5">
                  <div className="flex items-center justify-between text-xs font-bold text-sky-900 dark:text-sky-200">
                    <span className="truncate">{missingRecoveryState.label}</span>
                    <span className="shrink-0 ml-2">
                      {missingRecoveryState.current}/{missingRecoveryState.total} · Recovered:{' '}
                      {missingRecoveryState.recovered}
                    </span>
                  </div>
                  <div className="w-full h-2 rounded-full bg-sky-200/70 dark:bg-sky-900 overflow-hidden">
                    <div
                      className="h-full bg-gradient-to-r from-emerald-500 to-sky-600 transition-all"
                      style={{
                        width: `${Math.round(
                          (missingRecoveryState.current / Math.max(1, missingRecoveryState.total)) *
                            100
                        )}%`,
                      }}
                    />
                  </div>
                </div>
              )}
            </div>
          )}

          <div className="flex flex-wrap items-center justify-between gap-3">
            <h3 className="text-lg font-extrabold text-black dark:text-white">
              {selectedAdminFolderId === 'ALL'
                ? `All Published NEET CBT Tests (${tests.length})`
                : `Folder: ${folders.find((f) => f.id === selectedAdminFolderId)?.name || 'Selected Folder'} (${
                    tests.filter((t) => t.folderId === selectedAdminFolderId).length
                  } Tests)`}
            </h3>
            <button
              type="button"
              onClick={() => setActiveSubTab('upload')}
              className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl ice-glow-btn text-xs sm:text-sm font-bold"
            >
              <Plus className="w-4 h-4" /> Add New HTML / PDF Test Here
            </button>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
            {[...tests]
              .filter(
                (t) => selectedAdminFolderId === 'ALL' || t.folderId === selectedAdminFolderId
              )
              .sort((a, b) => {
                if (Boolean(a.isPinned) !== Boolean(b.isPinned)) {
                  return a.isPinned ? -1 : 1;
                }
                if (a.isPinned && b.isPinned && (b.pinnedAt || 0) !== (a.pinnedAt || 0)) {
                  return (b.pinnedAt || 0) - (a.pinnedAt || 0);
                }
                const aTime = Number(a.updatedAt || a.createdAt || 0);
                const bTime = Number(b.updatedAt || b.createdAt || 0);
                if (Math.abs(bTime - aTime) > 1500) {
                  return bTime - aTime;
                }
                const titleDesc = String(b.title || '').localeCompare(
                  String(a.title || ''),
                  undefined,
                  { numeric: true, sensitivity: 'base' }
                );
                if (titleDesc !== 0 && Math.abs(bTime - aTime) <= 50) {
                  return titleDesc;
                }
                if (bTime !== aTime) return bTime - aTime;
                return titleDesc;
              })
              .map((test) => {
                const isScheduledFuture = Boolean(
                  test.scheduledAt && test.scheduledAt > Date.now()
                );
                const matchedTestFolder = folders.find((f) => f.id === test.folderId);
                const effectiveCardBanner = test.bannerUrl || matchedTestFolder?.bannerUrl;

                return (
                  <div
                    key={test.id}
                    className={`ice-glass-strong rounded-3xl p-5 md:p-6 flex flex-col justify-between gap-4 overflow-hidden ${
                      test.isPinned ? 'ring-2 ring-amber-400/90' : ''
                    }`}
                  >
                    <div>
                      {effectiveCardBanner && (
                        <div className="-mx-5 -mt-5 md:-mx-6 md:-mt-6 mb-4 h-32 overflow-hidden border-b border-sky-200/80 dark:border-slate-700 relative">
                          <img
                            src={effectiveCardBanner}
                            alt={test.title}
                            loading="lazy"
                            decoding="async"
                            className="w-full h-full object-cover"
                          />
                          <div className="absolute bottom-2 right-2 flex items-center gap-1.5 bg-slate-950/75 backdrop-blur-xs px-2 py-1 rounded-xl">
                            <button
                              type="button"
                              onClick={() => {
                                setBannerUploadTarget({ kind: 'test', test });
                                bannerFileInputRef.current?.click();
                              }}
                              className="text-[11px] font-extrabold text-white hover:text-sky-300 inline-flex items-center gap-1"
                              title="Upload new banner for this test"
                            >
                              <ImageIcon className="w-3 h-3" /> Change
                            </button>
                            <span className="text-white/40">|</span>
                            <button
                              type="button"
                              onClick={() =>
                                openBannerAdjusterForExisting(effectiveCardBanner, {
                                  kind: 'test',
                                  test,
                                })
                              }
                              className="text-[11px] font-extrabold text-sky-300 hover:text-white"
                              title="Adjust & Update Test Banner"
                            >
                              Adjust
                            </button>
                            {test.bannerUrl && (
                              <>
                                <span className="text-white/40">|</span>
                                <button
                                  type="button"
                                  onClick={async () => {
                                    await onSaveTest(
                                      { ...test, bannerUrl: '' },
                                      undefined,
                                      undefined,
                                      { awaitServerSync: true }
                                    );
                                    await onRefreshPortal?.();
                                    showToast(`Removed banner from "${test.title}"`, 'info');
                                  }}
                                  className="text-[11px] font-extrabold text-rose-300 hover:text-rose-200"
                                  title="Remove Custom Test Banner"
                                >
                                  Remove
                                </button>
                              </>
                            )}
                          </div>
                        </div>
                      )}
                      <div className="flex items-start justify-between gap-2 flex-wrap">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          {test.isPinned && (
                            <span className="px-2.5 py-1 rounded-lg bg-amber-400 text-slate-950 text-xs font-extrabold inline-flex items-center gap-1 shadow-sm">
                              📌 Pinned
                            </span>
                          )}
                          <span className="px-2.5 py-1 rounded-lg bg-sky-100 text-sky-900 text-xs font-bold">
                            {test.subject}
                          </span>
                          {isScheduledFuture ? (
                            <span className="px-2.5 py-1 rounded-lg bg-amber-100 text-amber-950 border border-amber-400 text-xs font-extrabold inline-flex items-center gap-1">
                              <Calendar className="w-3 h-3" /> Scheduled
                            </span>
                          ) : (
                            <span className="px-2.5 py-1 rounded-lg bg-emerald-100 text-emerald-900 border border-emerald-300 text-xs font-extrabold">
                              ● Live
                            </span>
                          )}
                        </div>
                        <div className="flex items-center gap-2 text-xs font-mono-tabular text-black/75 dark:text-white/80">
                          <span>
                            Opens: <strong>{test.openCount || 0}</strong>
                          </span>
                          <span>·</span>
                          <span>
                            Plays: <strong>{test.playCount || 0}</strong>
                          </span>
                        </div>
                      </div>

                      {/* Quick Inline Test Rename */}
                      {quickRenameTestId === test.id ? (
                        <div className="mt-2.5 flex items-center gap-1.5">
                          <input
                            type="text"
                            autoFocus
                            value={quickRenameTestTitle}
                            onChange={(e) => setQuickRenameTestTitle(e.target.value)}
                            className="flex-1 px-3 py-1.5 rounded-xl bg-white dark:bg-slate-800 border border-sky-300 text-sm font-bold text-black dark:text-white"
                          />
                          <button
                            type="button"
                            onClick={async () => {
                              if (quickRenameTestTitle.trim()) {
                                await onSaveTest({
                                  ...test,
                                  title: quickRenameTestTitle.trim(),
                                });
                                showToast('Test renamed successfully!', 'success');
                              }
                              setQuickRenameTestId(null);
                            }}
                            className="px-3 py-1.5 rounded-xl bg-emerald-600 text-white text-xs font-bold"
                          >
                            Save
                          </button>
                          <button
                            type="button"
                            onClick={() => setQuickRenameTestId(null)}
                            className="px-2.5 py-1.5 rounded-xl ice-glass text-xs font-semibold text-black dark:text-white"
                          >
                            Cancel
                          </button>
                        </div>
                      ) : (
                        <div className="flex items-center justify-between gap-2 mt-2.5">
                          <h4 className="text-lg font-extrabold text-black dark:text-white leading-snug">
                            {test.title}
                          </h4>
                          <button
                            type="button"
                            onClick={() => {
                              setQuickRenameTestId(test.id);
                              setQuickRenameTestTitle(test.title);
                            }}
                            className="px-2.5 py-1 rounded-lg ice-glass hover:bg-white dark:hover:bg-slate-800 text-[11px] font-bold text-black dark:text-white shrink-0 inline-flex items-center gap-1"
                            title="Quick Rename Test"
                          >
                            <Edit3 className="w-3 h-3" /> Rename
                          </button>
                        </div>
                      )}

                      <p className="text-xs text-black/75 dark:text-white/80 mt-0.5">{test.subTitle}</p>

                      {/* Move to Folder & Schedule Controls */}
                      <div className="grid grid-cols-1 gap-2 mt-3 pt-2.5 border-t border-sky-100 dark:border-slate-700">
                        <div>
                          <label className="block text-[10px] font-extrabold uppercase text-black/70 dark:text-white/75 mb-1">
                            Move to Folder (फ़ोल्डर बदलें)
                          </label>
                          <select
                            value={test.folderId || folders[0]?.id || ''}
                            onChange={async (e) => {
                              const newFolderId = e.target.value;
                              const targetFolder = folders.find((f) => f.id === newFolderId);
                              const oldFolder = folders.find((f) => f.id === test.folderId);
                              const driveIdToMove = test.driveFileId || test.drivePdfFileId;
                              if (driveIdToMove && targetFolder && isDriveConnected()) {
                                try {
                                  const newDriveFolderId =
                                    await resolveDriveFolderForPortalFolder(targetFolder);
                                  await moveDriveFile(
                                    driveIdToMove,
                                    newDriveFolderId,
                                    oldFolder?.driveFolderId
                                  );
                                } catch {
                                  // continue updating portal folder metadata
                                }
                              }
                              await onSaveTest({
                                ...test,
                                folderId: newFolderId,
                                folderName: targetFolder?.name || 'Google Drive Tests',
                              });
                              showToast(
                                `Moved "${test.title}" to folder "${targetFolder?.name || 'Folder'}" (synced in Google Drive)!`,
                                'success'
                              );
                            }}
                            className="w-full px-2.5 py-1.5 rounded-xl bg-white/90 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 text-xs font-bold text-black dark:text-white"
                          >
                            {folders.map((f) => (
                              <option key={f.id} value={f.id}>
                                📁 {f.name}
                              </option>
                            ))}
                          </select>
                        </div>

                        {/* Schedule Test Picker right on card */}
                        <div className="pt-1">
                          <label className="block text-[10px] font-extrabold uppercase text-black/70 dark:text-white/75 mb-1 flex items-center gap-1">
                            <Calendar className="w-3 h-3 text-sky-600 dark:text-sky-400" />
                            Schedule Test Date &amp; Time (टेस्ट शेड्यूल समय)
                          </label>
                          <div className="flex items-center gap-1.5">
                            <input
                              type="datetime-local"
                              value={toDatetimeLocalValue(test.scheduledAt)}
                              onChange={async (e) => {
                                const ts = e.target.value ? new Date(e.target.value).getTime() : 0;
                                await onSaveTest({
                                  ...test,
                                  scheduledAt: ts > 0 ? ts : 0,
                                });
                                showToast(
                                  ts > Date.now()
                                    ? `Scheduled "${test.title}" for ${new Date(ts).toLocaleString()}!`
                                    : `"${test.title}" is now Live for all students!`,
                                  'success'
                                );
                              }}
                              className="flex-1 px-2.5 py-1.5 rounded-xl bg-white/90 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 text-xs font-mono-tabular font-bold text-black dark:text-white"
                            />
                            {Boolean(test.scheduledAt && test.scheduledAt > 0) && (
                              <button
                                type="button"
                                onClick={async () => {
                                  await onSaveTest({ ...test, scheduledAt: 0 });
                                  showToast(`Unlocked "${test.title}" Live Now!`, 'success');
                                }}
                                className="px-2.5 py-1.5 rounded-xl bg-emerald-600 text-white text-[11px] font-bold shrink-0"
                              >
                                Make Live Now
                              </button>
                            )}
                          </div>
                        </div>
                      </div>

                      <p className="text-xs text-sky-900 dark:text-sky-200 bg-sky-50/90 dark:bg-slate-900/90 border border-sky-200/70 dark:border-slate-700 rounded-xl p-2.5 mt-3 line-clamp-2">
                        <strong>Chapters:</strong> {test.chapter}
                      </p>

                      <div className="flex flex-wrap items-center gap-3 mt-3 text-xs font-mono-tabular text-black dark:text-white">
                        {test.isPdfOnly ? (
                          <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 font-extrabold">
                            <FileText className="w-3.5 h-3.5" /> Normal PDF Document
                          </span>
                        ) : (
                          <>
                            <span className="inline-flex items-center gap-1">
                              <FileText className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" /> {test.totalQuestions} Qs
                            </span>
                            <span>·</span>
                            <span>
                              {test.maxMarks} Marks (+{test.correctMarks}/-{test.negativeMarks})
                            </span>
                            <span>·</span>
                            <span className="inline-flex items-center gap-1">
                              <Clock className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" /> {test.durationMinutes} min
                            </span>
                            {!test.isBuiltIn && test.hasPlayablePaper === false && (
                              <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-lg bg-rose-500/15 border border-rose-500/40 text-rose-700 dark:text-rose-300 font-extrabold">
                                ⚠️ HTML Missing
                              </span>
                            )}
                          </>
                        )}
                      </div>

                      {test.attachmentPdfId && (
                        <div className="mt-2.5 p-2 rounded-xl bg-emerald-500/10 border border-emerald-500/35 flex items-center justify-between gap-2 text-xs">
                          <span className="font-bold text-emerald-800 dark:text-emerald-300 truncate">
                            📄 Attached PDF: {test.attachmentPdfName || 'Symbols / Syllabus PDF'}
                          </span>
                          <div className="flex items-center gap-1 shrink-0">
                            <button
                              type="button"
                              onClick={() =>
                                onPreviewNormalPdf?.(
                                  `/api/store/pdf/${encodeURIComponent(test.attachmentPdfId!)}`,
                                  test.attachmentPdfName || test.title
                                )
                              }
                              className="px-2 py-0.5 rounded bg-sky-600 text-white font-bold text-[11px]"
                            >
                              View
                            </button>
                            <button
                              type="button"
                              onClick={async () => {
                                await deleteNormalPdfFromServer(test.attachmentPdfId!, test.id);
                                await onRefreshPortal?.();
                                showToast('Removed attached PDF from test.', 'info');
                              }}
                              className="px-2 py-0.5 rounded bg-rose-600 text-white font-bold text-[11px]"
                            >
                              ✕
                            </button>
                          </div>
                        </div>
                      )}
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 pt-3 border-t border-sky-200/80 dark:border-slate-700">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <button
                          type="button"
                          disabled={republishingTestId === test.id}
                          onClick={() => void handleRepublishSingleTest(test)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 disabled:opacity-60 text-white text-xs font-extrabold shadow-sm transition cursor-pointer"
                          title="Republish this test LIVE right now & refresh cache on all student phones"
                        >
                          {republishingTestId === test.id ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <RefreshCw className="w-3.5 h-3.5" />
                          )}
                          <span>{republishingTestId === test.id ? 'Republishing...' : 'Republish'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={() => openEditModal(test)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl ice-glass hover:bg-white dark:hover:bg-slate-800 text-black dark:text-white text-xs font-bold transition"
                        >
                          <Edit3 className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" /> Full Edit
                        </button>

                        <button
                          type="button"
                          onClick={() => {
                            setBannerUploadTarget({ kind: 'test', test });
                            bannerFileInputRef.current?.click();
                          }}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-sky-100/90 hover:bg-sky-200 text-sky-950 border border-sky-300 text-xs font-extrabold transition"
                          title="Upload or change Banner image for this test card"
                        >
                          <ImageIcon className="w-3.5 h-3.5 text-sky-700" />
                          <span>{test.bannerUrl ? '🖼️ Change Banner' : '🖼️ Upload Banner'}</span>
                        </button>

                        {effectiveCardBanner && (
                          <button
                            type="button"
                            onClick={() =>
                              openBannerAdjusterForExisting(effectiveCardBanner, {
                                kind: 'test',
                                test,
                              })
                            }
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold transition"
                            title="Adjust Zoom, Fit & Position of Banner"
                          >
                            <span>📐 Adjust Banner</span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => {
                            setSymbolsPdfTarget({ kind: 'test', test });
                            symbolsPdfInputRef.current?.click();
                          }}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-100/90 hover:bg-emerald-200 text-emerald-950 border border-emerald-300 text-xs font-bold transition"
                          title="Attach or change Normal Symbols / Syllabus PDF for this test"
                        >
                          <FileText className="w-3.5 h-3.5 text-emerald-700" />
                          <span>{test.attachmentPdfId ? 'Change PDF' : 'Add PDF'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={async () => {
                            const nextPinned = !test.isPinned;
                            await onSaveTest({
                              ...test,
                              isPinned: nextPinned,
                              pinnedAt: nextPinned ? Date.now() : 0,
                            });
                            showToast(
                              nextPinned
                                ? `📌 Pinned "${test.title}" to top of folder!`
                                : `Unpinned "${test.title}"`,
                              'success'
                            );
                          }}
                          className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-extrabold transition ${
                            test.isPinned
                              ? 'bg-amber-400 text-slate-950 shadow-sm'
                              : 'ice-glass hover:bg-white dark:hover:bg-slate-800 text-amber-800 dark:text-amber-300'
                          }`}
                          title="Pin or Unpin this Test / PDF at the top of the folder"
                        >
                          <Pin className="w-3.5 h-3.5" />
                          <span>{test.isPinned ? 'Pinned' : 'Pin to Top'}</span>
                        </button>

                        <button
                          type="button"
                          onClick={async () => {
                            const isFuture = test.scheduledAt && test.scheduledAt > Date.now();
                            await onSendNotification({
                              title: isFuture
                                ? `📅 Scheduled Test: ${test.title}`
                                : `🔥 Attempt Now: ${test.title}`,
                              message: isFuture
                                ? `${test.subject} (${test.totalQuestions} Qs) unlocks on ${new Date(test.scheduledAt!).toLocaleString('en-IN', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' })}.`
                                : `${test.subject} (${test.totalQuestions} Qs · ${test.maxMarks} Marks) is LIVE on Vs Test! Tap to start now.`,
                              targetBatch: 'All Batches',
                              testId: test.id,
                              testTitle: test.title,
                            });
                            showToast(`Sent Push Notification for "${test.title}" to all phones!`, 'success');
                          }}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-amber-100/95 hover:bg-amber-200 text-amber-950 border border-amber-300 text-xs font-bold transition"
                          title="Send Push Notification for this test to all student phones"
                        >
                          <Bell className="w-3.5 h-3.5 text-amber-700" /> Notify Phones
                        </button>

                        {!test.isBuiltIn && !test.isPdfOnly && (
                          <button
                            type="button"
                            onClick={() => {
                              setReuploadTargetTest(test);
                              reuploadInputRef.current?.click();
                            }}
                            className={`inline-flex items-center gap-1 px-3 py-1.5 rounded-xl text-xs font-extrabold transition ${
                              test.hasPlayablePaper === false
                                ? 'bg-rose-600 hover:bg-rose-500 text-white shadow-sm'
                                : 'ice-glass hover:bg-white dark:hover:bg-slate-800 text-black dark:text-white font-bold'
                            }`}
                            title={
                              test.hasPlayablePaper === false
                                ? 'Original HTML file is missing on server — click to upload exact HTML'
                                : 'Re-upload HTML file to refresh questions'
                            }
                          >
                            <Upload
                              className={`w-3.5 h-3.5 ${
                                test.hasPlayablePaper === false
                                  ? 'text-white'
                                  : 'text-sky-600 dark:text-sky-400'
                              }`}
                            />{' '}
                            {test.hasPlayablePaper === false ? '⚠️ Re-upload HTML' : 'Sync HTML'}
                          </button>
                        )}

                        {!test.isPdfOnly && (
                          <button
                            type="button"
                            onClick={async () => {
                              const qs = await onLoadQuestionsForTest(test);
                              exportStandaloneCbtHtml(test, qs);
                              showToast('Downloaded standalone CBT HTML file!', 'info');
                            }}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl ice-glass hover:bg-white dark:hover:bg-slate-800 text-black dark:text-white text-xs font-bold transition"
                          >
                            <Download className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" /> Export
                          </button>
                        )}

                        {!test.isPdfOnly &&
                          /pdf\s*&\s*omr|pdf\s*paper\s*\+\s*live\s*omr/i.test(
                            `${test.subTitle || ''} ${test.title || ''}`
                          ) && (
                            <button
                              type="button"
                              disabled={convertingTestId === test.id}
                              onClick={async () => {
                                setConvertingTestId(test.id);
                                try {
                                  const conv = await convertTestToPurePdfOnServer(test.id);
                                  if (conv && conv.ok) {
                                    await onRefreshPortal?.();
                                    showToast(
                                      `Converted "${test.title}" back into Exact Same PDF Document!`,
                                      'success'
                                    );
                                  } else {
                                    showToast(
                                      'Could not find embedded PDF inside this test.',
                                      'error'
                                    );
                                  }
                                } finally {
                                  setConvertingTestId(null);
                                }
                              }}
                              className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold transition disabled:opacity-50"
                              title="Remove 90-Q OMR wrapper and keep this as Exact Same PDF"
                            >
                              {convertingTestId === test.id ? (
                                <Loader2 className="w-3.5 h-3.5 animate-spin" />
                              ) : (
                                <FileText className="w-3.5 h-3.5" />
                              )}
                              <span>Keep Same PDF Only</span>
                            </button>
                          )}

                        {!test.isPdfOnly && (
                          <button
                            type="button"
                            onClick={() => {
                              setStudentTrackTestFilter(test.id);
                              setStudentTrackStatusFilter('completed');
                              setActiveSubTab('students');
                            }}
                            className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-500/15 hover:bg-emerald-500/25 border border-emerald-500/40 text-emerald-800 dark:text-emerald-300 text-xs font-extrabold transition"
                            title="View & Tick students who have completed this test"
                          >
                            <CheckCircle2 className="w-3.5 h-3.5 text-emerald-600 dark:text-emerald-400" />
                            <span>
                              Track Students (
                              {
                                attempts.filter(
                                  (a) => a && (a.testId === test.id || a.testTitle === test.title)
                                ).length
                              }
                              )
                            </span>
                          </button>
                        )}

                        <button
                          type="button"
                          onClick={() => {
                            if (test.isPdfOnly && test.attachmentPdfId) {
                              onPreviewNormalPdf?.(
                                `/api/store/pdf/${encodeURIComponent(test.attachmentPdfId)}`,
                                test.title
                              );
                            } else {
                              onOpenTestAsStudent(test);
                            }
                          }}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl ice-glass hover:bg-white dark:hover:bg-slate-800 text-emerald-700 dark:text-emerald-400 text-xs font-bold transition"
                        >
                          <Play className="w-3.5 h-3.5 text-emerald-600" /> {test.isPdfOnly ? 'Open PDF' : 'Test'}
                        </button>
                      </div>

                      {confirmDeleteId === test.id ? (
                        <div className="inline-flex items-center gap-1.5 bg-rose-50 border border-rose-300 px-2.5 py-1 rounded-xl">
                          <span className="text-[11px] font-bold text-rose-800">Delete?</span>
                          <button
                            type="button"
                            onClick={async () => {
                              if (
                                (test.driveFileId || test.drivePdfFileId) &&
                                !isDriveConnected()
                              ) {
                                await ensureDriveConnectedForAutoUpload(true);
                              }
                              await onDeleteTest(test.id);
                              setConfirmDeleteId(null);
                            }}
                            className="px-2 py-0.5 rounded bg-rose-600 text-white text-[11px] font-bold"
                          >
                            Yes
                          </button>
                          <button
                            type="button"
                            onClick={() => setConfirmDeleteId(null)}
                            className="px-2 py-0.5 rounded bg-white text-black text-[11px] font-semibold"
                          >
                            No
                          </button>
                        </div>
                      ) : (
                        <button
                          type="button"
                          onClick={() => setConfirmDeleteId(test.id)}
                          className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-rose-50/90 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold transition"
                        >
                          <Trash2 className="w-3.5 h-3.5" /> Remove
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
          </div>
        </div>
      )}

      {/* =====================================================================
          TAB 3B: SEND LIVE PUSH NOTIFICATIONS TO STUDENTS' PHONES
         ===================================================================== */}
      {activeSubTab === 'notifications' && (
        <div className="space-y-6">
          <div className="ice-glass-strong rounded-3xl p-6 md:p-8 space-y-6">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-sky-200/80 dark:border-slate-700 pb-4">
              <div>
                <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-amber-600 dark:text-amber-400 mb-1">
                  <Bell className="w-4 h-4" /> Real-Time Student Phone Push Broadcast
                </div>
                <h3 className="text-xl md:text-2xl font-extrabold text-black dark:text-white">
                  Send Notification to Students’ Phones (नोटिफिकेशन भेजें)
                </h3>
                <p className="text-xs sm:text-sm text-black/75 dark:text-white/80 mt-0.5">
                  Send an instant notification from the website/app directly to all students’ phone notification bars and in-app bell alerts.
                </p>
              </div>
            </div>

            {/* Quick 1-Click Templates */}
            <div className="space-y-2">
              <div className="text-xs font-extrabold uppercase tracking-wider text-black/75 dark:text-white/80">
                Quick Templates (Tap to Fill):
              </div>
              <div className="flex flex-wrap gap-2">
                {[
                  {
                    label: '🔥 New Live Test Alert',
                    title: '🔥 New NEET Test Uploaded — Attempt Now!',
                    msg: 'A new NEET 2027 Practice Test is now LIVE on Vs Test! Open the app now and complete your test to maintain your Daily Streak.',
                  },
                  {
                    label: '⏰ Scheduled Test Reminder',
                    title: '⏰ Upcoming Scheduled Test Starting Soon!',
                    msg: 'Your scheduled NEET test will unlock shortly on Vs Test. Keep your revision ready and join on time!',
                  },
                  {
                    label: '📊 Results & Rank Out',
                    title: '📊 Check Your Scorecard & Mistake Analysis',
                    msg: 'Review your test accuracy, chapter-wise breakdown, and NCERT revision notes in My Analytics.',
                  },
                ].map((tpl, idx) => (
                  <button
                    key={idx}
                    type="button"
                    onClick={() => {
                      setNotifTitle(tpl.title);
                      setNotifMessage(tpl.msg);
                    }}
                    className="px-3.5 py-2 rounded-xl ice-glass hover:bg-white dark:hover:bg-slate-800 text-xs font-bold text-black dark:text-white transition"
                  >
                    {tpl.label}
                  </button>
                ))}
              </div>
            </div>

            <form onSubmit={handleSendCustomNotification} className="space-y-4">
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                <div>
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">
                    Notification Title (शीर्षक) *
                  </label>
                  <input
                    type="text"
                    required
                    value={notifTitle}
                    onChange={(e) => setNotifTitle(e.target.value)}
                    placeholder="e.g. 🔥 PRAYAS Minor Test-07 is Now Live!"
                    className="w-full px-4 py-3 rounded-xl ice-glass text-sm font-bold text-black dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-400"
                  />
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                  <div>
                    <label className="block text-xs font-bold text-black dark:text-white mb-1">
                      Target Batch
                    </label>
                    <select
                      value={notifTargetBatch}
                      onChange={(e) => setNotifTargetBatch(e.target.value)}
                      className="w-full px-3.5 py-3 rounded-xl ice-glass text-sm font-bold text-black dark:text-white"
                    >
                      <option value="All Batches">All Students (सभी बैच)</option>
                      <option value="NEET 2027 · Vs Target Batch">NEET 2027 · Vs Target Batch</option>
                      <option value="NEET 2026 · Dropper PRAYAS">NEET 2026 · Dropper PRAYAS</option>
                      <option value="Class 11th Foundation">Class 11th Foundation</option>
                      <option value="Class 12th Board + NEET">Class 12th Board + NEET</option>
                    </select>
                  </div>

                  <div>
                    <label className="block text-xs font-bold text-black dark:text-white mb-1">
                      Link a Test (Optional)
                    </label>
                    <select
                      value={notifTestId}
                      onChange={(e) => setNotifTestId(e.target.value)}
                      className="w-full px-3.5 py-3 rounded-xl ice-glass text-sm font-bold text-black dark:text-white"
                    >
                      <option value="">— None (General Notice) —</option>
                      {tests.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.title}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>
              </div>

              <div>
                <label className="block text-xs font-bold text-black dark:text-white mb-1">
                  Notification Message (संदेश) *
                </label>
                <textarea
                  rows={3}
                  required
                  value={notifMessage}
                  onChange={(e) => setNotifMessage(e.target.value)}
                  placeholder="Write your announcement or test schedule details for students..."
                  className="w-full px-4 py-3 rounded-xl ice-glass text-sm font-medium text-black dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-400"
                />
              </div>

              <div className="flex justify-end">
                <button
                  type="submit"
                  disabled={isSendingNotif}
                  className="inline-flex items-center gap-2 px-6 py-3.5 rounded-2xl ice-glow-btn text-sm font-extrabold shadow-lg disabled:opacity-50"
                >
                  {isSendingNotif ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" /> Sending to Phones...
                    </>
                  ) : (
                    <>
                      <Send className="w-4 h-4" /> Send Push Notification Now
                    </>
                  )}
                </button>
              </div>
            </form>
          </div>

          {/* Sent Notifications History */}
          <div className="ice-glass rounded-3xl p-6 space-y-4">
            <h4 className="text-base md:text-lg font-extrabold text-black dark:text-white flex items-center gap-2">
              <Bell className="w-5 h-5 text-sky-600 dark:text-sky-400" />
              Recent Sent Notifications ({notifications.length})
            </h4>

            {notifications.length === 0 ? (
              <p className="text-sm text-black/70 dark:text-white/75 py-6 text-center">
                No notifications sent yet. Use the form above to broadcast a live notification to all students’ phones.
              </p>
            ) : (
              <div className="space-y-3">
                {notifications.map((n) => (
                  <div
                    key={n.id}
                    className="p-4 rounded-2xl bg-white/85 dark:bg-slate-900/90 border border-sky-200 dark:border-slate-700 flex flex-col sm:flex-row sm:items-center justify-between gap-3"
                  >
                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="font-extrabold text-sm sm:text-base text-black dark:text-white">
                          {n.title}
                        </span>
                        <span className="px-2 py-0.5 rounded-md bg-sky-100 dark:bg-sky-950 text-sky-900 dark:text-sky-200 text-[11px] font-bold">
                          {n.targetBatch || 'All Batches'}
                        </span>
                        <span className="text-[11px] font-mono-tabular text-black/65 dark:text-white/70">
                          {new Date(n.createdAt).toLocaleString()}
                        </span>
                      </div>
                      <p className="text-xs sm:text-sm text-black/85 dark:text-white/90">
                        {n.message}
                      </p>
                      {n.testTitle && (
                        <div className="text-xs font-bold text-emerald-700 dark:text-emerald-400">
                          Linked Test: {n.testTitle}
                        </div>
                      )}
                    </div>

                    <button
                      type="button"
                      onClick={async () => {
                        await onDeleteNotification(n.id);
                        showToast('Notification removed', 'info');
                      }}
                      className="self-end sm:self-center px-3 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold inline-flex items-center gap-1 shrink-0"
                    >
                      <Trash2 className="w-3.5 h-3.5" /> Delete
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* =====================================================================
          TAB 4: REGISTERED STUDENTS, LIVE ONLINE STATUS, ACTIVE TEST & COMPLETE SCORE RECORD
         ===================================================================== */}
      {activeSubTab === 'students' && (
        <div className="ice-glass-strong rounded-3xl p-6 space-y-5">
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div>
              <div className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/15 border border-emerald-500/40 text-emerald-800 dark:text-emerald-300 text-[11px] font-extrabold mb-1">
                <Users className="w-3.5 h-3.5 text-emerald-500" />
                <span>All Logged-In Users Directory • Live Online Tracker &amp; Test Verification (✔)</span>
              </div>
              <h3 className="text-lg sm:text-xl font-extrabold text-black dark:text-white flex items-center gap-2">
                <GraduationCap className="w-5 h-5 text-sky-600 dark:text-sky-400" /> All Logged-In Users &amp; Student Score Record ({unifiedStudentsWithAttempts.length})
              </h3>
              <p className="text-xs text-black/75 dark:text-white/80 mt-0.5">
                जितने भी लोगों ने पोर्टल पर Login किया है (चाहे उन्होंने टेस्ट दिया हो या नहीं), वे सभी यहाँ दिखेंगे।
              </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              {onSyncAllStudents && (
                <button
                  type="button"
                  disabled={Boolean(studentsSyncStatus?.syncing)}
                  onClick={async () => {
                    await onSyncAllStudents();
                    showToast('Student list deep-synced from Server & Cloud Database!', 'info');
                  }}
                  className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-60 text-white text-xs font-extrabold shadow-sm cursor-pointer"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${studentsSyncStatus?.syncing ? 'animate-spin' : ''}`} />
                  {studentsSyncStatus?.syncing ? 'Syncing...' : 'Deep Sync All Students'}
                </button>
              )}

              <button
                type="button"
                onClick={() => setShowImportStudentsModal((v) => !v)}
                className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 text-white text-xs font-extrabold shadow-sm cursor-pointer"
              >
                <Upload className="w-3.5 h-3.5" />
                <span>Recover / Import Students</span>
              </button>

              {unifiedStudentsWithAttempts.length > 0 && (
                <>
                  <button
                    type="button"
                    onClick={() => {
                      const bodyText = unifiedStudentsWithAttempts
                        .slice(0, 50)
                        .map((st, idx) => {
                          const stAttempts = attempts.filter((a) => doesAttemptMatchStudent(a, st));
                        const scoreLines =
                          stAttempts.length > 0
                            ? stAttempts
                                .map(
                                  (a) =>
                                    `   - ${a.testTitle}: ${a.score}/${a.maxMarks} (${a.accuracy}%)`
                                )
                                .join('\n')
                            : '   - Pending';
                        return `${idx + 1}. ${st.fullName || 'Student'} (${st.emailOrRoll || 'N/A'})\n${scoreLines}`;
                      })
                      .join('\n\n');
                    const mailtoUrl = `mailto:rahulyadav70y@gmail.com?subject=${encodeURIComponent(
                      `Vs Test · Student Score Report (${unifiedStudentsWithAttempts.length} Users)`
                    )}&body=${encodeURIComponent(bodyText.slice(0, 1800))}`;
                    window.location.href = mailtoUrl;
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold shadow-sm"
                >
                  <Send className="w-3.5 h-3.5" /> Email Report
                </button>

                <button
                  type="button"
                  onClick={() => {
                    const headers = [
                      'Tick Status',
                      'Full Name',
                      'Email / Roll No',
                      'Mobile / WhatsApp',
                      'Password / Auth',
                      'Online Status / Last Seen',
                      'Currently Giving Test',
                      'Total Tests Given',
                      'Complete Test Score History (Test - Score - Date)',
                    ];
                    const rows = unifiedStudentsWithAttempts.map((st) => {
                      const stEmailLower = String(st.emailOrRoll || '').toLowerCase();
                      const stNameLower = String(st.fullName || '').toLowerCase();
                      const stAttempts = attempts.filter(
                        (a) =>
                          a &&
                          (a.studentId === st.id ||
                            (stEmailLower &&
                              String(a.studentEmail || '').toLowerCase() === stEmailLower) ||
                            (stNameLower &&
                              String(a.studentName || '').toLowerCase() === stNameLower))
                      );
                      const isTicked = Boolean(
                        tickedStudentMap[st.id] ||
                          (studentTrackTestFilter !== 'ALL' &&
                            tickedStudentMap[`${st.id}__${studentTrackTestFilter}`])
                      );
                      let decodedPass = st.passwordPlain || '';
                      if (!decodedPass && st.passwordHash && st.passwordHash !== 'google_oauth') {
                        try {
                          decodedPass = decodeURIComponent(atob(st.passwordHash));
                        } catch {
                          decodedPass = st.passwordHash;
                        }
                      } else if (st.passwordHash === 'google_oauth') {
                        decodedPass = 'Google Sign-In';
                      }
                      const historySummary = stAttempts
                        .map(
                          (a) =>
                            `${a.testTitle} [${a.score}/${a.maxMarks}, ${a.accuracy}%, ${new Date(a.completedAt || Date.now()).toLocaleString('en-IN')}]`
                        )
                        .join(' | ');
                      return [
                        `"${isTicked ? 'TICKED (DONE)' : stAttempts.length > 0 ? 'COMPLETED' : 'PENDING'}"`,
                        `"${String(st.fullName || '').replace(/"/g, '""')}"`,
                        `"${String(st.emailOrRoll || '').replace(/"/g, '""')}"`,
                        `"${String(st.phone || '').replace(/"/g, '""')}"`,
                        `"${String(decodedPass || '').replace(/"/g, '""')}"`,
                        `"${new Date(st.lastOnlineAt || st.lastLoginAt || st.createdAt || Date.now()).toLocaleString('en-IN')}"`,
                        `"${String(st.activeTestTitle || 'Idle').replace(/"/g, '""')}"`,
                        stAttempts.length,
                        `"${historySummary.replace(/"/g, '""')}"`,
                      ].join(',');
                    });
                    const csv = [headers.join(','), ...rows].join('\n');
                    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8;' });
                    const url = URL.createObjectURL(blob);
                    const a = document.createElement('a');
                    a.href = url;
                    a.download = `Vs_Test_Students_Complete_Record.csv`;
                    a.click();
                    URL.revokeObjectURL(url);
                    showToast('Downloaded Complete Student Activity & Score CSV!', 'success');
                  }}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl ice-glow-btn text-xs font-bold"
                >
                    <Download className="w-4 h-4" /> Export Full Record (CSV)
                  </button>
                </>
              )}
            </div>
          </div>

          {showImportStudentsModal && (
            <div className="p-4 rounded-2xl bg-indigo-500/10 border border-indigo-400/40 space-y-3 vs-fade-up">
              <div className="flex items-center justify-between gap-2">
                <div>
                  <h4 className="text-sm font-black text-indigo-900 dark:text-indigo-200">
                    📥 Recover / Import Missing Students (Gmail Alerts · CSV · JSON · Email List)
                  </h4>
                  <p className="text-xs text-slate-700 dark:text-slate-300 mt-0.5">
                    Agar purane students ke login details aapke Gmail / CSV / backup me hain, to unhe yahan paste karein — sabhi students turant Server &amp; Cloud Directory me merge ho jayenge!
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setShowImportStudentsModal(false)}
                  className="p-1.5 rounded-lg bg-white/70 dark:bg-slate-800 text-slate-700 dark:text-slate-200"
                >
                  <X className="w-4 h-4" />
                </button>
              </div>
              <textarea
                rows={4}
                value={importStudentsRawText}
                onChange={(e) => setImportStudentsRawText(e.target.value)}
                placeholder="Paste student emails, CSV rows (Name, email@gmail.com, 9876543210), Gmail notification text, or backup JSON..."
                className="w-full p-3 rounded-xl ice-glass text-xs font-mono text-black dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
              />
              <div className="flex flex-wrap items-center justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setShowImportStudentsModal(false)}
                  className="px-3.5 py-2 rounded-xl ice-glass text-xs font-bold text-black dark:text-white"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isImportingStudents}
                  onClick={() => void handleBulkRecoverStudents()}
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-60 text-white text-xs font-extrabold shadow-sm cursor-pointer"
                >
                  {isImportingStudents ? (
                    <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-3.5 h-3.5" />
                  )}
                  <span>{isImportingStudents ? 'Importing...' : 'Extract & Merge Students'}</span>
                </button>
              </div>
            </div>
          )}

          {studentsSyncStatus?.quotaExhausted && (
            <div className="p-4 rounded-2xl bg-amber-500/15 border border-amber-500/40 text-amber-950 dark:text-amber-200 flex flex-wrap items-center justify-between gap-3">
              <div className="flex items-start gap-2.5 text-xs sm:text-sm">
                <AlertCircle className="w-5 h-5 text-amber-600 dark:text-amber-400 shrink-0 mt-0.5" />
                <div>
                  <div className="font-extrabold">
                    Cloud Database Free Daily Quota Reached (Firestore Free Tier Limit)
                  </div>
                  <p className="text-xs opacity-90 mt-0.5">
                    Abhi server par saved students ({unifiedStudentsWithAttempts.length}) smoothly work kar rahe hain, lekin Firebase Firestore ka aaj ka free daily read/write quota khatam ho gaya hai. Kal quota reset hote hi (ya Firebase plan upgrade ke baad) <strong>Sync All Students</strong> dabane par cloud sync dubara shuru ho jayega.
                  </p>
                </div>
              </div>
              {onSyncAllStudents && (
                <button
                  type="button"
                  disabled={studentsSyncStatus.syncing}
                  onClick={() => void onSyncAllStudents()}
                  className="px-3.5 py-2 rounded-xl bg-amber-600 hover:bg-amber-500 text-white text-xs font-extrabold shrink-0 cursor-pointer"
                >
                  Retry Cloud Sync
                </button>
              )}
            </div>
          )}

          {/* Live Status Summary Cards */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <div className="p-4 rounded-2xl bg-indigo-500/10 border border-indigo-500/30 flex items-center justify-between">
              <div>
                <div className="text-xs font-extrabold uppercase text-indigo-700 dark:text-indigo-300">
                  👥 Total Logged-In
                </div>
                <div className="text-2xl font-black font-mono-tabular text-black dark:text-white mt-1">
                  {unifiedStudentsWithAttempts.length}
                </div>
              </div>
              <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                🟢{' '}
                {
                  unifiedStudentsWithAttempts.filter(
                    (s) =>
                      Date.now() -
                        Number(s.lastOnlineAt || s.lastLoginAt || s.createdAt || 0) <
                      120000
                  ).length
                }{' '}
                Online
              </span>
            </div>

            <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/30 flex items-center justify-between">
              <div>
                <div className="text-xs font-extrabold uppercase text-emerald-700 dark:text-emerald-300">
                  ✅ Test De Chuke Hain
                </div>
                <div className="text-2xl font-black font-mono-tabular text-black dark:text-white mt-1">
                  {
                    unifiedStudentsWithAttempts.filter((st) =>
                      attempts.some(
                        (a) =>
                          a &&
                          (studentTrackTestFilter === 'ALL' || a.testId === studentTrackTestFilter) &&
                          doesAttemptMatchStudent(a, st)
                      )
                    ).length
                  }
                </div>
              </div>
              <span className="text-[11px] font-bold text-emerald-700 dark:text-emerald-300">
                Completed
              </span>
            </div>

            <div className="p-4 rounded-2xl bg-purple-500/10 border border-purple-500/30 flex items-center justify-between">
              <div>
                <div className="text-xs font-extrabold uppercase text-purple-700 dark:text-purple-300">
                  🔑 Only Logged In
                </div>
                <div className="text-2xl font-black font-mono-tabular text-black dark:text-white mt-1">
                  {
                    unifiedStudentsWithAttempts.filter(
                      (st) =>
                        !attempts.some(
                          (a) =>
                            a &&
                            (studentTrackTestFilter === 'ALL' ||
                              a.testId === studentTrackTestFilter) &&
                            doesAttemptMatchStudent(a, st)
                        )
                    ).length
                  }
                </div>
              </div>
              <span className="text-[11px] font-bold text-purple-700 dark:text-purple-300">
                No Test Yet
              </span>
            </div>

            <div className="p-4 rounded-2xl bg-sky-500/10 border border-sky-500/30 flex items-center justify-between">
              <div>
                <div className="text-xs font-extrabold uppercase text-sky-700 dark:text-sky-300">
                  ☑️ Ticked / Verified
                </div>
                <div className="text-2xl font-black font-mono-tabular text-black dark:text-white mt-1">
                  {
                    unifiedStudentsWithAttempts.filter((st) => {
                      const key =
                        studentTrackTestFilter === 'ALL'
                          ? st.id
                          : `${st.id}__${studentTrackTestFilter}`;
                      return Boolean(tickedStudentMap[key] || tickedStudentMap[st.id]);
                    }).length
                  }
                </div>
              </div>
              <span className="text-[11px] font-bold text-sky-700 dark:text-sky-300">
                Marked ✔
              </span>
            </div>

            <div className="p-4 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-between">
              <div>
                <div className="text-xs font-extrabold uppercase text-amber-700 dark:text-amber-300">
                  📝 Giving Test Live
                </div>
                <div className="text-2xl font-black font-mono-tabular text-black dark:text-white mt-1">
                  {unifiedStudentsWithAttempts.filter((s) => Boolean(s.activeTestTitle)).length}
                </div>
              </div>
              <span className="text-[11px] font-bold text-amber-700 dark:text-amber-300">
                {studentTrackTestFilter === 'ALL'
                  ? `${attempts.length} Submissions`
                  : 'Live Now'}
              </span>
            </div>
          </div>

          {/* TEST-WISE COMPLETION FILTER & TICK BAR ("Students jo test de chuke h unko trick/track krne ka option") */}
          <div className="p-4 rounded-2xl bg-white/80 dark:bg-slate-900/90 border border-sky-200/80 dark:border-slate-700 space-y-3">
            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              <div>
                <label className="block text-[11px] font-extrabold uppercase tracking-wider text-sky-700 dark:text-sky-300 mb-1">
                  1. Select Test to Track (कौन सा टेस्ट चेक करना है):
                </label>
                <select
                  value={studentTrackTestFilter}
                  onChange={(e) => setStudentTrackTestFilter(e.target.value)}
                  className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-xs sm:text-sm font-extrabold text-black dark:text-white"
                >
                  <option value="ALL">
                    📋 All Tests — Overall Completed Students ({attempts.length} Attempts)
                  </option>
                  {tests
                    .filter((t) => !t.isPdfOnly)
                    .map((t) => {
                      const count = attempts.filter(
                        (a) => a && (a.testId === t.id || a.testTitle === t.title)
                      ).length;
                      return (
                        <option key={t.id} value={t.id}>
                          {t.title} — ({count} Students Given)
                        </option>
                      );
                    })}
                </select>
              </div>

              <div>
                <label className="block text-[11px] font-extrabold uppercase tracking-wider text-sky-700 dark:text-sky-300 mb-1">
                  2. Search Student (नाम / ईमेल / मोबाइल):
                </label>
                <input
                  type="text"
                  value={studentSearchQuery}
                  onChange={(e) => setStudentSearchQuery(e.target.value)}
                  placeholder="Search student name, email, phone..."
                  className="w-full px-3.5 py-2.5 rounded-xl ice-glass text-xs sm:text-sm font-bold text-black dark:text-white"
                />
              </div>

              <div className="flex flex-col justify-end">
                <button
                  type="button"
                  onClick={() => {
                    const nextMap = { ...tickedStudentMap };
                    let newlyTicked = 0;
                    for (const st of unifiedStudentsWithAttempts) {
                      const hasGiven = attempts.some(
                        (a) =>
                          a &&
                          (studentTrackTestFilter === 'ALL' ||
                            a.testId === studentTrackTestFilter) &&
                          doesAttemptMatchStudent(a, st)
                      );
                      if (hasGiven) {
                        const key =
                          studentTrackTestFilter === 'ALL'
                            ? st.id
                            : `${st.id}__${studentTrackTestFilter}`;
                        if (!nextMap[key]) {
                          nextMap[key] = true;
                          newlyTicked++;
                        }
                      }
                    }
                    setTickedStudentMap(nextMap);
                    try {
                      localStorage.setItem('vs_admin_ticked_students_v1', JSON.stringify(nextMap));
                    } catch {
                      // ignore
                    }
                    if (onUpdateTickedStudentMap) {
                      onUpdateTickedStudentMap(nextMap, undefined, true);
                    } else {
                      saveAdminStudentTickToFirestore({ tickMap: nextMap, value: true }).catch(
                        () => {}
                      );
                    }
                    showToast(
                      newlyTicked > 0
                        ? `☑️ Ticked ${newlyTicked} students who completed the test (Live Synced)!`
                        : 'All completed students are already ticked (✔)!',
                      'success'
                    );
                  }}
                  className="w-full py-2.5 px-4 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-extrabold inline-flex items-center justify-center gap-1.5 shadow-sm transition cursor-pointer"
                >
                  <CheckCircle2 className="w-4 h-4" />
                  <span>☑️ Tick (✔) All Completed Students</span>
                </button>
              </div>
            </div>

            {/* Filter Pills: All Logged-In | Online Now | Completed | Only Logged In (Pending) | Ticked */}
            <div className="flex flex-wrap items-center gap-2 pt-1">
              {[
                {
                  id: 'all',
                  label: `👥 All Logged-In Users (${unifiedStudentsWithAttempts.length})`,
                },
                {
                  id: 'online',
                  label: `🟢 Online Now (${
                    unifiedStudentsWithAttempts.filter(
                      (s) =>
                        Date.now() -
                          Number(s.lastOnlineAt || s.lastLoginAt || s.createdAt || 0) <
                        120000
                    ).length
                  })`,
                },
                {
                  id: 'completed',
                  label: `✅ Test De Chuke Hain (${
                    unifiedStudentsWithAttempts.filter((st) =>
                      attempts.some(
                        (a) =>
                          a &&
                          (studentTrackTestFilter === 'ALL' ||
                            a.testId === studentTrackTestFilter) &&
                          doesAttemptMatchStudent(a, st)
                      )
                    ).length
                  })`,
                },
                {
                  id: 'pending',
                  label: `🔑 Logged In · Test Pending (${
                    unifiedStudentsWithAttempts.filter(
                      (st) =>
                        !attempts.some(
                          (a) =>
                            a &&
                            (studentTrackTestFilter === 'ALL' ||
                              a.testId === studentTrackTestFilter) &&
                            doesAttemptMatchStudent(a, st)
                        )
                    ).length
                  })`,
                },
                {
                  id: 'ticked',
                  label: `☑️ Ticked / Verified (${
                    unifiedStudentsWithAttempts.filter((st) => {
                      const key =
                        studentTrackTestFilter === 'ALL'
                          ? st.id
                          : `${st.id}__${studentTrackTestFilter}`;
                      return Boolean(tickedStudentMap[key] || tickedStudentMap[st.id]);
                    }).length
                  })`,
                },
              ].map((pill) => {
                const active = studentTrackStatusFilter === pill.id;
                return (
                  <button
                    key={pill.id}
                    type="button"
                    onClick={() =>
                      setStudentTrackStatusFilter(
                        pill.id as 'all' | 'online' | 'completed' | 'pending' | 'ticked'
                      )
                    }
                    className={`px-3.5 py-1.5 rounded-xl text-xs font-extrabold transition cursor-pointer ${
                      active
                        ? 'bg-sky-600 text-white shadow-sm'
                        : 'ice-glass text-black dark:text-white hover:bg-sky-500/10'
                    }`}
                  >
                    {pill.label}
                  </button>
                );
              })}
              {studentTrackTestFilter !== 'ALL' && (
                <button
                  type="button"
                  onClick={() => {
                    setStudentTrackTestFilter('ALL');
                    setStudentTrackStatusFilter('all');
                  }}
                  className="px-3 py-1.5 rounded-xl bg-rose-500/15 text-rose-700 dark:text-rose-300 text-xs font-extrabold"
                >
                  ✕ Clear Test Filter
                </button>
              )}
            </div>
          </div>

          {unifiedStudentsWithAttempts.length === 0 ? (
            <p className="text-sm text-black/75 dark:text-white/80 py-8 text-center">
              No students have logged in or submitted a test yet. When any student signs up, logs in, or submits a test, their record appears here automatically.
            </p>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs sm:text-sm">
                <thead>
                  <tr className="border-b border-sky-200/80 dark:border-slate-700 text-black dark:text-white bg-sky-50/60 dark:bg-slate-800/70">
                    <th className="py-3 px-3 font-bold">✔ Tick / Status</th>
                    <th className="py-3 px-3 font-bold">Student &amp; Contact</th>
                    <th className="py-3 px-3 font-bold">Password / Auth</th>
                    <th className="py-3 px-3 font-bold">Online &amp; Live Test Status</th>
                    <th className="py-3 px-3 font-bold">Complete Test &amp; Score History (कौन सा टेस्ट दिया · कितना स्कोर · कब दिया)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-sky-100 dark:divide-slate-800">
                  {unifiedStudentsWithAttempts
                    .filter((st) => {
                      const stEmailLower = String(st.emailOrRoll || '').toLowerCase();
                      const stNameLower = String(st.fullName || '').toLowerCase();
                      const stPhoneLower = String(st.phone || '').toLowerCase();
                      const q = studentSearchQuery.trim().toLowerCase();
                      if (
                        q &&
                        !stNameLower.includes(q) &&
                        !stEmailLower.includes(q) &&
                        !stPhoneLower.includes(q)
                      ) {
                        return false;
                      }
                      const matchingAttempts = attempts.filter(
                        (a) =>
                          a &&
                          (studentTrackTestFilter === 'ALL' ||
                            a.testId === studentTrackTestFilter) &&
                          doesAttemptMatchStudent(a, st)
                      );
                      const hasCompleted = matchingAttempts.length > 0;
                      const tickKey =
                        studentTrackTestFilter === 'ALL'
                          ? st.id
                          : `${st.id}__${studentTrackTestFilter}`;
                      const isTicked = Boolean(
                        tickedStudentMap[tickKey] || tickedStudentMap[st.id]
                      );

                      const isOnlineRow =
                        Date.now() -
                          Number(st.lastOnlineAt || st.lastLoginAt || st.createdAt || 0) <
                        120000;
                      if (studentTrackStatusFilter === 'online') return isOnlineRow;
                      if (studentTrackStatusFilter === 'completed') return hasCompleted;
                      if (studentTrackStatusFilter === 'pending') return !hasCompleted;
                      if (studentTrackStatusFilter === 'ticked') return isTicked;
                      return true;
                    })
                    .map((st) => {
                      const allStAttempts = attempts.filter((a) =>
                        doesAttemptMatchStudent(a, st)
                      );
                      const stAttempts =
                        studentTrackTestFilter === 'ALL'
                          ? allStAttempts
                          : allStAttempts.filter((a) => a.testId === studentTrackTestFilter);

                      const hasCompletedSelected = stAttempts.length > 0;
                      const tickKey =
                        studentTrackTestFilter === 'ALL'
                          ? st.id
                          : `${st.id}__${studentTrackTestFilter}`;
                      const isTicked = Boolean(
                        tickedStudentMap[tickKey] || tickedStudentMap[st.id]
                      );

                      let displayPass = st.passwordPlain || '';
                      if (!displayPass && st.passwordHash && st.passwordHash !== 'google_oauth') {
                        try {
                          displayPass = decodeURIComponent(atob(st.passwordHash));
                        } catch {
                          displayPass = st.passwordHash;
                        }
                      } else if (st.passwordHash === 'google_oauth') {
                        displayPass = 'Google OAuth';
                      }

                      const lastSeenTs = Number(
                        st.lastOnlineAt || st.lastLoginAt || st.createdAt || Date.now()
                      );
                      const isOnlineNow = Date.now() - lastSeenTs < 120000;
                      const safeInitial =
                        String(st.fullName || st.emailOrRoll || 'S')
                          .trim()
                          .charAt(0)
                          .toUpperCase() || 'S';

                      return (
                        <tr
                          key={st.id}
                          className={`hover:bg-white/70 dark:hover:bg-slate-800/50 align-top transition ${
                            isTicked
                              ? 'bg-emerald-500/10 dark:bg-emerald-950/30'
                              : hasCompletedSelected
                                ? 'bg-sky-500/5'
                                : ''
                          }`}
                        >
                          {/* Column 1: Tick (✔) Button & Completion Badge */}
                          <td className="py-3.5 px-3">
                            <div className="flex flex-col items-start gap-1.5">
                              <button
                                type="button"
                                onClick={() => toggleAdminStudentTick(tickKey, st.id)}
                                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-xl text-xs font-extrabold border transition cursor-pointer ${
                                  isTicked
                                    ? 'bg-emerald-600 text-white border-emerald-500 shadow-sm'
                                    : hasCompletedSelected
                                      ? 'bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 border-emerald-500/40 hover:bg-emerald-500/25'
                                      : 'bg-slate-100 dark:bg-slate-800 text-black/75 dark:text-white/75 border-slate-300 dark:border-slate-700 hover:bg-slate-200'
                                }`}
                                title="Click to Tick (✔) or Un-tick this student"
                              >
                                <span>{isTicked ? '☑️ Ticked ✔' : '⬜ Tick Student'}</span>
                              </button>

                              {hasCompletedSelected ? (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 text-[11px] font-extrabold">
                                  ✅ Test Given ({stAttempts.length})
                                </span>
                              ) : (
                                <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-md bg-purple-500/15 text-purple-800 dark:text-purple-300 text-[11px] font-bold">
                                  🔑 Logged In · Test Pending
                                </span>
                              )}
                            </div>
                          </td>

                          {/* Column 2: Student & Contact */}
                          <td className="py-3.5 px-3 font-bold text-black dark:text-white">
                            <div className="flex items-start gap-2.5">
                              {st.photoUrl ? (
                                <img
                                  src={st.photoUrl}
                                  alt={st.fullName || 'Student'}
                                  className="w-8 h-8 rounded-full object-cover border border-sky-300 shrink-0 mt-0.5"
                                />
                              ) : (
                                <div className="w-8 h-8 rounded-full bg-sky-600 text-white flex items-center justify-center text-xs font-extrabold shrink-0 mt-0.5">
                                  {safeInitial}
                                </div>
                              )}
                              <div className="space-y-0.5">
                                <div className="font-extrabold text-sm text-black dark:text-white flex items-center gap-1.5">
                                  <span>{st.fullName || 'NEET Student'}</span>
                                  {isTicked && (
                                    <CheckCircle2 className="w-4 h-4 text-emerald-600 dark:text-emerald-400 shrink-0" />
                                  )}
                                </div>
                                <div className="font-mono-tabular text-xs text-sky-800 dark:text-sky-300 font-semibold">
                                  {st.emailOrRoll}
                                </div>
                                {st.targetBatch && (
                                  <div className="text-[11px] text-indigo-700 dark:text-indigo-300 font-bold">
                                    🎓 {st.targetBatch}
                                  </div>
                                )}
                                {st.phone && (
                                  <div className="font-mono-tabular text-[11px] text-black/75 dark:text-white/75">
                                    📞 {st.phone} {st.city ? `· 📍 ${st.city}` : ''}
                                  </div>
                                )}
                              </div>
                            </div>
                          </td>

                          {/* Column 3: Password / Auth */}
                          <td className="py-3.5 px-3 font-mono-tabular text-xs">
                            <span className="px-2 py-1 rounded bg-rose-50/80 dark:bg-rose-950/60 text-rose-800 dark:text-rose-300 font-bold">
                              {displayPass || '—'}
                            </span>
                            <div className="text-[11px] text-black/70 dark:text-white/70 mt-1">
                              Logins: <strong>{st.loginCount || 1}</strong>
                            </div>
                          </td>

                          {/* Column 4: Online & Live Test Status */}
                          <td className="py-3.5 px-3">
                            {isOnlineNow ? (
                              <span className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full bg-emerald-500/20 border border-emerald-500/50 text-emerald-800 dark:text-emerald-300 text-xs font-extrabold">
                                <span className="w-2 h-2 rounded-full bg-emerald-500 animate-ping" />
                                Online Now
                              </span>
                            ) : (
                              <span className="inline-flex items-center gap-1 px-2.5 py-1 rounded-full bg-slate-200/80 dark:bg-slate-800 text-black/80 dark:text-white/80 text-xs font-bold">
                                Offline
                              </span>
                            )}
                            <div className="text-[11px] font-mono-tabular text-black/80 dark:text-white/80 mt-1.5">
                              Last Seen:{' '}
                              <strong>
                                {new Date(lastSeenTs).toLocaleString('en-IN', {
                                  day: '2-digit',
                                  month: 'short',
                                  hour: '2-digit',
                                  minute: '2-digit',
                                })}
                              </strong>
                            </div>
                            {st.activeTestTitle && (
                              <div className="mt-1.5 p-2 rounded-xl bg-amber-500/15 border border-amber-500/50 text-xs font-extrabold text-amber-800 dark:text-amber-300">
                                📝 Giving: {st.activeTestTitle}
                              </div>
                            )}
                          </td>

                          {/* Column 5: Complete Test & Score History with per-attempt Tick */}
                          <td className="py-3.5 px-3 min-w-[300px]">
                            {stAttempts.length === 0 ? (
                              <span className="text-xs text-black/60 dark:text-white/60">
                                {studentTrackTestFilter === 'ALL'
                                  ? 'No completed test submitted yet'
                                  : 'Has not submitted this selected test yet'}
                              </span>
                            ) : (
                              <div className="space-y-1.5 max-h-48 overflow-y-auto pr-1">
                                <div className="text-[11px] font-extrabold text-emerald-700 dark:text-emerald-400">
                                  ✅ Completed: {stAttempts.length} Test(s)
                                </div>
                                {stAttempts.map((att, aIdx) => {
                                  const attTickKey = `att_${att.id || `${st.id}_${att.testId}_${aIdx}`}`;
                                  const isAttTicked = Boolean(
                                    tickedStudentMap[attTickKey] || isTicked
                                  );
                                  return (
                                    <div
                                      key={att.id || aIdx}
                                      className={`p-2 rounded-xl border flex flex-wrap items-center justify-between gap-2 text-xs ${
                                        isAttTicked
                                          ? 'bg-emerald-500/15 border-emerald-500/50'
                                          : 'bg-white/85 dark:bg-slate-900/90 border-sky-200/80 dark:border-slate-700'
                                      }`}
                                    >
                                      <button
                                        type="button"
                                        onClick={() => toggleAdminStudentTick(attTickKey, st.id)}
                                        className="font-bold text-black dark:text-white truncate max-w-[185px] inline-flex items-center gap-1.5 text-left cursor-pointer"
                                        title="Click to Tick / Verify this test attempt"
                                      >
                                        <span>{isAttTicked ? '✅' : '⬜'}</span>
                                        <span className="truncate">{att.testTitle}</span>
                                      </button>
                                      <div className="flex items-center gap-2 font-mono-tabular shrink-0">
                                        <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-800 dark:text-emerald-300 font-extrabold">
                                          {att.score}/{att.maxMarks} ({att.accuracy}%)
                                        </span>
                                        <span className="text-[11px] text-black/70 dark:text-white/70">
                                          {new Date(
                                            att.completedAt || Date.now()
                                          ).toLocaleString('en-IN', {
                                            day: '2-digit',
                                            month: 'short',
                                            hour: '2-digit',
                                            minute: '2-digit',
                                          })}
                                        </span>
                                        {onDeleteAttempt && att.id && (
                                          <button
                                            type="button"
                                            onClick={() => onDeleteAttempt(att.id!)}
                                            className="p-1 rounded bg-rose-50 hover:bg-rose-100 text-rose-600"
                                            title="Delete Attempt"
                                          >
                                            <Trash2 className="w-3 h-3" />
                                          </button>
                                        )}
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                            {onDeleteStudent && !st.id.startsWith('att_stu_') && (
                              <div className="mt-2 pt-2 border-t border-sky-100 dark:border-slate-800 flex justify-end">
                                <button
                                  type="button"
                                  onClick={() => onDeleteStudent(st.id)}
                                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-[11px] font-bold"
                                >
                                  <Trash2 className="w-3 h-3" /> Delete Student
                                </button>
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* =====================================================================
          TAB: GOOGLE DRIVE CLOUD STORAGE (UNLIMITED TEST STORAGE)
         ===================================================================== */}
      <div className={activeSubTab === 'drive' ? 'block' : 'hidden'}>
        <GoogleDriveStoragePanel
          tests={tests}
          folders={folders}
          autoUploadToDrive={autoUploadToDrive}
          onToggleAutoUploadToDrive={setAutoUploadToDrive}
          notifyOnPublish={notifyOnPublish}
          onToggleNotifyOnPublish={setNotifyOnPublish}
          onSendNotification={onSendNotification}
          onDriveConnectionChange={(connected, email) => {
            setDriveConnected(connected);
            setDriveConnectedEmail(email || '');
          }}
          onSaveFolder={onSaveFolder}
          onSaveTest={onSaveTest}
          onRefreshPortal={onRefreshPortal}
          autoRunRootSyncCounter={driveRootSyncTrigger}
          showToast={showToast}
        />
      </div>

      {/* =====================================================================
          TAB 5: WEBSITE LOGO, DOMAIN & PUBLIC SHARE LINK CONFIGURATOR
         ===================================================================== */}
      {activeSubTab === 'domain' && (
        <div className="space-y-6">
          <div className="ice-glass-strong rounded-3xl p-6 md:p-8 space-y-6">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-sky-200/80 dark:border-slate-700 pb-5">
              <div>
                <div className="inline-flex items-center gap-1.5 text-xs font-bold uppercase tracking-wider text-sky-700 dark:text-sky-400 mb-1">
                  <Globe className="w-4 h-4 text-sky-600 dark:text-sky-400" /> Website Logo, URL &amp; Custom Domain Setup
                </div>
                <h3 className="text-xl md:text-2xl font-extrabold text-black dark:text-white">
                  Website Logo &amp; Student Share Link
                </h3>
                <p className="text-xs sm:text-sm text-black/75 dark:text-white/80 mt-1">
                  Change the portal logo, share your live Vs Test Portal link with students, or connect your custom domain.
                </p>
              </div>
              <span className="inline-flex items-center gap-1.5 px-3.5 py-1.5 rounded-full bg-emerald-100/90 border border-emerald-300 text-emerald-900 text-xs font-extrabold self-start">
                <CheckCircle2 className="w-4 h-4 text-emerald-600" /> SSL Active · Online 24×7
              </span>
            </div>

            {/* 0. Custom Portal Logo Uploader & Changer */}
            <div className="ice-glass rounded-2xl p-5 space-y-4">
              <div className="text-xs font-extrabold uppercase tracking-wider text-black dark:text-white">
                Website / App Logo (लोगो बदलें — सभी स्टूडेंट्स के फोन पर तुरंत दिखेगा)
              </div>
              <div className="flex flex-col sm:flex-row items-start sm:items-center gap-4">
                <img
                  src={
                    portalLogoUrl ||
                    '/assets/aistudio/Screenshot_2026-11-11-14-19-47-09_40deb401b9ffe8e1df2f1cc5ba480b12_d6e28b87.jpg'
                  }
                  alt="Current Portal Logo"
                  className="w-20 h-20 rounded-2xl object-cover border-2 border-sky-400 shadow-md shrink-0"
                />
                <div className="flex-1 space-y-2.5 w-full">
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => logoFileInputRef.current?.click()}
                      className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl ice-glow-btn text-xs sm:text-sm font-extrabold"
                    >
                      <Upload className="w-4 h-4" /> Upload New Logo from Gallery / PC
                    </button>
                    {portalLogoUrl &&
                      portalLogoUrl !==
                        '/assets/aistudio/Screenshot_2026-11-11-14-19-47-09_40deb401b9ffe8e1df2f1cc5ba480b12_d6e28b87.jpg' && (
                        <button
                          type="button"
                          onClick={async () => {
                            const defLogo =
                              '/assets/aistudio/Screenshot_2026-11-11-14-19-47-09_40deb401b9ffe8e1df2f1cc5ba480b12_d6e28b87.jpg';
                            setLogoUrlInput(defLogo);
                            await onUpdatePortalLogo(defLogo);
                            showToast('Restored default Vs Test logo!', 'info');
                          }}
                          className="px-3.5 py-2.5 rounded-xl bg-rose-100 text-rose-800 text-xs font-bold"
                        >
                          Reset Default Logo
                        </button>
                      )}
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input
                      type="text"
                      value={logoUrlInput}
                      onChange={(e) => setLogoUrlInput(e.target.value)}
                      placeholder="Or paste direct image URL (https://...)..."
                      className="flex-1 px-3.5 py-2 rounded-xl bg-white/90 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 text-xs sm:text-sm font-semibold text-black dark:text-white"
                    />
                    <button
                      type="button"
                      onClick={async () => {
                        const clean = logoUrlInput.trim();
                        if (!clean) return;
                        await onUpdatePortalLogo(clean);
                        showToast('Website Logo URL saved!', 'success');
                      }}
                      className="px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold shrink-0"
                    >
                      Save Logo URL
                    </button>
                  </div>
                </div>
              </div>
            </div>

            {/* 1. Ready-to-Share Live Cloud URL */}
            <div className="ice-glass rounded-2xl p-5 space-y-3">
              <div className="text-xs font-extrabold uppercase tracking-wider text-black dark:text-white">
                1. Active Public Portal Link (Share with Students Now)
              </div>
              <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2.5">
                <div className="flex-1 px-4 py-3 rounded-xl bg-white/90 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 font-mono-tabular text-xs sm:text-sm font-bold text-black dark:text-white select-all overflow-x-auto">
                  {livePublicUrl}
                </div>
                <button
                  type="button"
                  onClick={() => {
                    navigator.clipboard.writeText(livePublicUrl);
                    showToast('Live Website Link copied to clipboard!', 'success');
                  }}
                  className="inline-flex items-center justify-center gap-2 px-5 py-3 rounded-xl ice-glow-btn text-xs sm:text-sm font-bold shrink-0"
                >
                  <Copy className="w-4 h-4" /> Copy Portal Link
                </button>
              </div>

              <div className="flex flex-wrap items-center gap-2.5 pt-2">
                <a
                  href={`https://wa.me/?text=${encodeURIComponent(
                    `🎯 *Vs Test · NEET 2027 Test Series*\nAttempt live Bilingual (Hindi + English) NEET tests here:\n👉 ${livePublicUrl}`
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-emerald-600 hover:bg-emerald-700 text-white text-xs font-bold transition shadow-xs"
                >
                  <Share2 className="w-3.5 h-3.5" /> Share on WhatsApp
                </a>
                <a
                  href={`https://t.me/share/url?url=${encodeURIComponent(
                    livePublicUrl
                  )}&text=${encodeURIComponent(
                    '🎯 Vs Test · NEET 2027 Test Series — Attempt Bilingual NEET Tests Online!'
                  )}`}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1.5 px-4 py-2 rounded-xl bg-sky-600 hover:bg-sky-700 text-white text-xs font-bold transition shadow-xs"
                >
                  <ExternalLink className="w-3.5 h-3.5" /> Share on Telegram
                </a>
              </div>
            </div>

            {/* 2. Custom Domain Name (.in / .com) Configurator */}
            <div className="ice-glass rounded-2xl p-5 space-y-4">
              <div className="text-xs font-extrabold uppercase tracking-wider text-black dark:text-white">
                2. Connect Your Custom Domain (.in / .com / .org)
              </div>
              <p className="text-xs sm:text-sm text-black/75 dark:text-white/80">
                Enter your desired domain name (from GoDaddy, Hostinger, Namecheap, or Cloudflare) to generate the exact DNS records for your NEET portal:
              </p>

              <div className="flex flex-col sm:flex-row gap-2.5">
                <input
                  type="text"
                  value={customDomainInput}
                  onChange={(e) => {
                    const clean = e.target.value
                      .trim()
                      .replace(/^https?:\/\//i, '')
                      .replace(/\/.*$/, '');
                    setCustomDomainInput(clean);
                    localStorage.setItem('neet_cbt_custom_domain', clean);
                  }}
                  placeholder="e.g. vstestneet.in or cbt.vsneet.com"
                  className="flex-1 px-4 py-3 rounded-xl bg-white/90 dark:bg-slate-800 border border-sky-200 dark:border-slate-700 font-mono-tabular text-sm font-bold text-black dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-400"
                />
                <button
                  type="button"
                  onClick={() => {
                    localStorage.setItem('neet_cbt_custom_domain', customDomainInput);
                    showToast(`Saved custom domain "${customDomainInput}" configuration!`, 'success');
                  }}
                  className="px-5 py-3 rounded-xl ice-glass hover:bg-white dark:hover:bg-slate-800 text-xs sm:text-sm font-bold text-black dark:text-white"
                >
                  Save Domain Name
                </button>
              </div>

              {/* DNS Records Table */}
              <div className="overflow-x-auto rounded-xl border border-sky-200 dark:border-slate-700 bg-white/85 dark:bg-slate-900">
                <table className="w-full text-left border-collapse text-xs sm:text-sm">
                  <thead>
                    <tr className="bg-sky-100/80 dark:bg-slate-800 text-black dark:text-white border-b border-sky-200 dark:border-slate-700">
                      <th className="py-2.5 px-3 font-bold">Record Type</th>
                      <th className="py-2.5 px-3 font-bold">Host / Name</th>
                      <th className="py-2.5 px-3 font-bold">Value / Points To</th>
                      <th className="py-2.5 px-3 font-bold">TTL</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-sky-100 dark:divide-slate-800 font-mono-tabular">
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-sky-700 dark:text-sky-400">CNAME</td>
                      <td className="py-2.5 px-3 font-bold text-black dark:text-white">www</td>
                      <td className="py-2.5 px-3 text-black dark:text-white">ghs.googlehosted.com.</td>
                      <td className="py-2.5 px-3 text-black/70 dark:text-white/75">3600 (Auto)</td>
                    </tr>
                    <tr>
                      <td className="py-2.5 px-3 font-bold text-emerald-700 dark:text-emerald-400">URL Redirect / CNAME</td>
                      <td className="py-2.5 px-3 font-bold text-black dark:text-white">
                        @ ({customDomainInput || 'yourdomain.in'})
                      </td>
                      <td className="py-2.5 px-3 text-black dark:text-white break-all">{livePublicUrl}</td>
                      <td className="py-2.5 px-3 text-black/70 dark:text-white/75">Auto</td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div className="rounded-xl bg-sky-50/90 dark:bg-slate-900 border border-sky-200/80 dark:border-slate-700 p-3.5 text-xs text-black dark:text-white space-y-1">
                <div className="font-bold">
                  How to activate <span className="font-mono-tabular text-sky-700 dark:text-sky-400">https://{customDomainInput || 'vstestneet.in'}</span> in 2 minutes:
                </div>
                <ol className="list-decimal list-inside space-y-1">
                  <li>
                    Open your domain registrar DNS panel (GoDaddy, Hostinger, Namecheap, or Cloudflare).
                  </li>
                  <li>
                    Add the <strong>CNAME</strong> record (<code className="px-1 rounded bg-white dark:bg-slate-800">ghs.googlehosted.com</code>) or set <strong>Domain Forwarding</strong> to your live URL above.
                  </li>
                  <li>
                    Your Vs Test portal will automatically load on your custom domain with full SSL security!
                  </li>
                </ol>
              </div>
            </div>

            {/* 3. OLD DOMAIN -> NEW DOMAIN AUTO-REDIRECT MANAGER (Purane Students Ko Naye Domain Par Redirect Karein) */}
            <div className="ice-glass rounded-2xl p-5 space-y-4 border-2 border-indigo-400/50 dark:border-indigo-500/40">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <div className="text-xs font-extrabold uppercase tracking-wider text-indigo-700 dark:text-indigo-300 flex items-center gap-1.5">
                    <ExternalLink className="w-4 h-4" />
                    <span>3. Old Domain → New Domain Auto-Redirect (Domain Change Setup)</span>
                  </div>
                  <p className="text-xs sm:text-sm text-black/80 dark:text-white/80 mt-1">
                    Jab aap domain change karein to yahan apna <strong>New Domain URL</strong> daal kar ON kar dein. Jab bhi koi purana student is purane domain ko search ya open karega, wo automatically aapke <strong>naye domain</strong> par redirect ho jayega (bina kisi loop ke)!
                  </p>
                </div>
                <span
                  className={`px-3 py-1 rounded-full text-xs font-extrabold border ${
                    redirectEnabled && redirectTargetUrl
                      ? 'bg-emerald-500/20 border-emerald-500/50 text-emerald-800 dark:text-emerald-300'
                      : 'bg-slate-200/80 dark:bg-slate-800 border-slate-300 dark:border-slate-700 text-slate-700 dark:text-slate-300'
                  }`}
                >
                  {redirectEnabled && redirectTargetUrl ? '🟢 Redirect ACTIVE' : '⚪ Redirect OFF'}
                </span>
              </div>

              <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
                <div className="md:col-span-2">
                  <label className="block text-xs font-extrabold text-black dark:text-white mb-1">
                    New Domain URL (नया डोमेन जहाँ Students को भेजना है):
                  </label>
                  <input
                    type="url"
                    value={redirectTargetUrl}
                    onChange={(e) => setRedirectTargetUrl(e.target.value)}
                    placeholder="https://newdomain.in  ya  https://vstests-new.vercel.app"
                    className="w-full px-4 py-2.5 rounded-xl bg-white/95 dark:bg-slate-800 border border-indigo-200 dark:border-slate-700 font-mono-tabular text-xs sm:text-sm font-bold text-black dark:text-white focus:outline-none focus:ring-2 focus:ring-indigo-500"
                  />
                </div>
                <div>
                  <label className="block text-xs font-extrabold text-black dark:text-white mb-1">
                    Redirect Mode:
                  </label>
                  <select
                    value={redirectDelaySeconds}
                    onChange={(e) => setRedirectDelaySeconds(Number(e.target.value) || 0)}
                    className="w-full px-3.5 py-2.5 rounded-xl bg-white/95 dark:bg-slate-800 border border-indigo-200 dark:border-slate-700 text-xs sm:text-sm font-bold text-black dark:text-white"
                  >
                    <option value={0}>⚡ Instant Redirect (0s · Direct &amp; Fast)</option>
                    <option value={3}>📢 3s Notice Banner → Auto Redirect</option>
                    <option value={5}>📢 5s Notice Banner → Auto Redirect</option>
                  </select>
                </div>
              </div>

              {redirectDelaySeconds > 0 && (
                <div>
                  <label className="block text-xs font-extrabold text-black dark:text-white mb-1">
                    Student Notice Message (Redirect se pehle dikhne wala message):
                  </label>
                  <input
                    type="text"
                    value={redirectMessage}
                    onChange={(e) => setRedirectMessage(e.target.value)}
                    maxLength={280}
                    className="w-full px-3.5 py-2 rounded-xl bg-white/95 dark:bg-slate-800 border border-indigo-200 dark:border-slate-700 text-xs sm:text-sm font-semibold text-black dark:text-white"
                  />
                </div>
              )}

              <div className="flex flex-wrap items-center gap-2.5">
                <button
                  type="button"
                  disabled={isSavingDomainRedirect}
                  onClick={() => void handleSaveDomainRedirectSettings(true)}
                  className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl bg-gradient-to-r from-indigo-600 to-sky-600 hover:from-indigo-500 hover:to-sky-500 disabled:opacity-60 text-white text-xs sm:text-sm font-extrabold shadow-sm cursor-pointer"
                >
                  {isSavingDomainRedirect ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <CheckCircle2 className="w-4 h-4" />
                  )}
                  <span>Save &amp; Activate Redirect</span>
                </button>

                {redirectEnabled && (
                  <button
                    type="button"
                    disabled={isSavingDomainRedirect}
                    onClick={() => void handleSaveDomainRedirectSettings(false)}
                    className="inline-flex items-center gap-1.5 px-4 py-2.5 rounded-xl bg-rose-100 hover:bg-rose-200 text-rose-800 border border-rose-300 text-xs sm:text-sm font-extrabold cursor-pointer"
                  >
                    Turn OFF Redirect
                  </button>
                )}

                {normalizeRedirectTargetUrl(redirectTargetUrl) && (
                  <button
                    type="button"
                    onClick={() => {
                      const dest = normalizeRedirectTargetUrl(redirectTargetUrl);
                      const vercelSnippet = JSON.stringify(
                        {
                          redirects: [
                            {
                              source: '/:path*',
                              destination: `${dest}/:path*`,
                              permanent: true,
                            },
                          ],
                        },
                        null,
                        2
                      );
                      navigator.clipboard.writeText(vercelSnippet);
                      showToast(
                        'Copied Vercel 301 Permanent Redirect JSON! Paste in old Vercel project vercel.json for Google Search 301 SEO redirect.',
                        'success'
                      );
                    }}
                    className="inline-flex items-center gap-1.5 px-3.5 py-2.5 rounded-xl ice-glass hover:bg-white dark:hover:bg-slate-800 text-xs font-bold text-black dark:text-white cursor-pointer"
                  >
                    <Copy className="w-3.5 h-3.5 text-indigo-600" />
                    <span>Copy Vercel 301 SEO Redirect JSON</span>
                  </button>
                )}
              </div>

              <div className="rounded-xl bg-indigo-500/10 border border-indigo-400/30 p-3 text-xs text-black dark:text-white space-y-1">
                <div className="font-extrabold text-indigo-800 dark:text-indigo-300">
                  🛡️ Admin Safe Bypass &amp; Zero-Loop Protection:
                </div>
                <p>
                  • Naye domain par open karne par redirect bilkul nahi chalega (No infinite loop).
                </p>
                <p>
                  • Agar aap purane domain par Admin Studio dubara kholna chahein, to URL ke aakhir me{' '}
                  <code className="px-1.5 py-0.5 rounded bg-white dark:bg-slate-800 font-bold">
                    ?noredirect=1
                  </code>{' '}
                  laga kar open kar sakte hain.
                </p>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          EDIT TEST & QUESTIONS MODAL (Full Admin Control)
         ===================================================================== */}
      {editingTest && (
        <div className="fixed inset-0 z-50 bg-slate-950/60 backdrop-blur-xs flex items-center justify-center p-3 sm:p-6">
          <div className="max-w-4xl w-full max-h-[90vh] ice-glass-strong rounded-3xl p-5 sm:p-7 flex flex-col gap-5 overflow-hidden text-black dark:text-white">
            <div className="flex items-center justify-between border-b border-sky-200 dark:border-slate-700 pb-3">
              <div>
                <h3 className="text-lg sm:text-xl font-extrabold text-black dark:text-white">
                  Edit Test: {editingTest.title}
                </h3>
                <p className="text-xs text-black/75 dark:text-white/80">
                  Modify test settings, schedule date/time, marking scheme, or questions
                </p>
              </div>
              <button
                onClick={() => setEditingTest(null)}
                className="p-2 rounded-xl ice-glass text-black dark:text-white hover:bg-white dark:hover:bg-slate-800"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="flex-1 overflow-y-auto space-y-5 pr-1">
              <div className="grid grid-cols-1 sm:grid-cols-2 md:grid-cols-3 gap-3.5">
                <div>
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">Title</label>
                  <input
                    type="text"
                    value={editingTest.title}
                    onChange={(e) => setEditingTest({ ...editingTest, title: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl ice-glass text-sm font-semibold text-black dark:text-white"
                  />
                </div>
                <div>
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">
                    {editingTest.isPdfOnly ? 'Document Type / Label' : 'Subject'}
                  </label>
                  <input
                    type="text"
                    value={editingTest.subject}
                    onChange={(e) => setEditingTest({ ...editingTest, subject: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl ice-glass text-sm text-black dark:text-white"
                  />
                </div>

                <div>
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">
                    Folder (फ़ोल्डर चुनें)
                  </label>
                  <select
                    value={editingTest.folderId || folders[0]?.id || 'folder_prayas'}
                    onChange={(e) => {
                      const f = folders.find((item) => item.id === e.target.value);
                      setEditingTest({
                        ...editingTest,
                        folderId: e.target.value,
                        folderName: f?.name || editingTest.folderName,
                      });
                    }}
                    className="w-full px-3 py-2 rounded-xl ice-glass text-sm font-bold text-black dark:text-white"
                  >
                    {folders.map((f) => (
                      <option key={f.id} value={f.id}>
                        📁 {f.name}
                      </option>
                    ))}
                  </select>
                </div>

                {!editingTest.isPdfOnly && (
                  <div>
                    <label className="block text-xs font-bold text-black dark:text-white mb-1">
                      Duration (Minutes)
                    </label>
                    <input
                      type="number"
                      value={editingTest.durationMinutes}
                      onChange={(e) =>
                        setEditingTest({
                          ...editingTest,
                          durationMinutes: Number(e.target.value) || 60,
                        })
                      }
                      className="w-full px-3 py-2 rounded-xl ice-glass text-sm font-mono-tabular text-black dark:text-white"
                    />
                  </div>
                )}

                <div className="sm:col-span-2">
                  <label className="block text-xs font-bold text-black dark:text-white mb-1">
                    {editingTest.isPdfOnly ? 'Document Notes / Filename' : 'Chapters'}
                  </label>
                  <input
                    type="text"
                    value={editingTest.chapter}
                    onChange={(e) => setEditingTest({ ...editingTest, chapter: e.target.value })}
                    className="w-full px-3 py-2 rounded-xl ice-glass text-sm text-black dark:text-white"
                  />
                </div>

                {!editingTest.isPdfOnly && (
                  <>
                    <div className="grid grid-cols-2 gap-2">
                      <div>
                        <label className="block text-xs font-bold text-emerald-700 dark:text-emerald-400 mb-1">+Marks</label>
                        <input
                          type="number"
                          value={editingTest.correctMarks}
                          onChange={(e) =>
                            setEditingTest({
                              ...editingTest,
                              correctMarks: Number(e.target.value) || 4,
                            })
                          }
                          className="w-full px-3 py-2 rounded-xl ice-glass text-sm font-mono-tabular text-black dark:text-white"
                        />
                      </div>
                      <div>
                        <label className="block text-xs font-bold text-rose-700 dark:text-rose-400 mb-1">-Marks</label>
                        <input
                          type="number"
                          value={editingTest.negativeMarks}
                          onChange={(e) =>
                            setEditingTest({
                              ...editingTest,
                              negativeMarks: Number(e.target.value) ?? 1,
                            })
                          }
                          className="w-full px-3 py-2 rounded-xl ice-glass text-sm font-mono-tabular text-black dark:text-white"
                        />
                      </div>
                    </div>

                    {/* Total Questions & Test Banner inside Edit Modal */}
                    <div>
                      <label className="block text-xs font-bold text-black dark:text-white mb-1">
                        Total Questions (कुल प्रश्न)
                      </label>
                      <input
                        type="number"
                        min={1}
                        max={300}
                        value={editingTest.totalQuestions}
                        onChange={(e) => {
                          const qCount = Math.max(1, Number(e.target.value) || 90);
                          setEditingTest({
                            ...editingTest,
                            totalQuestions: qCount,
                            maxMarks: qCount * (editingTest.correctMarks || 4),
                          });
                        }}
                        className="w-full px-3 py-2 rounded-xl ice-glass text-sm font-mono-tabular font-bold text-black dark:text-white"
                      />
                    </div>
                  </>
                )}

                <div className="sm:col-span-2 flex flex-wrap items-center justify-between gap-2 p-2.5 rounded-xl ice-glass">
                  <div className="min-w-0">
                    <div className="text-xs font-bold text-black dark:text-white">
                      Test Banner inside Folder (टेस्ट बैनर — Adjust &amp; Update)
                    </div>
                    <div className="text-[11px] text-black/70 dark:text-white/75 truncate">
                      Shown on the test card inside the folder
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {editingTest.bannerUrl && (
                      <img
                        src={editingTest.bannerUrl}
                        alt="Banner"
                        className="h-9 w-20 rounded-lg object-cover border border-sky-300"
                      />
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setBannerUploadTarget({ kind: 'edit' });
                        bannerFileInputRef.current?.click();
                      }}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl ice-glow-btn text-xs font-bold"
                    >
                      <ImageIcon className="w-3.5 h-3.5" />
                      <span>{editingTest.bannerUrl ? 'New Image' : 'Upload Banner'}</span>
                    </button>
                    {editingTest.bannerUrl && (
                      <>
                        <button
                          type="button"
                          onClick={() =>
                            openBannerAdjusterForExisting(editingTest.bannerUrl!, {
                              kind: 'edit',
                            })
                          }
                          className="px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold"
                        >
                          Adjust &amp; Update
                        </button>
                        <button
                          type="button"
                          onClick={() => setEditingTest({ ...editingTest, bannerUrl: '' })}
                          className="px-2.5 py-1.5 rounded-xl bg-rose-100 text-rose-800 text-xs font-bold"
                        >
                          Remove
                        </button>
                      </>
                    )}
                  </div>
                </div>

                {/* Schedule Date & Time inside Edit Modal */}
                <div className="sm:col-span-3">
                  <label className="block text-xs font-bold text-black dark:text-white mb-1 flex items-center gap-1.5">
                    <Calendar className="w-3.5 h-3.5 text-sky-600 dark:text-sky-400" />
                    Schedule Test Date &amp; Time (Leave blank for immediate live access)
                  </label>
                  <div className="flex items-center gap-2">
                    <input
                      type="datetime-local"
                      value={toDatetimeLocalValue(editingTest.scheduledAt)}
                      onChange={(e) => {
                        const ts = e.target.value ? new Date(e.target.value).getTime() : 0;
                        setEditingTest({ ...editingTest, scheduledAt: ts > 0 ? ts : 0 });
                      }}
                      className="flex-1 px-3 py-2 rounded-xl ice-glass text-sm font-mono-tabular font-bold text-black dark:text-white"
                    />
                    {Boolean(editingTest.scheduledAt && editingTest.scheduledAt > 0) && (
                      <button
                        type="button"
                        onClick={() => setEditingTest({ ...editingTest, scheduledAt: 0 })}
                        className="px-3 py-2 rounded-xl bg-emerald-600 text-white text-xs font-bold"
                      >
                        Clear Schedule (Live Now)
                      </button>
                    )}
                  </div>
                </div>
              </div>

              {/* Questions Editor Section (hidden for pure Normal PDF Documents) */}
              {!editingTest.isPdfOnly && (
              <div className="space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm font-bold text-black dark:text-white">
                    Questions in Test ({editingQuestions.length})
                  </h4>
                  {!editingTest.isBuiltIn && (
                    <button
                      type="button"
                      onClick={handleAddBlankQuestionToEdit}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl ice-glass text-xs font-bold text-black dark:text-white hover:bg-white dark:hover:bg-slate-800"
                    >
                      <Plus className="w-3.5 h-3.5" /> Add Question
                    </button>
                  )}
                </div>

                {isLoadingEditQuestions ? (
                  <div className="py-8 text-center text-xs text-black/70 dark:text-white/75 flex items-center justify-center gap-2">
                    <Loader2 className="w-4 h-4 animate-spin text-sky-600" /> Loading questions...
                  </div>
                ) : (
                  <div className="space-y-3 max-h-72 overflow-y-auto pr-1">
                    {editingQuestions.slice(0, 40).map((q, qIdx) => (
                      <div key={q.id || qIdx} className="ice-glass rounded-2xl p-3.5 space-y-2 text-xs">
                        <div className="flex items-center justify-between gap-2">
                          <span className="font-bold text-sky-900 dark:text-sky-300 font-mono-tabular">
                            Q.{qIdx + 1} · {q.chapter}
                          </span>
                          <div className="flex items-center gap-2">
                            <label className="text-black dark:text-white">Correct Option:</label>
                            <select
                              value={q.correctAnswer}
                              disabled={editingTest.isBuiltIn}
                              onChange={(e) => {
                                setHasEditedQuestions(true);
                                const next = [...editingQuestions];
                                next[qIdx] = { ...q, correctAnswer: e.target.value };
                                setEditingQuestions(next);
                              }}
                              className="px-2 py-1 rounded-lg bg-white dark:bg-slate-800 text-black dark:text-white border border-sky-200 dark:border-slate-700 font-bold"
                            >
                              <option value="1">1</option>
                              <option value="2">2</option>
                              <option value="3">3</option>
                              <option value="4">4</option>
                            </select>
                          </div>
                        </div>
                        <input
                          type="text"
                          disabled={editingTest.isBuiltIn}
                          value={q.questionHi}
                          onChange={(e) => {
                            setHasEditedQuestions(true);
                            const next = [...editingQuestions];
                            next[qIdx] = { ...q, questionHi: e.target.value };
                            setEditingQuestions(next);
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white/80 dark:bg-slate-800 border border-sky-100 dark:border-slate-700 text-black dark:text-white font-medium"
                        />
                        <input
                          type="text"
                          disabled={editingTest.isBuiltIn}
                          value={q.questionEn}
                          onChange={(e) => {
                            setHasEditedQuestions(true);
                            const next = [...editingQuestions];
                            next[qIdx] = { ...q, questionEn: e.target.value };
                            setEditingQuestions(next);
                          }}
                          className="w-full px-2.5 py-1.5 rounded-lg bg-white/80 dark:bg-slate-800 border border-sky-100 dark:border-slate-700 text-black dark:text-white"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>
              )}

              {editingTest.isPdfOnly && (
                <div className="p-4 rounded-2xl bg-emerald-500/10 border border-emerald-500/40 flex flex-wrap items-center justify-between gap-3">
                  <div className="space-y-0.5 min-w-0">
                    <div className="text-xs font-extrabold text-emerald-700 dark:text-emerald-300">
                      📄 Exact Original PDF Document (Same PDF Format Preserved)
                    </div>
                    <div className="text-xs text-black/75 dark:text-white/80 truncate">
                      File: {editingTest.attachmentPdfName || editingTest.title}
                    </div>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {editingTest.attachmentPdfId && (
                      <button
                        type="button"
                        onClick={() =>
                          onPreviewNormalPdf?.(
                            `/api/store/pdf/${encodeURIComponent(editingTest.attachmentPdfId!)}`,
                            editingTest.title
                          )
                        }
                        className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-extrabold"
                      >
                        <Eye className="w-3.5 h-3.5" /> View Same PDF
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => {
                        setSymbolsPdfTarget({ kind: 'test', test: editingTest });
                        symbolsPdfInputRef.current?.click();
                      }}
                      className="inline-flex items-center gap-1 px-3 py-1.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-extrabold"
                    >
                      <Upload className="w-3.5 h-3.5" /> Replace PDF File
                    </button>
                  </div>
                </div>
              )}
            </div>

            <div className="flex items-center justify-end gap-3 pt-3 border-t border-sky-200 dark:border-slate-700">
              <button
                type="button"
                onClick={() => setEditingTest(null)}
                className="px-4 py-2.5 rounded-xl ice-glass text-xs sm:text-sm font-semibold text-black dark:text-white"
              >
                Cancel
              </button>
              <button
                type="button"
                disabled={isPublishing}
                onClick={handleSaveEditedTest}
                className="inline-flex items-center gap-1.5 px-5 py-2.5 rounded-xl ice-glow-btn text-xs sm:text-sm font-bold"
              >
                <Save className="w-4 h-4" /> Save Changes
              </button>
            </div>
          </div>
        </div>
      )}

      {/* =====================================================================
          INTERACTIVE BANNER ADJUST & UPDATE STUDIO MODAL
         ===================================================================== */}
      {bannerAdjustSession && (
        <div className="fixed inset-0 z-[70] bg-slate-950/75 flex items-center justify-center p-3 sm:p-5">
          <div className="ice-glass-strong rounded-3xl max-w-2xl w-full p-5 sm:p-6 space-y-4 border-2 border-sky-400/90 shadow-2xl max-h-[92vh] overflow-y-auto">
            <div className="flex items-center justify-between gap-3 border-b border-sky-200 dark:border-slate-700 pb-3">
              <div>
                <span className="text-[11px] font-extrabold uppercase tracking-wider text-sky-700 dark:text-sky-300">
                  Banner Adjust &amp; Live Update Studio
                </span>
                <h3 className="text-base sm:text-lg font-extrabold text-black dark:text-white">
                  Adjust Banner Position, Fit &amp; Zoom (बैनर एडजस्ट करके UPDATE करें)
                </h3>
              </div>
              <button
                type="button"
                onClick={() => setBannerAdjustSession(null)}
                className="p-2 rounded-xl ice-glass text-black dark:text-white hover:bg-rose-100"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Interactive Live Canvas Preview (Drag with finger or mouse to pan) */}
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-xs font-bold text-black/80 dark:text-white/80">
                <span>Live Card Banner Preview (5:2 Ratio — Drag on image to move)</span>
                <span className="font-mono-tabular text-sky-700 dark:text-sky-300">
                  Zoom: {Math.round(bannerAdjustSession.zoom * 100)}%
                </span>
              </div>
              <div
                onPointerDown={(e) => {
                  e.currentTarget.setPointerCapture(e.pointerId);
                  bannerDragStartRef.current = {
                    x: e.clientX,
                    y: e.clientY,
                    startOffsetX: bannerAdjustSession.offsetX,
                    startOffsetY: bannerAdjustSession.offsetY,
                  };
                }}
                onPointerMove={(e) => {
                  if (!bannerDragStartRef.current) return;
                  const rect = e.currentTarget.getBoundingClientRect();
                  const dx = ((e.clientX - bannerDragStartRef.current.x) / Math.max(1, rect.width)) * 200;
                  const dy = ((e.clientY - bannerDragStartRef.current.y) / Math.max(1, rect.height)) * 200;
                  const nextOffsetX = Math.max(
                    -100,
                    Math.min(100, Math.round(bannerDragStartRef.current.startOffsetX + dx))
                  );
                  const nextOffsetY = Math.max(
                    -100,
                    Math.min(100, Math.round(bannerDragStartRef.current.startOffsetY + dy))
                  );
                  setBannerAdjustSession((prev) =>
                    prev ? { ...prev, offsetX: nextOffsetX, offsetY: nextOffsetY } : null
                  );
                }}
                onPointerUp={() => {
                  bannerDragStartRef.current = null;
                }}
                onPointerCancel={() => {
                  bannerDragStartRef.current = null;
                }}
                className="relative w-full aspect-[5/2] rounded-2xl overflow-hidden border-2 border-sky-400 dark:border-sky-500 shadow-inner cursor-grab active:cursor-grabbing touch-none select-none bg-slate-900"
              >
                <canvas
                  ref={bannerPreviewCanvasRef}
                  width={960}
                  height={384}
                  className="w-full h-full block"
                />
                <div className="absolute bottom-2 right-2 px-2.5 py-1 rounded-lg bg-slate-950/75 text-white text-[10px] font-bold pointer-events-none">
                  ✋ Drag with Finger / Mouse to Reposition
                </div>
              </div>
            </div>

            {/* Fit Mode Selector Buttons */}
            <div className="grid grid-cols-3 gap-2">
              <button
                type="button"
                onClick={() =>
                  setBannerAdjustSession({
                    ...bannerAdjustSession,
                    fitMode: 'contain',
                    zoom: 1,
                    offsetX: 0,
                    offsetY: 0,
                  })
                }
                className={`py-2.5 px-3 rounded-xl text-xs font-extrabold border transition ${
                  bannerAdjustSession.fitMode === 'contain'
                    ? 'bg-sky-600 text-white border-sky-500 shadow-sm'
                    : 'ice-glass text-black dark:text-white border-sky-200 dark:border-slate-700'
                }`}
              >
                🖼️ Fit Full Banner (No Cut)
              </button>
              <button
                type="button"
                onClick={() =>
                  setBannerAdjustSession({
                    ...bannerAdjustSession,
                    fitMode: 'cover',
                    zoom: 1,
                    offsetX: 0,
                    offsetY: 0,
                  })
                }
                className={`py-2.5 px-3 rounded-xl text-xs font-extrabold border transition ${
                  bannerAdjustSession.fitMode === 'cover'
                    ? 'bg-sky-600 text-white border-sky-500 shadow-sm'
                    : 'ice-glass text-black dark:text-white border-sky-200 dark:border-slate-700'
                }`}
              >
                📐 Fill &amp; Crop Card
              </button>
              <button
                type="button"
                onClick={() =>
                  setBannerAdjustSession({
                    ...bannerAdjustSession,
                    fitMode: 'stretch',
                    zoom: 1,
                    offsetX: 0,
                    offsetY: 0,
                  })
                }
                className={`py-2.5 px-3 rounded-xl text-xs font-extrabold border transition ${
                  bannerAdjustSession.fitMode === 'stretch'
                    ? 'bg-sky-600 text-white border-sky-500 shadow-sm'
                    : 'ice-glass text-black dark:text-white border-sky-200 dark:border-slate-700'
                }`}
              >
                ↔️ Stretch Full
              </button>
            </div>

            {/* Sliders for Zoom, Horizontal (X), and Vertical (Y) Adjustment */}
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 p-3.5 rounded-2xl ice-glass">
              <div>
                <div className="flex items-center justify-between text-xs font-bold text-black dark:text-white mb-1">
                  <span>🔍 Zoom Size</span>
                  <span className="font-mono-tabular">{Math.round(bannerAdjustSession.zoom * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0.4}
                  max={3}
                  step={0.02}
                  value={bannerAdjustSession.zoom}
                  onChange={(e) =>
                    setBannerAdjustSession({
                      ...bannerAdjustSession,
                      zoom: parseFloat(e.target.value) || 1,
                    })
                  }
                  className="w-full accent-sky-600 cursor-pointer"
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs font-bold text-black dark:text-white mb-1">
                  <span>↔️ Left / Right</span>
                  <span className="font-mono-tabular">{bannerAdjustSession.offsetX}%</span>
                </div>
                <input
                  type="range"
                  min={-100}
                  max={100}
                  step={1}
                  value={bannerAdjustSession.offsetX}
                  onChange={(e) =>
                    setBannerAdjustSession({
                      ...bannerAdjustSession,
                      offsetX: parseInt(e.target.value, 10) || 0,
                    })
                  }
                  className="w-full accent-sky-600 cursor-pointer"
                />
              </div>

              <div>
                <div className="flex items-center justify-between text-xs font-bold text-black dark:text-white mb-1">
                  <span>↕️ Up / Down</span>
                  <span className="font-mono-tabular">{bannerAdjustSession.offsetY}%</span>
                </div>
                <input
                  type="range"
                  min={-100}
                  max={100}
                  step={1}
                  value={bannerAdjustSession.offsetY}
                  onChange={(e) =>
                    setBannerAdjustSession({
                      ...bannerAdjustSession,
                      offsetY: parseInt(e.target.value, 10) || 0,
                    })
                  }
                  className="w-full accent-sky-600 cursor-pointer"
                />
              </div>
            </div>

            {/* Quick Position Presets + Choose Another Image + UPDATE Button */}
            <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-sky-200 dark:border-slate-700">
              <div className="flex flex-wrap items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setBannerUploadTarget(bannerAdjustSession.target);
                    bannerFileInputRef.current?.click();
                  }}
                  className="px-3 py-2 rounded-xl ice-glass text-xs font-extrabold text-black dark:text-white hover:bg-white dark:hover:bg-slate-800 inline-flex items-center gap-1"
                >
                  <ImageIcon className="w-3.5 h-3.5 text-sky-600" /> Choose New Image
                </button>
                <button
                  type="button"
                  onClick={() =>
                    setBannerAdjustSession({
                      ...bannerAdjustSession,
                      zoom: 1,
                      offsetX: 0,
                      offsetY: 0,
                    })
                  }
                  className="px-3 py-2 rounded-xl ice-glass text-xs font-bold text-black dark:text-white hover:bg-white dark:hover:bg-slate-800"
                >
                  Reset Center
                </button>
              </div>

              <div className="flex items-center gap-2">
                <button
                  type="button"
                  onClick={() => setBannerAdjustSession(null)}
                  className="px-4 py-2.5 rounded-xl ice-glass text-xs sm:text-sm font-bold text-black dark:text-white"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={isApplyingBanner}
                  onClick={handleApplyAdjustedBanner}
                  className="inline-flex items-center gap-2 px-6 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-extrabold shadow-md transition disabled:opacity-50"
                >
                  {isApplyingBanner ? (
                    <>
                      <Loader2 className="w-4 h-4 animate-spin" /> Updating...
                    </>
                  ) : (
                    <>
                      <CheckCircle2 className="w-4 h-4" /> UPDATE BANNER
                    </>
                  )}
                </button>
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
