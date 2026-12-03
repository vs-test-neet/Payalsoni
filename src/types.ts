export type TestDifficulty = 'Easy' | 'Medium' | 'Hard';

export interface CbtOption {
  id: string;
  text: string;
}

export interface CbtTableData {
  headers?: string[];
  rows?: string[][];
  headersHi?: string[];
  headersEn?: string[];
  rowsHi?: string[][];
  rowsEn?: string[][];
}

export interface CbtQuestion {
  id: number;
  originalQNum?: number;
  subjectTag?: string;
  chapter: string;
  questionHi: string;
  questionEn: string;
  optionsHi: CbtOption[];
  optionsEn: CbtOption[];
  correctAnswer: string;
  alsoCorrect?: string;
  explanation?: {
    hi?: string;
    en?: string;
  };
  hasImage?: boolean;
  imageUrl?: string | null;
  imageUrls?: string[];
  imageHi?: string;
  imageEn?: string;
  hasTable?: boolean;
  tableData?: CbtTableData;
}

export interface TestFolder {
  id: string;
  name: string;
  description?: string;
  subject?: string;
  bannerUrl?: string;
  attachmentPdfId?: string;
  attachmentPdfName?: string;
  drivePdfFileId?: string;
  driveFolderId?: string;
  driveFolderWebUrl?: string;
  parentId?: string;
  parentDriveFolderId?: string;
  order?: number;
  createdAt: number;
}

export interface CbtTestMeta {
  id: string;
  title: string;
  subTitle: string;
  chapter: string;
  subject: string;
  difficulty?: TestDifficulty;
  folderId?: string;
  folderName?: string;
  bannerUrl?: string;
  totalQuestions: number;
  maxMarks: number;
  correctMarks: number;
  negativeMarks: number;
  durationMinutes: number;
  openCount: number;
  playCount: number;
  completionCount: number;
  totalScoreSum?: number;
  highScore?: number;
  isBuiltIn?: boolean;
  assetUrl?: string;
  chunkCount?: number;
  htmlChunkCount?: number;
  scheduledAt?: number;
  isPinned?: boolean;
  pinnedAt?: number;
  attachmentPdfId?: string;
  attachmentPdfName?: string;
  isPdfOnly?: boolean;
  createdAt: number;
  updatedAt?: number;
  lastPlayedAt?: number;
  hasPlayablePaper?: boolean;
  driveFileId?: string;
  driveFileName?: string;
  driveFileSize?: number;
  drivePdfFileId?: string;
  driveSyncedAt?: number;
  storageSource?: 'local' | 'google-drive';
}

export interface GlobalAttachmentPdf {
  id: string;
  name: string;
  updatedAt: number;
}

export interface DomainRedirectConfig {
  enabled: boolean;
  targetUrl: string;
  delaySeconds: number;
  message?: string;
  updatedAt: number;
}

export interface PortalNotification {
  id: string;
  title: string;
  message: string;
  targetBatch?: string;
  testId?: string;
  testTitle?: string;
  createdAt: number;
}

export interface StudentAccount {
  id: string;
  fullName: string;
  emailOrRoll: string;
  phone?: string;
  photoUrl?: string;
  passwordHash: string;
  passwordPlain?: string;
  securityQuestion?: string;
  securityAnswer?: string;
  targetBatch: string;
  city?: string;
  loginCount?: number;
  dailyStreak?: number;
  lastStreakDate?: string;
  bookmarkedQuestionIds?: string[];
  createdAt: number;
  lastLoginAt: number;
  lastOnlineAt?: number;
  activeTestId?: string;
  activeTestTitle?: string;
  activeTestStartedAt?: number;
  lastScore?: number;
  lastMaxMarks?: number;
  lastTestTitle?: string;
  lastTestCompletedAt?: number;
}

export interface TestAttempt {
  id?: string;
  testId: string;
  testTitle: string;
  studentId?: string;
  studentEmail?: string;
  studentName: string;
  studentBatch?: string;
  score: number;
  maxMarks: number;
  correctCount: number;
  wrongCount: number;
  unattemptedCount: number;
  accuracy: number;
  timeTakenSeconds: number;
  completedAt: number;
  answers?: Record<number, string>;
  questionTimes?: Record<number, number>;
  bookmarked?: Record<number, boolean>;
}

export interface WeakLinkRescuePlan {
  diagnosisHi: string;
  diagnosisEn: string;
  weakChapters: string[];
  priorityTopics: string[];
  rescueCapsules: {
    chapter: string;
    conceptHi: string;
    conceptEn: string;
    ncertTrick: string;
  }[];
  practiceMcqs: {
    chapter: string;
    questionHi: string;
    questionEn: string;
    options: string[];
    correctOption: string;
    explanationHi: string;
    explanationEn: string;
  }[];
}

export interface MistakeNotebookItem {
  uid: string; // `${testId}_q_${question.id}`
  testId: string;
  testTitle: string;
  subject: string;
  question: CbtQuestion;
  chosenAnswer?: string;
  reason: 'wrong' | 'bookmarked' | 'both';
  savedAt: number;
}

export interface UnfinishedTestSummary {
  testId: string;
  testTitle: string;
  subject: string;
  answeredCount: number;
  totalQuestions: number;
  remainingSeconds: number;
  updatedAt: number;
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId: string | undefined;
    email: string | null | undefined;
    emailVerified: boolean | undefined;
    isAnonymous: boolean | undefined;
    tenantId: string | null | undefined;
    providerInfo: {
      providerId: string;
      displayName: string | null;
      email: string | null;
      photoUrl: string | null;
    }[];
  };
}

export type BattleSubject = 'Biology' | 'Physics' | 'Chemistry' | 'Full Syllabus';

export interface BattlePlayerStats {
  wins: number;
  losses: number;
  ties: number;
  totalBattles: number;
  currentStreak: number;
  bestStreak: number;
  rankTitle: 'Intern' | 'Junior Resident' | 'Senior Resident' | 'AIIMS Topper';
}

export interface BattlePlayerState {
  playerId: string;
  name: string;
  batch?: string;
  rankTitle?: string;
  isGhost?: boolean;
  joinedAt: number;
  answeredCount: number;
  correctCount: number;
  wrongCount: number;
  unattemptedCount: number;
  score: number;
  accuracy: number;
  currentQuestionIdx: number;
  currentStreak?: number;
  bestStreak?: number;
  statusText?: string; // Fog of War status e.g. 'Q4: Thinking...', 'Q5: Answered ✅', '3x Streak 🔥'
  tabSwitchCount?: number;
  penaltyMarks?: number;
  questionTimes?: Record<number, number>;
  rematchReady?: boolean;
  finished: boolean;
  finishedAt?: number;
  timeTakenSeconds: number;
  answers?: Record<number, string>;
}

export interface BattleReactionEvent {
  id: string;
  playerId: string;
  playerName: string;
  emoji: string;
  timestamp: number;
}

export interface BattleAlertEvent {
  id: string;
  playerId: string;
  playerName: string;
  message: string;
  timestamp: number;
}

export interface SuddenDeathAttempt {
  playerId: string;
  optionId: string;
  isCorrect: boolean;
  timeMs: number;
  answeredAt: number;
}

export interface BattleRoomState {
  roomCode: string; // 6-digit numeric code e.g. '849201'
  testId?: string;
  testTitle?: string;
  subject: BattleSubject | string;
  questionCount: number;
  durationSeconds: number; // Manually configurable duration in seconds
  status: 'waiting' | 'countdown' | 'active' | 'sudden_death' | 'finished';
  fullPaper?: boolean;
  section?: string;
  sections?: string[];
  startQ?: number;
  endQ?: number;
  questionOrder?: 'sequential' | 'random';
  isGhostMatch?: boolean;
  createdAt: number;
  updatedAt?: number;
  countdownStartedAt?: number;
  battleStartedAt?: number;
  finishedAt?: number;
  hostId: string;
  players: Record<string, BattlePlayerState>;
  playerOrder: string[];
  questions: CbtQuestion[];
  suddenDeathQuestion?: CbtQuestion;
  suddenDeathStartedAt?: number;
  suddenDeathDurationSeconds?: number;
  suddenDeathAttempts?: Record<string, SuddenDeathAttempt>;
  lastReaction?: BattleReactionEvent;
  lastAlert?: BattleAlertEvent;
  winnerId?: string | 'tie' | null;
  winReason?: 'score' | 'speed_tiebreaker' | 'sudden_death' | 'tie';
}

export interface BattleHistoryQuestionSnapshot {
  id: number;
  chapter: string;
  questionEn: string;
  questionHi?: string;
  correctAnswer: string;
  myAnswer?: string;
  opponentAnswer?: string;
  myTimeSeconds?: number;
  opponentTimeSeconds?: number;
}

export interface BattleHistoryEntry {
  id: string; // `${roomCode}_${finishedAt}`
  roomCode: string;
  testId?: string;
  testTitle: string;
  subject: string;
  questionCount: number;
  maxMarks: number;
  durationMinutes: number;
  playedAt: number;
  myName: string;
  myScore: number;
  myAccuracy: number;
  myCorrect: number;
  myWrong: number;
  myUnattempted: number;
  myTimeSeconds: number;
  opponentName: string;
  opponentIsGhost?: boolean;
  opponentScore: number;
  opponentAccuracy: number;
  opponentCorrect: number;
  opponentWrong: number;
  opponentUnattempted: number;
  opponentTimeSeconds: number;
  outcome: 'won' | 'lost' | 'tie';
  winReason?: 'score' | 'speed_tiebreaker' | 'sudden_death' | 'tie';
  questions?: BattleHistoryQuestionSnapshot[];
}
