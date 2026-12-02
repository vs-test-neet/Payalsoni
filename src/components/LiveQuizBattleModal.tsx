import React, { useState, useEffect, useRef, useMemo } from 'react';
import {
  BattleRoomState,
  BattlePlayerState,
  BattlePlayerStats,
  BattleSubject,
  BattleHistoryEntry,
  BattleHistoryQuestionSnapshot,
  CbtTestMeta,
  TestFolder,
  CbtQuestion,
  MistakeNotebookItem,
} from '../types';

import {
  createBattleRoomClientFallback,
  getBattleRoomFromFirestore,
  inspectTestInfoClientFallback,
  joinBattleRoomClientFallback,
  quickMatchmakeClientFallback,
  reconcileBattleRoomClient,
  requestRematchClientFallback,
  saveBattleRoomToFirestore,
  sendReactionClientFallback,
  sendTabSwitchClientFallback,
  submitBattleClientFallback,
  submitSuddenDeathClientFallback,
  subscribeBattleRoomFirestore,
  updateBattleProgressClientFallback,
} from '../utils/firestoreBattleSync';

const STATS_STORAGE_KEY = 'vs_me_vs_friend_stats_v1';
const HISTORY_STORAGE_KEY = 'vs_me_vs_friend_history_v1';
const ACTIVE_ROOM_STORAGE_KEY = 'vs_active_battle_room_v1';
const CUSTOM_SHARE_ORIGIN_KEY = 'vs_battle_custom_share_origin_v1';

export function loadBattleHistory(): BattleHistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_STORAGE_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item) => item && typeof item.id === 'string');
  } catch {
    return [];
  }
}

export function saveBattleHistory(entries: BattleHistoryEntry[]): BattleHistoryEntry[] {
  const trimmed = entries.slice(0, 50).map((entry, idx) =>
    // Keep detailed Q&A review snapshots for the latest 12 battles to keep localStorage lightweight
    idx < 12 ? entry : { ...entry, questions: undefined }
  );
  try {
    localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Fallback if storage quota is tight: save summary records without question snapshots
    try {
      const compact = trimmed.map((e) => ({ ...e, questions: undefined }));
      localStorage.setItem(HISTORY_STORAGE_KEY, JSON.stringify(compact));
      return compact;
    } catch {
      // ignore storage quota errors
    }
  }
  return trimmed;
}

function formatBattleDateTime(ts: number): string {
  try {
    return new Date(ts).toLocaleString('en-IN', {
      day: '2-digit',
      month: 'short',
      hour: '2-digit',
      minute: '2-digit',
      hour12: true,
    });
  } catch {
    return '';
  }
}

function normalizeShareOrigin(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '';
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const u = new URL(withProto);
    return u.origin;
  } catch {
    return '';
  }
}

const OFFICIAL_PUBLIC_SITE_ORIGIN = 'https://vstest.ai.studio';

function getDefaultShareOrigin(aisPreOrigin: string, aisPreLive: boolean, customOrigin: string): string {
  const cleanCustom = normalizeShareOrigin(customOrigin);
  if (cleanCustom) return cleanCustom;
  const current = window.location.origin;
  // NEVER emit private ais-dev-* or localhost links — WhatsApp & friend phones always get Google 403!
  // Always use the verified live public website https://vstest.ai.studio (HTTP 200, real-time Firestore sync).
  if (
    current.includes('://ais-dev-') ||
    current.includes('://localhost') ||
    current.includes('://127.0.0.1')
  ) {
    return OFFICIAL_PUBLIC_SITE_ORIGIN;
  }
  if (current.includes('://ais-pre-') && !aisPreLive && aisPreOrigin) {
    return OFFICIAL_PUBLIC_SITE_ORIGIN;
  }
  return current;
}

export function computeBattleRank(wins: number): {
  title: 'Intern' | 'Junior Resident' | 'Senior Resident' | 'AIIMS Topper';
  icon: string;
  nextAt: number | null;
} {
  if (wins >= 25) return { title: 'AIIMS Topper', icon: '👑', nextAt: null };
  if (wins >= 10) return { title: 'Senior Resident', icon: '⚕️', nextAt: 25 };
  if (wins >= 3) return { title: 'Junior Resident', icon: '🏥', nextAt: 10 };
  return { title: 'Intern', icon: '🩺', nextAt: 3 };
}

export function loadBattlePlayerStats(): BattlePlayerStats {
  try {
    const raw = localStorage.getItem(STATS_STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      const wins = Number(parsed.wins) || 0;
      const rank = computeBattleRank(wins);
      return {
        wins,
        losses: Number(parsed.losses) || 0,
        ties: Number(parsed.ties) || 0,
        totalBattles: Number(parsed.totalBattles) || 0,
        currentStreak: Number(parsed.currentStreak) || 0,
        bestStreak: Number(parsed.bestStreak) || 0,
        rankTitle: rank.title,
      };
    }
  } catch {
    // ignore
  }
  return {
    wins: 0,
    losses: 0,
    ties: 0,
    totalBattles: 0,
    currentStreak: 0,
    bestStreak: 0,
    rankTitle: 'Intern',
  };
}

export function saveBattlePlayerStats(stats: BattlePlayerStats): BattlePlayerStats {
  const rank = computeBattleRank(stats.wins);
  const updated: BattlePlayerStats = {
    ...stats,
    rankTitle: rank.title,
  };
  try {
    localStorage.setItem(STATS_STORAGE_KEY, JSON.stringify(updated));
  } catch {
    // ignore
  }
  return updated;
}

interface LiveQuizBattleModalProps {
  isOpen: boolean;
  onClose: () => void;
  onClearInitialRoomCode?: () => void;
  studentName: string;
  studentBatch?: string;
  initialRoomCode?: string | null;
  tests?: CbtTestMeta[];
  folders?: TestFolder[];
  seedQuestions?: CbtQuestion[];
  onSyncMistakes?: (items: MistakeNotebookItem[]) => void;
  onStatsUpdated?: (stats: BattlePlayerStats) => void;
}

const SUBJECT_OPTIONS: { id: BattleSubject; label: string; icon: string; desc: string }[] = [
  { id: 'Full Syllabus', label: 'Full NEET Mix', icon: '🩺', desc: 'Bio + Physics + Chem' },
  { id: 'Biology', label: 'Biology', icon: '🧬', desc: 'Botany & Zoology NCERT' },
  { id: 'Physics', label: 'Physics', icon: '⚡', desc: 'Formulas & Numericals' },
  { id: 'Chemistry', label: 'Chemistry', icon: '🧪', desc: 'Organic, Inorganic & Physical' },
];

const QUICK_REACTIONS = ['🔥', '⚡', '🤯', '👏', '🎯'];

export const LiveQuizBattleModal: React.FC<LiveQuizBattleModalProps> = ({
  isOpen,
  onClose,
  onClearInitialRoomCode,
  studentName,
  studentBatch = 'NEET 2027 Target',
  initialRoomCode,
  tests = [],
  folders = [],
  seedQuestions = [],
  onSyncMistakes,
  onStatsUpdated,
}) => {
  // Tab-scoped playerId in sessionStorage: survives page reload for 4G/5G Auto-Reconnect,
  // while opening the Invite Link in a 2nd tab gives a fresh playerId so 1v1 joins cleanly!
  const [playerId] = useState<string>(() => {
    try {
      const saved = sessionStorage.getItem('vs_battle_tab_player_id');
      if (saved) return saved;
      const id = 'plr_' + Math.random().toString(36).substring(2, 10) + '_' + Date.now().toString(36);
      sessionStorage.setItem('vs_battle_tab_player_id', id);
      return id;
    } catch {
      return 'plr_' + Math.random().toString(36).substring(2, 10) + '_' + Date.now().toString(36);
    }
  });

  // Live Share Origin Probe & Optional Custom Website Domain (never emits a dead 404 ais-pre link)
  const [aisPreProbe, setAisPreProbe] = useState<{ origin: string; live: boolean }>({
    origin: '',
    live: false,
  });
  const [customShareOrigin, setCustomShareOrigin] = useState<string>(() => {
    try {
      return localStorage.getItem(CUSTOM_SHARE_ORIGIN_KEY) || '';
    } catch {
      return '';
    }
  });
  const [showCustomOriginEditor, setShowCustomOriginEditor] = useState<boolean>(false);
  const [customOriginDraft, setCustomOriginDraft] = useState<string>('');
  const [copiedOnlyCode, setCopiedOnlyCode] = useState<boolean>(false);
  const [joiningViaLinkCode, setJoiningViaLinkCode] = useState<string | null>(null);

  const [playerName, setPlayerName] = useState<string>(studentName || 'NEET Aspirant');
  const [playerStats, setPlayerStats] = useState<BattlePlayerStats>(() => loadBattlePlayerStats());
  const [selectedSubject, setSelectedSubject] = useState<BattleSubject>('Full Syllabus');
  const [selectedFolderId, setSelectedFolderId] = useState<string>('ALL');
  const [selectedTestId, setSelectedTestId] = useState<string>('');
  const [testSearchQuery, setTestSearchQuery] = useState<string>('');

  // Question Count, Full Website Test Access (Botany/Zoology/Physics/Chemistry + Range) & Manual Time Limit
  type DetailedSubject = 'Physics' | 'Chemistry' | 'Botany' | 'Zoology';
  const [fullPaperMode, setFullPaperMode] = useState<boolean>(false);
  const [selectedSubjects, setSelectedSubjects] = useState<DetailedSubject[]>([]); // empty = All Subjects
  const [useCustomRange, setUseCustomRange] = useState<boolean>(false);
  const [rangeStartQ, setRangeStartQ] = useState<number>(1);
  const [rangeEndQ, setRangeEndQ] = useState<number>(45);
  const [questionOrder, setQuestionOrder] = useState<'sequential' | 'random'>('sequential');
  const [questionCount, setQuestionCount] = useState<number>(10);
  const [manualDurationMinutes, setManualDurationMinutes] = useState<number>(10);
  const [isCustomTimeTouched, setIsCustomTimeTouched] = useState<boolean>(false);

  // Live Subject Breakdown of Selected Website Test (cached per testId for 0ms re-select)
  const [selectedTestInfo, setSelectedTestInfo] = useState<{
    testId: string;
    totalQuestions: number;
    subjectCounts: { Physics: number; Chemistry: number; Botany: number; Zoology: number };
  } | null>(null);
  const [loadingTestInfo, setLoadingTestInfo] = useState<boolean>(false);
  const testInfoCacheRef = useRef<
    Map<
      string,
      {
        testId: string;
        totalQuestions: number;
        subjectCounts: { Physics: number; Chemistry: number; Botany: number; Zoology: number };
      }
    >
  >(new Map());

  // Full CBT Gameplay Helpers (kept strictly above early return)
  const [markedForReview, setMarkedForReview] = useState<Record<number, boolean>>({});
  const [showFullPalette, setShowFullPalette] = useState<boolean>(false);
  const [paletteSectionFilter, setPaletteSectionFilter] = useState<string>('ALL');
  const [zoomedImgUrl, setZoomedImgUrl] = useState<string | null>(null);

  const [joinCodeInput, setJoinCodeInput] = useState<string>(initialRoomCode || '');
  const [room, setRoom] = useState<BattleRoomState | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [errorMsg, setErrorMsg] = useState<string>('');

  // Gameplay state (answers keyed by question.id -> optionId string)
  const [currentQIdx, setCurrentQIdx] = useState<number>(0);
  const [myAnswers, setMyAnswers] = useState<Record<number, string>>({});
  const [questionTimes, setQuestionTimes] = useState<Record<number, number>>({});
  const [langMode, setLangMode] = useState<'BOTH' | 'HI' | 'EN'>('BOTH');
  const [nowMs, setNowMs] = useState<number>(Date.now());
  const [copiedCode, setCopiedCode] = useState<boolean>(false);
  const [sharingCard, setSharingCard] = useState<boolean>(false);
  const [showDuelBreakdown, setShowDuelBreakdown] = useState<boolean>(true);
  const [autoSaveMistakes, setAutoSaveMistakes] = useState<boolean>(() => {
    return localStorage.getItem('vs_battle_autosave_mistakes') !== '0';
  });
  const [mistakesSavedDone, setMistakesSavedDone] = useState<boolean>(false);

  // Matchmaking 15-second radar
  const [isMatchmaking, setIsMatchmaking] = useState<boolean>(false);
  const [matchmakeWaitSec, setMatchmakeWaitSec] = useState<number>(0);

  // Non-distracting 2-second Ice-Glass Toast for Emoji Reactions & Tab-Switch Alerts
  const [floatingToast, setFloatingToast] = useState<{
    id: string;
    text: string;
    type: 'reaction' | 'alert';
  } | null>(null);
  const [setupTab, setSetupTab] = useState<'create' | 'join' | 'history'>('create');
  const [battleHistory, setBattleHistory] = useState<BattleHistoryEntry[]>(() => loadBattleHistory());
  const [historyFilter, setHistoryFilter] = useState<'all' | 'won' | 'lost' | 'tie'>('all');
  const [expandedHistoryId, setExpandedHistoryId] = useState<string | null>(null);
  const [confirmClearHistory, setConfirmClearHistory] = useState<boolean>(false);
  const [confirmLeaveActiveRoom, setConfirmLeaveActiveRoom] = useState<boolean>(false);

  const lastSeenReactionIdRef = useRef<string>('');
  const lastSeenAlertIdRef = useRef<string>('');
  const lastRoomSignatureRef = useRef<string>('');
  const statsRecordedForRoundRef = useRef<string>('');
  const historyRecordedForRoundRef = useRef<string>('');
  const mistakesSyncedForRoundRef = useRef<string>('');
  const autoJoinedCodeRef = useRef<string>('');

  const pollTimerRef = useRef<number | null>(null);
  const tickTimerRef = useRef<number | null>(null);
  const questionTimesRef = useRef<Record<number, number>>({});

  // Lock background page scroll while Full-Screen Battle Arena is open (prevents double-scroll lag on mobile)
  useEffect(() => {
    if (!isOpen) return;
    const prevOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
    return () => {
      document.body.style.overflow = prevOverflow;
    };
  }, [isOpen]);

  // Playable website tests (exclude PDF-only)
  const availableWebsiteTests = useMemo(() => {
    return tests.filter((t) => !t.isPdfOnly);
  }, [tests]);

  // Precompute folder counts once (prevents O(folders * tests) lag on every render)
  const folderTestCounts = useMemo(() => {
    const map: Record<string, number> = {};
    for (const t of availableWebsiteTests) {
      const fid = t.folderId || '';
      if (fid) map[fid] = (map[fid] || 0) + 1;
    }
    return map;
  }, [availableWebsiteTests]);

  const filteredWebsiteTests = useMemo(() => {
    const q = testSearchQuery.trim().toLowerCase();
    return availableWebsiteTests.filter((t) => {
      if (selectedFolderId !== 'ALL' && (t.folderId || '') !== selectedFolderId) {
        return false;
      }
      if (q) {
        return (
          t.title.toLowerCase().includes(q) ||
          (t.subTitle || '').toLowerCase().includes(q) ||
          (t.subject || '').toLowerCase().includes(q)
        );
      }
      return true;
    });
  }, [availableWebsiteTests, selectedFolderId, testSearchQuery]);

  // Default select first available website test
  useEffect(() => {
    if (!selectedTestId && availableWebsiteTests.length > 0) {
      setSelectedTestId(availableWebsiteTests[0].id);
    }
  }, [availableWebsiteTests, selectedTestId]);

  // Probe once if running in AI Studio dev preview whether public Shared App URL (ais-pre-*) is live
  useEffect(() => {
    if (!isOpen) return;
    if (!window.location.origin.includes('://ais-dev-')) return;
    let cancelled = false;
    fetch('/api/battle/share-config')
      .then((r) => (r.ok ? r.json() : null))
      .then((data) => {
        if (cancelled || !data) return;
        setAisPreProbe({
          origin: String(data.aisPreOrigin || ''),
          live: Boolean(data.aisPreLive),
        });
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [isOpen]);

  // Fetch exact Botany / Zoology / Physics / Chemistry counts for selected website test (Express + Static/Firestore fallback)
  useEffect(() => {
    if (!isOpen || !selectedTestId || room) return;
    const cached = testInfoCacheRef.current.get(selectedTestId);
    if (cached) {
      setSelectedTestInfo(cached);
      setLoadingTestInfo(false);
      return;
    }
    let cancelled = false;
    setLoadingTestInfo(true);
    const metaForFallback = availableWebsiteTests.find((t) => t.id === selectedTestId);
    (async () => {
      try {
        const res = await fetch(`/api/battle/test-info/${encodeURIComponent(selectedTestId)}`);
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && ct.includes('json')) {
          const data = await res.json();
          if (!cancelled && data && data.ok && data.subjectCounts) {
            const info = {
              testId: selectedTestId,
              totalQuestions: Number(data.totalQuestions) || 180,
              subjectCounts: data.subjectCounts,
            };
            testInfoCacheRef.current.set(selectedTestId, info);
            setSelectedTestInfo(info);
            return;
          }
        }
      } catch {
        // fall through to client Firestore/static-store inspector
      }
      const fallbackInfo = await inspectTestInfoClientFallback(
        selectedTestId,
        metaForFallback?.title || '',
        metaForFallback?.subject || ''
      );
      if (!cancelled) {
        if (fallbackInfo) {
          testInfoCacheRef.current.set(selectedTestId, fallbackInfo);
          setSelectedTestInfo(fallbackInfo);
        } else {
          setSelectedTestInfo(null);
        }
      }
    })().finally(() => {
      if (!cancelled) setLoadingTestInfo(false);
    });
    return () => {
      cancelled = true;
    };
  }, [isOpen, selectedTestId, Boolean(room)]);

  useEffect(() => {
    if (studentName && studentName.trim()) {
      setPlayerName(studentName.trim());
    }
  }, [studentName]);

  const selectedWebsiteTest = useMemo(
    () => availableWebsiteTests.find((t) => t.id === selectedTestId) || null,
    [availableWebsiteTests, selectedTestId]
  );

  // Live available question count based on chosen Subjects + optional Q-Range
  const availablePoolCount = useMemo(() => {
    const totalPaper =
      selectedTestInfo?.testId === selectedTestId
        ? selectedTestInfo.totalQuestions
        : selectedWebsiteTest?.totalQuestions || 180;
    if (useCustomRange) {
      const s = Math.max(1, Math.min(totalPaper, rangeStartQ));
      const e = Math.max(s, Math.min(totalPaper, rangeEndQ));
      return Math.max(1, e - s + 1);
    }
    if (selectedSubjects.length === 0) return totalPaper;
    if (selectedTestInfo?.testId === selectedTestId) {
      const sum = selectedSubjects.reduce(
        (acc, sub) => acc + (selectedTestInfo.subjectCounts[sub] || 0),
        0
      );
      if (sum > 0) return sum;
    }
    return Math.min(totalPaper, selectedSubjects.length * 45);
  }, [selectedTestInfo, selectedTestId, selectedWebsiteTest, selectedSubjects, useCustomRange, rangeStartQ, rangeEndQ]);

  const toggleDetailedSubject = (sub: DetailedSubject) => {
    setSelectedSubjects((prev) => {
      const exists = prev.includes(sub);
      const next = exists ? prev.filter((s) => s !== sub) : [...prev, sub];
      return next.length === 4 ? [] : next; // All 4 selected == All Subjects
    });
  };

  const handleSelectQuestionCount = (cnt: number) => {
    const safeCnt = Math.max(1, Math.min(200, cnt));
    setFullPaperMode(false);
    setQuestionCount(safeCnt);
    if (!isCustomTimeTouched) {
      const autoMins =
        safeCnt === 10 ? 10 : safeCnt === 20 ? 18 : Math.max(1, Math.min(240, Math.round(safeCnt * 0.9)));
      setManualDurationMinutes(autoMins);
    }
  };

  const handleSelectFullPaper = (overrideTotal?: number) => {
    const totalQ = Math.max(1, Math.min(200, overrideTotal || availablePoolCount || 180));
    setFullPaperMode(true);
    setQuestionCount(totalQ);
    setQuestionOrder('sequential');
    if (!isCustomTimeTouched) {
      const autoMins = Math.max(1, Math.min(240, totalQ));
      setManualDurationMinutes(autoMins);
    }
  };

  // Auto-join when opened via invite link (?battle=XXXXXX, /battle/XXXXXX, or #battle=XXXXXX) or reconnect
  useEffect(() => {
    if (!isOpen) return;
    if (initialRoomCode && initialRoomCode.trim().length === 6) {
      const clean = initialRoomCode.trim();
      setJoinCodeInput(clean);
      if (autoJoinedCodeRef.current !== clean) {
        autoJoinedCodeRef.current = clean;
        setJoiningViaLinkCode(clean);
        void handleJoinRoom(clean, true).finally(() => {
          setJoiningViaLinkCode(null);
        });
      }
      return;
    }
    // Check if there is an active battle in localStorage for Auto-Reconnect
    if (!room) {
      try {
        const savedRaw = localStorage.getItem(ACTIVE_ROOM_STORAGE_KEY);
        if (savedRaw) {
          const saved = JSON.parse(savedRaw);
          if (
            saved &&
            saved.roomCode &&
            Date.now() - (saved.savedAt || 0) < 45 * 60 * 1000
          ) {
            void reconnectToSavedRoom(
              saved.roomCode,
              saved.answers || {},
              saved.questionTimes || {}
            );
          }
        }
      } catch {
        // ignore
      }
    }
  }, [isOpen, initialRoomCode]);

  const reconnectToSavedRoom = async (
    savedCode: string,
    savedAnswers: Record<number, string>,
    savedTimes: Record<number, number>
  ) => {
    try {
      let loadedRoom: BattleRoomState | null = null;
      try {
        const res = await fetch(`/api/battle/room/${savedCode}`);
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && ct.includes('json')) {
          const data = await res.json();
          if (data.room) loadedRoom = data.room as BattleRoomState;
        }
      } catch {
        // fallback to Firestore
      }
      if (!loadedRoom) {
        loadedRoom = await getBattleRoomFromFirestore(savedCode);
      }
      if (!loadedRoom) {
        localStorage.removeItem(ACTIVE_ROOM_STORAGE_KEY);
        return;
      }
      if (
        loadedRoom.status === 'active' ||
        loadedRoom.status === 'countdown' ||
        loadedRoom.status === 'sudden_death' ||
        loadedRoom.status === 'waiting'
      ) {
        const isParticipant = Boolean(loadedRoom.players && loadedRoom.players[playerId]);
        if (isParticipant) {
          setMyAnswers(savedAnswers);
          setQuestionTimes(savedTimes);
          questionTimesRef.current = savedTimes;
          setRoom(loadedRoom);
        }
      } else {
        localStorage.removeItem(ACTIVE_ROOM_STORAGE_KEY);
      }
    } catch {
      // ignore
    }
  };

  // Zero-Lag Clock Tick: ONLY runs during live countdown / active / sudden_death (NEVER on Setup/Lobby/Result!)
  useEffect(() => {
    if (
      !isOpen ||
      !room ||
      (room.status !== 'countdown' && room.status !== 'active' && room.status !== 'sudden_death')
    ) {
      if (tickTimerRef.current) window.clearInterval(tickTimerRef.current);
      return;
    }
    setNowMs(Date.now());
    const intervalMs = room.status === 'countdown' ? 500 : 1000;
    tickTimerRef.current = window.setInterval(() => {
      setNowMs(Date.now());
    }, intervalMs);
    return () => {
      if (tickTimerRef.current) window.clearInterval(tickTimerRef.current);
    };
  }, [isOpen, room?.status]);

  const me: BattlePlayerState | undefined = useMemo(() => {
    if (!room || !room.players) return undefined;
    return room.players[playerId];
  }, [room, playerId]);

  const opponent: BattlePlayerState | undefined = useMemo(() => {
    if (!room || !room.players) return undefined;
    const oppId = (room.playerOrder || Object.keys(room.players)).find((id) => id !== playerId);
    return oppId ? room.players[oppId] : undefined;
  }, [room, playerId]);

  const currentQuestion: CbtQuestion | undefined = room?.questions?.[currentQIdx];

  // Track seconds spent on current question silently in ref (Zero redundant re-renders!)
  useEffect(() => {
    if (!isOpen || !room || room.status !== 'active' || !currentQuestion) return;
    if (!me || me.finished) return;

    const qId = currentQuestion.id;
    const timer = window.setInterval(() => {
      questionTimesRef.current[qId] = (questionTimesRef.current[qId] || 0) + 1;
    }, 1000);

    return () => {
      window.clearInterval(timer);
      setQuestionTimes({ ...questionTimesRef.current });
    };
  }, [isOpen, room?.status, currentQuestion?.id, me?.finished]);

  // Persist active battle state for 4G/5G Auto-Reconnect
  useEffect(() => {
    if (!room) return;
    if (
      room.status === 'active' ||
      room.status === 'countdown' ||
      room.status === 'sudden_death' ||
      room.status === 'waiting'
    ) {
      try {
        localStorage.setItem(
          ACTIVE_ROOM_STORAGE_KEY,
          JSON.stringify({
            roomCode: room.roomCode,
            answers: myAnswers,
            questionTimes: questionTimesRef.current,
            savedAt: Date.now(),
          })
        );
      } catch {
        // ignore
      }
    } else if (room.status === 'finished') {
      try {
        localStorage.removeItem(ACTIVE_ROOM_STORAGE_KEY);
      } catch {
        // ignore
      }
    }
  }, [room?.roomCode, room?.status, myAnswers]);

  // 15-Second Matchmaking Ghost Opponent Fallback Timer
  useEffect(() => {
    if (!isMatchmaking || !room || room.status !== 'waiting') {
      setMatchmakeWaitSec(0);
      return;
    }
    const interval = window.setInterval(() => {
      setMatchmakeWaitSec((prev) => {
        const next = prev + 1;
        if (next >= 15) {
          void triggerGhostOpponentStart(room.roomCode);
        }
        return next;
      });
    }, 1000);
    return () => window.clearInterval(interval);
  }, [isMatchmaking, room?.roomCode, room?.status]);

  // Anti-Cheat Tab-Switch / Focus Alert Listener
  useEffect(() => {
    if (!isOpen || !room || room.status !== 'active') return;
    if (!me || me.finished) return;

    const handleVisibilityChange = () => {
      if (document.hidden) {
        void (async () => {
          try {
            const res = await fetch('/api/battle/tab-switch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                roomCode: room.roomCode,
                playerId,
              }),
            });
            const ct = (res.headers.get('content-type') || '').toLowerCase();
            if (res.ok && ct.includes('json')) return;
          } catch {
            // fallback to direct Firestore
          }
          await sendTabSwitchClientFallback({ roomCode: room.roomCode, playerId });
        })();
      }
    };

    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => {
      document.removeEventListener('visibilitychange', handleVisibilityChange);
    };
  }, [isOpen, room?.roomCode, room?.status, me?.finished, playerId]);

  // Dual-Engine Real-Time Sync: Direct Cloud Firestore onSnapshot + Express SSE + Smart-Diff Polling
  // Works seamlessly across AI Studio, Vercel static hosting, Custom Domains, and cross-device mobile links!
  useEffect(() => {
    if (!isOpen || !room?.roomCode) {
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
      return;
    }

    let latestUpdatedAt = Number(room.updatedAt || 0);

    const applyIncomingRoom = (rawRoom: BattleRoomState) => {
      const nextRoom = reconcileBattleRoomClient({ ...rawRoom });
      const incomingTs = Number(nextRoom.updatedAt || 0);
      if (incomingTs > 0 && latestUpdatedAt > 0 && incomingTs < latestUpdatedAt) {
        return;
      }
      if (incomingTs > latestUpdatedAt) {
        latestUpdatedAt = incomingTs;
      }

      const pList = (nextRoom.playerOrder || []).map((pid) => {
        const p = nextRoom.players?.[pid];
        return p ? `${pid}:${p.score}:${p.answeredCount}:${p.finished ? 1 : 0}:${p.statusText || ''}` : pid;
      });
      const sig = [
        nextRoom.roomCode,
        nextRoom.status,
        nextRoom.updatedAt || 0,
        nextRoom.questionCount,
        nextRoom.winnerId || '',
        pList.join('|'),
        nextRoom.lastReaction?.id || '',
        nextRoom.lastAlert?.id || '',
        Object.keys(nextRoom.suddenDeathAttempts || {}).length,
      ].join('#');

      if (sig !== lastRoomSignatureRef.current) {
        lastRoomSignatureRef.current = sig;
        setRoom(nextRoom);
      }

      if (nextRoom.status !== 'waiting') {
        setIsMatchmaking(false);
      }

      // Check incoming emoji reaction from opponent
      if (
        nextRoom.lastReaction &&
        nextRoom.lastReaction.id !== lastSeenReactionIdRef.current &&
        nextRoom.lastReaction.playerId !== playerId &&
        Date.now() - nextRoom.lastReaction.timestamp < 5000
      ) {
        lastSeenReactionIdRef.current = nextRoom.lastReaction.id;
        setFloatingToast({
          id: nextRoom.lastReaction.id,
          text: `${nextRoom.lastReaction.playerName}: ${nextRoom.lastReaction.emoji}`,
          type: 'reaction',
        });
      }

      // Check incoming anti-cheat tab-switch alert
      if (
        nextRoom.lastAlert &&
        nextRoom.lastAlert.id !== lastSeenAlertIdRef.current &&
        Date.now() - nextRoom.lastAlert.timestamp < 6000
      ) {
        lastSeenAlertIdRef.current = nextRoom.lastAlert.id;
        setFloatingToast({
          id: nextRoom.lastAlert.id,
          text: nextRoom.lastAlert.message,
          type: 'alert',
        });
      }
    };

    // 1. Direct Cloud Firestore real-time listener (~150ms cross-device / cross-host sync)
    const fsUnsub = subscribeBattleRoomFirestore(room.roomCode, applyIncomingRoom);

    // 2. Express SSE stream (when hosted on Express server)
    let es: EventSource | null = null;
    try {
      es = new EventSource(`/api/battle/room/${room.roomCode}/events`);
      es.addEventListener('battle_update', (evt) => {
        try {
          const parsed = JSON.parse((evt as MessageEvent).data) as BattleRoomState;
          if (parsed && parsed.roomCode) {
            applyIncomingRoom(parsed);
          }
        } catch {
          // ignore malformed SSE packet
        }
      });
      es.onerror = () => {
        // On static hosts (Vercel) where SSE returns 404, close immediately so browser doesn't reconnect-loop
        if (es && es.readyState === EventSource.CLOSED) {
          es.close();
          es = null;
        }
      };
    } catch {
      // fallback to Firestore + polling
    }

    // 3. Periodic state reconciler (also ensures countdown -> active transition even if network is quiet)
    const fetchRoomState = async () => {
      try {
        const res = await fetch(`/api/battle/room/${room.roomCode}`);
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && ct.includes('json')) {
          const data = await res.json();
          if (data.room) {
            applyIncomingRoom(data.room as BattleRoomState);
            return;
          }
        }
      } catch {
        // fall through to Firestore read
      }
      const fsRoom = await getBattleRoomFromFirestore(room.roomCode);
      if (fsRoom) {
        applyIncomingRoom(fsRoom);
      }
    };

    pollTimerRef.current = window.setInterval(fetchRoomState, 3500);
    return () => {
      if (fsUnsub) fsUnsub();
      if (es) es.close();
      if (pollTimerRef.current) window.clearInterval(pollTimerRef.current);
    };
  }, [isOpen, room?.roomCode, playerId]);

  // Auto-hide 2-second Ice-Glass Toast
  useEffect(() => {
    if (!floatingToast) return;
    const t = window.setTimeout(() => {
      setFloatingToast(null);
    }, 2200);
    return () => window.clearTimeout(t);
  }, [floatingToast]);

  // Remaining time calculation
  const remainingSeconds = useMemo(() => {
    if (!room) return 0;
    if (room.status === 'sudden_death' && room.suddenDeathStartedAt) {
      const sdEnd =
        room.suddenDeathStartedAt + (room.suddenDeathDurationSeconds || 30) * 1000;
      return Math.max(0, Math.ceil((sdEnd - nowMs) / 1000));
    }
    if (!room.battleStartedAt) return room.durationSeconds;
    if (room.status === 'waiting' || room.status === 'countdown') return room.durationSeconds;
    const endMs = room.battleStartedAt + room.durationSeconds * 1000;
    return Math.max(0, Math.ceil((endMs - nowMs) / 1000));
  }, [room, nowMs]);

  const countdownSeconds = useMemo(() => {
    if (!room || room.status !== 'countdown' || !room.battleStartedAt) return 0;
    return Math.max(0, Math.ceil((room.battleStartedAt - nowMs) / 1000));
  }, [room, nowMs]);

  // Auto-submit when timer expires
  useEffect(() => {
    if (!room || room.status !== 'active') return;
    if (remainingSeconds <= 0 && me && !me.finished) {
      void handleSubmitBattle();
    }
  }, [remainingSeconds, room?.status, me?.finished]);

  // Update player rank & win streak when battle finishes + auto-sync mistakes if enabled
  useEffect(() => {
    if (!room || room.status !== 'finished') return;
    const roundKey = `${room.roomCode}_${room.finishedAt || 'done'}`;

    if (statsRecordedForRoundRef.current !== roundKey) {
      statsRecordedForRoundRef.current = roundKey;
      const isWinner = room.winnerId === playerId;
      const isTie = room.winnerId === 'tie';
      const current = loadBattlePlayerStats();
      const nextWins = isWinner ? current.wins + 1 : current.wins;
      const nextLosses = !isWinner && !isTie ? current.losses + 1 : current.losses;
      const nextTies = isTie ? current.ties + 1 : current.ties;
      const nextStreak = isWinner ? current.currentStreak + 1 : isTie ? current.currentStreak : 0;
      const updated = saveBattlePlayerStats({
        wins: nextWins,
        losses: nextLosses,
        ties: nextTies,
        totalBattles: current.totalBattles + 1,
        currentStreak: nextStreak,
        bestStreak: Math.max(current.bestStreak, nextStreak),
        rankTitle: computeBattleRank(nextWins).title,
      });
      setPlayerStats(updated);
      if (onStatsUpdated) onStatsUpdated(updated);
    }

    if (historyRecordedForRoundRef.current !== roundKey) {
      historyRecordedForRoundRef.current = roundKey;
      const myState = room.players?.[playerId];
      const oppId = (room.playerOrder || Object.keys(room.players || {})).find((id) => id !== playerId);
      const oppState = oppId ? room.players?.[oppId] : undefined;
      if (myState) {
        const outcome: 'won' | 'lost' | 'tie' =
          room.winnerId === playerId ? 'won' : room.winnerId === 'tie' ? 'tie' : 'lost';
        const questionSnapshots: BattleHistoryQuestionSnapshot[] = (room.questions || [])
          .slice(0, 60)
          .map((q) => ({
            id: q.id,
            chapter: q.chapter || String(room.subject || 'NEET'),
            questionEn: (q.questionEn || q.questionHi || `Question #${q.id}`).slice(0, 260),
            questionHi: q.questionHi ? q.questionHi.slice(0, 260) : undefined,
            correctAnswer: String(q.correctAnswer || ''),
            myAnswer: myState.answers?.[q.id] ?? myAnswers[q.id],
            opponentAnswer: oppState?.answers?.[q.id],
            myTimeSeconds: myState.questionTimes?.[q.id] ?? questionTimesRef.current[q.id] ?? 0,
            opponentTimeSeconds: oppState?.questionTimes?.[q.id] ?? 0,
          }));
        const newEntry: BattleHistoryEntry = {
          id: roundKey,
          roomCode: room.roomCode,
          testId: room.testId,
          testTitle: room.testTitle || `${room.subject} Battle`,
          subject: String(room.subject || 'Full Syllabus'),
          questionCount: room.questionCount,
          maxMarks: room.questionCount * 4,
          durationMinutes: Math.max(1, Math.round((room.durationSeconds || 600) / 60)),
          playedAt: room.finishedAt || Date.now(),
          myName: myState.name || playerName || 'Me',
          myScore: myState.score ?? 0,
          myAccuracy: myState.accuracy ?? 0,
          myCorrect: myState.correctCount ?? 0,
          myWrong: myState.wrongCount ?? 0,
          myUnattempted: myState.unattemptedCount ?? 0,
          myTimeSeconds: myState.timeTakenSeconds ?? 0,
          opponentName: oppState?.name || 'Friend',
          opponentIsGhost: Boolean(oppState?.isGhost || room.isGhostMatch),
          opponentScore: oppState?.score ?? 0,
          opponentAccuracy: oppState?.accuracy ?? 0,
          opponentCorrect: oppState?.correctCount ?? 0,
          opponentWrong: oppState?.wrongCount ?? 0,
          opponentUnattempted: oppState?.unattemptedCount ?? 0,
          opponentTimeSeconds: oppState?.timeTakenSeconds ?? 0,
          outcome,
          winReason: room.winReason,
          questions: questionSnapshots,
        };
        setBattleHistory((prev) => {
          const deduped = prev.filter((item) => item.id !== roundKey);
          return saveBattleHistory([newEntry, ...deduped]);
        });
      }
    }

    if (autoSaveMistakes && mistakesSyncedForRoundRef.current !== roundKey) {
      mistakesSyncedForRoundRef.current = roundKey;
      syncWrongQuestionsToMistakeBook(true);
    }
  }, [room?.status, room?.winnerId, room?.roomCode, room?.finishedAt]);

  // Cleanly leave any joined or created room so user can immediately create a new room & start a fresh test
  const handleLeaveRoom = (forceImmediate = false) => {
    if (
      !forceImmediate &&
      room &&
      (room.status === 'active' || room.status === 'sudden_death') &&
      !me?.finished
    ) {
      setConfirmLeaveActiveRoom(true);
      return;
    }
    setConfirmLeaveActiveRoom(false);
    setRoom(null);
    setIsMatchmaking(false);
    setMatchmakeWaitSec(0);
    setJoiningViaLinkCode(null);
    setMyAnswers({});
    setMarkedForReview({});
    setShowFullPalette(false);
    setQuestionTimes({});
    questionTimesRef.current = {};
    setCurrentQIdx(0);
    setErrorMsg('');
    setJoinCodeInput('');
    setMistakesSavedDone(false);
    lastRoomSignatureRef.current = '';
    autoJoinedCodeRef.current = '';
    setSetupTab('create');
    try {
      localStorage.removeItem(ACTIVE_ROOM_STORAGE_KEY);
    } catch {
      // ignore
    }
    if (
      window.location.pathname.startsWith('/battle/') ||
      window.location.search.includes('battle=') ||
      window.location.search.includes('room=') ||
      window.location.hash.includes('battle=')
    ) {
      window.history.replaceState({}, '', '/');
    }
    if (onClearInitialRoomCode) {
      onClearInitialRoomCode();
    }
  };

  const handlePlayHistoryTest = (entry: BattleHistoryEntry) => {
    if (entry.testId && availableWebsiteTests.some((t) => t.id === entry.testId)) {
      setSelectedTestId(entry.testId);
      setSelectedFolderId('ALL');
      setTestSearchQuery('');
    }
    setSelectedSubjects([]);
    setUseCustomRange(false);
    setFullPaperMode(false);
    setQuestionCount(Math.max(1, Math.min(200, entry.questionCount || 10)));
    setManualDurationMinutes(Math.max(1, Math.min(240, entry.durationMinutes || 10)));
    setIsCustomTimeTouched(true);
    setSetupTab('create');
    setErrorMsg('');
  };

  const handleDeleteHistoryItem = (entryId: string) => {
    setBattleHistory((prev) => saveBattleHistory(prev.filter((item) => item.id !== entryId)));
    if (expandedHistoryId === entryId) setExpandedHistoryId(null);
  };

  const handleClearAllHistory = () => {
    setBattleHistory(saveBattleHistory([]));
    setExpandedHistoryId(null);
    setConfirmClearHistory(false);
  };

  const filteredHistory = useMemo(() => {
    if (historyFilter === 'all') return battleHistory;
    return battleHistory.filter((item) => item.outcome === historyFilter);
  }, [battleHistory, historyFilter]);

  const historySummary = useMemo(() => {
    const total = battleHistory.length;
    const wins = battleHistory.filter((h) => h.outcome === 'won').length;
    const losses = battleHistory.filter((h) => h.outcome === 'lost').length;
    const ties = battleHistory.filter((h) => h.outcome === 'tie').length;
    const avgAcc =
      total > 0
        ? Math.round(battleHistory.reduce((acc, h) => acc + (h.myAccuracy || 0), 0) / total)
        : 0;
    return { total, wins, losses, ties, avgAcc };
  }, [battleHistory]);

  const currentRankInfo = computeBattleRank(playerStats.wins);

  const handleCreateRoom = async () => {
    if (!playerName.trim()) {
      setErrorMsg('Kripya apna naam likhein!');
      return;
    }
    setLoading(true);
    setErrorMsg('');
    setIsMatchmaking(false);
    try {
      let createdRoom: BattleRoomState | null = null;
      try {
        const res = await fetch('/api/battle/create', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            playerId,
            playerName: playerName.trim(),
            playerBatch: studentBatch,
            rankTitle: playerStats.rankTitle,
            subject: selectedSubject,
            questionCount: fullPaperMode ? availablePoolCount : questionCount,
            fullPaper: fullPaperMode,
            section: selectedSubjects.length === 1 ? selectedSubjects[0] : 'ALL',
            sections: selectedSubjects.length > 0 ? selectedSubjects : ['ALL'],
            startQ: useCustomRange ? rangeStartQ : undefined,
            endQ: useCustomRange ? rangeEndQ : undefined,
            questionOrder,
            durationMinutes: manualDurationMinutes,
            testId: selectedWebsiteTest?.id || undefined,
            testTitle: selectedWebsiteTest?.title || undefined,
            seedQuestions: seedQuestions.slice(0, 40),
          }),
        });
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && ct.includes('json')) {
          const data = await res.json();
          if (data.room) {
            createdRoom = data.room as BattleRoomState;
          }
        }
      } catch {
        // Fall through to client-side Firestore create (Vercel / Static CDN)
      }

      if (!createdRoom) {
        createdRoom = await createBattleRoomClientFallback({
          playerId,
          playerName: playerName.trim(),
          playerBatch: studentBatch,
          rankTitle: playerStats.rankTitle,
          subject: selectedSubject,
          questionCount: fullPaperMode ? availablePoolCount : questionCount,
          fullPaper: fullPaperMode,
          sections: selectedSubjects.length > 0 ? selectedSubjects : ['ALL'],
          startQ: useCustomRange ? rangeStartQ : undefined,
          endQ: useCustomRange ? rangeEndQ : undefined,
          questionOrder,
          durationMinutes: manualDurationMinutes,
          testId: selectedWebsiteTest?.id || undefined,
          testTitle: selectedWebsiteTest?.title || undefined,
          testSubject: selectedWebsiteTest?.subject || undefined,
          seedQuestions: seedQuestions.slice(0, 40),
        });
      }

      lastRoomSignatureRef.current = '';
      setRoom(createdRoom);
      setMyAnswers({});
      setMarkedForReview({});
      setShowFullPalette(false);
      setQuestionTimes({});
      questionTimesRef.current = {};
      setCurrentQIdx(0);
      setMistakesSavedDone(false);
    } catch (err: any) {
      setErrorMsg(err.message || 'Failed to create battle room.');
    } finally {
      setLoading(false);
    }
  };

  const handleQuickRandomMatchmake = async () => {
    if (!playerName.trim()) {
      setErrorMsg('Kripya apna naam likhein!');
      return;
    }
    setLoading(true);
    setErrorMsg('');
    try {
      let matchedRoom: BattleRoomState | null = null;
      try {
        const res = await fetch('/api/battle/matchmake', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            playerId,
            playerName: playerName.trim(),
            playerBatch: studentBatch,
            rankTitle: playerStats.rankTitle,
            subject: selectedSubject,
            questionCount: fullPaperMode ? availablePoolCount : questionCount,
            fullPaper: fullPaperMode,
            section: selectedSubjects.length === 1 ? selectedSubjects[0] : 'ALL',
            sections: selectedSubjects.length > 0 ? selectedSubjects : ['ALL'],
            startQ: useCustomRange ? rangeStartQ : undefined,
            endQ: useCustomRange ? rangeEndQ : undefined,
            questionOrder,
            durationMinutes: manualDurationMinutes,
            testId: selectedWebsiteTest?.id || undefined,
            testTitle: selectedWebsiteTest?.title || undefined,
            seedQuestions: seedQuestions.slice(0, 40),
          }),
        });
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && ct.includes('json')) {
          const data = await res.json();
          if (data.room) matchedRoom = data.room as BattleRoomState;
        }
      } catch {
        // fall through to Firestore matchmaking
      }

      if (!matchedRoom) {
        matchedRoom = await quickMatchmakeClientFallback({
          playerId,
          playerName: playerName.trim(),
          playerBatch: studentBatch,
          rankTitle: playerStats.rankTitle,
          subject: selectedSubject,
          questionCount: fullPaperMode ? availablePoolCount : questionCount,
          fullPaper: fullPaperMode,
          sections: selectedSubjects.length > 0 ? selectedSubjects : ['ALL'],
          startQ: useCustomRange ? rangeStartQ : undefined,
          endQ: useCustomRange ? rangeEndQ : undefined,
          questionOrder,
          durationMinutes: manualDurationMinutes,
          testId: selectedWebsiteTest?.id || undefined,
          testTitle: selectedWebsiteTest?.title || undefined,
          testSubject: selectedWebsiteTest?.subject || undefined,
          seedQuestions: seedQuestions.slice(0, 40),
        });
      }

      lastRoomSignatureRef.current = '';
      setRoom(matchedRoom);
      setMyAnswers({});
      setMarkedForReview({});
      setShowFullPalette(false);
      setQuestionTimes({});
      questionTimesRef.current = {};
      setCurrentQIdx(0);
      setMistakesSavedDone(false);
      if (matchedRoom.status === 'waiting') {
        setIsMatchmaking(true);
        setMatchmakeWaitSec(0);
      }
    } catch (err: any) {
      setErrorMsg(err.message || 'Matchmaking error.');
    } finally {
      setLoading(false);
    }
  };

  const triggerGhostOpponentStart = async (codeToStart?: string) => {
    const targetCode = codeToStart || room?.roomCode;
    if (!targetCode) return;
    setIsMatchmaking(false);
    try {
      const res = await fetch('/api/battle/ghost-start', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ roomCode: targetCode }),
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.ok && ct.includes('json')) {
        const data = await res.json();
        if (data.room) {
          setRoom(data.room);
          return;
        }
      }
    } catch {
      // ignore
    }
  };

  const handleJoinRoom = async (codeOverride?: string, allowRetry = false) => {
    const code = (codeOverride ?? joinCodeInput).trim().replace(/\D/g, '');
    if (!code || code.length !== 6) {
      setErrorMsg('6-digit room code sahi se dalein (e.g. 849201)');
      return;
    }
    setLoading(true);
    setErrorMsg('');
    setIsMatchmaking(false);
    try {
      const cleanPlayerName = (playerName || studentName || 'NEET Friend').trim();
      let joinedRoom: BattleRoomState | null = null;
      let expressErrorMsg = '';

      const tryOnce = async (): Promise<BattleRoomState | null> => {
        // 1. Try Express API (when available)
        try {
          const res = await fetch('/api/battle/join', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
              roomCode: code,
              playerId,
              playerName: cleanPlayerName,
              playerBatch: studentBatch,
              rankTitle: playerStats.rankTitle,
            }),
          });
          const ct = (res.headers.get('content-type') || '').toLowerCase();
          if (ct.includes('json')) {
            const data = await res.json();
            if (res.ok && data.room) {
              return data.room as BattleRoomState;
            }
            if (res.status === 400 && data.error) {
              expressErrorMsg = data.error;
              return null;
            }
          }
        } catch {
          // Express unreachable or static CDN — fall through to direct Cloud Firestore!
        }

        // 2. Direct Cloud Firestore Join (works on Vercel, Static CDN, and cross-server links!)
        if (!expressErrorMsg) {
          return await joinBattleRoomClientFallback({
            roomCode: code,
            playerId,
            playerName: cleanPlayerName,
            playerBatch: studentBatch,
            rankTitle: playerStats.rankTitle,
          });
        }
        return null;
      };

      try {
        joinedRoom = await tryOnce();
      } catch (firstErr: any) {
        if (allowRetry) {
          await new Promise((r) => setTimeout(r, 900));
          joinedRoom = await tryOnce();
        } else {
          throw firstErr;
        }
      }

      if (!joinedRoom) {
        throw new Error(expressErrorMsg || 'Room nahi mila ya full ho chuka hai.');
      }

      lastRoomSignatureRef.current = '';
      setRoom(joinedRoom);
      setMyAnswers({});
      setMarkedForReview({});
      setShowFullPalette(false);
      setQuestionTimes({});
      questionTimesRef.current = {};
      setCurrentQIdx(0);
      setMistakesSavedDone(false);
    } catch (err: any) {
      setErrorMsg(err.message || 'Unable to join room.');
    } finally {
      setLoading(false);
    }
  };

  const syncProgress = async (
    updatedAnswers: Record<number, string>,
    nextQIdx: number = currentQIdx,
    lastAnsweredIdx?: number
  ) => {
    if (!room) return;
    const elapsed = room.battleStartedAt
      ? Math.max(1, Math.floor((Date.now() - room.battleStartedAt) / 1000))
      : undefined;
    try {
      const res = await fetch('/api/battle/progress', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomCode: room.roomCode,
          playerId,
          answers: updatedAnswers,
          currentQuestionIdx: nextQIdx,
          timeTakenSeconds: elapsed,
          questionTimes: questionTimesRef.current,
          lastAnsweredQIdx: lastAnsweredIdx,
        }),
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.ok && ct.includes('json')) {
        const data = await res.json();
        if (data.room) {
          setRoom(data.room);
          return;
        }
      }
    } catch {
      // fall through to Firestore client sync
    }
    const updated = await updateBattleProgressClientFallback({
      roomCode: room.roomCode,
      playerId,
      answers: updatedAnswers,
      currentQuestionIdx: nextQIdx,
      timeTakenSeconds: elapsed,
      questionTimes: questionTimesRef.current,
      lastAnsweredQIdx: lastAnsweredIdx,
    });
    if (updated) setRoom(updated);
  };

  const handleSubmitBattle = async () => {
    if (!room) return;
    const elapsed = room.battleStartedAt
      ? Math.max(1, Math.floor((Date.now() - room.battleStartedAt) / 1000))
      : undefined;
    try {
      const res = await fetch('/api/battle/submit', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomCode: room.roomCode,
          playerId,
          answers: myAnswers,
          timeTakenSeconds: elapsed,
          questionTimes: questionTimesRef.current,
        }),
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.ok && ct.includes('json')) {
        const data = await res.json();
        if (data.room) {
          setRoom(data.room);
          return;
        }
      }
    } catch {
      // fall through to Firestore client submit
    }
    const updated = await submitBattleClientFallback({
      roomCode: room.roomCode,
      playerId,
      answers: myAnswers,
      timeTakenSeconds: elapsed,
      questionTimes: questionTimesRef.current,
    });
    if (updated) setRoom(updated);
  };

  const handleSelectOption = (q: CbtQuestion, qIdx: number, optId: string) => {
    if (!room || room.status !== 'active' || me?.finished) return;
    const currentVal = myAnswers[q.id];
    const nextAnswers = { ...myAnswers };
    if (currentVal === optId) {
      delete nextAnswers[q.id];
    } else {
      nextAnswers[q.id] = optId;
    }
    setMyAnswers(nextAnswers);
    void syncProgress(nextAnswers, qIdx, qIdx);
  };

  const handleSendReaction = async (emoji: string) => {
    if (!room) return;
    setFloatingToast({
      id: 'self_' + Date.now(),
      text: `You sent ${emoji}`,
      type: 'reaction',
    });
    try {
      const res = await fetch('/api/battle/reaction', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomCode: room.roomCode,
          playerId,
          emoji,
        }),
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.ok && ct.includes('json')) return;
    } catch {
      // fall through to Firestore
    }
    await sendReactionClientFallback({ roomCode: room.roomCode, playerId, emoji });
  };

  const handleSuddenDeathOption = async (optId: string) => {
    if (!room || room.status !== 'sudden_death') return;
    if (room.suddenDeathAttempts?.[playerId]) return;
    try {
      const res = await fetch('/api/battle/sudden-death', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          roomCode: room.roomCode,
          playerId,
          optionId: optId,
        }),
      });
      const ct = (res.headers.get('content-type') || '').toLowerCase();
      if (res.ok && ct.includes('json')) {
        const data = await res.json();
        if (data.room) {
          setRoom(data.room);
          return;
        }
      }
    } catch {
      // fall through to Firestore
    }
    const updated = await submitSuddenDeathClientFallback({
      roomCode: room.roomCode,
      playerId,
      answerId: optId,
    });
    if (updated) setRoom(updated);
  };

  const handleInstantRematch = async () => {
    if (!room) return;
    setLoading(true);
    try {
      let nextRoom: BattleRoomState | null = null;
      try {
        const res = await fetch('/api/battle/rematch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            roomCode: room.roomCode,
            durationMinutes: Math.max(1, Math.round(room.durationSeconds / 60)),
            questionCount: room.questionCount,
            fullPaper: Boolean(room.fullPaper),
            section: room.section || 'ALL',
            sections: room.sections,
            startQ: room.startQ,
            endQ: room.endQ,
            questionOrder: room.questionOrder || 'random',
          }),
        });
        const ct = (res.headers.get('content-type') || '').toLowerCase();
        if (res.ok && ct.includes('json')) {
          const data = await res.json();
          if (data.room) nextRoom = data.room as BattleRoomState;
        }
      } catch {
        // fall through to Firestore rematch
      }

      if (!nextRoom) {
        nextRoom = await requestRematchClientFallback({
          roomCode: room.roomCode,
          playerId,
        });
      }

      if (nextRoom) {
        setMyAnswers({});
        setMarkedForReview({});
        setShowFullPalette(false);
        setQuestionTimes({});
        questionTimesRef.current = {};
        setCurrentQIdx(0);
        setMistakesSavedDone(false);
        setRoom(nextRoom);
      }
    } catch {
      // ignore
    } finally {
      setLoading(false);
    }
  };

  // Wrong questions helper for One-Click Mistake Book Sync (Matches MistakeNotebookItem schema in src/types.ts)
  const wrongBattleQuestions = useMemo(() => {
    if (!room || room.status !== 'finished') return [];
    const items: MistakeNotebookItem[] = [];
    room.questions.forEach((q) => {
      const picked = me?.answers?.[q.id] ?? myAnswers[q.id];
      if (picked && String(picked).trim() !== String(q.correctAnswer).trim()) {
        const testIdClean = room.testId || `battle_${room.roomCode}`;
        items.push({
          uid: `${testIdClean}_q_${q.id}`,
          testId: testIdClean,
          testTitle: `Me vs My Friend: ${room.testTitle || room.subject}`,
          subject: String(room.subject || 'NEET Full Syllabus'),
          question: q,
          chosenAnswer: String(picked),
          reason: 'wrong',
          savedAt: Date.now(),
        });
      }
    });
    return items;
  }, [room, me, myAnswers]);

  const syncWrongQuestionsToMistakeBook = (silent: boolean = false) => {
    if (!onSyncMistakes || wrongBattleQuestions.length === 0) return;
    onSyncMistakes(wrongBattleQuestions);
    setMistakesSavedDone(true);
    if (!silent) {
      setFloatingToast({
        id: 'mistake_sync_' + Date.now(),
        text: `📓 ${wrongBattleQuestions.length} Wrong Questions Mistake Book me save ho gaye!`,
        type: 'reaction',
      });
    }
  };

  // Always generate verified public live website invite link (https://vstest.ai.studio/battle/XXXXXX)
  // so WhatsApp / friend phones NEVER see Google 403 or 404!
  const publicOrigin = getDefaultShareOrigin(
    aisPreProbe.origin,
    aisPreProbe.live,
    customShareOrigin
  );
  const isPrivatePreviewLink = publicOrigin.includes('://ais-dev-');
  const shareUrl = room
    ? `${publicOrigin}/battle/${room.roomCode}`
    : publicOrigin;

  const handleSaveCustomOrigin = () => {
    const normalized = normalizeShareOrigin(customOriginDraft);
    setCustomShareOrigin(normalized);
    try {
      if (normalized) {
        localStorage.setItem(CUSTOM_SHARE_ORIGIN_KEY, normalized);
      } else {
        localStorage.removeItem(CUSTOM_SHARE_ORIGIN_KEY);
      }
    } catch {
      // ignore
    }
    setShowCustomOriginEditor(false);
  };

  const handleCopyOnlyCode = async () => {
    if (!room) return;
    try {
      await navigator.clipboard.writeText(room.roomCode);
      setCopiedOnlyCode(true);
      setTimeout(() => setCopiedOnlyCode(false), 2000);
    } catch {
      // ignore
    }
  };

  const whatsappInviteText = room
    ? `⚔️ *ME VS MY FRIEND — LIVE NEET BATTLE!* ⚔️\n\nMaine aapko *${
        room.testTitle || `${room.subject} (${room.questionCount} Qs)`
      }* me 1v1 Live Quiz Challenge diya hai!\n⏱️ Time Limit: *${Math.round(
        room.durationSeconds / 60
      )} Minutes*\n🔑 Room Code: *${room.roomCode}*\n\n👇 *Turant Join karne ke liye link par click karein:*\n${shareUrl}`
    : '';

  const whatsappHref = `https://api.whatsapp.com/send?text=${encodeURIComponent(
    whatsappInviteText
  )}`;

  const handleCopyInvite = async () => {
    if (!room) return;
    try {
      await navigator.clipboard.writeText(shareUrl);
      setCopiedCode(true);
      setTimeout(() => setCopiedCode(false), 2500);
    } catch {
      // ignore
    }
  };

  const handleNativeInviteShare = async () => {
    if (!room) return;
    if (navigator.share) {
      try {
        await navigator.share({
          title: `Me vs My Friend — Room ${room.roomCode}`,
          text: whatsappInviteText,
          url: shareUrl,
        });
        return;
      } catch {
        // user cancelled
      }
    }
    await handleCopyInvite();
  };

  // Generate 9:16 IceGlass Battle Card (1080 x 1920 Vertical Instagram Story / WhatsApp Status PNG)
  const handleShare916BattleCard = async (downloadOnly: boolean = false) => {
    if (!room || !me) return;
    setSharingCard(true);
    try {
      const canvas = document.createElement('canvas');
      canvas.width = 1080;
      canvas.height = 1920;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      // Ice-Glass gradient background
      const grad = ctx.createLinearGradient(0, 0, 1080, 1920);
      grad.addColorStop(0, '#071326');
      grad.addColorStop(0.45, '#0c2342');
      grad.addColorStop(1, '#040b18');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, 1080, 1920);

      // Ambient Ice-Glass glow orbs
      const orb1 = ctx.createRadialGradient(220, 320, 20, 220, 320, 480);
      orb1.addColorStop(0, 'rgba(56, 189, 248, 0.28)');
      orb1.addColorStop(1, 'rgba(56, 189, 248, 0)');
      ctx.fillStyle = orb1;
      ctx.fillRect(0, 0, 1080, 1920);

      const orb2 = ctx.createRadialGradient(860, 1450, 20, 860, 1450, 520);
      orb2.addColorStop(0, 'rgba(16, 185, 129, 0.24)');
      orb2.addColorStop(1, 'rgba(16, 185, 129, 0)');
      ctx.fillStyle = orb2;
      ctx.fillRect(0, 0, 1080, 1920);

      // Outer Translucent Ice-Glass Card Frame
      ctx.fillStyle = 'rgba(255, 255, 255, 0.06)';
      ctx.strokeStyle = 'rgba(125, 211, 252, 0.38)';
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.roundRect(60, 80, 960, 1760, 48);
      ctx.fill();
      ctx.stroke();

      // Top Brand Pill
      ctx.fillStyle = 'rgba(56, 189, 248, 0.16)';
      ctx.beginPath();
      ctx.roundRect(260, 140, 560, 68, 34);
      ctx.fill();

      ctx.fillStyle = '#7dd3fc';
      ctx.font = 'bold 28px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('⚔️ ME VS MY FRIEND • VSTEST.AI.STUDIO', 540, 184);

      const isWinner = room.winnerId === me.playerId;
      const isTie = room.winnerId === 'tie';

      // Winner Headline
      ctx.fillStyle = isWinner ? '#34d399' : isTie ? '#fbbf24' : '#f87171';
      ctx.font = '900 76px Inter, system-ui, sans-serif';
      ctx.fillText(
        isWinner ? '🏆 VICTORY!' : isTie ? '🤝 EXACT TIE!' : '💪 WELL FOUGHT!',
        540,
        310
      );

      ctx.fillStyle = '#e2e8f0';
      ctx.font = 'bold 34px Inter, system-ui, sans-serif';
      const titleDisplay = (room.testTitle || `${room.subject} Live Quiz`).slice(0, 42);
      ctx.fillText(titleDisplay, 540, 375);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 26px Inter, system-ui, sans-serif';
      const winReasonText =
        room.winReason === 'sudden_death'
          ? '⚡ Won via 30s Sudden Death Round!'
          : room.winReason === 'speed_tiebreaker'
          ? '⚡ Won via Speed Bonus Tie-Breaker!'
          : `${room.questionCount} Questions • +4 / -1 NEET Marking`;
      ctx.fillText(winReasonText, 540, 425);

      const drawPlayerGlassBox = (
        p: BattlePlayerState | undefined,
        y: number,
        isWinnerCard: boolean,
        tag: string
      ) => {
        ctx.fillStyle = isWinnerCard
          ? 'rgba(16, 185, 129, 0.16)'
          : 'rgba(255, 255, 255, 0.08)';
        ctx.strokeStyle = isWinnerCard ? '#10b981' : 'rgba(148, 163, 184, 0.35)';
        ctx.lineWidth = 3;
        ctx.beginPath();
        ctx.roundRect(110, y, 860, 390, 36);
        ctx.fill();
        ctx.stroke();

        ctx.fillStyle = isWinnerCard ? '#34d399' : '#7dd3fc';
        ctx.font = 'bold 26px Inter, system-ui, sans-serif';
        ctx.textAlign = 'left';
        ctx.fillText(`${tag} • ${p?.rankTitle || 'Intern'}`, 160, y + 60);

        if (isWinnerCard) {
          ctx.textAlign = 'right';
          ctx.fillStyle = '#fde047';
          ctx.fillText('👑 WINNER', 920, y + 60);
        }

        ctx.textAlign = 'left';
        ctx.fillStyle = '#ffffff';
        ctx.font = '900 52px Inter, system-ui, sans-serif';
        ctx.fillText((p?.name || 'Opponent').slice(0, 20), 160, y + 130);

        // Score right aligned
        ctx.textAlign = 'right';
        ctx.fillStyle = isWinnerCard ? '#34d399' : '#38bdf8';
        ctx.font = '900 84px Inter, system-ui, sans-serif';
        ctx.fillText(`${p?.score ?? 0}`, 920, y + 150);
        ctx.fillStyle = '#94a3b8';
        ctx.font = 'bold 26px Inter, system-ui, sans-serif';
        ctx.fillText(`OUT OF ${room.questionCount * 4} MARKS`, 920, y + 190);

        // Metrics row
        ctx.textAlign = 'left';
        ctx.fillStyle = '#cbd5e1';
        ctx.font = 'bold 30px Inter, system-ui, sans-serif';
        ctx.fillText(
          `🎯 Accuracy: ${p?.accuracy ?? 0}%   ⚡ Time: ${p?.timeTakenSeconds ?? 0}s   🔥 Streak: ${p?.bestStreak ?? 0}x`,
          160,
          y + 275
        );

        ctx.fillStyle = '#94a3b8';
        ctx.font = '600 28px Inter, system-ui, sans-serif';
        ctx.fillText(
          `✅ Correct: ${p?.correctCount ?? 0}    ❌ Wrong: ${p?.wrongCount ?? 0}    ⚪ Skipped: ${p?.unattemptedCount ?? 0}`,
          160,
          y + 335
        );
      };

      drawPlayerGlassBox(me, 490, room.winnerId === me.playerId, 'YOU (ME)');

      // VS Emblem
      ctx.fillStyle = '#0ea5e9';
      ctx.beginPath();
      ctx.arc(540, 930, 44, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#ffffff';
      ctx.font = '900 32px Inter, system-ui, sans-serif';
      ctx.textAlign = 'center';
      ctx.fillText('VS', 540, 942);

      drawPlayerGlassBox(
        opponent,
        980,
        Boolean(opponent && room.winnerId === opponent.playerId),
        opponent?.isGhost ? 'GHOST OPPONENT' : 'MY FRIEND'
      );

      // Footer Challenge Me Card with Stylized Matrix QR Code
      ctx.fillStyle = 'rgba(15, 23, 42, 0.72)';
      ctx.strokeStyle = 'rgba(56, 189, 248, 0.35)';
      ctx.lineWidth = 2;
      ctx.beginPath();
      ctx.roundRect(110, 1440, 860, 320, 36);
      ctx.fill();
      ctx.stroke();

      // Draw stylized QR Matrix on left
      const qrX = 155;
      const qrY = 1480;
      const qrSize = 240;
      ctx.fillStyle = '#ffffff';
      ctx.beginPath();
      ctx.roundRect(qrX, qrY, qrSize, qrSize, 20);
      ctx.fill();

      ctx.fillStyle = '#0f1226';
      const cell = 20;
      for (let r = 0; r < 10; r++) {
        for (let c = 0; c < 10; c++) {
          const isCorner =
            (r < 3 && c < 3) || (r < 3 && c >= 7) || (r >= 7 && c < 3);
          const seedBit =
            (r * 13 + c * 7 + Number(room.roomCode || 123456)) % 3 === 0;
          if (isCorner || seedBit) {
            ctx.fillRect(
              qrX + 20 + c * cell,
              qrY + 20 + r * cell,
              cell - 3,
              cell - 3
            );
          }
        }
      }

      ctx.textAlign = 'left';
      ctx.fillStyle = '#38bdf8';
      ctx.font = '900 38px Inter, system-ui, sans-serif';
      ctx.fillText('🔥 CHALLENGE ME IN NEET 1v1!', 435, 1540);

      ctx.fillStyle = '#f8fafc';
      ctx.font = 'bold 30px Inter, system-ui, sans-serif';
      ctx.fillText(`Room Code: ${room.roomCode}`, 435, 1600);

      ctx.fillStyle = '#94a3b8';
      ctx.font = '600 26px Inter, system-ui, sans-serif';
      ctx.fillText('Play Live: vstest.ai.studio', 435, 1655);
      ctx.fillStyle = '#34d399';
      ctx.fillText(`Rank: ${currentRankInfo.icon} ${playerStats.rankTitle}`, 435, 1705);

      const blob: Blob | null = await new Promise((resolve) =>
        canvas.toBlob((b) => resolve(b), 'image/png')
      );
      if (!blob) return;

      const fileName = `Me-vs-My-Friend-${room.roomCode}.png`;
      const file = new File([blob], fileName, { type: 'image/png' });

      if (!downloadOnly && navigator.canShare && navigator.canShare({ files: [file] })) {
        await navigator.share({
          title: 'Me vs My Friend — NEET 1v1 Scorecard',
          text: `Maine Me vs My Friend NEET Live Quiz Battle me ${me.score}/${
            room.questionCount * 4
          } score kiya! Mujhe challenge karo: ${shareUrl}`,
          files: [file],
        });
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.click();
        URL.revokeObjectURL(url);
      }
    } catch {
      // ignore
    } finally {
      setSharingCard(false);
    }
  };

  const formatTimer = (sec: number) => {
    const m = Math.floor(sec / 60);
    const s = sec % 60;
    return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  };

  const formatOptionLabel = (optId: string, idx?: number) => {
    const map: Record<string, string> = {
      '1': 'A',
      '2': 'B',
      '3': 'C',
      '4': 'D',
      A: 'A',
      B: 'B',
      C: 'C',
      D: 'D',
    };
    return map[String(optId).trim()] || ['A', 'B', 'C', 'D'][idx ?? 0] || String(optId);
  };

  if (!isOpen) return null;

  return (
    <div className="fixed inset-0 z-[85] w-screen h-[100dvh] flex flex-col bg-gradient-to-br from-sky-50 via-white to-indigo-50 dark:from-slate-950 dark:via-[#071426] dark:to-slate-950 overflow-hidden">
      {/* Non-Distracting 2-Second Ice-Glass Toast */}
      {floatingToast && (
        <div
          className={`fixed top-5 left-1/2 -translate-x-1/2 z-[95] px-5 py-2.5 rounded-2xl backdrop-blur-md shadow-xl border ${
            floatingToast.type === 'alert'
              ? 'bg-rose-600/95 border-rose-300 text-white'
              : 'bg-white/95 dark:bg-slate-900/95 border-sky-300 dark:border-sky-500/50 text-slate-900 dark:text-white'
          }`}
        >
          <p className="text-xs sm:text-sm font-black tracking-wide">{floatingToast.text}</p>
        </div>
      )}

      {/* Full-Display Edge-to-Edge Container */}
      <div className="relative w-full h-full flex flex-col overflow-hidden">
        {/* Top Full-Width App Bar — Clear Distinction between Exit to Website vs Leave Room */}
        <header className="relative px-3 sm:px-6 py-2.5 bg-white/90 dark:bg-slate-900/90 backdrop-blur-md border-b border-slate-200/90 dark:border-slate-800 flex items-center justify-between gap-2 shrink-0">
          <div className="flex items-center gap-2.5 sm:gap-3 min-w-0">
            <button
              type="button"
              onClick={onClose}
              className="min-h-[38px] px-3 py-1.5 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-200/80 dark:border-slate-700 text-xs font-bold flex items-center gap-1.5 shrink-0 transition"
              title="Back to Home Portal"
            >
              <span>←</span>
              <span>Home</span>
            </button>
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h2 className="text-sm sm:text-base font-black tracking-tight text-slate-900 dark:text-white">
                  Me vs My Friend
                </h2>
                <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                  · {currentRankInfo.icon} {playerStats.rankTitle}
                  {playerStats.currentStreak > 0 ? ` · 🔥 ${playerStats.currentStreak}W` : ''}
                </span>
              </div>
              <p className="text-[11px] text-slate-500 dark:text-slate-400 font-medium truncate">
                {room?.testTitle
                  ? `${room.testTitle} · ${room.questionCount} Qs · ${Math.round(room.durationSeconds / 60)}m`
                  : '1v1 Live NEET Battle · Real Website Tests · +4 / -1 Marking'}
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2 shrink-0">
            {room ? (
              <>
                <span className="hidden sm:inline-flex items-center px-2.5 py-1 rounded-lg bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-200 text-xs font-bold tabular-nums">
                  Room #{room.roomCode}
                </span>
                <button
                  type="button"
                  onClick={() => handleLeaveRoom(false)}
                  className="min-h-[38px] px-3 sm:px-3.5 py-1.5 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/60 dark:hover:bg-rose-900/70 text-rose-700 dark:text-rose-200 border border-rose-300/80 dark:border-rose-700/70 text-xs font-black flex items-center gap-1.5 transition"
                  title="Leave this room and create or join a new room"
                >
                  <span>🚪</span>
                  <span>Leave Room / New Test</span>
                </button>
              </>
            ) : (
              <div className="hidden sm:flex items-center gap-1 bg-slate-100 dark:bg-slate-800/90 p-1 rounded-xl border border-slate-200/80 dark:border-slate-700">
                <button
                  type="button"
                  onClick={() => setSetupTab('create')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold transition ${
                    setupTab === 'create'
                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950 shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Create Battle
                </button>
                <button
                  type="button"
                  onClick={() => setSetupTab('join')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold transition ${
                    setupTab === 'join'
                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950 shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  Join Code
                </button>
                <button
                  type="button"
                  onClick={() => setSetupTab('history')}
                  className={`px-3 py-1 rounded-lg text-xs font-bold transition tabular-nums ${
                    setupTab === 'history'
                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950 shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:text-slate-900 dark:hover:text-white'
                  }`}
                >
                  History ({battleHistory.length})
                </button>
              </div>
            )}
          </div>
        </header>

        {/* Inline Confirmation Bar when Leaving an Active / Sudden Death Battle */}
        {confirmLeaveActiveRoom && room && (
          <div className="px-4 py-3 bg-rose-600 text-white flex flex-wrap items-center justify-between gap-3 shrink-0 shadow-md">
            <div className="text-xs sm:text-sm font-bold">
              ⚠️ Abhi Room #{room.roomCode} me live test chal raha hai. Kya aap is room se bahar nikal kar naya room banana chahte hain?
            </div>
            <div className="flex items-center gap-2 ml-auto">
              <button
                type="button"
                onClick={() => setConfirmLeaveActiveRoom(false)}
                className="px-3 py-1.5 rounded-lg bg-white/15 hover:bg-white/25 text-white text-xs font-bold transition"
              >
                Continue Test
              </button>
              <button
                type="button"
                onClick={() => handleLeaveRoom(true)}
                className="px-3.5 py-1.5 rounded-lg bg-white text-rose-700 hover:bg-rose-50 text-xs font-black shadow-xs transition"
              >
                🚪 Yes, Exit Room &amp; Create New
              </button>
            </div>
          </div>
        )}

        {/* Scrollable Full-Display Arena Body (Hardware-accelerated, zero heavy nested blur!) */}
        <div className="flex-1 overflow-y-auto overscroll-contain px-3 sm:px-6 py-4 sm:py-5">
          <div className="max-w-6xl mx-auto w-full space-y-4">
          {joiningViaLinkCode && !room && (
            <div className="p-4 sm:p-5 rounded-2xl bg-sky-500/12 border border-sky-400/50 text-sky-900 dark:text-sky-100 flex flex-wrap items-center justify-between gap-3">
              <div>
                <div className="text-sm sm:text-base font-black animate-pulse">
                  ⚡ Joining Friend&apos;s Battle Room #{joiningViaLinkCode}...
                </div>
                <p className="text-xs font-medium text-sky-700 dark:text-sky-300 mt-0.5">
                  Live NEET paper aur opponent room sync ho raha hai...
                </p>
              </div>
              <button
                type="button"
                onClick={() => handleLeaveRoom(true)}
                className="px-3.5 py-2 rounded-xl bg-rose-600 hover:bg-rose-500 text-white text-xs font-black shrink-0"
              >
                ✕ Cancel &amp; New Room
              </button>
            </div>
          )}

          {errorMsg && (
            <div className="p-3.5 rounded-2xl bg-rose-500/15 border border-rose-400/50 text-rose-800 dark:text-rose-200 text-xs sm:text-sm font-bold flex flex-wrap items-center justify-between gap-2">
              <span>⚠️ {errorMsg}</span>
              <div className="flex items-center gap-2 ml-auto">
                {joinCodeInput.trim().length === 6 && !room && (
                  <button
                    type="button"
                    onClick={() => void handleJoinRoom(joinCodeInput.trim(), true)}
                    className="px-3 py-1 rounded-lg bg-rose-600 text-white text-xs font-black"
                  >
                    🔄 Retry #{joinCodeInput.trim()}
                  </button>
                )}
                <button type="button" onClick={() => setErrorMsg('')} className="text-xs underline">
                  Dismiss
                </button>
              </div>
            </div>
          )}

          {/* STEP 1: CLEAN, FOCUSED 3-MODE SETUP (Create Battle · Join Room · Battle History) */}
          {!room && (
            <div className="space-y-4">
              {/* Top Profile Strip + Segmented Mode Switcher (Eliminates button/option confusion!) */}
              <div className="p-3.5 sm:p-4 rounded-2xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shadow-xs space-y-3">
                <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
                  {/* Player Name Inline Input */}
                  <div className="flex items-center gap-2.5 flex-1 max-w-md">
                    <span className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400 shrink-0">
                      Your Name
                    </span>
                    <input
                      type="text"
                      value={playerName}
                      onChange={(e) => setPlayerName(e.target.value)}
                      placeholder="Enter your battle name..."
                      className="flex-1 min-h-[40px] px-3.5 py-1.5 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-sm font-bold text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-500"
                    />
                  </div>

                  {/* Clean Unboxed Career Record Strip (Zero pill clutter) */}
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs font-semibold text-slate-600 dark:text-slate-300 tabular-nums">
                    <span className="font-black text-slate-900 dark:text-white">
                      {currentRankInfo.icon} {playerStats.rankTitle}
                    </span>
                    <span>·</span>
                    <span className="text-emerald-700 dark:text-emerald-400 font-bold">
                      {playerStats.wins} Wins
                    </span>
                    <span>·</span>
                    <span>{playerStats.totalBattles} Battles</span>
                    <span>·</span>
                    <span className="text-amber-700 dark:text-amber-400 font-bold">
                      Best Streak {playerStats.bestStreak}x
                    </span>
                  </div>
                </div>

                {/* Primary 3-Tab Mode Switcher (Distinct Active State, Zero Confusion) */}
                <div className="grid grid-cols-3 gap-1.5 p-1.5 rounded-2xl bg-slate-100 dark:bg-slate-950 border border-slate-200/80 dark:border-slate-800">
                  <button
                    type="button"
                    onClick={() => setSetupTab('create')}
                    className={`min-h-[44px] px-3 py-2 rounded-xl text-xs sm:text-sm font-black transition flex items-center justify-center gap-1.5 ${
                      setupTab === 'create'
                        ? 'bg-slate-900 text-white dark:bg-sky-500 dark:text-slate-950 shadow-sm'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-slate-900'
                    }`}
                  >
                    <span>⚔️</span>
                    <span>Create New Room</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSetupTab('join')}
                    className={`min-h-[44px] px-3 py-2 rounded-xl text-xs sm:text-sm font-black transition flex items-center justify-center gap-1.5 ${
                      setupTab === 'join'
                        ? 'bg-indigo-600 text-white shadow-sm'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-slate-900'
                    }`}
                  >
                    <span>🔑</span>
                    <span>Join with Code</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => setSetupTab('history')}
                    className={`min-h-[44px] px-3 py-2 rounded-xl text-xs sm:text-sm font-black transition flex items-center justify-center gap-1.5 tabular-nums ${
                      setupTab === 'history'
                        ? 'bg-emerald-600 text-white shadow-sm'
                        : 'text-slate-600 dark:text-slate-300 hover:bg-white/60 dark:hover:bg-slate-900'
                    }`}
                  >
                    <span>📜</span>
                    <span>Test History ({battleHistory.length})</span>
                  </button>
                </div>
              </div>

              {/* TAB 1: CREATE BATTLE ROOM (Clean 3-Step Visual Hierarchy) */}
              {setupTab === 'create' && (
                <div className="p-4 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shadow-xs space-y-6">
                  {/* 01. SELECT WEBSITE TEST */}
                  <section className="space-y-3">
                    <div className="flex flex-wrap items-baseline justify-between gap-2">
                      <div>
                        <span className="text-[11px] font-black uppercase tracking-widest text-sky-600 dark:text-sky-400">
                          Step 01 · Choose Test Paper
                        </span>
                        <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                          Kaunsa Test Dena Hai?
                        </h3>
                      </div>
                      <span className="text-xs font-semibold text-slate-500 dark:text-slate-400 tabular-nums">
                        Showing {filteredWebsiteTests.length} of {availableWebsiteTests.length} website tests
                      </span>
                    </div>

                    {availableWebsiteTests.length > 0 ? (
                      <div className="space-y-2.5">
                        {/* Folder Filter Strip */}
                        {folders.length > 0 && (
                          <div className="flex items-center gap-1.5 overflow-x-auto pb-1 no-scrollbar">
                            <button
                              type="button"
                              onClick={() => setSelectedFolderId('ALL')}
                              className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition ${
                                selectedFolderId === 'ALL'
                                  ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                                  : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                              }`}
                            >
                              All Folders ({availableWebsiteTests.length})
                            </button>
                            {folders.map((f) => {
                              const count = folderTestCounts[f.id] || 0;
                              if (count === 0) return null;
                              const activeFolder = selectedFolderId === f.id;
                              return (
                                <button
                                  key={f.id}
                                  type="button"
                                  onClick={() => setSelectedFolderId(f.id)}
                                  className={`min-h-[36px] px-3 py-1.5 rounded-xl text-xs font-bold whitespace-nowrap transition ${
                                    activeFolder
                                      ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                                      : 'bg-slate-100 dark:bg-slate-800 text-slate-700 dark:text-slate-300 hover:bg-slate-200 dark:hover:bg-slate-700'
                                  }`}
                                >
                                  📁 {f.name} ({count})
                                </button>
                              );
                            })}
                          </div>
                        )}

                        {/* Search Input */}
                        <input
                          type="text"
                          value={testSearchQuery}
                          onChange={(e) => setTestSearchQuery(e.target.value)}
                          placeholder="🔍 Search website test by name (e.g. NRTS, Sarvam, PTS, Full Syllabus)..."
                          className="w-full min-h-[42px] px-3.5 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-medium text-slate-900 dark:text-white focus:outline-none focus:ring-2 focus:ring-sky-500"
                        />

                        {/* Clean Selectable Test List */}
                        <div className="max-h-56 overflow-y-auto overscroll-contain divide-y divide-slate-100 dark:divide-slate-800/80 rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/50 dark:bg-slate-950/50">
                          {filteredWebsiteTests.map((t) => {
                            const isSelected = selectedTestId === t.id;
                            return (
                              <button
                                key={t.id}
                                type="button"
                                onClick={() => {
                                  setSelectedTestId(t.id);
                                  setSelectedSubjects([]);
                                  setUseCustomRange(false);
                                  if (fullPaperMode) {
                                    const totalQ = Math.max(1, Math.min(200, t.totalQuestions || 180));
                                    setQuestionCount(totalQ);
                                    if (!isCustomTimeTouched) {
                                      setManualDurationMinutes(
                                        Math.max(1, Math.min(240, t.durationMinutes || totalQ))
                                      );
                                    }
                                  }
                                }}
                                className={`w-full min-h-[54px] px-3.5 py-2.5 text-left flex items-center justify-between gap-3 transition ${
                                  isSelected
                                    ? 'bg-sky-500/12 dark:bg-sky-500/15'
                                    : 'hover:bg-white dark:hover:bg-slate-900'
                                }`}
                              >
                                <div className="flex items-center gap-3 min-w-0">
                                  <span
                                    className={`w-5 h-5 rounded-full flex items-center justify-center text-[11px] font-black shrink-0 border ${
                                      isSelected
                                        ? 'bg-sky-600 text-white border-sky-600'
                                        : 'border-slate-300 dark:border-slate-600 text-transparent'
                                    }`}
                                  >
                                    ✓
                                  </span>
                                  <div className="min-w-0">
                                    <div
                                      className={`text-xs sm:text-sm truncate ${
                                        isSelected
                                          ? 'font-black text-sky-900 dark:text-sky-200'
                                          : 'font-bold text-slate-800 dark:text-slate-100'
                                      }`}
                                    >
                                      {t.title}
                                    </div>
                                    <div className="text-[11px] text-slate-500 dark:text-slate-400 truncate tabular-nums">
                                      {t.totalQuestions || 180} Qs · {t.durationMinutes || 180} Min ·{' '}
                                      {t.subTitle || t.subject || 'Live CBT Paper'}
                                    </div>
                                  </div>
                                </div>
                                {isSelected && (
                                  <span className="text-[11px] font-black text-sky-700 dark:text-sky-300 shrink-0">
                                    Active Paper
                                  </span>
                                )}
                              </button>
                            );
                          })}
                        </div>
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                        {SUBJECT_OPTIONS.map((sub) => (
                          <button
                            key={sub.id}
                            type="button"
                            onClick={() => setSelectedSubject(sub.id)}
                            className={`p-3 rounded-2xl border text-left transition ${
                              selectedSubject === sub.id
                                ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950 border-slate-900'
                                : 'bg-slate-50 dark:bg-slate-950 border-slate-200 dark:border-slate-800 text-slate-800 dark:text-slate-200'
                            }`}
                          >
                            <div className="text-sm font-black">
                              {sub.icon} {sub.label}
                            </div>
                            <div className="text-[10px] opacity-75 mt-0.5">{sub.desc}</div>
                          </button>
                        ))}
                      </div>
                    )}
                  </section>

                  {/* 02. SELECT SUBJECTS & QUESTION ORDER (Distinct Semantic Color Coding per Subject) */}
                  {availableWebsiteTests.length > 0 && (
                    <section className="pt-5 border-t border-slate-200/80 dark:border-slate-800 space-y-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div>
                          <span className="text-[11px] font-black uppercase tracking-widest text-violet-600 dark:text-violet-400">
                            Step 02 · Subjects &amp; Order
                          </span>
                          <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                            Kaunse Subject Ke Questions Rahenge?
                          </h3>
                          <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                            {loadingTestInfo
                              ? 'Checking paper sections...'
                              : `${availablePoolCount} real questions available in selected pool (tap multiple subjects to combine)`}
                          </p>
                        </div>

                        {/* Segmented Order Switcher */}
                        <div className="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800">
                          <button
                            type="button"
                            onClick={() => setQuestionOrder('sequential')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                              questionOrder === 'sequential'
                                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                                : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            📋 Paper Order (Q1→QN)
                          </button>
                          <button
                            type="button"
                            onClick={() => setQuestionOrder('random')}
                            className={`px-3 py-1.5 rounded-lg text-xs font-bold transition ${
                              questionOrder === 'random'
                                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs'
                                : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            🔀 Shuffled Mix
                          </button>
                        </div>
                      </div>

                      {/* Distinct Semantic Color Toggles for All / Physics / Chemistry / Botany / Zoology */}
                      <div className="grid grid-cols-2 sm:grid-cols-5 gap-2">
                        <button
                          type="button"
                          onClick={() => setSelectedSubjects([])}
                          className={`min-h-[48px] px-3 py-2.5 rounded-xl text-xs font-black border transition flex flex-col items-center justify-center tabular-nums ${
                            selectedSubjects.length === 0
                              ? 'bg-slate-900 text-white border-slate-900 dark:bg-white dark:text-slate-950 dark:border-white shadow-sm'
                              : 'bg-slate-50 dark:bg-slate-950 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-slate-400'
                          }`}
                        >
                          <span>🌐 All Subjects</span>
                          <span className="text-[10px] font-semibold opacity-80">
                            {selectedTestInfo?.testId === selectedTestId
                              ? `${selectedTestInfo.totalQuestions} Qs`
                              : `${selectedWebsiteTest?.totalQuestions || 180} Qs`}
                          </span>
                        </button>

                        {(
                          [
                            {
                              id: 'Physics',
                              icon: '⚡',
                              label: 'Physics',
                              activeCls:
                                'bg-amber-600 text-white border-amber-500 shadow-sm',
                              idleHover: 'hover:border-amber-400',
                            },
                            {
                              id: 'Chemistry',
                              icon: '🧪',
                              label: 'Chemistry',
                              activeCls:
                                'bg-violet-600 text-white border-violet-500 shadow-sm',
                              idleHover: 'hover:border-violet-400',
                            },
                            {
                              id: 'Botany',
                              icon: '🌿',
                              label: 'Botany',
                              activeCls:
                                'bg-emerald-600 text-white border-emerald-500 shadow-sm',
                              idleHover: 'hover:border-emerald-400',
                            },
                            {
                              id: 'Zoology',
                              icon: '🦁',
                              label: 'Zoology',
                              activeCls:
                                'bg-rose-600 text-white border-rose-500 shadow-sm',
                              idleHover: 'hover:border-rose-400',
                            },
                          ] as const
                        ).map((sub) => {
                          const active = selectedSubjects.includes(sub.id);
                          const cnt =
                            selectedTestInfo?.testId === selectedTestId
                              ? selectedTestInfo.subjectCounts[sub.id]
                              : null;
                          const isEmptyInTest = cnt === 0;
                          return (
                            <button
                              key={sub.id}
                              type="button"
                              disabled={isEmptyInTest}
                              onClick={() => toggleDetailedSubject(sub.id)}
                              className={`min-h-[48px] px-3 py-2.5 rounded-xl text-xs font-black border transition flex flex-col items-center justify-center tabular-nums ${
                                active
                                  ? sub.activeCls
                                  : isEmptyInTest
                                  ? 'bg-slate-100 dark:bg-slate-900/40 text-slate-400 border-slate-200 dark:border-slate-800 opacity-45 cursor-not-allowed'
                                  : `bg-slate-50 dark:bg-slate-950 text-slate-800 dark:text-slate-200 border-slate-200 dark:border-slate-800 ${sub.idleHover}`
                              }`}
                            >
                              <span>
                                {sub.icon} {sub.label} {active ? '✓' : ''}
                              </span>
                              <span className="text-[10px] font-semibold opacity-80">
                                {cnt !== null ? `${cnt} Qs` : 'Select'}
                              </span>
                            </button>
                          );
                        })}
                      </div>

                      {/* Optional Custom Question Range (From Q# -> To Q#) */}
                      <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                        <label className="inline-flex items-center gap-2 text-xs font-bold text-slate-700 dark:text-slate-300 cursor-pointer">
                          <input
                            type="checkbox"
                            checked={useCustomRange}
                            onChange={(e) => {
                              const checked = e.target.checked;
                              setUseCustomRange(checked);
                              if (checked) {
                                const maxQ =
                                  selectedTestInfo?.testId === selectedTestId
                                    ? selectedTestInfo.totalQuestions
                                    : selectedWebsiteTest?.totalQuestions || 180;
                                setRangeStartQ(1);
                                setRangeEndQ(Math.min(45, maxQ));
                              }
                            }}
                            className="w-4 h-4 rounded text-sky-600"
                          />
                          <span>🔢 Filter by Custom Question Number Range (Q# se Q# tak)</span>
                        </label>

                        {useCustomRange && (
                          <div className="flex items-center gap-2 tabular-nums">
                            <span className="text-xs font-semibold text-slate-500">From Q</span>
                            <input
                              type="number"
                              min={1}
                              max={200}
                              value={rangeStartQ}
                              onChange={(e) =>
                                setRangeStartQ(Math.max(1, Math.min(200, Number(e.target.value) || 1)))
                              }
                              className="w-16 min-h-[36px] px-2 py-1 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-xs font-black text-center text-slate-900 dark:text-white"
                            />
                            <span className="text-xs font-semibold text-slate-500">To Q</span>
                            <input
                              type="number"
                              min={rangeStartQ}
                              max={200}
                              value={rangeEndQ}
                              onChange={(e) =>
                                setRangeEndQ(
                                  Math.max(rangeStartQ, Math.min(200, Number(e.target.value) || rangeStartQ))
                                )
                              }
                              className="w-16 min-h-[36px] px-2 py-1 rounded-lg bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-700 text-xs font-black text-center text-slate-900 dark:text-white"
                            />
                          </div>
                        )}
                      </div>
                    </section>
                  )}

                  {/* 03. QUESTION COUNT & TIMER */}
                  <section className="pt-5 border-t border-slate-200/80 dark:border-slate-800 space-y-3.5">
                    <div>
                      <span className="text-[11px] font-black uppercase tracking-widest text-emerald-600 dark:text-emerald-400">
                        Step 03 · Questions &amp; Time Limit
                      </span>
                      <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                        Kitne Questions Aur Kitna Time?
                      </h3>
                    </div>

                    <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                      {/* Left: Number of Questions */}
                      <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200/90 dark:border-slate-800 space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black uppercase tracking-wider text-slate-600 dark:text-slate-300">
                            📝 Total Questions
                          </span>
                          <span className="text-xs sm:text-sm font-black text-sky-700 dark:text-sky-300 tabular-nums">
                            {fullPaperMode
                              ? `All ${availablePoolCount} Qs (${availablePoolCount * 4} Marks)`
                              : `${Math.min(questionCount, availablePoolCount)} Qs (${Math.min(questionCount, availablePoolCount) * 4} Marks)`}
                          </span>
                        </div>

                        <div className="grid grid-cols-4 sm:grid-cols-7 gap-1.5 tabular-nums">
                          {[10, 20, 30, 45, 90, 180].map((cnt) => {
                            const activeCnt = !fullPaperMode && questionCount === cnt;
                            return (
                              <button
                                key={cnt}
                                type="button"
                                onClick={() => handleSelectQuestionCount(cnt)}
                                className={`min-h-[38px] px-2 py-1.5 rounded-xl text-xs font-black border transition ${
                                  activeCnt
                                    ? 'bg-sky-600 text-white border-sky-500 shadow-xs'
                                    : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-sky-400'
                                }`}
                              >
                                {cnt}
                              </button>
                            );
                          })}
                          <button
                            type="button"
                            onClick={() => handleSelectFullPaper(availablePoolCount)}
                            className={`min-h-[38px] px-2 py-1.5 rounded-xl text-xs font-black border transition ${
                              fullPaperMode
                                ? 'bg-sky-600 text-white border-sky-500 shadow-xs'
                                : 'bg-white dark:bg-slate-900 text-sky-700 dark:text-sky-300 border-sky-300 dark:border-sky-700'
                            }`}
                          >
                            All ({availablePoolCount})
                          </button>
                        </div>

                        <div className="flex items-center justify-between pt-1">
                          <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                            Or enter custom question count (1–200):
                          </span>
                          <input
                            type="number"
                            min={1}
                            max={200}
                            value={fullPaperMode ? availablePoolCount : questionCount}
                            onChange={(e) => handleSelectQuestionCount(Number(e.target.value) || 10)}
                            className="w-20 min-h-[36px] px-2.5 py-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-black text-center text-slate-900 dark:text-white tabular-nums"
                          />
                        </div>
                      </div>

                      {/* Right: Time Limit in Minutes */}
                      <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-200/90 dark:border-slate-800 space-y-3">
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black uppercase tracking-wider text-slate-600 dark:text-slate-300">
                            ⏱️ Battle Timer
                          </span>
                          <span className="text-xs sm:text-sm font-black text-emerald-700 dark:text-emerald-300 tabular-nums">
                            {manualDurationMinutes} Minutes
                          </span>
                        </div>

                        <div className="grid grid-cols-4 sm:grid-cols-7 gap-1.5 tabular-nums">
                          {[5, 10, 18, 30, 45, 60, 180].map((minVal) => {
                            const activeMin = manualDurationMinutes === minVal;
                            return (
                              <button
                                key={minVal}
                                type="button"
                                onClick={() => {
                                  setIsCustomTimeTouched(true);
                                  setManualDurationMinutes(minVal);
                                }}
                                className={`min-h-[38px] px-2 py-1.5 rounded-xl text-xs font-black border transition ${
                                  activeMin
                                    ? 'bg-emerald-600 text-white border-emerald-500 shadow-xs'
                                    : 'bg-white dark:bg-slate-900 text-slate-700 dark:text-slate-300 border-slate-200 dark:border-slate-800 hover:border-emerald-400'
                                }`}
                              >
                                {minVal}m
                              </button>
                            );
                          })}
                        </div>

                        <div className="flex items-center justify-between pt-1">
                          <span className="text-xs font-semibold text-slate-500 dark:text-slate-400">
                            Or set custom minutes (1–240):
                          </span>
                          <input
                            type="number"
                            min={1}
                            max={240}
                            value={manualDurationMinutes}
                            onChange={(e) => {
                              setIsCustomTimeTouched(true);
                              const v = Math.max(1, Math.min(240, Number(e.target.value) || 1));
                              setManualDurationMinutes(v);
                            }}
                            className="w-20 min-h-[36px] px-2.5 py-1 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-black text-center text-slate-900 dark:text-white tabular-nums"
                          />
                        </div>
                      </div>
                    </div>
                  </section>

                  {/* PRIMARY & SECONDARY LAUNCH ACTIONS (1 Dominant Primary CTA, 1 Outlined Secondary Action) */}
                  <div className="pt-4 border-t border-slate-200/80 dark:border-slate-800 flex flex-col sm:flex-row items-stretch sm:items-center gap-3">
                    <button
                      type="button"
                      onClick={handleCreateRoom}
                      disabled={loading}
                      className="flex-1 min-h-[50px] py-3.5 px-6 rounded-2xl bg-sky-600 hover:bg-sky-500 text-white font-black text-sm sm:text-base shadow-md shadow-sky-600/15 transition active:scale-[0.99] disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      <span>⚔️</span>
                      <span>
                        {loading
                          ? 'Creating Battle Room...'
                          : 'Create Room & Get Friend Invite Link'}
                      </span>
                    </button>

                    <button
                      type="button"
                      onClick={handleQuickRandomMatchmake}
                      disabled={loading}
                      className="sm:w-auto min-h-[50px] py-3.5 px-5 rounded-2xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 font-bold text-xs sm:text-sm transition active:scale-[0.99] disabled:opacity-50 flex items-center justify-center gap-2"
                    >
                      <span>📡</span>
                      <span>Find Random Opponent</span>
                    </button>
                  </div>
                </div>
              )}

              {/* TAB 2: JOIN FRIEND'S ROOM WITH 6-DIGIT CODE */}
              {setupTab === 'join' && (
                <div className="max-w-xl mx-auto p-5 sm:p-7 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shadow-xs space-y-5">
                  <div className="text-center space-y-1">
                    <span className="text-[11px] font-black uppercase tracking-widest text-indigo-600 dark:text-indigo-400">
                      Instant 1v1 Room Entry
                    </span>
                    <h3 className="text-lg sm:text-xl font-black text-slate-900 dark:text-white">
                      Enter Friend&apos;s 6-Digit Room Code
                    </h3>
                    <p className="text-xs text-slate-500 dark:text-slate-400">
                      Apne dost ka share kiya hua 6-digit code dalein — wahi same website test aur questions turant open honge.
                    </p>
                  </div>

                  <div>
                    <input
                      type="text"
                      inputMode="numeric"
                      maxLength={6}
                      value={joinCodeInput}
                      onChange={(e) => setJoinCodeInput(e.target.value.replace(/\D/g, ''))}
                      placeholder="849201"
                      className="w-full py-4 px-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border-2 border-indigo-400/70 dark:border-indigo-500/50 text-center text-3xl sm:text-4xl font-black tracking-[0.3em] text-slate-900 dark:text-white tabular-nums focus:outline-none focus:ring-2 focus:ring-indigo-500"
                    />
                  </div>

                  <button
                    type="button"
                    onClick={() => handleJoinRoom()}
                    disabled={loading || joinCodeInput.length !== 6}
                    className="w-full min-h-[50px] py-3.5 rounded-2xl bg-indigo-600 hover:bg-indigo-500 text-white font-black text-sm sm:text-base shadow-md transition active:scale-[0.99] disabled:opacity-50"
                  >
                    {loading ? '⏳ Joining Battle Room...' : '🚀 Join Battle Room Now'}
                  </button>

                  <div className="pt-3 border-t border-slate-200/80 dark:border-slate-800 flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
                    <span>Naya room khud banana hai?</span>
                    <button
                      type="button"
                      onClick={() => setSetupTab('create')}
                      className="font-black text-sky-600 dark:text-sky-400 hover:underline"
                    >
                      ← Switch to Create New Room
                    </button>
                  </div>
                </div>
              )}

              {/* TAB 3: COMPLETE 1v1 BATTLE TEST HISTORY */}
              {setupTab === 'history' && (
                <div className="p-4 sm:p-6 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shadow-xs space-y-5">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <span className="text-[11px] font-black uppercase tracking-widest text-emerald-600 dark:text-emerald-400">
                        1v1 Battle Log &amp; Solutions
                      </span>
                      <h3 className="text-base sm:text-lg font-black text-slate-900 dark:text-white">
                        My 1v1 Battle Test History ({battleHistory.length})
                      </h3>
                      <p className="text-xs text-slate-500 dark:text-slate-400 tabular-nums">
                        Total {historySummary.total} Battles · {historySummary.wins} Won ·{' '}
                        {historySummary.losses} Lost · {historySummary.ties} Tied · Avg Accuracy{' '}
                        {historySummary.avgAcc}%
                      </p>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                      {/* Outcome Filter Tabs */}
                      <div className="inline-flex items-center p-1 rounded-xl bg-slate-100 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 text-xs font-bold tabular-nums">
                        {(
                          [
                            { id: 'all', label: `All (${historySummary.total})` },
                            { id: 'won', label: `Won (${historySummary.wins})` },
                            { id: 'lost', label: `Lost (${historySummary.losses})` },
                            { id: 'tie', label: `Tie (${historySummary.ties})` },
                          ] as const
                        ).map((f) => (
                          <button
                            key={f.id}
                            type="button"
                            onClick={() => setHistoryFilter(f.id)}
                            className={`px-2.5 py-1 rounded-lg transition ${
                              historyFilter === f.id
                                ? 'bg-white dark:bg-slate-800 text-slate-900 dark:text-white shadow-xs font-black'
                                : 'text-slate-600 dark:text-slate-400'
                            }`}
                          >
                            {f.label}
                          </button>
                        ))}
                      </div>

                      {battleHistory.length > 0 && (
                        confirmClearHistory ? (
                          <div className="inline-flex items-center gap-1.5">
                            <button
                              type="button"
                              onClick={handleClearAllHistory}
                              className="px-2.5 py-1.5 rounded-xl bg-rose-600 text-white text-xs font-black"
                            >
                              Confirm Clear All
                            </button>
                            <button
                              type="button"
                              onClick={() => setConfirmClearHistory(false)}
                              className="px-2.5 py-1.5 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-bold"
                            >
                              Cancel
                            </button>
                          </div>
                        ) : (
                          <button
                            type="button"
                            onClick={() => setConfirmClearHistory(true)}
                            className="px-3 py-1.5 rounded-xl bg-rose-50 dark:bg-rose-950/50 text-rose-700 dark:text-rose-300 border border-rose-200 dark:border-rose-800 text-xs font-bold hover:bg-rose-100 transition"
                          >
                            🗑️ Clear History
                          </button>
                        )
                      )}
                    </div>
                  </div>

                  {filteredHistory.length === 0 ? (
                    <div className="py-12 px-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-dashed border-slate-300 dark:border-slate-800 text-center space-y-3">
                      <div className="text-3xl">⚔️</div>
                      <div className="text-sm sm:text-base font-black text-slate-800 dark:text-slate-100">
                        Abhi tak koi 1v1 Battle History nahi hai
                      </div>
                      <p className="text-xs text-slate-500 dark:text-slate-400 max-w-md mx-auto">
                        Jaise hi aap apne dost ya Ghost opponent ke saath 1v1 test complete karenge, uska poora scorecard aur question breakdown yahan save ho jayega.
                      </p>
                      <button
                        type="button"
                        onClick={() => setSetupTab('create')}
                        className="px-4 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-black"
                      >
                        ⚔️ Create Your First 1v1 Battle
                      </button>
                    </div>
                  ) : (
                    <div className="space-y-3">
                      {filteredHistory.map((item) => {
                        const isExpanded = expandedHistoryId === item.id;
                        const outcomeBadge =
                          item.outcome === 'won'
                            ? {
                                label: '🏆 WON',
                                cls: 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 border-emerald-400/40',
                              }
                            : item.outcome === 'tie'
                            ? {
                                label: '🤝 TIE',
                                cls: 'bg-amber-500/15 text-amber-700 dark:text-amber-300 border-amber-400/40',
                              }
                            : {
                                label: '⚔️ LOST',
                                cls: 'bg-rose-500/15 text-rose-700 dark:text-rose-300 border-rose-400/40',
                              };

                        return (
                          <div
                            key={item.id}
                            className="p-4 rounded-2xl bg-slate-50/90 dark:bg-slate-950/90 border border-slate-200/90 dark:border-slate-800 space-y-3"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-2">
                              <div className="min-w-0">
                                <div className="flex items-center gap-2 flex-wrap">
                                  <span
                                    className={`px-2.5 py-0.5 rounded-lg text-[11px] font-black border ${outcomeBadge.cls}`}
                                  >
                                    {outcomeBadge.label}
                                  </span>
                                  <h4 className="text-sm sm:text-base font-black text-slate-900 dark:text-white truncate">
                                    {item.testTitle}
                                  </h4>
                                </div>
                                <div className="text-[11px] font-medium text-slate-500 dark:text-slate-400 mt-0.5 tabular-nums">
                                  {formatBattleDateTime(item.playedAt)} · Room #{item.roomCode} ·{' '}
                                  {item.questionCount} Qs ({item.maxMarks} Marks) ·{' '}
                                  {item.durationMinutes}m
                                </div>
                              </div>

                              <div className="flex items-center gap-1.5 shrink-0">
                                <button
                                  type="button"
                                  onClick={() => handlePlayHistoryTest(item)}
                                  className="px-3 py-1.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-black transition"
                                  title="Create a new room with this same test"
                                >
                                  🔄 Play Again
                                </button>
                                {item.questions && item.questions.length > 0 && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      setExpandedHistoryId(isExpanded ? null : item.id)
                                    }
                                    className="px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-slate-800 dark:text-slate-200 text-xs font-bold transition"
                                  >
                                    {isExpanded ? 'Hide Qs' : `📊 Review (${item.questions.length} Qs)`}
                                  </button>
                                )}
                                <button
                                  type="button"
                                  onClick={() => handleDeleteHistoryItem(item.id)}
                                  className="w-8 h-8 rounded-xl bg-white dark:bg-slate-900 hover:bg-rose-50 dark:hover:bg-rose-950/60 border border-slate-200 dark:border-slate-800 text-slate-500 hover:text-rose-600 text-xs font-bold flex items-center justify-center transition"
                                  title="Delete this battle record"
                                >
                                  ✕
                                </button>
                              </div>
                            </div>

                            {/* Side-by-Side Score & Accuracy Strip */}
                            <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 tabular-nums">
                              <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 flex items-center justify-between">
                                <div>
                                  <div className="text-[10px] font-black uppercase text-sky-600 dark:text-sky-400">
                                    👤 {item.myName} (You)
                                  </div>
                                  <div className="text-xs font-semibold text-slate-600 dark:text-slate-400 mt-0.5">
                                    ✅ {item.myCorrect} · ❌ {item.myWrong} · ⚪ {item.myUnattempted} ·{' '}
                                    🎯 {item.myAccuracy}% · ⏱️ {item.myTimeSeconds}s
                                  </div>
                                </div>
                                <div className="text-right">
                                  <div className="text-lg sm:text-xl font-black text-slate-900 dark:text-white">
                                    {item.myScore}
                                    <span className="text-xs font-semibold text-slate-400">
                                      /{item.maxMarks}
                                    </span>
                                  </div>
                                </div>
                              </div>

                              <div className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/80 dark:border-slate-800 flex items-center justify-between">
                                <div>
                                  <div className="text-[10px] font-black uppercase text-emerald-600 dark:text-emerald-400">
                                    {item.opponentIsGhost ? '👻 ' : '⚔️ '}
                                    {item.opponentName}
                                  </div>
                                  <div className="text-xs font-semibold text-slate-600 dark:text-slate-400 mt-0.5">
                                    ✅ {item.opponentCorrect} · ❌ {item.opponentWrong} · ⚪{' '}
                                    {item.opponentUnattempted} · 🎯 {item.opponentAccuracy}% · ⏱️{' '}
                                    {item.opponentTimeSeconds}s
                                  </div>
                                </div>
                                <div className="text-right">
                                  <div className="text-lg sm:text-xl font-black text-slate-900 dark:text-white">
                                    {item.opponentScore}
                                    <span className="text-xs font-semibold text-slate-400">
                                      /{item.maxMarks}
                                    </span>
                                  </div>
                                </div>
                              </div>
                            </div>

                            {/* Expandable Per-Question Review */}
                            {isExpanded && item.questions && item.questions.length > 0 && (
                              <div className="pt-2 border-t border-slate-200 dark:border-slate-800 space-y-2 max-h-80 overflow-y-auto pr-1">
                                {item.questions.map((qSnap, qIdx) => {
                                  const myRight =
                                    Boolean(qSnap.myAnswer) &&
                                    String(qSnap.myAnswer).trim() ===
                                      String(qSnap.correctAnswer).trim();
                                  const oppRight =
                                    Boolean(qSnap.opponentAnswer) &&
                                    String(qSnap.opponentAnswer).trim() ===
                                      String(qSnap.correctAnswer).trim();
                                  return (
                                    <div
                                      key={qSnap.id || qIdx}
                                      className="p-3 rounded-xl bg-white dark:bg-slate-900 border border-slate-200/70 dark:border-slate-800 text-xs space-y-1.5"
                                    >
                                      <div className="flex items-center justify-between gap-2">
                                        <span className="font-black text-slate-900 dark:text-white">
                                          Q{qIdx + 1}. {qSnap.chapter}
                                        </span>
                                        <span className="font-bold text-emerald-700 dark:text-emerald-400">
                                          Correct: Option {formatOptionLabel(qSnap.correctAnswer)}
                                        </span>
                                      </div>
                                      <p className="text-slate-700 dark:text-slate-300 font-medium line-clamp-2">
                                        {qSnap.questionEn}
                                      </p>
                                      <div className="flex flex-wrap items-center gap-3 pt-0.5 text-[11px] font-bold tabular-nums">
                                        <span
                                          className={
                                            !qSnap.myAnswer
                                              ? 'text-slate-500'
                                              : myRight
                                              ? 'text-emerald-600 dark:text-emerald-400'
                                              : 'text-rose-600 dark:text-rose-400'
                                          }
                                        >
                                          You:{' '}
                                          {!qSnap.myAnswer
                                            ? 'Skipped'
                                            : `${formatOptionLabel(qSnap.myAnswer)} ${
                                                myRight ? '✓' : '✗'
                                              }`}{' '}
                                          ({qSnap.myTimeSeconds || 0}s)
                                        </span>
                                        <span>·</span>
                                        <span
                                          className={
                                            !qSnap.opponentAnswer
                                              ? 'text-slate-500'
                                              : oppRight
                                              ? 'text-emerald-600 dark:text-emerald-400'
                                              : 'text-rose-600 dark:text-rose-400'
                                          }
                                        >
                                          {item.opponentName}:{' '}
                                          {!qSnap.opponentAnswer
                                            ? 'Skipped'
                                            : `${formatOptionLabel(qSnap.opponentAnswer)} ${
                                                oppRight ? '✓' : '✗'
                                              }`}{' '}
                                          ({qSnap.opponentTimeSeconds || 0}s)
                                        </span>
                                      </div>
                                    </div>
                                  );
                                })}
                              </div>
                            )}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* STEP 2: WAITING LOBBY / INVITE LINK / 15s MATCHMAKING RADAR */}
          {room && room.status === 'waiting' && (
            <div className="p-5 sm:p-7 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shadow-xs text-center space-y-5">
              {isMatchmaking ? (
                <div className="space-y-2.5">
                  <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-xl bg-emerald-500/15 border border-emerald-400/40 text-emerald-700 dark:text-emerald-300 text-xs font-black animate-pulse tabular-nums">
                    📡 Searching Active NEET Opponent... ({Math.max(0, 15 - matchmakeWaitSec)}s)
                  </div>
                  <h3 className="text-xl sm:text-2xl font-black text-slate-900 dark:text-white">
                    Live Matchmaking Radar Active
                  </h3>
                  <p className="text-xs sm:text-sm text-slate-600 dark:text-slate-300 max-w-md mx-auto">
                    Agar 15 seconds me koi live student nahi milta, toh system automatically past
                    student ke real attempt ke saath <b>Ghost Opponent Battle</b> start kar dega!
                  </p>
                </div>
              ) : (
                <div className="inline-flex items-center gap-2 px-4 py-1.5 rounded-xl bg-amber-500/15 border border-amber-400/40 text-amber-700 dark:text-amber-300 text-xs font-black">
                  ⏳ Waiting for your friend to join this room...
                </div>
              )}

              <div>
                <p className="text-xs font-bold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  6-Digit Battle Room Code
                </p>
                <div className="mt-2 inline-block px-7 py-3.5 rounded-3xl bg-slate-50 dark:bg-slate-950 border-2 border-sky-400/70 text-3xl sm:text-5xl font-black tracking-[0.25em] text-sky-700 dark:text-sky-300 tabular-nums">
                  {room.roomCode}
                </div>
                <p className="mt-2 text-xs sm:text-sm font-bold text-slate-700 dark:text-slate-200 tabular-nums">
                  📄 {room.testTitle || `${room.subject} Battle`} · {room.questionCount} Questions · ⏱️{' '}
                  {Math.round(room.durationSeconds / 60)} Minutes
                </p>
                <div className="mt-3 max-w-xl mx-auto px-3.5 py-2 rounded-xl bg-slate-50 dark:bg-slate-950 border border-slate-200 dark:border-slate-800 flex items-center justify-between gap-2">
                  <a
                    href={shareUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-xs font-mono text-sky-700 dark:text-sky-300 truncate hover:underline text-left"
                    title="Click to test opening this invite link in a new tab"
                  >
                    🔗 {shareUrl}
                  </a>
                  <button
                    type="button"
                    onClick={() => {
                      setCustomOriginDraft(customShareOrigin || publicOrigin);
                      setShowCustomOriginEditor((v) => !v);
                    }}
                    className="shrink-0 px-2.5 py-1 rounded-lg bg-slate-200/70 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-[11px] font-bold"
                  >
                    🌐 Site URL
                  </button>
                </div>

                {showCustomOriginEditor && (
                  <div className="mt-2 max-w-xl mx-auto p-3 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-slate-300 dark:border-slate-800 flex flex-wrap items-center gap-2 text-left">
                    <input
                      type="text"
                      value={customOriginDraft}
                      onChange={(e) => setCustomOriginDraft(e.target.value)}
                      placeholder="https://vstest.ai.studio"
                      className="flex-1 min-w-[200px] px-3 py-1.5 rounded-xl bg-white dark:bg-slate-900 border border-slate-300 dark:border-slate-700 text-xs font-bold text-slate-900 dark:text-white outline-none"
                    />
                    <button
                      type="button"
                      onClick={handleSaveCustomOrigin}
                      className="px-3 py-1.5 rounded-xl bg-sky-600 text-white text-xs font-black"
                    >
                      Save URL
                    </button>
                    {customShareOrigin && (
                      <button
                        type="button"
                        onClick={() => {
                          setCustomOriginDraft('');
                          setCustomShareOrigin('');
                          try {
                            localStorage.removeItem(CUSTOM_SHARE_ORIGIN_KEY);
                          } catch {
                            // ignore
                          }
                          setShowCustomOriginEditor(false);
                        }}
                        className="px-2.5 py-1.5 rounded-xl bg-slate-200 dark:bg-slate-800 text-slate-700 dark:text-slate-300 text-xs font-bold"
                      >
                        Reset
                      </button>
                    )}
                  </div>
                )}

                <p className="mt-2 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
                  ✅ Direct Invite Link Ready — Aapka dost link par click karte hi seedha is room me join ho jayega!
                </p>
              </div>

              {/* Unmistakable Lobby Action Hierarchy: 1 Primary WhatsApp CTA + Crisp Neutral Secondary Actions */}
              <div className="max-w-xl mx-auto space-y-2.5">
                <a
                  href={whatsappHref}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="w-full min-h-[48px] py-3 px-5 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-black text-sm shadow-md shadow-emerald-600/15 flex items-center justify-center gap-2 transition"
                >
                  <span>📲</span>
                  <span>Share Invite Link on WhatsApp</span>
                </a>

                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <button
                    type="button"
                    onClick={handleCopyInvite}
                    className="min-h-[42px] px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-bold text-xs transition"
                  >
                    {copiedCode ? '✅ Link Copied' : '📋 Copy Link'}
                  </button>
                  <button
                    type="button"
                    onClick={handleCopyOnlyCode}
                    className="min-h-[42px] px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-bold text-xs transition tabular-nums"
                  >
                    {copiedOnlyCode ? '✅ Code Copied' : `🔑 Code ${room.roomCode}`}
                  </button>
                  <a
                    href={shareUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="min-h-[42px] px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-bold text-xs flex items-center justify-center transition"
                  >
                    🚀 Test Link
                  </a>
                  <button
                    type="button"
                    onClick={handleNativeInviteShare}
                    className="min-h-[42px] px-3 py-2 rounded-xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 font-bold text-xs transition"
                  >
                    🔗 More Share
                  </button>
                </div>
              </div>

              {/* Bottom Auxiliary Actions: Start vs Ghost Opponent OR Leave Room to Change Test */}
              <div className="pt-3 border-t border-slate-200/80 dark:border-slate-800 flex flex-wrap items-center justify-center gap-3">
                <button
                  type="button"
                  onClick={() => triggerGhostOpponentStart(room.roomCode)}
                  className="min-h-[40px] px-4 py-2 rounded-xl bg-indigo-500/12 hover:bg-indigo-500/20 border border-indigo-400/40 text-indigo-700 dark:text-indigo-300 text-xs font-black transition"
                >
                  ⚡ Friend Offline? Start Now vs Ghost Opponent
                </button>

                <button
                  type="button"
                  onClick={() => handleLeaveRoom(true)}
                  className="min-h-[40px] px-4 py-2 rounded-xl bg-rose-50 hover:bg-rose-100 dark:bg-rose-950/60 dark:hover:bg-rose-900/70 border border-rose-300/70 dark:border-rose-700/60 text-rose-700 dark:text-rose-200 text-xs font-black transition"
                >
                  🚪 Leave Room &amp; Change Test
                </button>
              </div>
            </div>
          )}

          {/* STEP 3: 5-SECOND COUNTDOWN LOBBY */}
          {room && room.status === 'countdown' && (
            <div className="p-8 rounded-3xl bg-white dark:bg-slate-900 border border-slate-200/90 dark:border-slate-800 shadow-xs text-center space-y-6">
              <div className="text-xs font-black uppercase tracking-widest text-sky-600 dark:text-sky-400">
                ⚡ ME VS MY FRIEND MATCH LOCKED! GET READY
              </div>

              <div className="flex flex-col sm:flex-row items-center justify-center gap-4 sm:gap-8">
                <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-sky-300/60 min-w-[180px]">
                  <div className="text-xs font-black text-sky-600 dark:text-sky-400">
                    YOU · {me?.rankTitle || playerStats.rankTitle}
                  </div>
                  <div className="text-lg font-black text-slate-900 dark:text-white truncate">
                    {me?.name}
                  </div>
                </div>

                <div className="w-14 h-14 rounded-2xl bg-slate-900 dark:bg-sky-500 text-white dark:text-slate-950 font-black text-xl flex items-center justify-center shadow-md">
                  VS
                </div>

                <div className="p-4 rounded-2xl bg-slate-50 dark:bg-slate-950 border border-emerald-300/60 min-w-[180px]">
                  <div className="text-xs font-black text-emerald-600 dark:text-emerald-400">
                    {opponent?.isGhost ? '👻 GHOST STUDENT' : 'MY FRIEND'} ·{' '}
                    {opponent?.rankTitle || 'Intern'}
                  </div>
                  <div className="text-lg font-black text-slate-900 dark:text-white truncate">
                    {opponent?.name || 'Friend'}
                  </div>
                </div>
              </div>

              <div className="py-2">
                <div className="text-6xl sm:text-7xl font-black text-sky-600 dark:text-sky-400 animate-bounce tabular-nums">
                  {countdownSeconds > 0 ? countdownSeconds : 'GO!'}
                </div>
                <p className="text-xs font-bold text-slate-600 dark:text-slate-300 mt-2 tabular-nums">
                  {room.testTitle || room.subject} · {room.questionCount} Questions ·{' '}
                  {Math.round(room.durationSeconds / 60)} Minutes
                </p>
              </div>

              <div>
                <button
                  type="button"
                  onClick={() => handleLeaveRoom(true)}
                  className="px-4 py-2 rounded-xl bg-rose-50 dark:bg-rose-950/60 text-rose-700 dark:text-rose-200 border border-rose-300/70 dark:border-rose-700 text-xs font-bold hover:bg-rose-100 transition"
                >
                  🚪 Leave Room
                </button>
              </div>
            </div>
          )}

          {/* STEP 4: LIVE GAMEPLAY WITH FOG-OF-WAR STATUS PILLS & QUICK REACTIONS */}
          {room && room.status === 'active' && currentQuestion && (
            <div className="space-y-4">
              {/* Top Live Battle HUD */}
              <div className="p-3.5 rounded-2xl bg-white/90 dark:bg-slate-900/90 border border-sky-200/80 dark:border-sky-500/30 shadow-xs grid grid-cols-1 md:grid-cols-12 gap-3 items-center">
                {/* Me Progress */}
                <div className="md:col-span-4 space-y-1">
                  <div className="flex items-center justify-between text-xs font-black">
                    <span className="text-sky-700 dark:text-sky-300 truncate flex items-center gap-1">
                      👤 {me?.name} (Me)
                      {(me?.currentStreak || 0) >= 2 && (
                        <span className="px-1.5 py-0.5 rounded-md bg-amber-500/20 text-amber-700 dark:text-amber-300 text-[10px]">
                          🔥 {me?.currentStreak}x
                        </span>
                      )}
                    </span>
                    <span className="text-slate-900 dark:text-white">
                      Score:{' '}
                      <span className="text-sky-600 dark:text-sky-400">{me?.score ?? 0}</span>
                    </span>
                  </div>
                  <div className="w-full h-2.5 rounded-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden">
                    <div
                      className="h-full bg-sky-500 transition-all duration-300"
                      style={{
                        width: `${Math.min(
                          100,
                          Math.round(((me?.answeredCount || 0) / room.questionCount) * 100)
                        )}%`,
                      }}
                    />
                  </div>
                  <div className="flex items-center justify-between text-[10px] font-bold text-slate-500 dark:text-slate-400">
                    <span>
                      {me?.answeredCount || 0}/{room.questionCount} Attempted
                    </span>
                    {(me?.penaltyMarks || 0) > 0 && (
                      <span className="text-rose-600 font-black">
                        ⚠️ -{me?.penaltyMarks} Penalty
                      </span>
                    )}
                  </div>
                </div>

                {/* Center Timer + Non-Distracting Quick Emoji Reactions */}
                <div className="md:col-span-4 flex flex-col items-center justify-center gap-1.5">
                  <div
                    className={`px-4 py-1 rounded-2xl border font-black text-base sm:text-lg tracking-wider ${
                      remainingSeconds <= 60
                        ? 'bg-rose-500/20 border-rose-400 text-rose-600 dark:text-rose-300 animate-pulse'
                        : 'bg-white/80 dark:bg-slate-800/80 border-sky-300/60 dark:border-sky-500/30 text-slate-900 dark:text-white'
                    }`}
                  >
                    ⏱️ {formatTimer(remainingSeconds)}
                  </div>

                  {/* Quick Emoji Reaction Bar */}
                  <div className="flex items-center gap-1">
                    {QUICK_REACTIONS.map((emoji) => (
                      <button
                        key={emoji}
                        type="button"
                        onClick={() => handleSendReaction(emoji)}
                        className="w-7 h-7 rounded-xl bg-white/70 dark:bg-slate-800/70 hover:bg-sky-500/20 border border-white/80 dark:border-slate-700 text-sm flex items-center justify-center transition active:scale-90"
                        title={`Send ${emoji} reaction`}
                      >
                        {emoji}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Friend Progress + Live Fog-of-War Status Pill */}
                <div className="md:col-span-4 space-y-1">
                  <div className="flex items-center justify-between text-xs font-black">
                    <span className="text-emerald-700 dark:text-emerald-300 truncate">
                      {opponent?.isGhost ? '👻 ' : '⚔️ '}
                      {opponent?.name || 'Friend'}
                    </span>
                    <span className="text-slate-900 dark:text-white">
                      Score:{' '}
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {opponent?.score ?? 0}
                      </span>
                    </span>
                  </div>
                  <div className="w-full h-2.5 rounded-full bg-slate-200/80 dark:bg-slate-800 overflow-hidden">
                    <div
                      className="h-full bg-emerald-500 transition-all duration-300"
                      style={{
                        width: `${Math.min(
                          100,
                          Math.round(((opponent?.answeredCount || 0) / room.questionCount) * 100)
                        )}%`,
                      }}
                    />
                  </div>
                  {/* Fog of War Live Status Pill */}
                  <div className="flex items-center justify-between text-[10px] font-black">
                    <span className="px-2 py-0.5 rounded-md bg-emerald-500/15 text-emerald-800 dark:text-emerald-200 border border-emerald-400/30 truncate">
                      {opponent?.statusText ||
                        `Q${(opponent?.currentQuestionIdx || 0) + 1}: Thinking... 🤔`}
                    </span>
                    <span className="text-slate-500 dark:text-slate-400 shrink-0">
                      {opponent?.answeredCount || 0}/{room.questionCount}
                    </span>
                  </div>
                </div>
              </div>

              {/* Question Number Strip + Full Palette Toggle + Independent Bilingual Switcher */}
              <div className="space-y-2">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5 overflow-x-auto pb-1 max-w-full flex-1">
                    <button
                      type="button"
                      onClick={() => setShowFullPalette((v) => !v)}
                      className={`px-2.5 h-8 rounded-xl text-[11px] font-black shrink-0 border transition ${
                        showFullPalette
                          ? 'bg-indigo-600 text-white border-indigo-400'
                          : 'bg-white/80 dark:bg-slate-800/80 text-indigo-700 dark:text-indigo-300 border-indigo-300/70 dark:border-indigo-500/40'
                      }`}
                    >
                      📋 {showFullPalette ? 'Hide Palette' : `All ${room.questionCount} Qs`}
                    </button>
                    {room.questions.slice(0, 45).map((q, idx) => {
                      const isAnswered = Boolean(myAnswers[q.id]);
                      const isMarked = Boolean(markedForReview[q.id]);
                      const isCurrent = idx === currentQIdx;
                      return (
                        <button
                          key={q.id || idx}
                          type="button"
                          onClick={() => {
                            setCurrentQIdx(idx);
                            void syncProgress(myAnswers, idx);
                          }}
                          className={`w-8 h-8 rounded-xl text-xs font-black transition shrink-0 border ${
                            isCurrent
                              ? 'bg-sky-600 text-white border-sky-400 ring-2 ring-sky-300'
                              : isMarked
                              ? 'bg-violet-500/25 text-violet-800 dark:text-violet-200 border-violet-400/60'
                              : isAnswered
                              ? 'bg-emerald-500/20 text-emerald-800 dark:text-emerald-200 border-emerald-400/50'
                              : 'bg-white/70 dark:bg-slate-800/70 text-slate-700 dark:text-slate-300 border-slate-300/60 dark:border-slate-700'
                          }`}
                        >
                          {idx + 1}
                        </button>
                      );
                    })}
                    {room.questions.length > 45 && !showFullPalette && (
                      <button
                        type="button"
                        onClick={() => setShowFullPalette(true)}
                        className="px-2.5 h-8 rounded-xl text-[11px] font-black shrink-0 bg-sky-500/15 text-sky-800 dark:text-sky-200 border border-sky-400/40"
                      >
                        +{room.questions.length - 45} More →
                      </button>
                    )}
                  </div>

                  {/* Independent Bilingual Mode Switcher */}
                  <div className="flex items-center gap-1 bg-white/65 dark:bg-slate-800/65 p-1 rounded-xl border border-sky-200/70 dark:border-slate-700 shrink-0">
                    {(['BOTH', 'HI', 'EN'] as const).map((m) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setLangMode(m)}
                        className={`px-2.5 py-1 rounded-lg text-[10px] font-black transition ${
                          langMode === m
                            ? 'bg-sky-600 text-white'
                            : 'text-slate-600 dark:text-slate-300'
                        }`}
                      >
                        {m === 'BOTH' ? 'HI + EN' : m === 'HI' ? 'हिंदी' : 'English'}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Collapsible Full Question Palette Grid (Real Website CBT Experience for Full 45/90/180 Qs Tests) */}
                {showFullPalette && (
                  <div className="p-3.5 rounded-2xl bg-white/95 dark:bg-slate-900/95 border border-sky-300/70 dark:border-sky-500/35 shadow-sm space-y-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-1.5 text-[10px] font-black">
                        <span className="px-2 py-0.5 rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300">
                          ✅ Answered: {Object.keys(myAnswers).length}
                        </span>
                        <span className="px-2 py-0.5 rounded-lg bg-violet-500/15 text-violet-700 dark:text-violet-300">
                          🔖 Marked: {Object.values(markedForReview).filter(Boolean).length}
                        </span>
                        <span className="px-2 py-0.5 rounded-lg bg-slate-500/15 text-slate-700 dark:text-slate-300">
                          ⚪ Left: {Math.max(0, room.questionCount - Object.keys(myAnswers).length)}
                        </span>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        {(['ALL', 'Physics', 'Chemistry', 'Botany', 'Zoology'] as const).map((sec) => (
                          <button
                            key={sec}
                            type="button"
                            onClick={() => setPaletteSectionFilter(sec)}
                            className={`px-2 py-0.5 rounded-lg text-[10px] font-black border ${
                              paletteSectionFilter === sec
                                ? 'bg-sky-600 text-white border-sky-500'
                                : 'bg-white dark:bg-slate-800 text-slate-600 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                            }`}
                          >
                            {sec}
                          </button>
                        ))}
                      </div>
                    </div>

                    <div className="grid grid-cols-8 sm:grid-cols-15 gap-1.5 max-h-52 overflow-y-auto overscroll-contain pr-1">
                      {room.questions.map((q, idx) => {
                        if (paletteSectionFilter !== 'ALL') {
                          const tag = String(q.subjectTag || '').toLowerCase();
                          const ch = String(q.chapter || '').toLowerCase();
                          const f = paletteSectionFilter.toLowerCase();
                          const matches = tag === f || ch.includes(f.slice(0, 4));
                          if (!matches) return null;
                        }
                        const isAnswered = Boolean(myAnswers[q.id]);
                        const isMarked = Boolean(markedForReview[q.id]);
                        const isCurrent = idx === currentQIdx;
                        return (
                          <button
                            key={q.id || idx}
                            type="button"
                            onClick={() => {
                              setCurrentQIdx(idx);
                              setShowFullPalette(false);
                              void syncProgress(myAnswers, idx);
                            }}
                            className={`h-8 rounded-lg text-[11px] font-black border ${
                              isCurrent
                                ? 'bg-sky-600 text-white border-sky-400 ring-2 ring-sky-300'
                                : isMarked
                                ? 'bg-violet-500/25 text-violet-800 dark:text-violet-200 border-violet-400'
                                : isAnswered
                                ? 'bg-emerald-500/20 text-emerald-800 dark:text-emerald-200 border-emerald-400/60'
                                : 'bg-white dark:bg-slate-800 text-slate-700 dark:text-slate-300 border-slate-300 dark:border-slate-700'
                            }`}
                          >
                            {idx + 1}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>

              {/* Real Website Test Question Card (Crisp Diagrams, Tap-to-Zoom, Bilingual Fallback & Clean OMR Options) */}
              {(() => {
                const activeEnImg =
                  currentQuestion.imageEn || currentQuestion.imageUrl || currentQuestion.imageHi || '';
                const activeHiImg =
                  currentQuestion.imageHi || currentQuestion.imageUrl || currentQuestion.imageEn || '';
                const hasDistinctBilingualImgs = Boolean(
                  activeEnImg && activeHiImg && activeHiImg !== activeEnImg
                );
                const cleanQEn = (currentQuestion.questionEn || '').trim();
                const cleanQHi = (currentQuestion.questionHi || '').trim();

                return (
                  <div className="p-4 sm:p-6 rounded-3xl bg-white/95 dark:bg-slate-900/90 border border-sky-200/80 dark:border-sky-500/25 shadow-sm space-y-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="px-3 py-1 rounded-xl bg-sky-500/15 border border-sky-400/30 text-sky-800 dark:text-sky-200 text-xs font-black">
                        Q{currentQIdx + 1} / {room.questionCount} •{' '}
                        {currentQuestion.chapter || room.subject}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="text-[11px] font-bold text-slate-500 dark:text-slate-400">
                          ⏱️ {questionTimesRef.current[currentQuestion.id] || questionTimes[currentQuestion.id] || 0}s
                        </span>
                        <span className="px-2 py-0.5 rounded-lg bg-emerald-500/15 text-emerald-700 dark:text-emerald-300 text-[11px] font-black">
                          +4 / -1
                        </span>
                      </div>
                    </div>

                    <div className="space-y-3">
                      {langMode === 'EN' && (
                        <div className="space-y-2">
                          {activeEnImg && (
                            <div
                              onClick={() => setZoomedImgUrl(activeEnImg)}
                              className="group relative rounded-2xl overflow-hidden border border-slate-200/90 dark:border-slate-700 bg-white p-2 cursor-zoom-in shadow-sm"
                              title="Tap to Zoom Question"
                            >
                              <img
                                src={activeEnImg}
                                alt={`Question ${currentQIdx + 1} English`}
                                className="max-w-full h-auto mx-auto"
                                loading="eager"
                              />
                              <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded-lg bg-slate-900/70 text-white text-[10px] font-bold opacity-80 group-hover:opacity-100">
                                🔍 Tap to Zoom
                              </span>
                            </div>
                          )}
                          {cleanQEn && (
                            <p className="text-sm sm:text-base font-bold text-slate-900 dark:text-white leading-relaxed whitespace-pre-line">
                              {cleanQEn}
                            </p>
                          )}
                        </div>
                      )}

                      {langMode === 'HI' && (
                        <div className="space-y-2">
                          {activeHiImg && (
                            <div
                              onClick={() => setZoomedImgUrl(activeHiImg)}
                              className="group relative rounded-2xl overflow-hidden border border-sky-200/90 dark:border-slate-700 bg-white p-2 cursor-zoom-in shadow-sm"
                              title="Tap to Zoom Question"
                            >
                              <img
                                src={activeHiImg}
                                alt={`Question ${currentQIdx + 1} Hindi`}
                                className="max-w-full h-auto mx-auto"
                                loading="eager"
                              />
                              <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded-lg bg-slate-900/70 text-white text-[10px] font-bold opacity-80 group-hover:opacity-100">
                                🔍 Tap to Zoom
                              </span>
                            </div>
                          )}
                          {(cleanQHi || (!activeHiImg && cleanQEn)) && (
                            <p className="text-sm sm:text-base font-semibold text-sky-900 dark:text-sky-200 leading-relaxed whitespace-pre-line">
                              {cleanQHi || cleanQEn}
                            </p>
                          )}
                        </div>
                      )}

                      {langMode === 'BOTH' && (
                        <div className="space-y-2.5">
                          {activeEnImg && (
                            <div
                              onClick={() => setZoomedImgUrl(activeEnImg)}
                              className="group relative rounded-2xl overflow-hidden border border-slate-200/90 dark:border-slate-700 bg-white p-2 cursor-zoom-in shadow-sm"
                              title="Tap to Zoom Question"
                            >
                              {hasDistinctBilingualImgs && (
                                <span className="inline-block mb-1 px-2 py-0.5 rounded-md bg-slate-100 text-slate-700 text-[10px] font-black">
                                  English
                                </span>
                              )}
                              <img
                                src={activeEnImg}
                                alt={`Question ${currentQIdx + 1}`}
                                className="max-w-full h-auto mx-auto"
                                loading="eager"
                              />
                              <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded-lg bg-slate-900/70 text-white text-[10px] font-bold opacity-80 group-hover:opacity-100">
                                🔍 Zoom
                              </span>
                            </div>
                          )}

                          {hasDistinctBilingualImgs && activeHiImg && (
                            <div
                              onClick={() => setZoomedImgUrl(activeHiImg)}
                              className="group relative rounded-2xl overflow-hidden border border-sky-200/90 dark:border-slate-700 bg-white p-2 cursor-zoom-in shadow-sm"
                              title="Tap to Zoom Hindi Question"
                            >
                              <span className="inline-block mb-1 px-2 py-0.5 rounded-md bg-sky-50 text-sky-700 text-[10px] font-black">
                                हिंदी
                              </span>
                              <img
                                src={activeHiImg}
                                alt={`Question ${currentQIdx + 1} Hindi`}
                                className="max-w-full h-auto mx-auto"
                                loading="eager"
                              />
                              <span className="absolute bottom-2 right-2 px-2 py-0.5 rounded-lg bg-slate-900/70 text-white text-[10px] font-bold opacity-80 group-hover:opacity-100">
                                🔍 Zoom
                              </span>
                            </div>
                          )}

                          {cleanQEn && (
                            <p className="text-sm sm:text-base font-bold text-slate-900 dark:text-white leading-relaxed whitespace-pre-line">
                              {cleanQEn}
                            </p>
                          )}
                          {cleanQHi && cleanQHi !== cleanQEn && (
                            <p className="text-sm sm:text-base font-semibold text-sky-900 dark:text-sky-200 leading-relaxed whitespace-pre-line">
                              {cleanQHi}
                            </p>
                          )}
                        </div>
                      )}
                    </div>

                    {/* OMR Options */}
                    <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5 pt-2">
                      {(currentQuestion.optionsEn && currentQuestion.optionsEn.length > 0
                        ? currentQuestion.optionsEn
                        : [
                            { id: '1', text: 'Option (1)' },
                            { id: '2', text: 'Option (2)' },
                            { id: '3', text: 'Option (3)' },
                            { id: '4', text: 'Option (4)' },
                          ]
                      ).map((optEn, optIdx) => {
                        const optHi = currentQuestion.optionsHi?.[optIdx];
                        const isSelected = myAnswers[currentQuestion.id] === optEn.id;
                        const optLabel = formatOptionLabel(optEn.id, optIdx);
                        const displayText =
                          langMode === 'HI'
                            ? optHi?.text || optEn.text
                            : langMode === 'EN'
                            ? optEn.text
                            : optHi?.text && optHi.text !== optEn.text
                            ? `${optEn.text} / ${optHi.text}`
                            : optEn.text;

                        return (
                          <button
                            key={optEn.id || optIdx}
                            type="button"
                            disabled={Boolean(me?.finished)}
                            onClick={() =>
                              handleSelectOption(currentQuestion, currentQIdx, optEn.id)
                            }
                            className={`w-full p-3.5 rounded-2xl border text-left transition flex items-center gap-3 ${
                              isSelected
                                ? 'bg-sky-600 text-white border-sky-400 shadow-md'
                                : 'bg-white/80 dark:bg-slate-800/80 hover:bg-sky-500/10 border-white/90 dark:border-slate-700 text-slate-900 dark:text-white'
                            }`}
                          >
                            <span
                              className={`w-8 h-8 rounded-xl flex items-center justify-center text-xs font-black shrink-0 ${
                                isSelected
                                  ? 'bg-white text-sky-700'
                                  : 'bg-sky-500/15 text-sky-700 dark:text-sky-300'
                              }`}
                            >
                              {optLabel}
                            </span>
                            <span className="text-xs sm:text-sm font-bold">{displayText}</span>
                          </button>
                        );
                      })}
                    </div>

                    {/* Real Website CBT Action Strip: Clear Response & Mark for Review */}
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-slate-200/70 dark:border-slate-700/60">
                      <button
                        type="button"
                        disabled={!myAnswers[currentQuestion.id] || Boolean(me?.finished)}
                        onClick={() => {
                          const nextAnswers = { ...myAnswers };
                          delete nextAnswers[currentQuestion.id];
                          setMyAnswers(nextAnswers);
                          void syncProgress(nextAnswers, currentQIdx);
                        }}
                        className="px-3 py-1.5 rounded-xl bg-white/80 dark:bg-slate-800 border border-slate-300/70 dark:border-slate-700 text-[11px] font-black text-slate-700 dark:text-slate-200 disabled:opacity-40 transition hover:bg-rose-500/10"
                      >
                        🧹 Clear Response
                      </button>

                      <button
                        type="button"
                        onClick={() =>
                          setMarkedForReview((prev) => ({
                            ...prev,
                            [currentQuestion.id]: !prev[currentQuestion.id],
                          }))
                        }
                        className={`px-3 py-1.5 rounded-xl border text-[11px] font-black transition ${
                          markedForReview[currentQuestion.id]
                            ? 'bg-violet-600 text-white border-violet-400'
                            : 'bg-violet-500/10 text-violet-800 dark:text-violet-200 border-violet-400/40 hover:bg-violet-500/20'
                        }`}
                      >
                        {markedForReview[currentQuestion.id]
                          ? '🔖 Marked for Review'
                          : '🔖 Mark for Review'}
                      </button>
                    </div>
                  </div>
                );
              })()}

              {/* Sticky Bottom Navigation & Final Submit */}
              <div className="sticky bottom-0 z-20 p-2.5 sm:p-3 rounded-2xl bg-white/95 dark:bg-slate-900/95 backdrop-blur-md border border-sky-200/80 dark:border-sky-500/30 shadow-lg flex items-center justify-between gap-2">
                <button
                  type="button"
                  disabled={currentQIdx === 0}
                  onClick={() => {
                    const prev = Math.max(0, currentQIdx - 1);
                    setCurrentQIdx(prev);
                    void syncProgress(myAnswers, prev);
                  }}
                  className="px-3.5 sm:px-4 py-2.5 rounded-xl bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 text-xs sm:text-sm font-black text-slate-700 dark:text-slate-200 disabled:opacity-40"
                >
                  ← Prev
                </button>

                <div className="flex items-center gap-2">
                  {currentQIdx < room.questionCount - 1 ? (
                    <button
                      type="button"
                      onClick={() => {
                        const nxt = Math.min(room.questionCount - 1, currentQIdx + 1);
                        setCurrentQIdx(nxt);
                        void syncProgress(myAnswers, nxt);
                      }}
                      className="px-4 sm:px-5 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs sm:text-sm font-black shadow"
                    >
                      Next →
                    </button>
                  ) : null}

                  {!me?.finished ? (
                    <button
                      type="button"
                      onClick={handleSubmitBattle}
                      className="px-4 sm:px-5 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-xs sm:text-sm font-black shadow-md"
                    >
                      🏁 Submit
                    </button>
                  ) : (
                    <span className="px-3 py-2 rounded-xl bg-amber-500/20 border border-amber-400/40 text-amber-800 dark:text-amber-200 text-xs font-black">
                      ⏳ Submitted! Waiting...
                    </span>
                  )}
                </div>
              </div>
            </div>
          )}

          {/* STEP 4B: 30-SECOND 1-QUESTION SUDDEN DEATH TIE-BREAKER ROUND */}
          {room && room.status === 'sudden_death' && room.suddenDeathQuestion && (
            <div className="p-5 sm:p-7 rounded-3xl bg-white/95 dark:bg-slate-900/95 border-2 border-amber-400/70 shadow-sm space-y-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="inline-flex items-center gap-2 px-3.5 py-1.5 rounded-xl bg-amber-500/20 border border-amber-400/50 text-amber-800 dark:text-amber-200 text-xs font-black">
                  ⚡ SUDDEN DEATH TIE-BREAKER • FIRST CORRECT ANSWER WINS!
                </div>
                <div className="px-4 py-1.5 rounded-xl bg-rose-600 text-white font-black text-sm animate-pulse">
                  ⏱️ {remainingSeconds}s Left
                </div>
              </div>

              <div className="space-y-2">
                <p className="text-sm sm:text-base font-black text-slate-900 dark:text-white leading-relaxed">
                  {room.suddenDeathQuestion.questionEn}
                </p>
                {room.suddenDeathQuestion.questionHi && (
                  <p className="text-xs sm:text-sm font-bold text-sky-900 dark:text-sky-200 leading-relaxed">
                    {room.suddenDeathQuestion.questionHi}
                  </p>
                )}
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {(room.suddenDeathQuestion.optionsEn || []).map((opt, idx) => {
                  const myAttempt = room.suddenDeathAttempts?.[playerId];
                  const isPicked = myAttempt?.optionId === opt.id;
                  return (
                    <button
                      key={opt.id || idx}
                      type="button"
                      disabled={Boolean(myAttempt)}
                      onClick={() => handleSuddenDeathOption(opt.id)}
                      className={`p-3.5 rounded-2xl border text-left font-bold text-xs sm:text-sm transition flex items-center gap-3 ${
                        isPicked
                          ? 'bg-amber-500 text-slate-950 border-amber-300 font-black'
                          : 'bg-white/80 dark:bg-slate-800/80 hover:bg-amber-500/15 border-amber-300/60 dark:border-slate-700 text-slate-900 dark:text-white'
                      }`}
                    >
                      <span className="w-7 h-7 rounded-lg bg-amber-500/20 text-amber-800 dark:text-amber-300 flex items-center justify-center font-black">
                        {formatOptionLabel(opt.id, idx)}
                      </span>
                      <span>{opt.text}</span>
                    </button>
                  );
                })}
              </div>

              {room.suddenDeathAttempts?.[playerId] && (
                <div className="p-3 rounded-2xl bg-sky-500/15 border border-sky-400/40 text-center text-xs font-black text-sky-800 dark:text-sky-200">
                  ⏳ Your Sudden Death answer is locked! Waiting for result...
                </div>
              )}
            </div>
          )}

          {/* STEP 5: WINNER BANNER, MISTAKE BOOK SYNC, DUEL BREAKDOWN & 9:16 SHARE CARD */}
          {room && room.status === 'finished' && (
            <div className="space-y-5">
              {/* Winner Banner */}
              <div className="p-5 sm:p-6 rounded-3xl bg-white/95 dark:bg-slate-900/90 border border-sky-200/80 dark:border-sky-500/35 shadow-sm text-center space-y-3">
                <div className="inline-flex items-center gap-2 px-4 py-1 rounded-xl bg-sky-500/15 border border-sky-400/30 text-sky-800 dark:text-sky-200 text-xs font-black">
                  🏁 ME VS MY FRIEND RESULT • {room.testTitle || room.subject}
                </div>

                <h3 className="text-2xl sm:text-4xl font-black text-slate-900 dark:text-white">
                  {room.winnerId === playerId
                    ? '🏆 You Won the Battle!'
                    : room.winnerId === 'tie'
                    ? '🤝 Exact Tie Battle!'
                    : `👏 ${opponent?.name || 'Friend'} Won the Battle!`}
                </h3>

                <p className="text-xs sm:text-sm font-bold text-sky-700 dark:text-sky-300">
                  {room.winReason === 'sudden_death'
                    ? '⚡ Decided by 30-Second Sudden Death NCERT Assertion-Reason Round!'
                    : room.winReason === 'speed_tiebreaker'
                    ? '⚡ Equal Marks! Winner decided by Speed Bonus (Faster Completion Time)'
                    : 'NEET +4 / -1 Official Marking Scheme'}
                </p>

                {/* Side-by-Side Player Score Comparison Cards */}
                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 pt-2 text-left">
                  {[me, opponent].map((p, idx) => {
                    if (!p) return null;
                    const isWin = room.winnerId === p.playerId;
                    return (
                      <div
                        key={p.playerId || idx}
                        className={`p-4 rounded-2xl border-2 transition ${
                          isWin
                            ? 'bg-emerald-500/15 border-emerald-400/80 shadow-lg'
                            : 'bg-white/65 dark:bg-slate-800/65 border-white/80 dark:border-slate-700'
                        }`}
                      >
                        <div className="flex items-center justify-between">
                          <span className="text-xs font-black uppercase text-sky-700 dark:text-sky-300">
                            {p.playerId === playerId
                              ? '👤 YOU (ME)'
                              : p.isGhost
                              ? '👻 GHOST OPPONENT'
                              : '⚔️ MY FRIEND'}{' '}
                            • {p.rankTitle || 'Intern'}
                          </span>
                          {isWin && (
                            <span className="px-2.5 py-0.5 rounded-lg bg-emerald-600 text-white text-[10px] font-black">
                              👑 WINNER
                            </span>
                          )}
                        </div>

                        <div className="mt-1 flex items-baseline justify-between">
                          <div className="text-lg font-black text-slate-900 dark:text-white truncate">
                            {p.name}
                          </div>
                          <div className="text-2xl sm:text-3xl font-black text-sky-600 dark:text-sky-400">
                            {p.score}{' '}
                            <span className="text-xs font-bold text-slate-500">
                              / {room.questionCount * 4}
                            </span>
                          </div>
                        </div>

                        <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                          <div className="p-2 rounded-xl bg-white/70 dark:bg-slate-900/60">
                            <div className="text-[10px] font-bold text-slate-500">Accuracy</div>
                            <div className="text-xs sm:text-sm font-black text-slate-900 dark:text-white">
                              {p.accuracy}%
                            </div>
                          </div>
                          <div className="p-2 rounded-xl bg-white/70 dark:bg-slate-900/60">
                            <div className="text-[10px] font-bold text-slate-500">Speed</div>
                            <div className="text-xs sm:text-sm font-black text-slate-900 dark:text-white">
                              {p.timeTakenSeconds}s
                            </div>
                          </div>
                          <div className="p-2 rounded-xl bg-white/70 dark:bg-slate-900/60">
                            <div className="text-[10px] font-bold text-slate-500">C / W / S</div>
                            <div className="text-xs sm:text-sm font-black text-slate-900 dark:text-white">
                              {p.correctCount}/{p.wrongCount}/{p.unattemptedCount}
                            </div>
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>

                {/* One-Click Mistake Book Sync Bar */}
                {onSyncMistakes && (
                  <div className="mt-3 p-3.5 rounded-2xl bg-white/65 dark:bg-slate-800/65 border border-sky-200/80 dark:border-slate-700 flex flex-wrap items-center justify-between gap-3 text-left">
                    <div>
                      <div className="text-xs font-black text-slate-900 dark:text-white">
                        📓 One-Click Mistake Book Sync ({wrongBattleQuestions.length} Wrong Questions)
                      </div>
                      <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                        Galat hue battle questions ko seedha apni Mistake Book me revision ke liye
                        save karein.
                      </div>
                    </div>

                    <div className="flex items-center gap-3">
                      <label className="flex items-center gap-1.5 text-[11px] font-bold text-slate-700 dark:text-slate-300 cursor-pointer">
                        <input
                          type="checkbox"
                          checked={autoSaveMistakes}
                          onChange={(e) => {
                            setAutoSaveMistakes(e.target.checked);
                            localStorage.setItem(
                              'vs_battle_autosave_mistakes',
                              e.target.checked ? '1' : '0'
                            );
                          }}
                          className="rounded text-sky-600"
                        />
                        Auto-Save
                      </label>

                      <button
                        type="button"
                        disabled={wrongBattleQuestions.length === 0 || mistakesSavedDone}
                        onClick={() => syncWrongQuestionsToMistakeBook(false)}
                        className="px-3.5 py-2 rounded-xl bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/50 text-amber-900 dark:text-amber-200 text-xs font-black transition disabled:opacity-50"
                      >
                        {mistakesSavedDone
                          ? '✅ Saved in Mistake Book'
                          : wrongBattleQuestions.length === 0
                          ? '🎉 0 Mistakes!'
                          : `📓 Save ${wrongBattleQuestions.length} to Mistake Book`}
                      </button>
                    </div>
                  </div>
                )}

                {/* Action Buttons: Instant Rematch (Primary), Leave Room & Create New, 9:16 Story Share, View History */}
                <div className="flex flex-wrap items-center justify-center gap-2.5 pt-3">
                  <button
                    type="button"
                    onClick={handleInstantRematch}
                    disabled={loading}
                    className="min-h-[46px] px-5 py-3 rounded-2xl bg-sky-600 hover:bg-sky-500 text-white font-black text-xs sm:text-sm shadow-md transition active:scale-95"
                  >
                    🔥 Instant Rematch (Same Friend)
                  </button>

                  <button
                    type="button"
                    onClick={() => handleLeaveRoom(true)}
                    className="min-h-[46px] px-5 py-3 rounded-2xl bg-slate-900 hover:bg-slate-800 dark:bg-white dark:hover:bg-slate-100 text-white dark:text-slate-950 font-black text-xs sm:text-sm shadow-sm transition"
                  >
                    🚪 Exit Room &amp; Create New Room
                  </button>

                  <button
                    type="button"
                    onClick={() => handleShare916BattleCard(false)}
                    disabled={sharingCard}
                    className="min-h-[46px] px-4 py-3 rounded-2xl bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs sm:text-sm transition"
                  >
                    {sharingCard ? '⏳ Rendering...' : '📲 Share 9:16 Story Card'}
                  </button>

                  <button
                    type="button"
                    onClick={() => handleShare916BattleCard(true)}
                    disabled={sharingCard}
                    className="min-h-[46px] px-4 py-3 rounded-2xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 font-bold text-xs sm:text-sm transition"
                  >
                    📥 Download PNG
                  </button>

                  <button
                    type="button"
                    onClick={() => {
                      handleLeaveRoom(true);
                      setSetupTab('history');
                    }}
                    className="min-h-[46px] px-4 py-3 rounded-2xl bg-slate-100 hover:bg-slate-200 dark:bg-slate-800 dark:hover:bg-slate-700 text-slate-800 dark:text-slate-100 border border-slate-300 dark:border-slate-700 font-bold text-xs sm:text-sm transition tabular-nums"
                  >
                    📜 All Test History ({battleHistory.length})
                  </button>
                </div>
              </div>

              {/* Question-by-Question Duel Breakdown (You vs Friend + Seconds + Solution) */}
              <div className="p-4 sm:p-5 rounded-3xl bg-white/95 dark:bg-slate-900/90 border border-sky-200/80 dark:border-sky-500/25 shadow-sm space-y-3">
                <div className="flex items-center justify-between">
                  <h4 className="text-sm sm:text-base font-black text-slate-900 dark:text-white">
                    📊 Question-by-Question Duel Breakdown (Me vs My Friend)
                  </h4>
                  <button
                    type="button"
                    onClick={() => setShowDuelBreakdown((v) => !v)}
                    className="text-xs font-black text-sky-700 dark:text-sky-300 underline"
                  >
                    {showDuelBreakdown ? 'Hide Breakdown' : 'Show Breakdown'}
                  </button>
                </div>

                {showDuelBreakdown && (
                  <div className="space-y-3 max-h-96 overflow-y-auto pr-1">
                    {room.questions.map((q, idx) => {
                      const myAns = me?.answers?.[q.id] ?? myAnswers[q.id];
                      const oppAns = opponent?.answers?.[q.id];
                      const myTime = me?.questionTimes?.[q.id] ?? questionTimes[q.id] ?? 0;
                      const oppTime = opponent?.questionTimes?.[q.id] ?? 0;
                      const myRight =
                        Boolean(myAns) && String(myAns).trim() === String(q.correctAnswer).trim();
                      const oppRight =
                        Boolean(oppAns) && String(oppAns).trim() === String(q.correctAnswer).trim();

                      return (
                        <div
                          key={q.id || idx}
                          className="p-3.5 rounded-2xl bg-white/75 dark:bg-slate-800/75 border border-sky-200/70 dark:border-slate-700 space-y-2.5 text-xs"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <span className="font-black text-slate-900 dark:text-white">
                              Q{idx + 1}. {q.chapter || room.subject}
                            </span>
                            <span className="px-2.5 py-0.5 rounded-lg bg-emerald-500/15 border border-emerald-400/40 font-black text-emerald-700 dark:text-emerald-300">
                              Correct Option: {formatOptionLabel(q.correctAnswer)}
                            </span>
                          </div>

                          {/* Side-by-side You vs Friend pill comparison */}
                          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                            <div
                              className={`p-2.5 rounded-xl border flex items-center justify-between ${
                                !myAns
                                  ? 'bg-slate-100/80 dark:bg-slate-900/60 border-slate-300/60'
                                  : myRight
                                  ? 'bg-emerald-500/15 border-emerald-400/50 text-emerald-900 dark:text-emerald-200'
                                  : 'bg-rose-500/15 border-rose-400/50 text-rose-900 dark:text-rose-200'
                              }`}
                            >
                              <span className="font-black">
                                👤 Me:{' '}
                                {!myAns
                                  ? 'Skipped ⚪'
                                  : `Option ${formatOptionLabel(myAns)} ${
                                      myRight ? '✅ (+4)' : '❌ (-1)'
                                    }`}
                              </span>
                              <span className="text-[11px] font-bold opacity-80">⏱️ {myTime}s</span>
                            </div>

                            <div
                              className={`p-2.5 rounded-xl border flex items-center justify-between ${
                                !oppAns
                                  ? 'bg-slate-100/80 dark:bg-slate-900/60 border-slate-300/60'
                                  : oppRight
                                  ? 'bg-emerald-500/15 border-emerald-400/50 text-emerald-900 dark:text-emerald-200'
                                  : 'bg-rose-500/15 border-rose-400/50 text-rose-900 dark:text-rose-200'
                              }`}
                            >
                              <span className="font-black">
                                ⚔️ {opponent?.name || 'Friend'}:{' '}
                                {!oppAns
                                  ? 'Skipped ⚪'
                                  : `Option ${formatOptionLabel(oppAns)} ${
                                      oppRight ? '✅ (+4)' : '❌ (-1)'
                                    }`}
                              </span>
                              <span className="text-[11px] font-bold opacity-80">
                                ⏱️ {oppTime}s
                              </span>
                            </div>
                          </div>

                          {/* Question Image or Text (supports EN/HI diagram fallback + Tap to Zoom) */}
                          {q.imageEn || q.imageHi || q.imageUrl ? (
                            <img
                              src={q.imageEn || q.imageHi || q.imageUrl || ''}
                              alt={`Q${idx + 1}`}
                              onClick={() =>
                                setZoomedImgUrl(q.imageEn || q.imageHi || q.imageUrl || null)
                              }
                              className="max-h-44 w-auto rounded-lg border border-slate-200 bg-white p-1 cursor-zoom-in"
                              loading="lazy"
                            />
                          ) : (
                            <p className="font-semibold text-slate-800 dark:text-slate-200">
                              {q.questionEn || q.questionHi}
                            </p>
                          )}

                          {/* Solution */}
                          {q.explanation?.en && (
                            <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300 bg-sky-500/10 p-2 rounded-lg">
                              {q.explanation.en.startsWith('data:image/') ||
                              q.explanation.en.startsWith('/api/store/test/') ? (
                                <img
                                  src={q.explanation.en}
                                  alt={`Solution Q${idx + 1}`}
                                  onClick={() => setZoomedImgUrl(q.explanation?.en || null)}
                                  className="max-h-40 w-auto rounded-lg border border-emerald-200 bg-white p-1 cursor-zoom-in"
                                  loading="lazy"
                                />
                              ) : (
                                <p>
                                  💡 <b>Solution:</b> {q.explanation.en}
                                </p>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          )}
          </div>
        </div>
      </div>

      {/* Tap-to-Zoom Question Diagram Lightbox */}
      {zoomedImgUrl && (
        <div
          onClick={() => setZoomedImgUrl(null)}
          className="fixed inset-0 z-[105] bg-slate-950/85 backdrop-blur-md flex items-center justify-center p-3 sm:p-6 cursor-zoom-out"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-w-4xl max-h-[90vh] bg-white rounded-2xl p-2 sm:p-4 shadow-2xl overflow-auto"
          >
            <button
              type="button"
              onClick={() => setZoomedImgUrl(null)}
              className="sticky top-1 float-right px-3 py-1 rounded-xl bg-slate-900 text-white text-xs font-black shadow"
            >
              ✕ Close
            </button>
            <img
              src={zoomedImgUrl}
              alt="Zoomed Question Diagram"
              className="max-w-full h-auto mx-auto rounded-lg"
            />
          </div>
        </div>
      )}
    </div>
  );
};
