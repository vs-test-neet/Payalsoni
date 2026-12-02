import {
  collection,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  query,
  setDoc,
  where,
  type Unsubscribe,
} from '@firebase/firestore';
import {
  db,
  isFirestoreInQuotaCooldown,
  loadTestQuestionsFromFirestore,
  noteFirestoreQuotaIfNeeded,
  runFirestoreWriteGuarded,
} from '../firebase';
import type {
  BattlePlayerState,
  BattleRoomState,
  BattleSubject,
  CbtQuestion,
} from '../types';

const LOCAL_BATTLE_ROOM_PREFIX = 'vs_local_battle_room_v1_';

function saveLocalBattleRoomFallback(room: BattleRoomState): void {
  try {
    localStorage.setItem(`${LOCAL_BATTLE_ROOM_PREFIX}${room.roomCode}`, JSON.stringify(room));
  } catch {
    // ignore localStorage quota
  }
}

function getLocalBattleRoomFallback(roomCode: string): BattleRoomState | null {
  try {
    const raw = localStorage.getItem(`${LOCAL_BATTLE_ROOM_PREFIX}${roomCode}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as BattleRoomState;
    return parsed && parsed.roomCode === roomCode ? reconcileBattleRoomClient(parsed) : null;
  } catch {
    return null;
  }
}

export type DetailedBattleSubject = 'Physics' | 'Chemistry' | 'Botany' | 'Zoology';

const SUDDEN_DEATH_BANK: CbtQuestion[] = [
  {
    id: 901,
    subjectTag: 'Biology',
    chapter: 'Sudden Death • NCERT Assertion-Reason (Human Physiology)',
    questionHi:
      'अभिकथन (A): सक्रिय ऊतकों (Active tissues) में ऑक्सीहीमोग्लोबिन से ऑक्सीजन का वियोजन तेजी से होता है।\nकारण (R): सक्रिय ऊतकों में उच्च pCO₂, उच्च H⁺ सांद्रता तथा उच्च तापमान होता है जो वियोजन वक्र को दाईं ओर मोड़ देता है।',
    questionEn:
      'Assertion (A): Dissociation of oxygen from oxyhaemoglobin occurs rapidly in metabolically active tissues.\nReason (R): High pCO₂, high H⁺ concentration, and elevated temperature in active tissues shift the oxygen dissociation curve to the right.',
    optionsHi: [
      { id: '1', text: '(A) और (R) दोनों सत्य हैं तथा (R), (A) की सही व्याख्या है।' },
      { id: '2', text: '(A) और (R) दोनों सत्य हैं परंतु (R), (A) की सही व्याख्या नहीं है।' },
      { id: '3', text: '(A) सत्य है परंतु (R) असत्य है।' },
      { id: '4', text: '(A) असत्य है परंतु (R) सत्य है।' },
    ],
    optionsEn: [
      { id: '1', text: 'Both (A) and (R) are true and (R) is the correct explanation of (A).' },
      { id: '2', text: 'Both (A) and (R) are true but (R) is NOT the correct explanation of (A).' },
      { id: '3', text: '(A) is true but (R) is false.' },
      { id: '4', text: '(A) is false but (R) is true.' },
    ],
    correctAnswer: '1',
    explanation: {
      hi: 'बोहर प्रभाव (Bohr Effect) के अनुसार ऊतकों में उच्च pCO₂ और H⁺ सांद्रता ऑक्सीहीमोग्लोबिन से O₂ मुक्त करने को प्रेरित करती है।',
      en: 'According to the Bohr Effect, high pCO₂, high H⁺, and high temperature in active tissues lower haemoglobin affinity for O₂, shifting the curve right.',
    },
  },
  {
    id: 902,
    subjectTag: 'Biology',
    chapter: 'Sudden Death • NCERT Assertion-Reason (Molecular Biology)',
    questionHi:
      'अभिकथन (A): डीएनए प्रतिकृति (DNA Replication) में एक रज्जुक पर सतत और दूसरे पर असतत संश्लेषण होता है।\nकारण (R): डीएनए-निर्भर डीएनए पॉलिमरेज़ बहुलकन को केवल एक दिशा (5\' → 3\') में ही उत्प्रेरित कर सकता है।',
    questionEn:
      'Assertion (A): During DNA replication, synthesis is continuous on one strand and discontinuous on the other strand.\nReason (R): DNA-dependent DNA polymerase catalyses polymerisation only in one direction, that is 5\' → 3\'.',
    optionsHi: [
      { id: '1', text: '(A) और (R) दोनों सत्य हैं तथा (R), (A) की सही व्याख्या है।' },
      { id: '2', text: '(A) और (R) दोनों सत्य हैं परंतु (R), (A) की सही व्याख्या नहीं है।' },
      { id: '3', text: '(A) सत्य है परंतु (R) असत्य है।' },
      { id: '4', text: '(A) असत्य है परंतु (R) सत्य है।' },
    ],
    optionsEn: [
      { id: '1', text: 'Both (A) and (R) are true and (R) is the correct explanation of (A).' },
      { id: '2', text: 'Both (A) and (R) are true but (R) is NOT the correct explanation of (A).' },
      { id: '3', text: '(A) is true but (R) is false.' },
      { id: '4', text: '(A) is false but (R) is true.' },
    ],
    correctAnswer: '1',
    explanation: {
      hi: 'चूँकि DNA पॉलिमरेज़ केवल 5\' → 3\' दिशा में ही नया रज्जुक बना सकता है, इसलिए 3\' → 5\' टेम्पलेट पर सतत और 5\' → 3\' टेम्पलेट पर असतत प्रतिकृति होती है।',
      en: 'Because DNA polymerase can polymerise nucleotides only in the 5\' → 3\' direction, the 5\' → 3\' template strand must be replicated discontinuously.',
    },
  },
];

export function inferDetailedNeetSubjectClient(
  q: CbtQuestion,
  origIdx: number,
  totalQuestions: number,
  testTitle: string,
  testSubject: string
): DetailedBattleSubject {
  const explicit = `${q.subjectTag || ''} ${q.chapter || ''}`.toLowerCase();
  if (/\bphys(ics)?\b|भौतिक/i.test(explicit)) return 'Physics';
  if (/\bchem(istry)?\b|रसायन/i.test(explicit)) return 'Chemistry';
  if (/\bbotany\b|वनस्पति/i.test(explicit)) return 'Botany';
  if (/\bzoology\b|जन्तु|प्राणी/i.test(explicit)) return 'Zoology';

  const titleMeta = `${testTitle} ${testSubject}`.toLowerCase();
  const isFullNeetPaper =
    totalQuestions >= 160 ||
    /full\s*syllabus|major|nrts|aiats|aits|fts|grand|mock|neet\s*20\d\d/i.test(titleMeta);

  if (isFullNeetPaper && totalQuestions >= 160) {
    if (origIdx < 45) return 'Physics';
    if (origIdx < 90) return 'Chemistry';
    if (origIdx < 135) return 'Botany';
    return 'Zoology';
  }

  if (totalQuestions >= 80 && totalQuestions <= 105 && /\bbio|botany|zoology/i.test(titleMeta)) {
    return origIdx < Math.ceil(totalQuestions / 2) ? 'Botany' : 'Zoology';
  }

  const text = `${q.questionEn || ''} ${q.questionHi || ''}`.toLowerCase();
  if (/\b(velocity|acceleration|electric field|magnetic|capacitor|resistor|momentum|torque|photon|wavelength|lens|mirror|ohm|volt|newton|joule)\b/.test(text)) {
    return 'Physics';
  }
  if (/\b(molarity|molality|enthalpy|entropy|hybridisation|iupac|isomer|alkane|alkene|benzene|carboxylic|oxidation|electrode|pka|ph\b|equilibrium)\b/.test(text)) {
    return 'Chemistry';
  }
  if (/\b(photosynthesis|chloroplast|xylem|phloem|angiosperm|gymnosperm|bryophyte|pteridophyte|stomata|meristem|flower|ovule|pollen|phytohormone|auxin)\b/.test(text)) {
    return 'Botany';
  }
  if (/\b(nephron|neuron|synapse|hormone|pituitary|thyroid|erythrocyte|haemoglobin|heart|ventricle|arthropoda|chordata|mollusca|spermatogenesis|placenta)\b/.test(text)) {
    return 'Zoology';
  }

  if (/phys/i.test(titleMeta) && !/chem|bio|bot|zoo/i.test(titleMeta)) return 'Physics';
  if (/chem/i.test(titleMeta) && !/phys|bio|bot|zoo/i.test(titleMeta)) return 'Chemistry';
  if (/botany/i.test(titleMeta) && !/zoology|phys|chem/i.test(titleMeta)) return 'Botany';
  if (/zoology/i.test(titleMeta) && !/botany|phys|chem/i.test(titleMeta)) return 'Zoology';

  return origIdx % 2 === 0 ? 'Botany' : 'Zoology';
}

function compactRoomForFirestore(room: BattleRoomState): string {
  let json = JSON.stringify(room);
  if (json.length <= 930000) return json;
  // Strip verbose explanations if needed to fit comfortably inside Firestore's 1MB limit
  const trimmed: BattleRoomState = {
    ...room,
    questions: (room.questions || []).map((q) => ({
      ...q,
      explanation: undefined,
    })),
  };
  json = JSON.stringify(trimmed);
  if (json.length <= 930000) return json;
  // Trim inline base64 images if still huge
  const ultraTrimmed: BattleRoomState = {
    ...trimmed,
    questions: trimmed.questions.map((q) => ({
      ...q,
      questionHi: q.questionHi?.startsWith('data:image/') ? '' : q.questionHi,
      questionEn: q.questionEn?.startsWith('data:image/') ? '' : q.questionEn,
      imageUrl: q.imageUrl?.startsWith('data:image/') ? undefined : q.imageUrl,
    })),
  };
  return JSON.stringify(ultraTrimmed);
}

export async function saveBattleRoomToFirestore(room: BattleRoomState): Promise<boolean> {
  const code = String(room.roomCode || '').trim();
  if (!/^[0-9]{6}$/.test(code)) return false;
  const now = Date.now();
  const updatedAt = Math.max(now, (room.updatedAt || 0) + 1);
  const roomToWrite: BattleRoomState = {
    ...room,
    updatedAt,
  };
  saveLocalBattleRoomFallback(roomToWrite);

  if (isFirestoreInQuotaCooldown()) {
    // Firestore daily write quota is exhausted; local fallback is saved so same-device / Express battle continues seamlessly
    return true;
  }
  try {
    const payloadJson = compactRoomForFirestore(roomToWrite);
    if (payloadJson.length > 945000) return true;

    const docData: Record<string, unknown> = {
      roomCode: code,
      status: roomToWrite.status,
      hostId: String(roomToWrite.hostId || 'host').slice(0, 128),
      createdAt: Number(roomToWrite.createdAt || now),
      updatedAt,
      payloadJson,
    };
    if (roomToWrite.testId && String(roomToWrite.testId).trim().length > 0) {
      docData.testId = String(roomToWrite.testId).trim().slice(0, 128);
    }

    await runFirestoreWriteGuarded(() => setDoc(doc(db, 'battle_rooms', code), docData), 3500);
    return true;
  } catch (err) {
    noteFirestoreQuotaIfNeeded(err);
    return true;
  }
}

export async function getBattleRoomFromFirestore(roomCode: string): Promise<BattleRoomState | null> {
  const clean = String(roomCode || '').trim().replace(/\D/g, '');
  if (!/^[0-9]{6}$/.test(clean)) return null;
  const localFallback = getLocalBattleRoomFallback(clean);
  if (isFirestoreInQuotaCooldown()) {
    return localFallback;
  }
  try {
    const snap = await getDoc(doc(db, 'battle_rooms', clean));
    if (!snap.exists()) return localFallback;
    const d = snap.data() as { payloadJson?: string; updatedAt?: number };
    if (!d?.payloadJson) return localFallback;
    const parsed = JSON.parse(d.payloadJson) as BattleRoomState;
    if (!parsed || parsed.roomCode !== clean) return localFallback;
    parsed.updatedAt = Number(d.updatedAt || parsed.updatedAt || Date.now());
    const reconciled = reconcileBattleRoomClient(parsed);
    saveLocalBattleRoomFallback(reconciled);
    return reconciled;
  } catch (err) {
    noteFirestoreQuotaIfNeeded(err);
    return localFallback;
  }
}

export function subscribeBattleRoomFirestore(
  roomCode: string,
  onUpdate: (room: BattleRoomState) => void
): Unsubscribe | null {
  const clean = String(roomCode || '').trim().replace(/\D/g, '');
  if (!/^[0-9]{6}$/.test(clean)) return null;
  if (isFirestoreInQuotaCooldown()) return null;
  try {
    return onSnapshot(
      doc(db, 'battle_rooms', clean),
      (snap) => {
        if (!snap.exists()) return;
        const d = snap.data() as { payloadJson?: string; updatedAt?: number };
        if (!d?.payloadJson) return;
        try {
          const parsed = JSON.parse(d.payloadJson) as BattleRoomState;
          if (!parsed || parsed.roomCode !== clean) return;
          parsed.updatedAt = Number(d.updatedAt || parsed.updatedAt || Date.now());
          const reconciled = reconcileBattleRoomClient(parsed);
          saveLocalBattleRoomFallback(reconciled);
          onUpdate(reconciled);
        } catch {
          // ignore malformed payload
        }
      },
      (err) => {
        noteFirestoreQuotaIfNeeded(err);
      }
    );
  } catch (err) {
    noteFirestoreQuotaIfNeeded(err);
    return null;
  }
}

export function reconcileBattleRoomClient(room: BattleRoomState): BattleRoomState {
  const now = Date.now();
  if (room.status === 'countdown' && room.battleStartedAt && now >= room.battleStartedAt) {
    room.status = 'active';
  }
  if (
    room.status === 'active' &&
    room.battleStartedAt &&
    now >= room.battleStartedAt + room.durationSeconds * 1000
  ) {
    for (const pid of room.playerOrder) {
      const p = room.players[pid];
      if (p && !p.finished) {
        p.finished = true;
        p.finishedAt = now;
        p.timeTakenSeconds = room.durationSeconds;
        p.statusText = 'Time Up ⏱️';
      }
    }
    computeWinnerOrSuddenDeathClient(room);
  }
  if (
    room.status === 'sudden_death' &&
    room.suddenDeathStartedAt &&
    now >= room.suddenDeathStartedAt + (room.suddenDeathDurationSeconds || 30) * 1000
  ) {
    finalizeSuddenDeathClient(room);
  }
  return room;
}

function scorePlayerClient(
  room: BattleRoomState,
  player: BattlePlayerState,
  answers: Record<number, string>,
  currentQuestionIdx?: number,
  timeTakenSeconds?: number,
  questionTimes?: Record<number, number>,
  lastAnsweredQIdx?: number
) {
  let correct = 0;
  let wrong = 0;
  let unattempted = 0;
  let runningStreak = 0;
  let bestStreak = player.bestStreak || 0;

  for (const q of room.questions) {
    const chosen = String(answers[q.id] || '').trim();
    if (!chosen) {
      unattempted++;
    } else if (
      chosen === String(q.correctAnswer).trim() ||
      (q.alsoCorrect && chosen === String(q.alsoCorrect).trim())
    ) {
      correct++;
      runningStreak++;
      if (runningStreak > bestStreak) bestStreak = runningStreak;
    } else {
      wrong++;
      runningStreak = 0;
    }
  }

  const answered = correct + wrong;
  const penalty = player.penaltyMarks || 0;
  player.answers = answers;
  player.answeredCount = answered;
  player.correctCount = correct;
  player.wrongCount = wrong;
  player.unattemptedCount = unattempted;
  player.score = correct * 4 - wrong * 1 - penalty;
  player.accuracy = answered > 0 ? Math.round((correct / answered) * 1000) / 10 : 0;
  player.currentStreak = runningStreak;
  player.bestStreak = bestStreak;
  if (questionTimes && typeof questionTimes === 'object') {
    player.questionTimes = questionTimes;
  }
  if (typeof currentQuestionIdx === 'number' && currentQuestionIdx >= 0) {
    player.currentQuestionIdx = currentQuestionIdx;
  }

  const qNumDisplay = (player.currentQuestionIdx ?? 0) + 1;
  if (runningStreak >= 3) {
    player.statusText = `${runningStreak}x Streak 🔥 (Q${qNumDisplay})`;
  } else if (typeof lastAnsweredQIdx === 'number' && lastAnsweredQIdx >= 0) {
    player.statusText = `Q${lastAnsweredQIdx + 1}: Answered ✅`;
  } else {
    player.statusText = `Q${qNumDisplay}: Thinking... 🤔`;
  }

  if (typeof timeTakenSeconds === 'number' && timeTakenSeconds >= 0) {
    player.timeTakenSeconds = Math.min(room.durationSeconds, Math.max(1, Math.round(timeTakenSeconds)));
  } else if (room.battleStartedAt) {
    const liveElapsed = Math.max(1, Math.floor((Date.now() - room.battleStartedAt) / 1000));
    player.timeTakenSeconds = Math.min(room.durationSeconds, liveElapsed);
  }
}

function finalizeSuddenDeathClient(room: BattleRoomState) {
  const ids = room.playerOrder.filter((pid) => Boolean(room.players[pid]));
  if (ids.length < 2) {
    room.winnerId = ids[0] || null;
    room.winReason = 'score';
    room.status = 'finished';
    room.finishedAt = Date.now();
    return;
  }
  const p1 = room.players[ids[0]];
  const p2 = room.players[ids[1]];
  const sd1 = room.suddenDeathAttempts?.[p1.playerId];
  const sd2 = room.suddenDeathAttempts?.[p2.playerId];

  if (sd1?.isCorrect && !sd2?.isCorrect) {
    p1.score += 4;
    room.winnerId = p1.playerId;
    room.winReason = 'sudden_death';
  } else if (sd2?.isCorrect && !sd1?.isCorrect) {
    p2.score += 4;
    room.winnerId = p2.playerId;
    room.winReason = 'sudden_death';
  } else if (sd1?.isCorrect && sd2?.isCorrect) {
    if (sd1.timeMs <= sd2.timeMs) {
      p1.score += 4;
      room.winnerId = p1.playerId;
    } else {
      p2.score += 4;
      room.winnerId = p2.playerId;
    }
    room.winReason = 'sudden_death';
  } else {
    const t1 = p1.timeTakenSeconds > 0 ? p1.timeTakenSeconds : room.durationSeconds;
    const t2 = p2.timeTakenSeconds > 0 ? p2.timeTakenSeconds : room.durationSeconds;
    if (t1 < t2) {
      room.winnerId = p1.playerId;
      room.winReason = 'speed_tiebreaker';
    } else if (t2 < t1) {
      room.winnerId = p2.playerId;
      room.winReason = 'speed_tiebreaker';
    } else {
      room.winnerId = 'tie';
      room.winReason = 'tie';
    }
  }
  room.status = 'finished';
  room.finishedAt = Date.now();
}

function computeWinnerOrSuddenDeathClient(room: BattleRoomState) {
  const ids = room.playerOrder.filter((pid) => Boolean(room.players[pid]));
  if (ids.length === 0) return;
  if (ids.length === 1) {
    room.winnerId = ids[0];
    room.winReason = 'score';
    room.status = 'finished';
    room.finishedAt = Date.now();
    return;
  }
  const p1 = room.players[ids[0]];
  const p2 = room.players[ids[1]];
  if (p1.score > p2.score) {
    room.winnerId = p1.playerId;
    room.winReason = 'score';
    room.status = 'finished';
    room.finishedAt = Date.now();
  } else if (p2.score > p1.score) {
    room.winnerId = p2.playerId;
    room.winReason = 'score';
    room.status = 'finished';
    room.finishedAt = Date.now();
  } else if (!room.suddenDeathQuestion) {
    const q = SUDDEN_DEATH_BANK[Math.floor(Math.random() * SUDDEN_DEATH_BANK.length)];
    room.status = 'sudden_death';
    room.suddenDeathQuestion = { ...q, id: 999 };
    room.suddenDeathStartedAt = Date.now();
    room.suddenDeathDurationSeconds = 30;
    room.suddenDeathAttempts = {};
  } else {
    finalizeSuddenDeathClient(room);
  }
}

export async function inspectTestInfoClientFallback(
  testId: string,
  testTitle = '',
  testSubject = ''
): Promise<{
  testId: string;
  totalQuestions: number;
  subjectCounts: { Physics: number; Chemistry: number; Botany: number; Zoology: number };
} | null> {
  try {
    const rawQs = await loadTestQuestionsFromFirestore(testId);
    if (!rawQs || rawQs.length === 0) return null;
    const subjectCounts = { Physics: 0, Chemistry: 0, Botany: 0, Zoology: 0 };
    rawQs.forEach((q, idx) => {
      const sub = inferDetailedNeetSubjectClient(q, idx, rawQs.length, testTitle, testSubject);
      subjectCounts[sub]++;
    });
    return {
      testId,
      totalQuestions: rawQs.length,
      subjectCounts,
    };
  } catch {
    return null;
  }
}

export async function createBattleRoomClientFallback(params: {
  playerId: string;
  playerName: string;
  playerBatch: string;
  rankTitle: string;
  subject: BattleSubject;
  questionCount: number;
  fullPaper: boolean;
  sections: string[];
  startQ?: number;
  endQ?: number;
  questionOrder: 'sequential' | 'random';
  durationMinutes: number;
  testId?: string;
  testTitle?: string;
  testSubject?: string;
  seedQuestions?: CbtQuestion[];
}): Promise<BattleRoomState> {
  let pool: CbtQuestion[] = [];
  if (params.testId) {
    const loaded = await loadTestQuestionsFromFirestore(params.testId).catch(() => []);
    if (loaded && loaded.length > 0) {
      pool = loaded.map((q, idx) => {
        const sub = inferDetailedNeetSubjectClient(
          q,
          idx,
          loaded.length,
          params.testTitle || '',
          params.testSubject || params.subject
        );
        return {
          ...q,
          originalQNum: idx + 1,
          subjectTag: sub,
          chapter: q.chapter && !/^Q\d+$/i.test(q.chapter) ? `${sub} — ${q.chapter} • Q${idx + 1}` : `${sub} • Q${idx + 1}`,
        };
      });
    }
  }
  if (pool.length === 0 && params.seedQuestions && params.seedQuestions.length > 0) {
    pool = params.seedQuestions.map((q, idx) => ({
      ...q,
      originalQNum: idx + 1,
      subjectTag: inferDetailedNeetSubjectClient(q, idx, params.seedQuestions!.length, '', params.subject),
    }));
  }

  let working = [...pool];
  if (params.startQ && params.endQ && params.startQ >= 1 && params.endQ >= params.startQ) {
    const r = working.filter((q) => {
      const qn = q.originalQNum || q.id;
      return qn >= params.startQ! && qn <= params.endQ!;
    });
    if (r.length > 0) working = r;
  }

  const activeSecs = (params.sections || [])
    .map((s) => s.toLowerCase())
    .filter((s) => s && s !== 'all');
  if (activeSecs.length > 0) {
    const sFiltered = working.filter((q) => {
      const tag = String(q.subjectTag || '').toLowerCase();
      return activeSecs.some((sec) => {
        if (sec === 'biology') return tag === 'botany' || tag === 'zoology' || tag === 'biology';
        return tag === sec;
      });
    });
    if (sFiltered.length > 0) working = sFiltered;
  }

  if (params.questionOrder === 'random') {
    for (let i = working.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = working[i];
      working[i] = working[j];
      working[j] = tmp;
    }
  }

  const targetCount = params.fullPaper
    ? working.length
    : Math.min(working.length, Math.max(1, params.questionCount || 10));
  const picked: CbtQuestion[] = working.slice(0, targetCount).map((q, idx) => ({
    ...q,
    id: idx + 1,
  }));

  if (picked.length === 0) {
    throw new Error('Selected test ke questions load nahi ho paye. Kripya koi doosra test chunein.');
  }

  const roomCode = String(Math.floor(100000 + Math.random() * 900000));
  const now = Date.now();
  const durationSeconds = Math.max(60, Math.min(240 * 60, Math.round((params.durationMinutes || 10) * 60)));

  const hostPlayer: BattlePlayerState = {
    playerId: params.playerId,
    name: params.playerName.trim().slice(0, 40) || 'Player 1',
    batch: params.playerBatch || 'NEET Aspirant',
    rankTitle: params.rankTitle || 'Intern',
    joinedAt: now,
    answeredCount: 0,
    correctCount: 0,
    wrongCount: 0,
    unattemptedCount: picked.length,
    score: 0,
    accuracy: 0,
    currentQuestionIdx: 0,
    currentStreak: 0,
    bestStreak: 0,
    statusText: 'Ready in Lobby ⚡',
    tabSwitchCount: 0,
    penaltyMarks: 0,
    questionTimes: {},
    finished: false,
    timeTakenSeconds: 0,
    answers: {},
  };

  const room: BattleRoomState = {
    roomCode,
    testId: params.testId,
    testTitle: params.testTitle,
    subject: params.testTitle || params.subject,
    questionCount: picked.length,
    durationSeconds,
    status: 'waiting',
    fullPaper: params.fullPaper,
    section: activeSecs.length === 1 ? params.sections[0] : 'ALL',
    sections: activeSecs.length > 0 ? params.sections : undefined,
    startQ: params.startQ,
    endQ: params.endQ,
    questionOrder: params.questionOrder,
    createdAt: now,
    updatedAt: now,
    hostId: params.playerId,
    players: { [params.playerId]: hostPlayer },
    playerOrder: [params.playerId],
    questions: picked,
    winnerId: null,
  };

  const saved = await saveBattleRoomToFirestore(room);
  if (!saved) {
    throw new Error('Battle room cloud par save nahi ho paya. Internet check karein.');
  }
  return room;
}

export async function joinBattleRoomClientFallback(params: {
  roomCode: string;
  playerId: string;
  playerName: string;
  playerBatch: string;
  rankTitle: string;
}): Promise<BattleRoomState> {
  const clean = String(params.roomCode || '').trim().replace(/\D/g, '');
  const room = await getBattleRoomFromFirestore(clean);
  if (!room) {
    throw new Error('Room code not found ya expire ho chuka hai. Kripya sahi 6-digit code check karein.');
  }

  const cleanName = params.playerName.trim().slice(0, 40) || 'NEET Friend';
  if (room.players[params.playerId]) {
    if (cleanName && cleanName !== 'NEET Aspirant' && cleanName !== 'Challenger') {
      room.players[params.playerId].name = cleanName;
    }
    reconcileBattleRoomClient(room);
    await saveBattleRoomToFirestore(room);
    return room;
  }

  if (room.playerOrder.length >= 2) {
    throw new Error('Is 1v1 Battle Room me pehle se 2 dost jud chuke hain!');
  }

  const now = Date.now();
  room.players[params.playerId] = {
    playerId: params.playerId,
    name: cleanName,
    batch: params.playerBatch || 'NEET Aspirant',
    rankTitle: params.rankTitle || 'Intern',
    joinedAt: now,
    answeredCount: 0,
    correctCount: 0,
    wrongCount: 0,
    unattemptedCount: room.questions.length,
    score: 0,
    accuracy: 0,
    currentQuestionIdx: 0,
    currentStreak: 0,
    bestStreak: 0,
    statusText: 'Joined! Get Ready 🔥',
    tabSwitchCount: 0,
    penaltyMarks: 0,
    questionTimes: {},
    finished: false,
    timeTakenSeconds: 0,
    answers: {},
  };
  room.playerOrder.push(params.playerId);

  if (room.playerOrder.length === 2 && room.status === 'waiting') {
    room.status = 'countdown';
    room.countdownStartedAt = now;
    room.battleStartedAt = now + 5000;
  }

  await saveBattleRoomToFirestore(room);
  return room;
}

export async function updateBattleProgressClientFallback(params: {
  roomCode: string;
  playerId: string;
  answers: Record<number, string>;
  currentQuestionIdx?: number;
  timeTakenSeconds?: number;
  questionTimes?: Record<number, number>;
  lastAnsweredQIdx?: number;
}): Promise<BattleRoomState | null> {
  const room = await getBattleRoomFromFirestore(params.roomCode);
  if (!room) return null;
  const player = room.players[params.playerId];
  if (!player) return room;
  reconcileBattleRoomClient(room);
  scorePlayerClient(
    room,
    player,
    params.answers || {},
    params.currentQuestionIdx,
    params.timeTakenSeconds,
    params.questionTimes,
    params.lastAnsweredQIdx
  );
  await saveBattleRoomToFirestore(room);
  return room;
}

export async function submitBattleClientFallback(params: {
  roomCode: string;
  playerId: string;
  answers: Record<number, string>;
  timeTakenSeconds?: number;
  questionTimes?: Record<number, number>;
}): Promise<BattleRoomState | null> {
  const room = await getBattleRoomFromFirestore(params.roomCode);
  if (!room) return null;
  const player = room.players[params.playerId];
  if (!player) return room;
  reconcileBattleRoomClient(room);
  scorePlayerClient(
    room,
    player,
    params.answers || {},
    room.questions.length - 1,
    params.timeTakenSeconds,
    params.questionTimes
  );
  player.finished = true;
  player.finishedAt = Date.now();
  player.statusText = 'Submitted 🏁';

  const allFinished =
    room.playerOrder.length >= 2 && room.playerOrder.every((pid) => room.players[pid]?.finished);
  if (allFinished || room.playerOrder.length === 1) {
    computeWinnerOrSuddenDeathClient(room);
  }
  await saveBattleRoomToFirestore(room);
  return room;
}

export async function sendReactionClientFallback(params: {
  roomCode: string;
  playerId: string;
  emoji: string;
}): Promise<BattleRoomState | null> {
  const room = await getBattleRoomFromFirestore(params.roomCode);
  if (!room || !room.players[params.playerId]) return null;
  room.lastReaction = {
    id: `rx_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    playerId: params.playerId,
    playerName: room.players[params.playerId].name,
    emoji: String(params.emoji || '🔥').slice(0, 8),
    timestamp: Date.now(),
  };
  await saveBattleRoomToFirestore(room);
  return room;
}

export async function sendTabSwitchClientFallback(params: {
  roomCode: string;
  playerId: string;
}): Promise<BattleRoomState | null> {
  const room = await getBattleRoomFromFirestore(params.roomCode);
  if (!room) return null;
  const player = room.players[params.playerId];
  if (!player || player.finished) return room;
  player.tabSwitchCount = (player.tabSwitchCount || 0) + 1;
  if (player.tabSwitchCount > 2) {
    player.penaltyMarks = (player.penaltyMarks || 0) + 2;
    player.score = player.correctCount * 4 - player.wrongCount * 1 - player.penaltyMarks;
  }
  room.lastAlert = {
    id: `al_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
    playerId: params.playerId,
    playerName: player.name,
    message:
      player.tabSwitchCount > 2
        ? `⚠️ ${player.name} left screen (${player.tabSwitchCount}x) — -2 Penalty!`
        : `⚠️ ${player.name} left battle screen (${player.tabSwitchCount}/2)`,
    timestamp: Date.now(),
  };
  await saveBattleRoomToFirestore(room);
  return room;
}

export async function submitSuddenDeathClientFallback(params: {
  roomCode: string;
  playerId: string;
  answerId: string;
}): Promise<BattleRoomState | null> {
  const room = await getBattleRoomFromFirestore(params.roomCode);
  if (!room || room.status !== 'sudden_death' || !room.suddenDeathQuestion) return room;
  if (!room.suddenDeathAttempts) room.suddenDeathAttempts = {};
  if (!room.suddenDeathAttempts[params.playerId]) {
    const isCorrect =
      String(params.answerId).trim() === String(room.suddenDeathQuestion.correctAnswer).trim();
    const now = Date.now();
    room.suddenDeathAttempts[params.playerId] = {
      playerId: params.playerId,
      optionId: String(params.answerId).trim(),
      isCorrect,
      timeMs: Math.max(100, now - (room.suddenDeathStartedAt || now)),
      answeredAt: now,
    };
    const bothDone = room.playerOrder.every((pid) => Boolean(room.suddenDeathAttempts?.[pid]));
    if (isCorrect || bothDone) {
      finalizeSuddenDeathClient(room);
    }
    await saveBattleRoomToFirestore(room);
  }
  return room;
}

export async function requestRematchClientFallback(params: {
  roomCode: string;
  playerId: string;
}): Promise<BattleRoomState | null> {
  const room = await getBattleRoomFromFirestore(params.roomCode);
  if (!room || !room.players[params.playerId]) return room;
  room.players[params.playerId].rematchReady = true;
  const bothReady =
    room.playerOrder.length >= 2 &&
    room.playerOrder.every((pid) => room.players[pid]?.rematchReady || room.players[pid]?.isGhost);

  if (bothReady) {
    const now = Date.now();
    // Reshuffle questions for fresh rematch
    const shuffled = [...room.questions];
    for (let i = shuffled.length - 1; i > 0; i--) {
      const j = Math.floor(Math.random() * (i + 1));
      const tmp = shuffled[i];
      shuffled[i] = shuffled[j];
      shuffled[j] = tmp;
    }
    room.questions = shuffled.map((q, idx) => ({ ...q, id: idx + 1 }));
    room.winnerId = null;
    room.winReason = undefined;
    room.finishedAt = undefined;
    room.suddenDeathQuestion = undefined;
    room.suddenDeathAttempts = undefined;
    room.suddenDeathStartedAt = undefined;
    for (const pid of room.playerOrder) {
      const p = room.players[pid];
      if (p) {
        p.answeredCount = 0;
        p.correctCount = 0;
        p.wrongCount = 0;
        p.unattemptedCount = room.questions.length;
        p.score = 0;
        p.accuracy = 0;
        p.currentQuestionIdx = 0;
        p.currentStreak = 0;
        p.bestStreak = 0;
        p.statusText = 'Rematch Ready 🔥';
        p.tabSwitchCount = 0;
        p.penaltyMarks = 0;
        p.questionTimes = {};
        p.rematchReady = false;
        p.finished = false;
        p.finishedAt = undefined;
        p.timeTakenSeconds = 0;
        p.answers = {};
      }
    }
    room.status = 'countdown';
    room.countdownStartedAt = now;
    room.battleStartedAt = now + 5000;
  }
  await saveBattleRoomToFirestore(room);
  return room;
}

export async function quickMatchmakeClientFallback(params: {
  playerId: string;
  playerName: string;
  playerBatch: string;
  rankTitle: string;
  subject: BattleSubject;
  questionCount: number;
  fullPaper: boolean;
  sections: string[];
  startQ?: number;
  endQ?: number;
  questionOrder: 'sequential' | 'random';
  durationMinutes: number;
  testId?: string;
  testTitle?: string;
  testSubject?: string;
  seedQuestions?: CbtQuestion[];
}): Promise<BattleRoomState> {
  if (!isFirestoreInQuotaCooldown()) {
    try {
      const snap = await getDocs(
        query(collection(db, 'battle_rooms'), where('status', '==', 'waiting'))
      );
      const cutoff = Date.now() - 10 * 60 * 1000;
      for (const docSnap of snap.docs) {
        const d = docSnap.data() as { payloadJson?: string; createdAt?: number };
        if (!d?.payloadJson || (d.createdAt && d.createdAt < cutoff)) continue;
        try {
          const candidate = JSON.parse(d.payloadJson) as BattleRoomState;
          if (
            candidate &&
            candidate.status === 'waiting' &&
            candidate.playerOrder.length === 1 &&
            !candidate.players[params.playerId]
          ) {
            return await joinBattleRoomClientFallback({
              roomCode: candidate.roomCode,
              playerId: params.playerId,
              playerName: params.playerName,
              playerBatch: params.playerBatch,
              rankTitle: params.rankTitle,
            });
          }
        } catch {
          // ignore malformed candidate
        }
      }
    } catch (err) {
      noteFirestoreQuotaIfNeeded(err);
    }
  }
  return createBattleRoomClientFallback(params);
}
