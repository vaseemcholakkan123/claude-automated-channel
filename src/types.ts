// Shared types. Kept in one file so the whole data model is readable at a glance.

export type Day = 'mon' | 'tue' | 'wed' | 'thu' | 'fri' | 'sat' | 'sun';
export const DAYS: Day[] = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export type FormatId = 'shorts' | 'longForm';
export const FORMATS: FormatId[] = ['shorts', 'longForm'];

export type PublishMode = 'private' | 'unlisted' | 'public' | 'scheduled';
export const PUBLISH_MODES: PublishMode[] = ['private', 'unlisted', 'public', 'scheduled'];

export interface FormatProfile {
  enabled: boolean;
  width: number;
  height: number;
  fps: number;
  /** [min, max] target duration in seconds (guidance + QC warning band). */
  targetSeconds: [number, number];
}

export interface DevSlot { days: Day[]; time: string; count: number }
export interface PublishSlot { days: Day[]; times: string[] }

export interface ChannelConfig {
  id: string;
  name: string;
  enabled: boolean;
  language: string;
  timezone: string;
  niches: string[];
  audience: string;
  animationSkill: string;
  voice: {
    provider: 'elevenlabs';
    voiceId: string;
    voiceName?: string;
    modelId: string;
    settings?: Record<string, number | boolean>;
  };
  youtube: {
    channelId: string;
    publishingMode: PublishMode;
    /** Must be true before public or scheduled (= public later) uploads are allowed. */
    allowPublicPublishing: boolean;
    categoryId: string;
    madeForKids: boolean;
    containsSyntheticMedia: boolean;
    defaultTags: string[];
    uploadCaptions: boolean;
  };
  formats: Record<FormatId, FormatProfile>;
  audio: {
    targetLufs: number;
    truePeakDb: number;
    /** Optional music bed under the narration, relative to channels/<id>/assets/. */
    musicFile?: string;
    musicDb?: number;
  };
  captions: { srt: boolean; burnIn: boolean };
  quality: { maxSilenceSeconds: number; maxBlackSeconds: number; maxFreezeSeconds: number };
  schedule: {
    development: { enabled: boolean; shorts?: DevSlot; longForm?: DevSlot };
    publishing: { enabled: boolean; shorts?: PublishSlot; longForm?: PublishSlot };
    analysis: { enabled: boolean; days: Day[]; time: string };
  };
  approval: { script: boolean; video: boolean };
  learning: { enabled: boolean; autoApplyMinorChanges: boolean };
  analytics: { includeRevenue: boolean };
}

export interface FactoryConfig {
  claude: {
    auth: 'subscription' | 'api-key';
    model: string;
    maxTurns: Record<'research' | 'script' | 'animation' | 'review' | 'analysis', number>;
    timeoutMinutes: { default: number; animation: number };
    /** API-key mode only. 0 = no cap. */
    maxUsdPerDay: number;
  };
  limits: {
    maxVideosPerDay: number;
    maxConcurrentJobs: number;
    maxRetries: number;
    /** 0 = no cap. */
    elevenlabsMaxCharactersPerMonth: number;
  };
  scheduler: {
    developmentGraceHours: number;
    publishGraceMinutes: number;
    scheduledLookaheadHours: number;
    minPublishLeadMinutes: number;
    analysisGraceHours: number;
  };
}

export type JobStatus =
  | 'planned' | 'researching' | 'scripting' | 'awaiting_script_approval'
  | 'generating_audio' | 'animating' | 'rendering' | 'quality_check'
  | 'awaiting_video_approval' | 'ready' | 'uploading' | 'scheduled' | 'published' | 'failed';

export type Step = 'research' | 'script' | 'audio' | 'animation' | 'render' | 'qc' | 'publish';

export interface Idea {
  id: string;
  title: string;
  topic: string;
  format: FormatId;
  hook?: string;
  score?: number;
  experimentId?: string;
  status?: 'new' | 'used' | 'rejected';
  [k: string]: unknown;
}

export interface Job {
  id: string;
  channelId: string;
  format: FormatId;
  topic: string;
  idea?: Idea;
  createdAt: string;
  updatedAt: string;
  status: JobStatus;
  completedSteps: Step[];
  artifacts: Record<string, string>;
  error?: { step: Step | 'pipeline'; message: string; at: string };
  retries: Partial<Record<Step, number>>;
  blocked?: { reason: string; until: string };
  sessions: Partial<Record<Step, string>>;
  strategyVersion: number;
  experimentId?: string;
  /** true when any step ran with mocked providers (dry-run). Mock jobs can never be uploaded for real. */
  mock: boolean;
  mockSteps: Step[];
  approvals: { script?: { at: string; note?: string }; video?: { at: string; note?: string } };
  notes: { script?: string; video?: string };
  qc?: { technicalPass: boolean; creativePass: boolean | null; attempts: number; issues: string[] };
  schedule?: { slotKey?: string; publishAt?: string };
  youtube?: {
    videoId?: string;
    privacyStatus?: string;
    publishAt?: string;
    uploadUrl?: string;
    uploadStartedAt?: string;
    publishedAt?: string;
    captionsUploaded?: boolean;
    thumbnailUploaded?: boolean;
    warnings?: string[];
  };
  history: { at: string; status: JobStatus; note?: string }[];
}

export interface Word { w: string; s: number; e: number }
