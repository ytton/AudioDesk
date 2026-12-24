export type PageId = "home" | "library" | "speech" | "voicelab" | "voices" | "sfx" | "audio" | "music" | "lora" | "davinci" | "models" | "settings";
export type SpeechMode = "tts" | "clone" | "design";
export type AudioTool = "asr" | "vc" | "separate" | "enhance" | "align";
export type ModelOperation = SpeechMode | AudioTool | "music" | "sfx";
export type TaskKind =
  | "tts"
  | "clone"
  | "design"
  | "sfx"
  | "asr"
  | "vc"
  | "separate"
  | "enhance"
  | "align"
  | "music"
  | "davinci"
  | "download"
  | "engine";
export type TaskStatus =
  | "queued"
  | "loading"
  | "running"
  | "saving"
  | "pausing"
  | "cancelling"
  | "paused"
  | "completed"
  | "failed"
  | "cancelled"
  | "interrupted";

export interface WindowState {
  x: number | null;
  y: number | null;
  width: number;
  height: number;
  maximized: boolean;
}

export interface Settings {
  schemaVersion: number;
  autoStart: boolean;
  silentStart: boolean;
  closeToTray: boolean;
  notifyOnComplete: boolean;
  lastPage: PageId;
  lastSpeechMode: SpeechMode;
  lastAudioTool: AudioTool;
  closeHintShown: boolean;
  preferChinaMirror?: boolean;
  autoCheckUpdate?: boolean;
  configWarning?: string | null;
  modelDefaults: Partial<Record<ModelOperation, string>>;
  window: WindowState;
  engine: {
    installRoot: string;
    activeVersionDir: string;
    backend: string;
    lastCheckAt: string | null;
    lastCheckTag: string | null;
    lastCheckError: string | null;
  };
  paths: {
    modelsRoot: string;
    resultsDir: string;
    voiceDir: string;
  };
  runtime: {
    autoStartService: boolean;
    idleUnload: string;
    port: number;
    host: string;
    device: number;
    threads: number;
    maxLoadedModels: number;
    lazyLoad: boolean;
  };
  ai: AiSettings;
  mcp: McpSettings;
}

export interface AiSettings {
  baseUrl: string;
  apiKey: string;
  model: string;
  maxContextTokens: number;
  maxOutputTokens: number;
  vision: boolean;
  toolsEnabled: boolean;
  thinkingDisplay: "hidden" | "collapsed" | "inline";
  reasoningLevel: "none" | "off" | "low" | "medium" | "high";
  reasoningParam: "effort" | "thinking" | "budget";
  providerMode?: "auto" | "local" | "external";
  localModelId?: string;
  localCustomGguf?: string;
  localBackend?: string;
  localIdleUnloadSec?: number;
}

export interface LocalLlmPreset {
  id: string;
  name: string;
  repo: string;
  filename: string;
  sizeBytes: number;
  recommended: boolean;
  note: string;
  tags: string[];
  installed: boolean;
  localPath: string;
  downloadUrl: string;
}

export interface LocalLlmStatus {
  ready: boolean;
  runtimeInstalled: boolean;
  runtimeDir: string;
  serverExe: string;
  runtimeVersion: string;
  running: boolean;
  healthy: boolean;
  port: number | null;
  pid: number | null;
  activeModelId: string;
  activeModelPath: string;
  backend: string;
  presets: LocalLlmPreset[];
  lastError: string | null;
}

export interface LocalLlmEndpoint {
  baseUrl: string;
  apiKey: string;
  model: string;
  port: number;
  pid: number | null;
  backend: string;
  contextTokens?: number;
}

export interface McpSettings {
  enabled: boolean;
  port: number;
  host: string;
  accessToken: string;
}

export interface McpTunnelStatus {
  phase: "stopped" | "downloading" | "starting" | "running" | "failed";
  url: string | null;
  error: string | null;
  downloadedBytes: number;
  totalBytes: number | null;
}

export interface AppUpdateInfo {
  version: string;
  currentVersion: string;
  notes: string;
  publishedAt: string | null;
  downloaded: boolean;
}

export interface ServiceStatus {
  lifecycle: string;
  healthy: boolean;
  pid: number | null;
  port: number;
  host: string;
  backend: string;
  loadedModels: number;
  uiManagement: boolean;
  owned: boolean;
  version: string;
  lastError: string | null;
  logPath: string;
}

export interface EngineProbe {
  path: string;
  serverExe: string;
  version: string;
  hasUiManagement: boolean;
  hasModelManagerCli: boolean;
  hasModelSpecs: boolean;
  helpExcerpt: string;
}

export interface EngineAsset {
  name: string;
  url: string;
  size: number;
  platform: string;
  arch: string;
  variant: string;
}

export interface EngineRelease {
  tag: string;
  name: string;
  publishedAt: string;
  prerelease: boolean;
  assets: EngineAsset[];
}

export interface HardwareInfo {
  arch: string;
  os: string;
  cpu: string;
  cpuCores: number;
  memoryBytes: number;
  gpus: { name: string; vendor: string; dedicatedBytes: number; nvidia: boolean }[];
  recommendedBackend: string;
  recommendedAssetHint: string;
  cudaDriver: string | null;
}

export interface ResourceSample {
  appRssBytes: number;
  engineRssBytes: number | null;
  enginePid: number | null;
  gpuMemoryUsedBytes: number | null;
  gpuName: string | null;
  gpuMemoryScope?: string;
  gpuProcessBytes?: number | null;
  gpuNote?: string;
}

export interface VoiceTake {
  /** 语种标识，如 `zh` / `ja` / `en` / `ko` / `yue`；空字符串表示默认/未指定（兼容老数据）。 */
  language?: string;
  /** 语气名，如「平静」「生气」。同一音色内 `(language, tone)` 唯一。 */
  tone: string;
  /** 该语气音频的绝对路径。代表段指向 `{id}.wav`。 */
  wavPath: string;
  /** 这段录音实际说出的文字。 */
  promptText: string;
  /** 是否为代表段（普通播放器可见的那一段）。 */
  primary: boolean;
  durationSec: number | null;
}

export interface VoiceEntry {
  id: string;
  displayName: string;
  wavPath: string;
  promptText: string;
  tags: string[];
  durationSec: number | null;
  updatedAt: string;
  owned: boolean;
  /** 多语种×多语气 take；没有清单时是只有一个代表段的单元素数组。 */
  takes: VoiceTake[];
}

/** 音色制作页里待落库的一段录音（尚未写盘）。 */
export interface CardTakeDraft {
  /** 本地临时 id，仅用于列表渲染与增删。 */
  key: string;
  /** 语种标识，如 `zh` / `ja` / `en`；空表示默认。 */
  language?: string;
  /** 音频绝对路径。 */
  source: string;
  /** 展示用文件名。 */
  name: string;
  /** 语气名，如「平静」。 */
  tone: string;
  /** 这段录音实际说出的文字。 */
  promptText: string;
  /** 从转录任务填入后标记，避免用户误以为已校对。 */
  transcribed?: boolean;
  /** 录音时长（秒），仅用于界面显示与总时长统计。 */
  durationSec?: number | null;
}

export interface VoicePackageTake {
  language?: string;
  tone: string;
  promptText: string;
  file: string;
  primary: boolean;
}

export interface VoicePackageManifest {
  formatVersion: number;
  id: string;
  displayName: string;
  tags: string[];
  takes: VoicePackageTake[];
}

export interface ImportedVoice {
  id: string;
  displayName: string;
  takeCount: number;
}

export interface ParamSpec {
  name: string;
  type?: string;
  description?: string;
  required?: boolean;
  default?: unknown;
  min?: number;
  max?: number;
  values?: string[];
  preset?: string;
}

export interface ModelPackage {
  id: string;
  display_name?: string;
  default?: boolean;
  format?: string;
  precision?: string;
  target_directory: string;
  files: string[];
  strip_prefix?: string;
  download?: {
    kind?: string;
    repo?: string;
    revision?: string;
    gated?: boolean;
    reason?: string;
    /** Per-file download URLs for packages assembled from multiple upstream projects. */
    files?: Record<string, string>;
    /** Prevent the built-in downloader from handling very large packages. */
    manual_only?: boolean;
    size_bytes?: number;
  };
  dependencies?: string[];
}

export interface MusicStyleAnalysis {
  style: string;
  genre: string;
  caption: string;
  bpm?: number | null;
  key?: string | null;
  signature?: string | null;
}

/** GGUF 头部里能读到的模型身份信息（微调模型导入靠它自动认家族）。 */
export interface GgufInfo {
  family: string;
  precision: string;
  sourceFormat: string;
  name: string;
  tensors: number;
  version: number;
  specVersion: number;
}

export interface ModelFamily {
  family: string;
  display_name: string;
  description: string;
  category: string;
  status: string;
  tasks: string[];
  modes: string[];
  languages: string[];
  capabilities: Record<string, string[] | boolean | undefined>;
  options: { request: ParamSpec[]; session: ParamSpec[]; load: ParamSpec[] };
  packages: ModelPackage[];
  builtin_voices: string[];
  default_voice: string;
  recommended_package: string;
  /** 除文字外还要参考素材，音乐 / 音效创作页不列（见 engineCatalog） */
  needs_extra_input?: boolean;
}

export interface AppTask {
  id: string;
  kind: TaskKind;
  title: string;
  status: TaskStatus;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  elapsedMs?: number;
  error?: string;
  cancelRequested?: boolean;
  pauseRequested?: boolean;
  downloadMessage?: string;
  downloadPercent?: number;
  snapshot: Record<string, unknown>;
  resultPath?: string;
  resultDir?: string;
  manifestPath?: string;
  audioUrl?: string;
  textResult?: string;
  wallMs?: string;
  rtf?: string;
  pendingDir?: string;
  saveError?: string;
  historyError?: string;
  tracks?: { name: string; path: string; url: string }[];
  /** 结果卡片里的补充明细（音乐结构分析用） */
  detail?: string[];
  /** 音乐播放器的同步歌词缓存（含精准对齐或 LRC 时间轴及微调偏移） */
  lyricSync?: SyncedLyricsData;
  /** 后处理（如 MOSS 歌词时间线或中文翻译）的非致命警告；任务主体仍算成功 */
  warnings?: string[];
  /** 声音设计任务自动保存到音色库后返回的音色 ID */
  savedVoiceId?: string;
  /** 收藏的作品：不会被批量清理，也不受历史条数上限影响 */
  favorite?: boolean;
}

export interface SyncedLyricLine {
  id: string;
  text: string;
  translation?: string;
  section?: string;
  start: number;
  end: number;
  matched?: boolean;
}

export type LyricSyncSource = "lrc" | "aligned" | "asr" | "score" | "estimated";

export interface SyncedLyricsData {
  source: LyricSyncSource;
  lines: SyncedLyricLine[];
  offsetSec?: number;
  model?: string;
  translationModel?: string;
  updatedAt?: string;
}

export interface ReusePayload {
  page: PageId;
  mode?: SpeechMode;
  tool?: AudioTool;
  snapshot: Record<string, unknown>;
  /** 只带入 snapshot 里给出的字段，其余草稿保持不变（首页快速开始、「发送到…」用） */
  prefill?: boolean;
}

export interface CommandError {
  category: "operational" | "fault" | "cancelled" | string;
  code: string;
  message: string;
  operation: string;
  details?: string | null;
}

export interface ProxyJson {
  status: number;
  json?: unknown;
  text?: string | null;
  headers: Record<string, string>;
}

export type LoraRole = "ar" | "nar" | "generic";

export interface LoraEntry {
  id: string;
  name: string;
  fileName: string;
  path: string;
  role: LoraRole;
  family: string;
  sizeBytes: number;
  updatedAt: string;
  pairGroup: string | null;
  trigger: string | null;
}

export interface LoraPair {
  group: string;
  name: string;
  trigger: string;
  arPath: string;
  narPath: string;
  updatedAt: string;
}

export interface LoraInventory {
  dir: string;
  items: LoraEntry[];
  pairs: LoraPair[];
}

export interface LoraTrainRecipe {
  preset: "fast" | "balanced" | "thorough" | "custom";
  adapter: "lokr" | "lora";
  steps: number;
  saveEvery: number;
  gradAccum: number;
  rank: number;
  alpha: number;
  lokrDim: number;
  lokrFactor: number;
  learningRate: number;
  seed: number;
}

export interface LoraTrainRequest {
  name: string;
  datasetDir: string;
  trigger: string;
  recipe: LoraTrainRecipe;
  resumeRunDir?: string | null;
}

export interface DatasetTrack {
  fileName: string;
  stem: string;
  audioPath: string;
  sizeBytes: number;
  durationSec: number | null;
  style: string;
  genre: string;
  bpm: string;
  key: string;
  signature: string;
  lyrics: string;
  instrumental: boolean;
  hasSidecar: boolean;
  hasLrc: boolean;
}

export interface SidecarSaveInput {
  style: string;
  genre?: string;
  bpm?: string;
  key?: string;
  signature?: string;
  lyrics: string;
  instrumental: boolean;
}

export interface TrainingStepPoint {
  step: number;
  arCe: number;
  arKl: number;
  narMse: number;
  loss: number;
  stepMs: number | null;
}

export interface TrainingCheckpointInfo {
  step: number;
  arPath: string;
  narPath: string;
  resumable: boolean;
}

export interface SavedRunSummary {
  id: string;
  name: string;
  trigger: string;
  datasetDir: string;
  runDir: string;
  createdAt: string;
  recipe: LoraTrainRecipe;
  checkpoints: TrainingCheckpointInfo[];
  resumableStep: number | null;
}

export interface LoraTrainEnvStatus {
  packId: string;
  packDir: string;
  packReady: boolean;
  missingFiles: string[];
  trainerExeReady: boolean;
  cudaRuntimeReady: boolean;
  cudaRuntimeDir: string | null;
  runsDir: string;
  runs: SavedRunSummary[];
}

export interface LoraTrainSnapshot {
  status: "idle" | "running" | "completed" | "failed" | "cancelled";
  runId: string | null;
  runName: string | null;
  runDir: string | null;
  trigger: string;
  stage: string;
  stageIndex: number;
  stageTotal: number;
  subStage: string | null;
  currentStep: number;
  totalSteps: number;
  startedAt: string | null;
  finishedAt: string | null;
  error: string | null;
  steps: TrainingStepPoint[];
  checkpoints: TrainingCheckpointInfo[];
  logs: string[];
}
