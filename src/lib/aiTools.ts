/**
 * AI 工具层：把软件能力（任务队列、角色音色卡、声音设计、状态查询）封装成 OpenAI tools / MCP tools
 * 两套格式共用的描述与执行器。内置 AI 助手与对外 MCP 服务都走同一个执行入口，
 * 保证外部 agent 提交的任务与界面手动提交的任务进同一个队列、同一份历史。
 */
import { ensureMonoWav } from "./audioPrep";
import { builtinVoiceLabel, findBuiltinVoice } from "./builtinVoices";
import { bundledPackageSize, families, packageById, packageLocalDir, recommendedPackage } from "./catalog";
import { collectInstalledIds, unloadAll } from "./engineApi";
import { enqueueEngineInstall, hasActiveQueueTasks, notifySettingsChanged } from "./engineInstall";
import { engineVersionKey, pickEngineUpdateDest, sameEnginePath } from "./engineUpdate";
import { executeAudio, executeMusic, executeScoreTranscription, executeSfx, executeSpeech } from "./jobs";
import { MODEL_OPERATIONS, modelsForOperation, operationPackage } from "./modelDefaults";
import { enqueueLocalLlmSetup } from "./localLlmInstall";
import { enqueueModelDownload } from "./modelDownloads";
import { ensureCompanionsForModel } from "./musicCompanions";
import { manageLoraTraining } from "./loraTraining";
import { acceptsSpeechReference, audioTask } from "./modelOptions";
import { SHEETSAGE2_PACKAGE_ID } from "./musicCover";
import { AppError, native } from "./native";
import { notifyIfHidden, queue } from "./queue";
import { createPending } from "./results";
import type { ModelFamily, ModelOperation, ModelPackage, ServiceStatus, Settings, VoiceEntry } from "./types";
import {
  formatTakeLabel,
  normalizeVoiceLanguage,
  PRIMARY_TONE,
  voiceLanguageLabel,
  voiceLanguages,
} from "./voiceCard";
import {
  compareYue2Abc,
  compileYue2Events,
  inspectYue2Abc,
  instrumentalizeYue2Abc,
  parseYue2Abc,
  stripYue2Chords,
  YUE2_ABC_DURATIONS,
  YUE2_CHORD_QUALITIES,
  type Yue2EventScoreInput,
  type Yue2VoiceName,
} from "./yue2Abc";

export const VOICES_CHANGED_EVENT = "audiodesk-voices-changed";

function notifyVoicesChanged() {
  if (typeof window !== "undefined") {
    window.dispatchEvent(new CustomEvent(VOICES_CHANGED_EVENT));
  }
}

export interface ToolOutcome {
  ok: boolean;
  value?: unknown;
  error?: string;
}

type JsonSchemaProp = {
  type: string;
  description?: string;
  enum?: string[];
  items?: JsonSchemaProp;
  properties?: Record<string, JsonSchemaProp>;
  required?: string[];
};

export interface AiToolDef {
  name: string;
  description: string;
  inputSchema: { type: "object"; properties: Record<string, JsonSchemaProp>; required: string[] };
}

function str(v: unknown): string {
  return typeof v === "string" ? v.trim() : "";
}

function num(v: unknown): number | undefined {
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function strArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((item) => str(item)).filter(Boolean);
}

type MusicLengthPreset = "short" | "about_one_minute" | "standard" | "long";

const MUSIC_LENGTH_PRESETS: Record<MusicLengthPreset, { label: string; seconds: number; lines: [number, number] }> = {
  short: { label: "短曲", seconds: 40, lines: [8, 10] },
  about_one_minute: { label: "一分钟左右", seconds: 70, lines: [12, 16] },
  standard: { label: "标准长度", seconds: 100, lines: [17, 21] },
  long: { label: "长曲", seconds: 135, lines: [22, 28] },
};

function musicLengthAdvice(durationSec?: number, preset?: string) {
  const selected = preset && preset in MUSIC_LENGTH_PRESETS
    ? MUSIC_LENGTH_PRESETS[preset as MusicLengthPreset]
    : durationSec != null && durationSec <= 50
      ? MUSIC_LENGTH_PRESETS.short
      : durationSec != null && durationSec <= 80
        ? MUSIC_LENGTH_PRESETS.about_one_minute
        : durationSec != null && durationSec <= 115
          ? MUSIC_LENGTH_PRESETS.standard
          : durationSec != null
            ? MUSIC_LENGTH_PRESETS.long
            : MUSIC_LENGTH_PRESETS.standard;
  return {
    preset: (Object.entries(MUSIC_LENGTH_PRESETS).find(([, value]) => value === selected)?.[0] ?? "standard") as MusicLengthPreset,
    label: selected.label,
    targetSeconds: durationSec ?? selected.seconds,
    suggestedLyricLines: { min: selected.lines[0], max: selected.lines[1] },
  };
}

function effectiveLyricLines(lyrics: string) {
  return lyrics
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(line => line && !/^\[[^\]]+\]$/.test(line)).length;
}

function yue2Guide(args: Record<string, unknown>) {
  const duration = num(args.targetDurationSec);
  const preset = str(args.lengthPreset);
  const length = musicLengthAdvice(duration, preset);
  const language = str(args.language) || "Mandarin";
  const goal = str(args.styleGoal) || "cute kawaii pop";
  const instrumental = args.instrumental === true;
  return {
    model: "yue2",
    supportsExactDurationSeconds: false,
    recommendedWorkflow: [
      "1. 先用 list_models(operation=\"music\") 确认 yue2 主模型与 VAE 已安装（做音频翻唱/转谱时同时需要 sheetsage2_orig）。",
      "2. 按 styleFormula 写清语言、流派、情绪、主唱、主要乐器、BPM/速度、调性和制作风格，避免冲突标签。",
      instrumental
        ? "3. 纯音乐默认启用两阶段移轨（instrumental=true, instrumentalTransfer=true）：YuE2 先规划原始 ABC，再自动把 Vocal 音符事件全部迁入 Ins（保留和弦与不重叠间奏）并空歌词渲染，显著抑制假人声哼唱。"
        : "3. 歌曲创作按段落模板写词，并用有效歌词行数近似控制时长；若要精修和声/曲式，可先传 stopAfter=\"abc\" 生成原始乐谱，再用 edit_music_score 校验/修改后再传入 abc 渲染音频。",
      "4. 跨风格翻唱/改编：传 sourceAudio + keepHarmony=false（或先用 transcribe_music_score 提取并去和弦，再传 abc + cot=\"melody\"），让模型保留主旋律并自由重编和声与伴奏。",
      "5. 调用 submit_music(model=\"yue2\", ...) 后，用 get_task 轮询到 completed 或 failed。",
    ],
    cotModes: {
      full: "规划或消费「旋律 + 和弦」ABC（适合原创、重配和声/爵士改编、局部改谱精修）。",
      melody: "仅消费无和弦纯旋律 ABC 让模型自由重编伴奏（适合跨风格翻唱；注意 cot=melody 不会自动删和弦，须先用 edit_music_score(action=\"strip_chords\") 或设 keepHarmony=false）。",
      off: "跳过符号规划直接生成音频（无法导出或编辑 ABC 乐谱）。",
    },
    styleFormula: "语言, 主流派, 情绪, 主唱类型, 主要乐器, BPM/速度, 调性, 制作风格",
    styleExample: instrumental
      ? `Instrumental, ${goal}, warm acoustic piano, cello, subtle brushed percussion, lyrical memorable melody, 88 BPM, major key, polished studio mix, no vocals`
      : `${language}, ${goal}, sweet youthful female vocal, playful chiptune synths, glockenspiel, ukulele, bouncy bass, bright handclaps, 128 BPM, major key, polished production`,
    lyricsRules: [
      "使用 [Intro]、[Verse]、[Pre-Chorus]、[Chorus]、[Bridge]、[Outro] 等英文段落标签。",
      "每行只写一句，避免一行过长；副歌使用短句、重复和明确押韵；不要把编曲实现说明写进歌词。",
      "翻唱换词/跨语种填词时，对照 Vocal 旋律网格匹配重音、短音符辅音密度、长音开口元音与换气休止点，而非机械直译。",
      "段落标签不计入有效歌词行数。",
    ],
    abcDialectRules: {
      voices: "严格两声部单旋律：V: Vocal（主唱旋律 + 承载全部引号和弦标注，休止时写 \"Am7\"z16）与 V: Ins（器乐主题/间奏/Solo，不能写成钢琴多音和弦谱）。",
      header: "必须保留标准头：X:1、空白 T:、M:4/4、L:1/32（2 的幂）、Q:1/4=<整数BPM>、原生 Vocal/Ins 声部声明行、K:<大/小调>。",
      supportedChords: [...YUE2_CHORD_QUALITIES],
      chordNotes: "支持斜杠低音（如 F#m7/C#、Dbaug）。严禁写入 Cmaj9/C13/A7alt/C:maj 等非原生符号；延伸和弦色度请写在 style 提示词中，谱面使用兼容和弦内核。",
      supportedDurationUnits: [...YUE2_ABC_DURATIONS],
      tieAndAccidentalRules: "非原生时值必须拆连音（如 10 拍单位写 C8-C2）；长音中途换和弦必须用连音断开（\"C\"E16-\"Am7\"E16）；同小节内变音记号按音名跨八度生效；禁用三连音、倚音、叠音、反复记号和 w: 歌词行。",
      reharmonizationTips: "重配和声重点检查长音、强拍音与终止式处的旋律-和弦碰撞，保持低音线与导音进行顺畅；改谱后务必调用 edit_music_score(action=\"compare\") 校验旋律不变量。",
    },
    durationControl: {
      requestedSeconds: duration ?? null,
      lengthPreset: length.preset,
      label: length.label,
      suggestedEffectiveLyricLines: length.suggestedLyricLines,
      note: "YuE2 不支持精确 durationSec；该范围来自 AudioDesk 本机实测经验，只用于近似控制。",
      measuredExamples: [
        { effectiveLyricLines: 14, actualSeconds: 61.8 },
        { effectiveLyricLines: 26, actualSeconds: 136.3 },
      ],
    },
    controllability: [
      "固定非负整数 seed 可提高 A/B 对比复现性；高音质渲染可将 steps 从默认 8 提升至 24–32（midpoint ODE）。",
      "一次只确定一个主流派、一个主唱类型和一个主要速度；改谱时 ABC 的 Q: 速度应与 style 中的 BPM 一致。",
      "语义 guidanceScale 默认为 full/melody=1.0、off=1.01，可按需尝试 1.2。",
      "durationSec 对 YuE2 仅作为意图记录，不会直接限制最终音频秒数。",
    ],
  };
}

function serializeVoice(v: VoiceEntry) {
  const takes = (v.takes ?? []).map((t) => {
    const language = normalizeVoiceLanguage(t.language);
    return {
      language,
      languageLabel: voiceLanguageLabel(language),
      tone: t.tone,
      promptText: t.promptText,
      primary: t.primary,
      durationSec: t.durationSec,
    };
  });
  return {
    id: v.id,
    name: v.displayName,
    durationSec: v.durationSec,
    tags: v.tags,
    promptText: v.promptText,
    languages: voiceLanguages(v.takes ?? []).filter(Boolean),
    takes,
  };
}

/** 把非 WAV 本地音频转码为 PCM16 单声道 WAV，避免直接复制 MP3/M4A 字节损坏音色库。 */
async function prepareWavSource(filePath: string, workDir?: string): Promise<{ wavPath: string; cleanupDir?: string }> {
  if (/\.wav$/i.test(filePath)) return { wavPath: filePath };
  const dir = workDir ?? (await createPending(`mcp-voice-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`));
  const wavPath = await ensureMonoWav(filePath, dir, null);
  return { wavPath, cleanupDir: workDir ? undefined : dir };
}

export function aiToolDescriptors(): AiToolDef[] {
  return [
    {
      name: "app_status",
      description: "查询 AudioDesk 当前状态：引擎服务是否就绪、版本、已加载模型数。提交任务前建议先检查。",
      inputSchema: { type: "object", properties: {}, required: [] },
    },
    {
      name: "list_models",
      description: "列出各任务类型（tts/clone/design/music/sfx/asr/enhance/separate/vc）可用的模型包、大小及安装状态；未安装的可直接调用 download_model 下载。",
      inputSchema: {
        type: "object",
        properties: { operation: { type: "string", description: "可选，只看某一类任务（tts/clone/design/music/sfx/asr/enhance/separate/vc）；缺省列出全部" } },
        required: [],
      },
    },
    {
      name: "download_model",
      description: "自动下载并安装缺失的 AudioDesk 模型包（传模型包 packageId 或模型家族 family）。默认自动选择最快的下载源（魔搭、国内镜像、官方源），支持多线程和断点续传；若已完整安装则直接返回已安装状态；下载异步入队，返回 taskId 后用 get_task 轮询 downloadPercent 与 status 直到 completed。",
      inputSchema: {
        type: "object",
        properties: {
          model: { type: "string", description: "模型包 ID（如 stable_audio_3_small_sfx_q8_0、qwen3_asr_1_7b_q8_0）或模型家族 ID（如 yue2、stable_audio；自动取推荐量化包）" },
          resume: { type: "boolean", description: "可选，是否优先断点续传（默认 false）" },
        },
        required: ["model"],
      },
    },
    {
      name: "get_engine_status",
      description: "查询 audio.cpp 引擎安装状态、本地版本目录列表、硬件推荐后端与服务运行状态；可选检查 GitHub 最新正式版及推荐下载资产包，便于无界面自动部署或升级引擎。",
      inputSchema: {
        type: "object",
        properties: {
          checkUpdate: { type: "boolean", description: "可选，是否联网查询 GitHub 最新正式版及适配当前硬件的资产包（默认 false）" },
        },
        required: [],
      },
    },
    {
      name: "update_engine",
      description: "从 GitHub 检查并下载安装或更新 audio.cpp 引擎（默认优先走国内 GitHub 加速镜像，失败自动回退官方源），完成后自动激活为当前引擎（覆盖当前版本会自动停服并切换）。异步入队执行，返回 taskId 后用 get_task 轮询直到 completed。",
      inputSchema: {
        type: "object",
        properties: {
          tag: { type: "string", description: "可选，指定安装某 GitHub Release 标签；缺省自动检查最新正式版" },
          backend: { type: "string", description: "可选，覆盖硬件推荐后端（如 cuda/cpu/vulkan/rocm）" },
          url: { type: "string", description: "可选，直接指定引擎压缩包或安装包的下载地址" },
          destDir: { type: "string", description: "可选，配合 url 或版本指定目标安装目录（缺省按 installRoot 自动分配）" },
          force: { type: "boolean", description: "可选，即使当前已激活同版本也强制重新下载覆盖（默认 false）" },
        },
        required: [],
      },
    },
    {
      name: "manage_engine",
      description: "控制 audio.cpp 引擎服务与本地版本：启动/停止/重启服务、释放已加载模型显存、切换或绑定本地引擎目录、删除旧版目录。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["start_service", "stop_service", "restart_service", "unload_models", "switch_version", "delete_version"],
            description: "操作类型：start_service 启动服务；stop_service 停止服务；restart_service 重启服务；unload_models 释放已加载模型；switch_version 切换或绑定引擎目录；delete_version 删除本地旧引擎目录",
          },
          dir: { type: "string", description: "引擎目录绝对路径（switch_version 与 delete_version 时必填）" },
        },
        required: ["action"],
      },
    },
    {
      name: "get_default_models",
      description: "查看设置页「默认模型」配置：按任务类型（asr/tts/clone/design/sfx/vc/separate/enhance/align/music）返回当前默认量化包 ID、安装状态及可用家族列表；空值表示自动选择已安装模型。",
      inputSchema: {
        type: "object",
        properties: {
          operation: { type: "string", description: "可选，仅查看指定任务类型；缺省返回全部任务类型" },
        },
        required: [],
      },
    },
    {
      name: "set_default_model",
      description: "修改设置页「默认模型」：为指定任务绑定默认量化包 ID 或模型家族（自动选取推荐或已安装包），传空字符串或 reset=true 恢复为「自动选择已安装模型」。",
      inputSchema: {
        type: "object",
        properties: {
          operation: {
            type: "string",
            enum: ["asr", "tts", "clone", "design", "sfx", "vc", "separate", "enhance", "align", "music"],
            description: "任务类型",
          },
          model: { type: "string", description: "量化包 ID（如 qwen3_asr_1_7b_q8_0）或模型家族 ID（如 yue2）；传空字符串表示恢复自动选择" },
          reset: { type: "boolean", description: "可选，设为 true 时清除默认指定、恢复自动选择已安装模型" },
        },
        required: ["operation"],
      },
    },
    {
      name: "get_local_llm_status",
      description: "查看内置免费本地文本/翻译引擎（llama-server）与轻量化 GGUF 模型（如 Qwen2.5-3B、HY-MT1.5 翻译）的安装与运行状态。内置本地模型安装后，歌词双语翻译、台词快捷翻译和 AI 助手均可零收费运行，无需外部 API Key。",
      inputSchema: { type: "object", properties: {}, required: [] },
    },
    {
      name: "setup_local_llm",
      description: "自动安装、配置或释放内置免费本地文本/翻译模型（llama-server + GGUF）：支持 action=install 一键从国内镜像下载引擎与模型（默认推荐 qwen2_5_3b_q4_k_m）、set_mode 切换运行模式/后端/闲置释放时间、release 立即停止并释放显存。install 会入队，返回 taskId 后用 get_task 轮询直到 completed。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            enum: ["install", "set_mode", "release"],
            description: "install 下载并启用引擎与模型；set_mode 更改运行模式或参数；release 停止并释放显存",
          },
          model: { type: "string", description: "可选，预设模型 ID（qwen2_5_3b_q4_k_m / qwen2_5_1_5b_q4_k_m / hy_mt1_5_1_8b_q8_0 / hy_mt1_5_1_8b_q4_k_m）" },
          providerMode: { type: "string", enum: ["auto", "local", "external"], description: "可选，运行模式：auto（未配外网用本地）/ local（仅用本地）/ external（仅外部）" },
          backend: { type: "string", enum: ["auto", "cuda", "vulkan", "cpu"], description: "可选，本地文本引擎后端（cuda / vulkan / cpu / auto）" },
          idleUnloadSec: { type: "number", description: "可选，闲置自动释放显存秒数（默认 45，0 表示常驻）" },
        },
        required: ["action"],
      },
    },
    {
      name: "list_voices",
      description: "列出角色音色库中的全部音色卡（含 id、名称、标签、多语种列表及每段语气的转录词与时长，用于声音克隆与声音转换）。",
      inputSchema: { type: "object", properties: {}, required: [] },
    },
    {
      name: "add_voice",
      description: "添加角色音色到音色库：支持导入单个本地音频（WAV/MP3/FLAC/M4A 等，非 WAV 自动转码）或 .adv 音色包；支持指定语种与语气。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "本地音频文件或 .adv 音色包的绝对路径" },
          id: { type: "string", description: "可选，自定义音色 id（英文/数字/下划线/连字符）；缺省按名称或文件名生成" },
          displayName: { type: "string", description: "可选，角色显示名（如：陈千语）" },
          promptText: { type: "string", description: "可选，这段录音实际说出的文字（强烈建议填写，F5-TTS/Qwen3 等模型克隆必填）" },
          language: { type: "string", description: "可选，该段录音的语种（如 zh/ja/en/ko/yue 或 中文/日语/英语）" },
          tone: { type: "string", description: "可选，该段录音的语气名（默认「平静」，如 温柔/生气/低语）" },
          tags: { type: "array", description: "可选，角色标签列表，如 [\"女声\", \"旁白\"]", items: { type: "string" } },
          overwrite: { type: "boolean", description: "可选，同名音色已存在时是否覆盖，默认 false" },
        },
        required: ["filePath"],
      },
    },
    {
      name: "save_voice_card",
      description: "制作或补充「角色声音卡」：一次提交多国语种 × 多段语气录音（如同一角色的中文平静、日语平静、英语温柔），新建角色卡或追加到已有 voiceId。非 WAV 音频会自动转码。",
      inputSchema: {
        type: "object",
        properties: {
          voiceId: { type: "string", description: "可选，填已有音色 id 时把 takes 追加/覆盖到该角色卡；留空则新建一张角色卡" },
          displayName: { type: "string", description: "新建角色卡时必填，角色显示名（如：陈千语）" },
          tags: { type: "array", description: "可选，新建角色卡时的标签列表", items: { type: "string" } },
          takes: {
            type: "array",
            description: "至少 1 段录音；同一角色允许不同语种拥有同名语气（如 zh/平静 与 ja/平静）",
            items: {
              type: "object",
              properties: {
                filePath: { type: "string", description: "该段录音的本地音频绝对路径（支持 WAV/MP3/FLAC/M4A）" },
                language: { type: "string", description: "可选，语种（如 zh/ja/en/ko/yue 或 中文/日语/英语）" },
                tone: { type: "string", description: "可选，语气名（默认「平静」，如 温柔/生气/低语）" },
                promptText: { type: "string", description: "这段录音实际说出的文字（逐字对应）" },
              },
              required: ["filePath", "promptText"],
            },
          },
          primaryLanguage: { type: "string", description: "可选，新建时指定设为代表段的语种" },
          primaryTone: { type: "string", description: "可选，新建时指定设为代表段的语气名" },
        },
        required: ["takes"],
      },
    },
    {
      name: "update_voice",
      description: "更新角色音色卡的名称、标签、主转录词，或原地编辑/提升代表段/删除其中某一段语种+语气。",
      inputSchema: {
        type: "object",
        properties: {
          voiceId: { type: "string", description: "目标音色 id（来自 list_voices）" },
          displayName: { type: "string", description: "可选，新的角色显示名" },
          tags: { type: "array", description: "可选，新的标签列表", items: { type: "string" } },
          promptText: { type: "string", description: "可选，更新代表段的参考文本" },
          updateTake: {
            type: "object",
            description: "可选，原地修改某一段录音的语种、语气名或逐字转录词（保留原音频不重传）",
            properties: {
              language: { type: "string", description: "可选，原语种（如 zh/ja/en，缺省按未标注或唯一匹配）" },
              tone: { type: "string", description: "原语气名（必填）" },
              newLanguage: { type: "string", description: "可选，修改后的语种（省略则保持不变）" },
              newTone: { type: "string", description: "可选，修改后的语气名（省略则保持不变）" },
              promptText: { type: "string", description: "可选，修改后的逐字转录词（省略则保持不变）" },
            },
            required: ["tone"],
          },
          promoteTake: {
            type: "object",
            description: "可选，将指定语种+语气设为代表段",
            properties: {
              language: { type: "string", description: "可选，语种" },
              tone: { type: "string", description: "语气名" },
            },
            required: ["tone"],
          },
          removeTake: {
            type: "object",
            description: "可选，删除指定语种+语气（不能删除代表段）",
            properties: {
              language: { type: "string", description: "可选，语种" },
              tone: { type: "string", description: "语气名" },
            },
            required: ["tone"],
          },
        },
        required: ["voiceId"],
      },
    },
    {
      name: "export_voice_card",
      description: "将角色音色卡打包导出为便携 .adv 单文件（内含全部语种与语气音频、转录词和标签，可直接发给他人通过 add_voice 导入）。",
      inputSchema: {
        type: "object",
        properties: {
          voiceId: { type: "string", description: "要导出的角色音色 id（来自 list_voices）" },
          outputPath: { type: "string", description: "可选，导出目标 .adv 绝对路径；缺省自动导出到结果目录下的 voices/<角色名>.adv" },
        },
        required: ["voiceId"],
      },
    },
    {
      name: "delete_voice",
      description: "从音色库删除指定角色音色及其所有语种/语气录音。",
      inputSchema: {
        type: "object",
        properties: {
          voiceId: { type: "string", description: "要删除的音色 id（来自 list_voices）" },
        },
        required: ["voiceId"],
      },
    },
    {
      name: "submit_tts",
      description: "文字转语音与声音克隆：默认用内置音色；传 voiceId 用音色库里的角色声音克隆朗读，或传 referenceAudio 直接照着一段录音克隆。异步执行，返回任务 id，用 get_task 查询进度与结果路径。支持双花括号句内多语气混排（如 {{慵懒}} 嗨，大家好 {{惊讶}} 啊！{{停顿 0.4s}} {{默认}} 晚安），不与 [laugh]/(sigh) 等模型原生标签冲突。",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "要合成的文本；可用 {{语气}} / {{默认}} / {{停顿 0.4s}} 在单条台词内切换情绪与停顿" },
          voice: { type: "string", description: "可选，内置音色名（见 list_models 返回的 builtinVoices）；缺省用模型默认音色" },
          voiceId: { type: "string", description: "可选，克隆音色库里的声音（id 来自 list_voices），与 referenceAudio 二选一" },
          voiceLanguage: { type: "string", description: "可选，配合 voiceId 指定参考录音的语种；缺省按合成语言自动匹配" },
          voiceTone: { type: "string", description: "可选，配合 voiceId 指定参考录音的语气名，如 平静、温柔" },
          referenceAudio: { type: "string", description: "可选，直接克隆这段本地 WAV 录音（绝对路径，3-15 秒清晰人声为宜），不会存入音色库" },
          referenceText: { type: "string", description: "可选，referenceAudio 里实际说出的文字；部分模型必填" },
          model: { type: "string", description: "可选，指定 TTS 模型家族或模型包 id（先用 list_models 查询）" },
          language: { type: "string", description: "可选，合成语言（如 zh / ja / en-us / ko）" },
          speed: { type: "number", description: "可选，语速倍率（如 1.0）" },
          seed: { type: "number", description: "可选，非负整数随机种子" },
          instruct: { type: "string", description: "可选，语气/风格描述指令（由支持该参数的模型使用）" },
          emotion: { type: "string", description: "可选，情绪枚举值（若模型支持）" },
          emotionText: { type: "string", description: "可选，情绪描述文本（如 IndexTTS2）" },
          emotionAlpha: { type: "number", description: "可选，情绪强度系数" },
          useEmotionText: { type: "boolean", description: "可选，是否由情绪描述自动推断情绪" },
        },
        required: ["text"],
      },
    },
    {
      name: "submit_voice_design",
      description: "声音设计（制作全新声音）：用自然语言描述（voiceDescription）凭空捏出新声音并朗读试听文本。支持传 saveAsVoice 在生成完成后自动存入角色音色库（可新建角色卡或追加为已有角色的新语种/语气）。",
      inputSchema: {
        type: "object",
        properties: {
          text: { type: "string", description: "用于生成声音样本的台词文本" },
          voiceDescription: { type: "string", description: "自然语言声音描述，如：清澈温暖的年轻女性声音，带一点俏皮笑意，吐字清晰" },
          model: { type: "string", description: "可选，指定声音设计模型家族或包 id（如 qwen3_tts / moss_voicegen / breeze_tts；先用 list_models(operation=\"design\") 查询）" },
          language: { type: "string", description: "可选，语言（如 zh / ja / en-us / ko）" },
          speed: { type: "number", description: "可选，语速倍率" },
          seed: { type: "number", description: "可选，非负整数随机种子" },
          saveAsVoice: {
            type: "object",
            description: "可选，生成成功后自动保存到角色音色库；传 voiceId 追加到已有角色，不传则按 displayName 新建角色卡",
            properties: {
              voiceId: { type: "string", description: "可选，已有角色音色 id（追加为该角色的新语种/语气）" },
              displayName: { type: "string", description: "新建角色卡时必填的角色名称" },
              language: { type: "string", description: "可选，保存时的语种标识（如 zh/ja/en）" },
              tone: { type: "string", description: "可选，保存时的语气名（默认「平静」）" },
              tags: { type: "array", description: "可选，新建角色卡时的标签列表", items: { type: "string" } },
            },
            required: [],
          },
        },
        required: ["text", "voiceDescription"],
      },
    },
    {
      name: "get_music_generation_guide",
      description: "获取模型相关的音乐创作指南。使用 YuE2 前应先调用，返回风格写法、歌词结构、cot 模式、纯音乐 Vocal→Ins 移轨流程、原生 ABC 方言规范、和声改编与可唱性换词建议。",
      inputSchema: {
        type: "object",
        properties: {
          model: { type: "string", description: "模型家族；当前重点支持 yue2", enum: ["yue2"] },
          targetDurationSec: { type: "number", description: "希望的大致时长，仅用于生成结构建议" },
          lengthPreset: { type: "string", description: "长度档位", enum: ["short", "about_one_minute", "standard", "long"] },
          styleGoal: { type: "string", description: "目标风格，例如 cute kawaii pop" },
          language: { type: "string", description: "演唱语言，例如 Mandarin / English / Japanese" },
          instrumental: { type: "boolean", description: "是否为纯音乐" },
        },
        required: [],
      },
    },
    {
      name: "submit_music",
      description: "提交音乐生成、纯音乐移轨、乐谱规划（stopAfter=\"abc\"）、改谱重渲染（abc）或音频翻唱/器乐翻奏（sourceAudio）任务。使用 YuE2 时建议先调 get_music_generation_guide；任务异步执行，返回 taskId 后用 get_task 查询。",
      inputSchema: {
        type: "object",
        properties: {
          model: { type: "string", description: "可选，模型家族或模型包 ID；使用 YuE2 时传 yue2 或 yue2_main_q8_0，使用 ACE Music v1 Flash 时传 ace_music" },
          title: { type: "string", description: "可选，作品标题" },
          prompt: { type: "string", description: "音乐风格描述。YuE2 推荐按：语言、流派、情绪、主唱、主要乐器、BPM、调性、制作风格" },
          lyrics: { type: "string", description: "可选，结构化歌词；推荐使用 [Intro]/[Verse]/[Chorus]/[Bridge]/[Outro]" },
          instrumental: { type: "boolean", description: "可选，设为 true 时忽略歌词并生成纯音乐；YuE2 下默认自动开启两阶段 Vocal→Ins 移轨抑制假人声" },
          instrumentalTransfer: { type: "boolean", description: "可选，YuE2 纯音乐是否执行两阶段「先规划 ABC → Vocal 音符移至 Ins → 再渲染」（默认 instrumental=true 且未传 abc 时自动开启）" },
          cot: { type: "string", description: "可选，YuE2 符号规划模式：full（旋律+和弦）、melody（仅无和弦旋律，自由重编伴奏）、off（跳过规划直出音频）", enum: ["full", "melody", "off"] },
          stopAfter: { type: "string", description: "可选，YuE2 截断阶段：设 abc 时仅生成并返回 score.abc 供审谱/改谱，不渲染音频；默认 audio", enum: ["abc", "audio"] },
          abc: { type: "string", description: "可选，直接传入经检查/修改的原生 YuE2 ABC 乐谱文本作为旋律/和声条件（配合 cot=full 或 cot=melody）" },
          abcFile: { type: "string", description: "可选，本地 .abc 乐谱文件绝对路径（与 abc 二选一）" },
          sourceAudio: { type: "string", description: "可选，原曲本地音频绝对路径（YuE2 自动调用 SheetSage2 转谱后进行翻唱或器乐翻奏）" },
          keepHarmony: { type: "boolean", description: "可选，翻唱/翻奏时是否保留原曲和弦（默认 true 走 cot=full；设为 false 时自动去和弦并走 cot=melody 自由重编伴奏）" },
          keepVoice: { type: "string", description: "可选，翻唱去和弦时保留的旋律声部，默认 both", enum: ["both", "Vocal", "Ins"] },
          steps: { type: "number", description: "可选，推理步数（如 YuE2 NAR midpoint steps：默认 8 快速，24-32 更高音质）" },
          guidanceScale: { type: "number", description: "可选，语义 CFG 引导系数（YuE2 默认 full/melody=1.0、off=1.01，可试验 1.2）" },
          arLora: { type: "string", description: "可选，YuE2 AR 规划分支 LoRA/LoKr .safetensors 绝对路径（可先用 list_loras 查询）" },
          arLoraScale: { type: "number", description: "可选，YuE2 AR LoRA 强度（默认 1.0，0 表示禁用）" },
          narLora: { type: "string", description: "可选，YuE2 NAR 声学分支 LoRA/LoKr .safetensors 绝对路径（可先用 list_loras 查询）" },
          narLoraScale: { type: "number", description: "可选，YuE2 NAR LoRA 强度（默认 1.0，0 表示禁用）" },
          lora: { type: "string", description: "可选，ACE-Step 等单轨模型的 LoRA/LoKr .safetensors 绝对路径" },
          loraScale: { type: "number", description: "可选，单轨 LoRA 强度（默认 1.0）" },
          durationSec: { type: "number", description: "可选，期望时长。YuE2 不支持精确秒数，此值仅用于检查歌词结构并返回警告；ACE Music 按此秒数生成，不传时只有 30 秒，最长 600" },
          lengthPreset: { type: "string", description: "可选，长度档位；YuE2 根据建议歌词行数近似控制", enum: ["short", "about_one_minute", "standard", "long"] },
          seed: { type: "number", description: "可选，非负随机种子；固定后更容易复现" },
        },
        required: ["prompt"],
      },
    },
    {
      name: "submit_sfx",
      description: "提交音效生成（SFX / Foley）任务（如开门、打雷、环境氛围、视频画面拟音）。默认优先使用 Stable Audio 3 Small SFX，若传入 videoFile 并选择 ControlFoley 则可按视频同步拟音。异步任务，返回 taskId 后用 get_task 查询。",
      inputSchema: {
        type: "object",
        properties: {
          model: { type: "string", description: "可选，模型家族或包 ID（如 stable_audio_3_small_sfx_q8_0、controlfoley、midashenglm_gen）" },
          title: { type: "string", description: "可选，音效名称" },
          prompt: { type: "string", description: "音效描述（建议英文，如 Wooden door creaking open slowly, close-up foley）" },
          negativePrompt: { type: "string", description: "可选，不希望出现的声音描述" },
          durationSec: { type: "number", description: "可选，目标时长（秒），缺省建议 5 秒" },
          steps: { type: "number", description: "可选，推理步数" },
          guidanceScale: { type: "number", description: "可选，CFG 引导强度" },
          seed: { type: "number", description: "可选，非负随机种子" },
          videoFile: { type: "string", description: "可选，ControlFoley 视频条件拟音的本地视频绝对路径" },
          sourceAudio: { type: "string", description: "可选，参考/重绘输入音频绝对路径（Stable Audio 3 支持）" },
        },
        required: [],
      },
    },
    {
      name: "list_loras",
      description: "列出 AudioDesk 本地 LoRA 库中全部可用的 .safetensors 适配器及已配对的 YuE2 AR+NAR 组合（含路径、角色与触发词），可直接传给 submit_music 的 arLora/narLora/lora。",
      inputSchema: { type: "object", properties: {}, required: [] },
    },
    {
      name: "transcribe_music_score",
      description: "音频转 ABC 乐谱（SheetSage2）：从本地歌曲音频提取原生两声部 ABC 旋律与和弦谱，支持直接去和弦（stripChords）或 Vocal→Ins 纯器乐移轨（instrumentalize）。异步任务，用 get_task 获取 textResult 与 score.abc。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "待提取乐谱的本地音频文件绝对路径（WAV/MP3/FLAC/M4A）" },
          stripChords: { type: "boolean", description: "可选，是否去除和弦符号以生成 cot=melody 自由翻唱旋律谱，默认 false" },
          instrumentalize: { type: "boolean", description: "可选，是否把 Vocal 音符事件迁入 Ins 以生成纯器乐翻奏谱，默认 false" },
          keepVoice: { type: "string", description: "可选，去和弦时保留哪个声部的旋律（默认 both）", enum: ["both", "Vocal", "Ins"] },
        },
        required: ["filePath"],
      },
    },
    {
      name: "edit_music_score",
      description: "纯 CPU 瞬时执行 YuE2 原生 ABC 乐谱工具：inspect（校验方言并输出小节/音符/和弦报告）、strip_chords（无损去和弦）、instrumentalize（Vocal→Ins 纯音乐移轨）、compare（比对改谱前后真实发声音符与节拍不变量）、compile_events（将拍位事件编译为合法原生 ABC）。",
      inputSchema: {
        type: "object",
        properties: {
          action: {
            type: "string",
            description: "执行操作",
            enum: ["inspect", "strip_chords", "instrumentalize", "compare", "compile_events"],
          },
          abc: { type: "string", description: "输入 ABC 文本（inspect / strip_chords / instrumentalize / compare 使用）" },
          abcFile: { type: "string", description: "可选，输入 .abc 文件绝对路径（与 abc 二选一）" },
          afterAbc: { type: "string", description: "compare 时改谱后的 ABC 文本" },
          afterAbcFile: { type: "string", description: "compare 时改谱后的 .abc 文件绝对路径（与 afterAbc 二选一）" },
          keepVoice: { type: "string", description: "strip_chords / compare 时指定声部，默认 both", enum: ["both", "Vocal", "Ins"] },
          keepChords: { type: "boolean", description: "instrumentalize 时是否在 Vocal 休止轨保留原和弦，默认 true" },
          overlap: { type: "string", description: "instrumentalize 遇到 Vocal/Ins 重叠时的策略：vocal（默认，保留全部 Vocal）或 error（报错）", enum: ["vocal", "error"] },
          allowTempoChange: { type: "boolean", description: "compare 时是否允许有意修改 BPM，默认 false" },
          events: {
            type: "object",
            description: "compile_events 专用：{ bpm, key, bars: [{ meter?, key?, section? }], notes: [[onset, dur, midiPitch]], chords?: [[onset, symbol]] }",
          },
          savePath: { type: "string", description: "可选，将转换或编译后的 .abc 直接写入指定本地路径" },
        },
        required: ["action"],
      },
    },
    {
      name: "submit_transcription",
      description: "语音转文字：转录一个本地音频文件（优先 WAV），返回任务 id。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "本地音频文件的绝对路径" },
          language: { type: "string", description: "可选，如 zh / en；缺省自动识别" },
          model: { type: "string", description: "可选，指定转录模型家族或包 id" },
        },
        required: ["filePath"],
      },
    },
    {
      name: "submit_audio_enhance",
      description: "音频增强降噪：提交一个本地音频文件做增强；没有可用模型时自动使用内置峰值归一化。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "本地音频文件的绝对路径" },
          model: { type: "string", description: "可选，指定增强模型家族或包 id" },
        },
        required: ["filePath"],
      },
    },
    {
      name: "submit_audio_separation",
      description: "音轨分离：把一个本地音频文件分离为人声 / 伴奏等音轨。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "本地音频文件的绝对路径" },
          model: { type: "string", description: "可选，指定分离模型家族或包 id" },
        },
        required: ["filePath"],
      },
    },
    {
      name: "submit_voice_conversion",
      description: "声音转换：把一段人声转换为目标音色（先用 list_voices 查音色）。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "本地人声文件的绝对路径" },
          targetVoiceId: { type: "string", description: "目标音色 id（来自 list_voices）" },
          model: { type: "string", description: "可选，指定声音转换模型家族或包 id" },
        },
        required: ["filePath", "targetVoiceId"],
      },
    },
    {
      name: "submit_audio_align",
      description: "对齐与分析：把已知文本逐字对齐到音频时间轴，或按所选模型识别说话人、语音活动段。结果 JSON 用 get_task 的 textResult 与结果目录获取。",
      inputSchema: {
        type: "object",
        properties: {
          filePath: { type: "string", description: "本地音频文件的绝对路径" },
          knownText: { type: "string", description: "强制对齐模型需要的文本，与音频内容逐字对应；说话人/语音活动分析可不传" },
          model: { type: "string", description: "可选，指定模型家族或包 id（先用 list_models(operation=\"align\") 查询）" },
        },
        required: ["filePath"],
      },
    },
    {
      name: "manage_lora_training",
      description: "训练 YuE2 LoRA（让写歌模型学会某种曲风或嗓音）：status 查看环境、进度与历史；scan 扫描歌曲文件夹；label 给一首歌写风格与歌词；install_runtime 安装显卡运行库；start 开始训练；cancel 停止；adopt 把检查点收入 LoRA 库。训练独占显卡，开始前应征得用户同意，并确认用户有权使用这些歌曲。",
      inputSchema: {
        type: "object",
        properties: {
          action: { type: "string", description: "操作", enum: ["status", "scan", "label", "install_runtime", "start", "cancel", "adopt"] },
          datasetDir: { type: "string", description: "scan / label / start 必填：歌曲文件夹的绝对路径" },
          filePath: { type: "string", description: "label 必填：scan 返回的歌曲路径" },
          style: { type: "string", description: "label：英文风格描述，如 Mandarin, indie pop, warm female vocal, acoustic guitar" },
          lyrics: { type: "string", description: "label：带 [Verse]/[Chorus] 段落标签的歌词" },
          instrumental: { type: "boolean", description: "label：是否纯音乐" },
          genre: { type: "string", description: "label：可选，流派" },
          bpm: { type: "string", description: "label：可选，速度" },
          key: { type: "string", description: "label：可选，调性" },
          signature: { type: "string", description: "label：可选，拍号" },
          name: { type: "string", description: "start / adopt：可选，训练名称或入库名称" },
          trigger: { type: "string", description: "start：可选，触发词" },
          preset: { type: "string", description: "start：可选，默认 balanced", enum: ["fast", "balanced", "thorough"] },
          runDir: { type: "string", description: "adopt：可选，训练记录目录；缺省用最近一次训练" },
          step: { type: "number", description: "adopt：可选，检查点步数；缺省用步数最大的" },
        },
        required: ["action"],
      },
    },
    {
      name: "get_task",
      description: "查询任务状态：进行中 / 完成 / 失败，以及结果文件路径（转录文本、warnings 与自动入库的 savedVoiceId 也会返回）。",
      inputSchema: {
        type: "object",
        properties: { taskId: { type: "string", description: "submit_* 返回的任务 id" } },
        required: ["taskId"],
      },
    },
    {
      name: "list_tasks",
      description: "列出最近提交的任务（id、类型、状态），便于接续之前的任务。",
      inputSchema: { type: "object", properties: {}, required: [] },
    },
  ];
}

/** OpenAI Chat Completions 的 tools 格式 */
/** 说明很长、软件里又有专门页面的工具；上下文小的本地模型不带，给对话和回答留出空间。 */
const LONG_WORKFLOW_TOOLS = new Set(["manage_lora_training"]);

export function openAiTools(maxContext = 0): unknown[] {
  const small = maxContext > 0 && maxContext <= 16384;
  return aiToolDescriptors().filter((t) => !small || !LONG_WORKFLOW_TOOLS.has(t.name)).map((t) => ({
    type: "function",
    function: { name: t.name, description: t.description, parameters: t.inputSchema },
  }));
}

export function toolLabel(name: string): string {
  const map: Record<string, string> = {
    app_status: "查询状态",
    list_models: "查看模型",
    download_model: "下载模型",
    get_engine_status: "查看引擎",
    update_engine: "更新引擎",
    manage_engine: "管理引擎",
    get_default_models: "查看默认模型",
    set_default_model: "设置默认模型",
    get_local_llm_status: "查看本地文本模型",
    setup_local_llm: "部署本地文本模型",
    list_voices: "查看音色",
    add_voice: "添加音色",
    save_voice_card: "制作音色卡",
    update_voice: "更新音色",
    delete_voice: "删除音色",
    export_voice_card: "导出音色包",
    submit_tts: "文字配音",
    submit_voice_design: "声音设计",
    get_music_generation_guide: "音乐创作指南",
    list_loras: "查看 LoRA",
    submit_music: "音乐生成",
    submit_sfx: "音效生成",
    transcribe_music_score: "提取乐谱",
    edit_music_score: "乐谱校验编辑",
    submit_transcription: "语音转录",
    submit_audio_enhance: "音频增强",
    submit_audio_separation: "音轨分离",
    submit_voice_conversion: "声音转换",
    submit_audio_align: "对齐与分析",
    manage_lora_training: "LoRA 训练",
    get_task: "查询任务",
    list_tasks: "任务列表",
  };
  return map[name] ?? name;
}

const OP_LABELS: Record<string, string> = {
  tts: "文字配音",
  clone: "声音克隆",
  design: "声音设计",
  music: "音乐创作",
  sfx: "音效创作",
  asr: "语音转录",
  enhance: "音频增强",
  separate: "音轨分离",
  vc: "声音转换",
  align: "对齐与分析",
};

async function resolveOperationModel(
  settings: Settings,
  operation: ModelOperation,
  requestedModel = "",
): Promise<{ ok: true; family: ModelFamily; pkg: ModelPackage } | { ok: false; error: string }> {
  const available = modelsForOperation(operation);
  const opLabel = OP_LABELS[operation] || operation;
  if (!available.length) {
    return { ok: false, error: `没有支持「${opLabel}」的模型声明，请让用户在模型管理页查看并下载。` };
  }
  const installed = await collectInstalledIds(settings.paths.modelsRoot, families.flatMap((f) => f.packages));
  if (requestedModel) {
    const family = available.find(item => item.family === requestedModel || item.packages.some(pkg => pkg.id === requestedModel));
    if (!family) {
      return {
        ok: false,
        error: `${opLabel}模型「${requestedModel}」不存在或不支持当前任务。请先用 list_models(operation="${operation}") 查询可用的 family 或 package id。`,
      };
    }
    const exact = family.packages.find(pkg => pkg.id === requestedModel);
    if (exact) {
      return installed.has(exact.id)
        ? { ok: true, family, pkg: exact }
        : { ok: false, error: `模型包 ${exact.id} 尚未下载，可先调用 download_model(model="${exact.id}") 下载后再重试。` };
    }
    const recommended = recommendedPackage(family);
    const pkg = recommended && installed.has(recommended.id)
      ? recommended
      : family.packages.find(item => installed.has(item.id));
    return pkg
      ? { ok: true, family, pkg }
      : {
          ok: false,
          error: `${family.display_name} 尚未下载（推荐包：${recommended?.id ?? "未知"}）。${recommended ? `可调用 download_model(model="${recommended.id}") 下载后再重试。` : "请在模型管理页查看。"}`,
        };
  }
  const preferred = str(settings.modelDefaults[operation]);
  const pick = (family: ModelFamily): ModelPackage | undefined =>
    recommendedPackage(family) && installed.has(recommendedPackage(family)!.id)
      ? recommendedPackage(family)
      : family.packages.find((p) => installed.has(p.id)) ?? recommendedPackage(family);

  for (const family of available) {
    const byDefault = preferred ? family.packages.find((p) => p.id === preferred && installed.has(p.id)) : undefined;
    if (byDefault) return { ok: true, family, pkg: byDefault };
  }
  for (const family of available) {
    const pkg = pick(family);
    if (pkg && installed.has(pkg.id)) return { ok: true, family, pkg };
  }
  const name = available[0].display_name;
  const pkg = recommendedPackage(available[0]);
  return {
    ok: false,
    error: `${name} 的模型尚未下载（推荐包：${pkg?.id ?? "未知"}）。${pkg ? `可调用 download_model(model="${pkg.id}") 下载后再重试。` : "请在模型管理页查看。"}`,
  };
}

async function listVoices(): Promise<VoiceEntry[]> {
  const r = await native.listVoices();
  return r.voices;
}

async function ensureFile(path: string, what: string): Promise<ToolOutcome | null> {
  const size = await native.fileSize(path);
  if (!size) {
    return { ok: false, error: `${what}不存在或无法读取：${path}。请向用户确认文件路径。` };
  }
  return null;
}

function enqueueTask(kind: Parameters<typeof queue.enqueue>[0], title: string, snapshot: Record<string, unknown>, runner: Parameters<typeof queue.enqueue>[3]) {
  const task = queue.enqueue(kind, title, snapshot, runner);
  return {
    taskId: task.id,
    status: "queued",
    note: "任务已进入队列异步执行，用 get_task 查询进度；完成后结果自动保存到结果目录。",
  };
}

function speechRunner(settings: Settings, voices: VoiceEntry[]) {
  return (task: Parameters<typeof executeSpeech>[0], signal: Parameters<typeof executeSpeech>[1]) =>
    executeSpeech(task, signal, settings, voices).then(async (patch) => {
      await notifyIfHidden("AudioDesk", "语音生成已完成");
      return patch;
    });
}

function commonSpeechExtras(args: Record<string, unknown>) {
  const speed = num(args.speed);
  const seed = num(args.seed);
  const emotionAlpha = num(args.emotionAlpha);
  return {
    language: str(args.language) || "",
    speed: speed != null ? String(speed) : undefined,
    seed: seed != null && Number.isInteger(seed) && seed >= 0 ? String(seed) : undefined,
    instruct: str(args.instruct) || undefined,
    emotion: str(args.emotion) || undefined,
    emotionText: str(args.emotionText) || undefined,
    emotionVector: str(args.emotionVector) || undefined,
    emotionAlpha: emotionAlpha != null ? String(emotionAlpha) : undefined,
    useEmotionText: args.useEmotionText === true ? true : undefined,
  };
}

export async function executeAiTool(name: string, args: Record<string, unknown>): Promise<ToolOutcome> {
  try {
    switch (name) {
      case "app_status": {
        const [status, settings] = await Promise.all([native.serviceStatus(), native.getSettings()]);
        return {
          ok: true,
          value: {
            service: status.lifecycle,
            healthy: status.healthy,
            backend: status.backend,
            version: status.version,
            loadedModels: status.loadedModels,
            engineDir: settings.engine.activeVersionDir || null,
            resultsDir: settings.paths.resultsDir,
          },
        };
      }
      case "list_models": {
        const settings = await native.getSettings();
        const installed = await collectInstalledIds(settings.paths.modelsRoot, families.flatMap((f) => f.packages));
        const ops = str(args.operation) as ModelOperation | "";
        const list = (ops ? [ops] : ["tts", "clone", "design", "music", "sfx", "asr", "enhance", "separate", "vc"]) as ModelOperation[];
        const value = list.flatMap((op) => modelsForOperation(op).map(family => {
          const packages = family.packages.map(pkg => ({
            id: pkg.id,
            name: pkg.display_name || pkg.id,
            installed: installed.has(pkg.id),
            recommended: pkg.id === family.recommended_package,
            sizeBytes: bundledPackageSize(pkg) ?? null,
            downloadable: pkg.download?.kind !== "unsupported" && !pkg.download?.manual_only,
          }));
          return {
            operation: op,
            family: family.family,
            name: family.display_name,
            anyInstalled: packages.some(pkg => pkg.installed),
            recommendedPackage: family.recommended_package || null,
            ...(op === "tts" && family.builtin_voices.length ? {
              defaultVoice: family.default_voice,
              builtinVoices: family.builtin_voices.map((id) => ({ id, label: builtinVoiceLabel(family.family, id) })),
            } : {}),
            packages,
          };
        }));
        return { ok: true, value };
      }
      case "download_model": {
        const requested = str(args.model) || str(args.packageId);
        if (!requested) return { ok: false, error: "缺少 model 参数，请传入 packageId 或 family ID。" };
        const exact = packageById(requested);
        const target = exact ?? (() => {
          const family = families.find((f) => f.family === requested);
          const pkg = family ? recommendedPackage(family) : undefined;
          return family && pkg ? { family, pkg } : null;
        })();
        if (!target) {
          return { ok: false, error: `未找到模型「${requested}」，请先用 list_models 查询可用的 family 或 package id。` };
        }
        const { family, pkg } = target;
        const settings = await native.getSettings();
        if (!settings.paths.modelsRoot.trim()) {
          return { ok: false, error: "尚未配置模型存储目录（paths.modelsRoot），请先在设置中指定模型目录。" };
        }
        const installed = await collectInstalledIds(settings.paths.modelsRoot, [pkg]);
        if (installed.has(pkg.id)) {
          return {
            ok: true,
            value: {
              alreadyInstalled: true,
              status: "completed",
              family: family.family,
              packageId: pkg.id,
              resultDir: packageLocalDir(settings.paths.modelsRoot, pkg),
            },
          };
        }
        if (pkg.download?.kind === "unsupported") {
          return {
            ok: false,
            error: `模型包 ${pkg.id} 仅支持本地导入（无公开下载地址）${pkg.download.reason ? `：${pkg.download.reason}` : ""}。`,
          };
        }
        if (pkg.download?.manual_only) {
          return {
            ok: false,
            error: `模型包 ${pkg.id} 体积较大，已标记为手动下载；请在「模型管理」中复制下载链接后导入。`,
          };
        }
        const fallbackStatus: ServiceStatus = {
          lifecycle: "stopped",
          healthy: false,
          pid: null,
          port: settings.runtime?.port ?? 18080,
          host: settings.runtime?.host ?? "127.0.0.1",
          backend: "",
          loadedModels: 0,
          uiManagement: false,
          owned: false,
          version: "",
          lastError: null,
          logPath: "",
        };
        const status = await native.serviceStatus().catch(() => fallbackStatus);
        const task = enqueueModelDownload(pkg, settings, status, { resume: args.resume === true });
        void ensureCompanionsForModel(pkg, settings).catch(() => undefined);
        return {
          ok: true,
          value: {
            alreadyInstalled: false,
            taskId: task.id,
            status: task.status,
            title: task.title,
            family: family.family,
            packageId: pkg.id,
            sizeBytes: bundledPackageSize(pkg) ?? null,
            gated: Boolean(pkg.download?.gated),
            mirrorPreferred: settings.preferChinaMirror !== false,
            note: "模型下载任务已加入队列（进度也会同步显示在模型管理页），请用 get_task 轮询直到 completed 或 failed。",
          },
        };
      }
      case "get_engine_status": {
        const [settings, status, hw, localEngines] = await Promise.all([
          native.getSettings(),
          native.serviceStatus(),
          native.hardware().catch(() => null),
          native.listLocalEngines().catch(() => []),
        ]);
        const activeDir = settings.engine.activeVersionDir || "";
        const probe = activeDir ? await native.probe(activeDir).catch(() => null) : null;
        let latestRelease: {
          tag: string;
          name: string;
          publishedAt: string;
          prerelease: boolean;
          backend: string;
          upToDate: boolean;
          recommendedAsset: { name: string; url: string; size: number; variant: string } | null;
        } | null = null;
        if (args.checkUpdate === true) {
          const release = await native.checkUpdate();
          const configuredBackend = settings.engine.backend && settings.engine.backend !== "auto" ? settings.engine.backend : "";
          const backend = configuredBackend || hw?.recommendedBackend || "cpu";
          const asset = await native.recommendAsset(release, backend);
          const upToDate = Boolean(probe?.version && engineVersionKey(probe.version) === engineVersionKey(release.tag));
          latestRelease = {
            tag: release.tag,
            name: release.name,
            publishedAt: release.publishedAt,
            prerelease: release.prerelease,
            backend,
            upToDate,
            recommendedAsset: asset ? { name: asset.name, url: asset.url, size: asset.size, variant: asset.variant } : null,
          };
        }
        return {
          ok: true,
          value: {
            installed: Boolean(activeDir && probe),
            installRoot: settings.engine.installRoot,
            activeVersionDir: activeDir || null,
            preferChinaMirror: settings.preferChinaMirror !== false,
            backend: settings.engine.backend,
            probe: probe
              ? { path: probe.path, version: probe.version, serverExe: probe.serverExe, hasUiManagement: probe.hasUiManagement }
              : null,
            service: {
              lifecycle: status.lifecycle,
              healthy: status.healthy,
              pid: status.pid,
              host: status.host,
              port: status.port,
              backend: status.backend,
              version: status.version,
              loadedModels: status.loadedModels,
              lastError: status.lastError,
            },
            hardware: hw
              ? {
                  os: hw.os,
                  arch: hw.arch,
                  cpu: hw.cpu,
                  memoryBytes: hw.memoryBytes,
                  recommendedBackend: hw.recommendedBackend,
                  recommendedAssetHint: hw.recommendedAssetHint,
                  cudaDriver: hw.cudaDriver,
                  gpus: hw.gpus,
                }
              : null,
            localEngines: localEngines.map((item) => ({
              path: item.path,
              version: item.version,
              hasUiManagement: item.hasUiManagement,
              active: Boolean(activeDir && sameEnginePath(item.path, activeDir)),
            })),
            ...(latestRelease ? { latestRelease } : {}),
          },
        };
      }
      case "update_engine": {
        const settings = await native.getSettings();
        const directUrl = str(args.url);
        const requestedTag = str(args.tag);
        const explicitDest = str(args.destDir);
        const installRoot = settings.engine.installRoot.trim();
        if (!explicitDest && !installRoot) {
          return { ok: false, error: "尚未配置引擎安装目录（engine.installRoot），请先指定 installRoot 或传 destDir。" };
        }
        if (directUrl) {
          const dest = explicitDest || pickEngineUpdateDest(installRoot, requestedTag || "custom", str(args.backend) || settings.engine.backend || undefined);
          const task = enqueueEngineInstall({
            url: directUrl,
            dest,
            label: requestedTag ? `安装引擎 ${requestedTag}` : "安装引擎",
          });
          return {
            ok: true,
            value: {
              upToDate: false,
              taskId: task.id,
              status: task.status,
              title: task.title,
              destDir: dest,
              url: directUrl,
              mirrorPreferred: settings.preferChinaMirror !== false,
              note: "引擎下载任务已入队，请用 get_task 轮询直到 completed 或 failed，完成后可调用 manage_engine(action='start_service') 启动服务。",
            },
          };
        }
        const release = requestedTag
          ? (() => native.listReleases().then((list) => {
              const matched = list.find((r) => r.tag === requestedTag || engineVersionKey(r.tag) === engineVersionKey(requestedTag));
              if (!matched) throw new AppError({ category: "operational", code: "release_not_found", message: `未找到版本 ${requestedTag}，可用 get_engine_status(checkUpdate=true) 查看最新正式版。`, operation: "listReleases" });
              return matched;
            }))()
          : native.checkUpdate();
        const rel = await release;
        const hw = await native.hardware().catch(() => null);
        const configuredBackend = settings.engine.backend && settings.engine.backend !== "auto" ? settings.engine.backend : "";
        const backend = str(args.backend) || configuredBackend || hw?.recommendedBackend || "cpu";
        const asset = await native.recommendAsset(rel, backend);
        if (!asset) {
          return { ok: false, error: `版本 ${rel.tag} 没有找到匹配后端「${backend}」的预编译资产包。` };
        }
        const activeDir = settings.engine.activeVersionDir || "";
        const activeProbe = activeDir ? await native.probe(activeDir).catch(() => null) : null;
        if (args.force !== true && activeProbe?.version && engineVersionKey(activeProbe.version) === engineVersionKey(rel.tag)) {
          return {
            ok: true,
            value: {
              upToDate: true,
              status: "completed",
              tag: rel.tag,
              version: activeProbe.version,
              activeVersionDir: activeDir,
            },
          };
        }
        const dest = explicitDest || pickEngineUpdateDest(installRoot, rel.tag, asset.variant || backend);
        const task = enqueueEngineInstall({
          url: asset.url,
          dest,
          label: `更新引擎 ${rel.tag}`,
        });
        return {
          ok: true,
          value: {
            upToDate: false,
            taskId: task.id,
            status: task.status,
            title: task.title,
            tag: rel.tag,
            backend,
            asset: { name: asset.name, url: asset.url, size: asset.size, variant: asset.variant },
            destDir: dest,
            mirrorPreferred: settings.preferChinaMirror !== false,
            note: "引擎下载任务已入队，请用 get_task 轮询直到 completed 或 failed，完成后可调用 manage_engine(action='start_service') 启动服务。",
          },
        };
      }
      case "manage_engine": {
        const action = str(args.action);
        const dir = str(args.dir);
        switch (action) {
          case "start_service": {
            const service = await native.startService();
            notifySettingsChanged();
            return { ok: true, value: { action, service } };
          }
          case "stop_service": {
            const service = await native.stopService();
            notifySettingsChanged();
            return { ok: true, value: { action, service } };
          }
          case "restart_service": {
            const service = await native.restartService();
            notifySettingsChanged();
            return { ok: true, value: { action, service } };
          }
          case "unload_models": {
            await unloadAll();
            const service = await native.serviceStatus().catch(() => null);
            return { ok: true, value: { action, unloaded: true, service } };
          }
          case "switch_version": {
            if (!dir) return { ok: false, error: "switch_version 必须传入引擎目录 dir。" };
            if (hasActiveQueueTasks()) {
              return { ok: false, error: "当前有推理或下载任务正在进行，请等待完成后再切换引擎。" };
            }
            const probe = await native.activateEngine(dir, false);
            notifySettingsChanged();
            return { ok: true, value: { action, activeVersionDir: probe.path, version: probe.version, probe } };
          }
          case "delete_version": {
            if (!dir) return { ok: false, error: "delete_version 必须传入引擎目录 dir。" };
            await native.deleteEngine(dir);
            notifySettingsChanged();
            return { ok: true, value: { action, deletedDir: dir } };
          }
          default:
            return {
              ok: false,
              error: `未知引擎操作「${action || "（空）"}」，支持 start_service / stop_service / restart_service / unload_models / switch_version / delete_version。`,
            };
        }
      }
      case "get_default_models": {
        const requestedOp = str(args.operation);
        const ops = requestedOp
          ? MODEL_OPERATIONS.filter((o) => o.id === requestedOp)
          : MODEL_OPERATIONS;
        if (!ops.length) {
          return {
            ok: false,
            error: `未知任务类型「${requestedOp}」，可用值为：${MODEL_OPERATIONS.map((o) => o.id).join(" / ")}。`,
          };
        }
        const settings = await native.getSettings();
        const installed = await collectInstalledIds(settings.paths.modelsRoot, families.flatMap((f) => f.packages));
        const defaults = ops.map((op) => {
          const configured = str(settings.modelDefaults?.[op.id]);
          const opFamilies = modelsForOperation(op.id);
          return {
            operation: op.id,
            label: op.label,
            defaultPackageId: configured || null,
            mode: configured ? "pinned" : "auto",
            configuredInstalled: configured ? installed.has(configured) : null,
            availableFamilies: opFamilies.map((f) => ({
              family: f.family,
              name: f.display_name,
              recommendedPackage: f.recommended_package || null,
              installedPackages: f.packages.filter((p) => installed.has(p.id)).map((p) => p.id),
            })),
          };
        });
        return { ok: true, value: defaults };
      }
      case "set_default_model": {
        const opRaw = str(args.operation) as ModelOperation;
        const opMeta = MODEL_OPERATIONS.find((o) => o.id === opRaw);
        if (!opMeta) {
          return {
            ok: false,
            error: `未知任务类型「${opRaw || "（空）"}」，可用值为：${MODEL_OPERATIONS.map((o) => o.id).join(" / ")}。`,
          };
        }
        const settings = await native.getSettings();
        const requested = str(args.model);
        const shouldReset = args.reset === true || requested === "";
        if (shouldReset) {
          const nextDefaults = { ...settings.modelDefaults, [opMeta.id]: "" };
          await native.saveSettings({ ...settings, modelDefaults: nextDefaults });
          notifySettingsChanged();
          return {
            ok: true,
            value: {
              operation: opMeta.id,
              label: opMeta.label,
              defaultPackageId: null,
              mode: "auto",
            },
          };
        }
        const available = modelsForOperation(opMeta.id);
        const installed = await collectInstalledIds(settings.paths.modelsRoot, families.flatMap((f) => f.packages));
        const exact = operationPackage(available, requested);
        const resolved = exact ?? (() => {
          const fam = available.find((f) => f.family === requested);
          if (!fam) return undefined;
          const pkg = fam.packages.find((p) => installed.has(p.id))
            ?? recommendedPackage(fam)
            ?? fam.packages[0];
          return pkg ? { family: fam, pkg } : undefined;
        })();
        if (!resolved) {
          return {
            ok: false,
            error: `模型「${requested}」不存在或不支持「${opMeta.label}（${opMeta.id}）」，请用 list_models(operation="${opMeta.id}") 查看可用模型。`,
          };
        }
        const nextDefaults = { ...settings.modelDefaults, [opMeta.id]: resolved.pkg.id };
        await native.saveSettings({ ...settings, modelDefaults: nextDefaults });
        notifySettingsChanged();
        const isInstalled = installed.has(resolved.pkg.id);
        return {
          ok: true,
          value: {
            operation: opMeta.id,
            label: opMeta.label,
            family: resolved.family.family,
            defaultPackageId: resolved.pkg.id,
            mode: "pinned",
            installed: isInstalled,
            ...(isInstalled ? {} : { note: `该默认模型包尚未下载，可调用 download_model(model="${resolved.pkg.id}") 下载。` }),
          },
        };
      }
      case "get_local_llm_status": {
        const [settings, status] = await Promise.all([native.getSettings(), native.localLlmStatus()]);
        return {
          ok: true,
          value: {
            providerMode: settings.ai.providerMode ?? "auto",
            localModelId: settings.ai.localModelId || "qwen2_5_3b_q4_k_m",
            localBackend: settings.ai.localBackend || "auto",
            localIdleUnloadSec: settings.ai.localIdleUnloadSec ?? 45,
            preferChinaMirror: settings.preferChinaMirror !== false,
            ...status,
          },
        };
      }
      case "setup_local_llm": {
        const action = str(args.action);
        const settings = await native.getSettings();
        if (action === "release") {
          await native.stopLocalLlm();
          return { ok: true, value: { action, released: true } };
        }
        const nextAi = {
          ...settings.ai,
          ...(str(args.model) ? { localModelId: str(args.model) } : {}),
          ...(str(args.providerMode) ? { providerMode: str(args.providerMode) as Settings["ai"]["providerMode"] } : {}),
          ...(str(args.backend) ? { localBackend: str(args.backend) } : {}),
          ...(num(args.idleUnloadSec) != null && num(args.idleUnloadSec)! >= 0
            ? { localIdleUnloadSec: Math.round(num(args.idleUnloadSec)!) }
            : {}),
        };
        if (action === "set_mode") {
          await native.saveSettings({ ...settings, ai: nextAi });
          notifySettingsChanged();
          return { ok: true, value: { action, ai: nextAi } };
        }
        if (action === "install") {
          const st = await native.localLlmStatus();
          const presetId = str(args.model) || nextAi.localModelId || "qwen2_5_3b_q4_k_m";
          const preset = st.presets.find((p) => p.id === presetId);
          if (!preset) {
            return {
              ok: false,
              error: `未知内置本地文本模型「${presetId}」，可选：${st.presets.map((p) => p.id).join(" / ")}。`,
            };
          }
          if (st.runtimeInstalled && preset.installed) {
            await native.saveSettings({
              ...settings,
              ai: {
                ...nextAi,
                localModelId: presetId,
                providerMode: nextAi.providerMode === "external" ? "auto" : (nextAi.providerMode || "auto"),
              },
            });
            notifySettingsChanged();
            return {
              ok: true,
              value: {
                alreadyInstalled: true,
                status: "completed",
                model: presetId,
                localPath: preset.localPath,
              },
            };
          }
          if (
            str(args.backend) ||
            str(args.providerMode) ||
            (num(args.idleUnloadSec) != null && num(args.idleUnloadSec)! >= 0)
          ) {
            await native.saveSettings({ ...settings, ai: nextAi });
          }
          const task = enqueueLocalLlmSetup({
            presetId,
            providerMode: (str(args.providerMode) as Settings["ai"]["providerMode"]) || undefined,
          });
          return {
            ok: true,
            value: {
              alreadyInstalled: false,
              taskId: task.id,
              status: task.status,
              title: task.title,
              model: presetId,
              sizeBytes: preset.sizeBytes,
              note: "内置本地文本模型部署任务已入队（优先国内镜像下载），请用 get_task 轮询直到 completed。",
            },
          };
        }
        return {
          ok: false,
          error: `未知操作「${action || "（空）"}」，支持 install / set_mode / release。`,
        };
      }
      case "list_voices": {
        const voices = await listVoices();
        return {
          ok: true,
          value: voices.map(serializeVoice),
        };
      }
      case "add_voice": {
        const filePath = str(args.filePath);
        if (!filePath) return { ok: false, error: "缺少 filePath 参数" };
        const missing = await ensureFile(filePath, "音色文件");
        if (missing) return missing;

        const id = str(args.id) || undefined;
        const overwrite = args.overwrite === true;

        if (/\.adv$/i.test(filePath)) {
          const imported = await native.importVoicePackage(filePath, id, overwrite);
          notifyVoicesChanged();
          const voices = await listVoices();
          const entry = voices.find((v) => v.id === imported.id);
          return {
            ok: true,
            value: entry ? serializeVoice(entry) : imported,
          };
        }

        const displayName = str(args.displayName);
        const promptText = str(args.promptText);
        const language = normalizeVoiceLanguage(str(args.language));
        const tone = str(args.tone);
        const tags = strArray(args.tags);
        const derivedId = id || (displayName ? displayName.replace(/[^\w-]+/g, "_").replace(/^_+|_+$/g, "") || undefined : undefined);

        const prepared = await prepareWavSource(filePath);
        try {
          const entry = await native.importVoice(
            prepared.wavPath,
            promptText,
            derivedId,
            overwrite,
            language || undefined,
            tone || undefined,
          );
          if (displayName || tags.length) {
            await native.updateVoiceMeta(entry.id, displayName || entry.displayName, tags);
          }
          notifyVoicesChanged();
          const voices = await listVoices();
          const updated = voices.find((v) => v.id === entry.id) ?? entry;
          return { ok: true, value: serializeVoice(updated) };
        } finally {
          if (prepared.cleanupDir) {
            await native.removePath(prepared.cleanupDir).catch(() => undefined);
          }
        }
      }
      case "save_voice_card": {
        const rawTakes = Array.isArray(args.takes) ? args.takes : [];
        if (!rawTakes.length) {
          return { ok: false, error: "takes 不能为空，至少需要提供 1 段录音（含 filePath 与 promptText）。" };
        }
        const voiceId = str(args.voiceId) || null;
        const displayName = str(args.displayName);
        const tags = strArray(args.tags);
        if (!voiceId && !displayName) {
          return { ok: false, error: "新建角色音色卡时必须提供 displayName；若要追加到已有角色，请传 voiceId。" };
        }
        if (voiceId) {
          const voices = await listVoices();
          if (!voices.some((v) => v.id === voiceId)) {
            return { ok: false, error: `音色 ${voiceId} 不存在，请先用 list_voices 查询。` };
          }
        }

        const pendingDir = await createPending(`mcp-card-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
        try {
          const preparedTakes: { language?: string; source: string; tone: string; promptText: string }[] = [];
          for (let i = 0; i < rawTakes.length; i += 1) {
            const item = rawTakes[i] as Record<string, unknown>;
            const filePath = str(item?.filePath || item?.source);
            const promptText = str(item?.promptText);
            const language = normalizeVoiceLanguage(str(item?.language));
            const tone = str(item?.tone) || PRIMARY_TONE;
            if (!filePath) return { ok: false, error: `第 ${i + 1} 段缺少 filePath` };
            if (!promptText) return { ok: false, error: `第 ${i + 1} 段（${formatTakeLabel({ language, tone })}）缺少 promptText` };
            const missing = await ensureFile(filePath, `第 ${i + 1} 段录音`);
            if (missing) return missing;
            const { wavPath } = await prepareWavSource(filePath, `${pendingDir}\\t${i}`);
            preparedTakes.push({
              ...(language ? { language } : {}),
              source: wavPath,
              tone,
              promptText,
            });
          }

          const entry = await native.saveVoiceCard({
            id: voiceId,
            displayName: voiceId ? "" : displayName,
            tags: voiceId ? [] : tags,
            takes: preparedTakes,
          });

          const primaryTone = str(args.primaryTone);
          const primaryLanguage = normalizeVoiceLanguage(str(args.primaryLanguage));
          if (!voiceId && primaryTone) {
            await native.promoteVoiceTake(entry.id, primaryTone, primaryLanguage || undefined).catch(() => undefined);
          }

          notifyVoicesChanged();
          const voices = await listVoices();
          const finalEntry = voices.find((v) => v.id === entry.id) ?? entry;
          return { ok: true, value: serializeVoice(finalEntry) };
        } finally {
          await native.removePath(pendingDir).catch(() => undefined);
        }
      }
      case "update_voice": {
        const voiceId = str(args.voiceId);
        if (!voiceId) return { ok: false, error: "缺少 voiceId 参数" };
        const voices = await listVoices();
        const existing = voices.find((v) => v.id === voiceId);
        if (!existing) return { ok: false, error: `音色 ${voiceId} 不存在，请用 list_voices 查询。` };

        const nextName = args.displayName !== undefined ? str(args.displayName) || existing.displayName : existing.displayName;
        const nextTags = Array.isArray(args.tags) ? strArray(args.tags) : existing.tags;
        if (args.displayName !== undefined || Array.isArray(args.tags)) {
          await native.updateVoiceMeta(voiceId, nextName, nextTags);
        }
        if (typeof args.promptText === "string") {
          await native.updateVoicePrompt(voiceId, args.promptText.trim());
        }
        if (args.updateTake && typeof args.updateTake === "object") {
          const u = args.updateTake as Record<string, unknown>;
          const tone = str(u.tone);
          if (!tone) return { ok: false, error: "updateTake 缺少 tone 参数" };
          const lang = u.language !== undefined ? normalizeVoiceLanguage(str(u.language)) : undefined;
          const nextPrompt = typeof u.promptText === "string" ? u.promptText.trim() : undefined;
          const nextTone = typeof u.newTone === "string" && u.newTone.trim() ? u.newTone.trim() : undefined;
          const nextLang =
            "newLanguage" in u && u.newLanguage !== undefined
              ? normalizeVoiceLanguage(str(u.newLanguage))
              : undefined;
          await native.updateVoiceTake(voiceId, tone, nextPrompt, nextTone, lang, nextLang);
        }
        if (args.promoteTake && typeof args.promoteTake === "object") {
          const p = args.promoteTake as Record<string, unknown>;
          const tone = str(p.tone);
          const lang = normalizeVoiceLanguage(str(p.language));
          if (!tone) return { ok: false, error: "promoteTake 缺少 tone 参数" };
          await native.promoteVoiceTake(voiceId, tone, lang || undefined);
        }
        if (args.removeTake && typeof args.removeTake === "object") {
          const r = args.removeTake as Record<string, unknown>;
          const tone = str(r.tone);
          const lang = normalizeVoiceLanguage(str(r.language));
          if (!tone) return { ok: false, error: "removeTake 缺少 tone 参数" };
          await native.removeVoiceTake(voiceId, tone, lang || undefined);
        }

        notifyVoicesChanged();
        const refreshed = (await listVoices()).find((v) => v.id === voiceId) ?? existing;
        return { ok: true, value: serializeVoice(refreshed) };
      }
      case "export_voice_card": {
        const voiceId = str(args.voiceId);
        if (!voiceId) return { ok: false, error: "缺少 voiceId 参数" };
        const voices = await listVoices();
        const existing = voices.find((v) => v.id === voiceId);
        if (!existing) return { ok: false, error: `音色 ${voiceId} 不存在，请先用 list_voices 查询。` };

        let outputPath = str(args.outputPath);
        if (!outputPath) {
          const settings = await native.getSettings();
          const safeBase =
            (existing.displayName || existing.id).replace(/[<>:"/\\|?*\x00-\x1f]/g, "_").trim() || existing.id;
          outputPath = `${settings.paths.resultsDir}\\voices\\${safeBase}.adv`;
        } else if (!/\.adv$/i.test(outputPath)) {
          outputPath = `${outputPath}.adv`;
        }

        await native.exportVoicePackage(voiceId, outputPath);
        const takes = existing.takes ?? [];
        const languages = voiceLanguages(takes)
          .filter(Boolean)
          .map((code) => ({ code, label: voiceLanguageLabel(code) }));
        return {
          ok: true,
          value: {
            voiceId: existing.id,
            displayName: existing.displayName,
            outputPath,
            takeCount: Math.max(1, takes.length),
            languages,
          },
        };
      }
      case "delete_voice": {
        const voiceId = str(args.voiceId);
        if (!voiceId) return { ok: false, error: "缺少 voiceId 参数" };
        const voices = await listVoices();
        if (!voices.some((v) => v.id === voiceId)) {
          return { ok: false, error: `音色 ${voiceId} 不存在，请用 list_voices 查询。` };
        }
        await native.deleteVoice(voiceId);
        notifyVoicesChanged();
        return { ok: true, value: { deleted: true, voiceId } };
      }
      case "submit_tts": {
        const text = str(args.text);
        if (!text) return { ok: false, error: "缺少 text 参数" };
        const settings = await native.getSettings();
        const voice = str(args.voice);
        const voiceId = str(args.voiceId);
        const referenceFile = str(args.referenceAudio);
        const cloning = Boolean(voiceId || referenceFile);
        if ([voice, voiceId, referenceFile].filter(Boolean).length > 1) {
          return { ok: false, error: "voice、voiceId、referenceAudio 只能传一个：内置音色、音色库声音、临时参考录音三选一。" };
        }
        const hit = await resolveOperationModel(settings, cloning ? "clone" : "tts", str(args.model));
        if (!hit.ok) return hit;
        if (cloning && !acceptsSpeechReference(hit.family, hit.pkg)) {
          return { ok: false, error: `模型 ${hit.family.display_name} 不支持参考录音，请用 list_models(operation="clone") 换一个能克隆的模型。` };
        }
        const builtinVoice = voice ? findBuiltinVoice(hit.family, voice) : hit.family.default_voice;
        if (voice && !builtinVoice) {
          return {
            ok: false,
            error: `模型 ${hit.family.display_name} 不支持音色「${voice}」。可用内置音色：${hit.family.builtin_voices.join("、") || "（仅默认）"}。`,
          };
        }
        const voices = await listVoices();
        const extras = commonSpeechExtras(args);
        let reference: Record<string, unknown> = { voice: builtinVoice, sharedVoice: "", referenceSource: "builtin" };
        if (voiceId) {
          const entry = voices.find((v) => v.id === voiceId);
          if (!entry) return { ok: false, error: `音色 ${voiceId} 不存在，请先用 list_voices 查询。` };
          reference = { voice: "", sharedVoice: voiceId, sharedLanguage: str(args.voiceLanguage), sharedTake: str(args.voiceTone), referenceSource: "library" };
        } else if (referenceFile) {
          const missing = await ensureFile(referenceFile, "参考录音");
          if (missing) return missing;
          const referenceText = str(args.referenceText);
          if (!referenceText && hit.family.options.request.some((option) => option.name === "reference_text" && option.required)) {
            return { ok: false, error: `模型 ${hit.family.display_name} 需要 referenceText：请逐字填写参考录音里说的话（可先用 submit_transcription 转录）。` };
          }
          reference = { voice: "", sharedVoice: "", referenceAudio: referenceFile, referenceText, referenceSource: "temporary" };
        }
        return {
          ok: true,
          value: {
            ...enqueueTask(
              "tts",
              cloning ? `AI 助手 · 克隆配音` : `AI 助手 · 配音`,
              {
                family: hit.family.family,
                packageId: hit.pkg.id,
                precision: hit.pkg.precision,
                text,
                ...reference,
                ...extras,
                mode: "tts",
              },
              speechRunner(settings, voices),
            ),
            effectiveModel: hit.family.family,
            effectivePackage: hit.pkg.id,
          },
        };
      }
      case "submit_voice_design": {
        const text = str(args.text);
        const voiceDescription = str(args.voiceDescription);
        if (!text) return { ok: false, error: "缺少 text 参数" };
        if (!voiceDescription) return { ok: false, error: "缺少 voiceDescription 参数（声音描述）" };

        const settings = await native.getSettings();
        const hit = await resolveOperationModel(settings, "design", str(args.model));
        if (!hit.ok) return hit;

        const saveRaw = args.saveAsVoice && typeof args.saveAsVoice === "object"
          ? (args.saveAsVoice as Record<string, unknown>)
          : null;
        let saveSpec: { voiceId: string | null; displayName: string; language: string; tone: string; tags: string[] } | null = null;
        const voices = await listVoices();
        if (saveRaw) {
          const targetId = str(saveRaw.voiceId) || null;
          const displayName = str(saveRaw.displayName);
          if (targetId && !voices.some((v) => v.id === targetId)) {
            return { ok: false, error: `saveAsVoice.voiceId「${targetId}」不存在，请先用 list_voices 查询。` };
          }
          if (!targetId && !displayName) {
            return { ok: false, error: "saveAsVoice 新建角色卡时必须提供 displayName（或传 voiceId 追加到已有角色）。" };
          }
          saveSpec = {
            voiceId: targetId,
            displayName,
            language: normalizeVoiceLanguage(str(saveRaw.language) || str(args.language)),
            tone: str(saveRaw.tone) || PRIMARY_TONE,
            tags: strArray(saveRaw.tags),
          };
        }

        const extras = commonSpeechExtras(args);
        return {
          ok: true,
          value: {
            ...enqueueTask(
              "design",
              saveSpec?.displayName ? `AI 助手 · 声音设计（${saveSpec.displayName}）` : "AI 助手 · 声音设计",
              {
                family: hit.family.family,
                packageId: hit.pkg.id,
                precision: hit.pkg.precision,
                text,
                voice: "",
                sharedVoice: "",
                ...extras,
                instruct: voiceDescription,
                mode: "design",
                referenceSource: "builtin",
              },
              (task, signal) =>
                executeSpeech(task, signal, settings, voices).then(async (patch) => {
                  if (saveSpec && patch.status === "completed" && patch.resultPath) {
                    try {
                      const entry = await native.saveVoiceCard({
                        id: saveSpec.voiceId,
                        displayName: saveSpec.voiceId ? "" : saveSpec.displayName,
                        tags: saveSpec.voiceId ? [] : saveSpec.tags,
                        takes: [
                          {
                            ...(saveSpec.language ? { language: saveSpec.language } : {}),
                            source: patch.resultPath,
                            tone: saveSpec.tone,
                            promptText: text,
                          },
                        ],
                      });
                      notifyVoicesChanged();
                      await notifyIfHidden("AudioDesk", `声音设计完成，已存入「${entry.displayName}」`);
                      return {
                        ...patch,
                        savedVoiceId: entry.id,
                        textResult: `已自动保存到角色音色库：${entry.displayName}（id: ${entry.id}）`,
                      };
                    } catch (err) {
                      const reason = err instanceof Error ? err.message : String(err);
                      await notifyIfHidden("AudioDesk", "声音设计已完成（自动入库失败）");
                      return {
                        ...patch,
                        warnings: [...(patch.warnings ?? []), `声音已生成，但自动保存到音色库失败：${reason}`],
                      };
                    }
                  }
                  await notifyIfHidden("AudioDesk", "声音设计已完成");
                  return patch;
                }),
            ),
            effectiveModel: hit.family.family,
            effectivePackage: hit.pkg.id,
            willAutoSaveVoice: Boolean(saveSpec),
          },
        };
      }
      case "get_music_generation_guide": {
        const model = str(args.model) || "yue2";
        if (model !== "yue2") {
          return { ok: false, error: `当前还没有 ${model} 的专用创作指南；可用值：yue2。` };
        }
        return { ok: true, value: yue2Guide(args) };
      }
      case "submit_music": {
        const prompt = str(args.prompt);
        if (!prompt) return { ok: false, error: "缺少 prompt 参数" };
        const settings = await native.getSettings();
        const hit = await resolveOperationModel(settings, "music", str(args.model));
        if (!hit.ok) return hit;
        const duration = num(args.durationSec);
        const seed = num(args.seed);
        if (seed != null && (!Number.isInteger(seed) || seed < 0)) {
          return { ok: false, error: "seed 必须是非负整数" };
        }
        const steps = num(args.steps);
        if (steps != null && (!Number.isInteger(steps) || steps < 1)) {
          return { ok: false, error: "steps 必须是正整数" };
        }
        const guidanceScale = num(args.guidanceScale);
        if (guidanceScale != null && (guidanceScale < 0 || guidanceScale > 20)) {
          return { ok: false, error: "guidanceScale 必须在 0 到 20 之间" };
        }
        const instrumental = args.instrumental === true;
        const lyrics = instrumental ? "" : str(args.lyrics);
        const title = str(args.title);
        const lengthPreset = str(args.lengthPreset);
        if (lengthPreset && !(lengthPreset in MUSIC_LENGTH_PRESETS)) {
          return { ok: false, error: `未知 lengthPreset：${lengthPreset}` };
        }
        const cot = str(args.cot);
        if (cot && !["full", "melody", "off"].includes(cot)) {
          return { ok: false, error: `未知 cot 模式：${cot}（可用 full / melody / off）` };
        }
        const stopAfter = str(args.stopAfter) || "audio";
        if (!["abc", "audio"].includes(stopAfter)) {
          return { ok: false, error: `未知 stopAfter：${stopAfter}（可用 abc / audio）` };
        }
        const sourceAudio = str(args.sourceAudio);
        const arLora = str(args.arLora);
        const narLora = str(args.narLora);
        const genericLora = str(args.lora);
        const arLoraScale = num(args.arLoraScale);
        const narLoraScale = num(args.narLoraScale);
        const loraScale = num(args.loraScale);
        if (arLora) {
          const missing = await ensureFile(arLora, "AR LoRA 权重文件");
          if (missing) return missing;
        }
        if (narLora) {
          const missing = await ensureFile(narLora, "NAR LoRA 权重文件");
          if (missing) return missing;
        }
        if (genericLora) {
          const missing = await ensureFile(genericLora, "LoRA 权重文件");
          if (missing) return missing;
        }
        let abcText = str(args.abc);
        const abcFile = str(args.abcFile);
        if (!abcText && abcFile) {
          const missing = await ensureFile(abcFile, "ABC 乐谱文件");
          if (missing) return missing;
          abcText = (await native.readText(abcFile)).trim();
        }
        const yue2 = hit.family.family === "yue2";
        const warnings: string[] = [];

        if (sourceAudio) {
          const missing = await ensureFile(sourceAudio, "翻唱原曲音频");
          if (missing) return missing;
          if (yue2) {
            const transcriber = packageById(SHEETSAGE2_PACKAGE_ID);
            const installed = await collectInstalledIds(settings.paths.modelsRoot, families.flatMap((f) => f.packages));
            if (!transcriber || !installed.has(transcriber.pkg.id)) {
              return {
                ok: false,
                error: `YuE2 音频翻唱需要本机已安装 SheetSage2（sheetsage2_orig），可先调用 download_model(model="${SHEETSAGE2_PACKAGE_ID}") 下载。`,
              };
            }
          }
        }
        if (yue2 && abcText) {
          if (cot === "off") {
            return { ok: false, error: "传入自定义 ABC 乐谱时不能使用 cot=\"off\"，请使用 cot=\"full\" 或 cot=\"melody\"。" };
          }
          try {
            const report = inspectYue2Abc(abcText);
            if (cot === "melody" && report.voices.Vocal.chordCount > 0) {
              warnings.push("当前 ABC 仍包含和弦符号；cot=\"melody\" 不会自动去和弦，建议先调 edit_music_score(action=\"strip_chords\") 或设 keepHarmony=false。");
            }
          } catch (err) {
            return {
              ok: false,
              error: `传入的 ABC 乐谱不符合 YuE2 原生方言：${err instanceof Error ? err.message : String(err)}`,
            };
          }
        }

        const keepHarmony =
          typeof args.keepHarmony === "boolean"
            ? args.keepHarmony
            : cot === "melody"
              ? false
              : true;
        const keepVoice = (str(args.keepVoice) || "both") as "both" | Yue2VoiceName;
        if (!["both", "Vocal", "Ins"].includes(keepVoice)) {
          return { ok: false, error: `未知 keepVoice：${keepVoice}（可用 both / Vocal / Ins）` };
        }
        const instrumentalTransfer =
          typeof args.instrumentalTransfer === "boolean"
            ? args.instrumentalTransfer
            : yue2 && instrumental && !abcText && cot !== "off" && stopAfter === "audio";

        const lyricLines = effectiveLyricLines(lyrics);
        const length = musicLengthAdvice(duration, lengthPreset);
        if (yue2 && duration != null && stopAfter === "audio") {
          warnings.push("YuE2 不支持精确 durationSec，最终长度主要由歌词结构和有效歌词行数决定。");
          if (!instrumental && !sourceAudio && !abcText && (lyricLines < length.suggestedLyricLines.min || lyricLines > length.suggestedLyricLines.max)) {
            warnings.push(
              `当前有 ${lyricLines} 行有效歌词；目标约 ${duration} 秒时建议 ${length.suggestedLyricLines.min}-${length.suggestedLyricLines.max} 行。`,
            );
          }
        }
        if (yue2 && prompt.split(/[,，]/).filter(Boolean).length < 4) {
          warnings.push("YuE2 风格描述较短；建议写明语言、流派、情绪、主唱、主要乐器、速度和制作风格。");
        }

        const isCover = Boolean(sourceAudio);
        const taskLabel = stopAfter === "abc"
          ? (title ? `AI 助手 · 乐谱规划 ${title}` : "AI 助手 · 乐谱规划")
          : isCover
            ? (title ? `AI 助手 · 翻唱 ${title}` : "AI 助手 · 翻唱")
            : title
              ? `AI 助手 · ${title}`
              : "AI 助手 · 音乐";

        const queued = enqueueTask(
          "music",
          taskLabel,
          {
            mode: isCover ? "cover" : "simple",
            title,
            family: hit.family.family,
            packageId: hit.pkg.id,
            precision: hit.pkg.precision,
            prompt: instrumental && !/(纯音乐|无人声|instrumental)/i.test(prompt) ? `${prompt}, instrumental, no vocals` : prompt,
            lyrics,
            instrumental,
            instrumentalTransfer,
            sourceAudio: sourceAudio || undefined,
            abc: abcText || undefined,
            cot: cot || undefined,
            stopAfter,
            keepHarmony,
            keepVoice,
            steps: steps != null ? String(steps) : undefined,
            guidance: guidanceScale != null ? String(guidanceScale) : undefined,
            arLora: arLora || undefined,
            arLoraScale: arLora && arLoraScale != null ? String(arLoraScale) : undefined,
            narLora: narLora || undefined,
            narLoraScale: narLora && narLoraScale != null ? String(narLoraScale) : undefined,
            lora: genericLora || undefined,
            loraScale: genericLora && loraScale != null ? String(loraScale) : undefined,
            seed: seed != null ? String(seed) : undefined,
            duration: !yue2 && duration ? String(duration) : undefined,
            requestedDurationSec: duration,
            lengthPreset: lengthPreset || undefined,
            durationControl: yue2 ? "lyrics_structure" : duration ? "duration_sec" : "model_default",
            route: isCover ? "cover" : "text2music",
          },
          (task, signal) =>
            executeMusic(task, signal, settings).then(async (patch) => {
              await notifyIfHidden(
                "AudioDesk",
                stopAfter === "abc"
                  ? "ABC 乐谱规划完成"
                  : patch.warnings?.length
                    ? "音乐生成完成（含提醒）"
                    : "音乐生成完成",
              );
              return patch;
            }),
        );
        return {
          ok: true,
          value: {
            ...queued,
            effectiveModel: hit.family.family,
            effectivePackage: hit.pkg.id,
            stopAfter,
            cot: cot || (isCover ? (keepHarmony ? "full" : "melody") : "full"),
            instrumentalTransfer,
            requestedDurationSec: duration ?? null,
            durationControl: yue2 ? "lyrics_structure" : duration ? "duration_sec" : "model_default",
            effectiveLyricLines: lyricLines,
            suggestedLyricLines: yue2 && (duration != null || lengthPreset) ? length.suggestedLyricLines : null,
            warnings,
          },
        };
      }
      case "submit_sfx": {
        const settings = await native.getSettings();
        const hit = await resolveOperationModel(settings, "sfx", str(args.model));
        if (!hit.ok) return hit;
        const prompt = str(args.prompt);
        const videoFile = str(args.videoFile);
        const sourceAudio = str(args.sourceAudio);
        if (!prompt && !(hit.family.family === "controlfoley" && videoFile)) {
          return { ok: false, error: "缺少 prompt 参数（或使用 ControlFoley 时提供 videoFile）" };
        }
        if (videoFile) {
          const missing = await ensureFile(videoFile, "参考视频文件");
          if (missing) return missing;
        }
        if (sourceAudio) {
          const missing = await ensureFile(sourceAudio, "参考音频文件");
          if (missing) return missing;
        }
        const duration = num(args.durationSec) ?? (hit.family.family === "stable_audio" ? 5 : undefined);
        const seed = num(args.seed);
        if (seed != null && (!Number.isInteger(seed) || seed < 0)) {
          return { ok: false, error: "seed 必须是非负整数" };
        }
        const steps = num(args.steps);
        if (steps != null && (!Number.isInteger(steps) || steps < 1)) {
          return { ok: false, error: "steps 必须是正整数" };
        }
        const guidanceScale = num(args.guidanceScale);
        if (guidanceScale != null && (guidanceScale < 0 || guidanceScale > 20)) {
          return { ok: false, error: "guidanceScale 必须在 0 到 20 之间" };
        }
        const title = str(args.title);
        const queued = enqueueTask(
          "sfx",
          title ? `AI 助手 · ${title}` : "AI 助手 · 音效创作",
          {
            title,
            family: hit.family.family,
            packageId: hit.pkg.id,
            precision: hit.pkg.precision,
            prompt,
            negativePrompt: str(args.negativePrompt),
            duration: duration != null ? String(duration) : "",
            steps: steps != null ? String(steps) : "",
            guidance: guidanceScale != null ? String(guidanceScale) : "",
            seed: seed != null ? String(seed) : "",
            videoFile,
            sourceAudio,
          },
          (task, signal) =>
            executeSfx(task, signal, settings).then(async (patch) => {
              await notifyIfHidden("AudioDesk", "音效生成完成");
              return patch;
            }),
        );
        return {
          ok: true,
          value: {
            ...queued,
            effectiveModel: hit.family.family,
            effectivePackage: hit.pkg.id,
          },
        };
      }
      case "list_loras": {
        const inventory = await native.listLoras();
        return { ok: true, value: inventory };
      }
      case "manage_lora_training":
        return manageLoraTraining(args);
      case "transcribe_music_score": {
        const file = str(args.filePath);
        if (!file) return { ok: false, error: "缺少 filePath 参数" };
        const missing = await ensureFile(file, "待转谱音频");
        if (missing) return missing;
        const settings = await native.getSettings();
        const transcriber = packageById(SHEETSAGE2_PACKAGE_ID);
        const installed = await collectInstalledIds(settings.paths.modelsRoot, families.flatMap((f) => f.packages));
        if (!transcriber || !installed.has(transcriber.pkg.id)) {
          return {
            ok: false,
            error: `SheetSage2（sheetsage2_orig）尚未安装，可先调用 download_model(model="${SHEETSAGE2_PACKAGE_ID}") 下载后再提取乐谱。`,
          };
        }
        const stripChords = args.stripChords === true;
        const instrumentalize = args.instrumentalize === true;
        const keepVoice = (str(args.keepVoice) || "both") as "both" | Yue2VoiceName;
        if (!["both", "Vocal", "Ins"].includes(keepVoice)) {
          return { ok: false, error: `未知 keepVoice：${keepVoice}（可用 both / Vocal / Ins）` };
        }
        const fileName = file.split(/[\\/]/).pop() || file;
        return {
          ok: true,
          value: enqueueTask(
            "music",
            `AI 助手 · 乐谱提取 ${fileName}`,
            {
              tool: "score_transcribe",
              family: "sheetsage2",
              packageId: transcriber.pkg.id,
              file,
              sourceAudio: file,
              stripChords,
              instrumentalize,
              keepVoice,
            },
            (task, signal) =>
              executeScoreTranscription(task, signal, settings).then(async (patch) => {
                await notifyIfHidden("AudioDesk", "乐谱提取完成");
                return patch;
              }),
          ),
        };
      }
      case "edit_music_score": {
        const action = str(args.action);
        if (!["inspect", "strip_chords", "instrumentalize", "compare", "compile_events"].includes(action)) {
          return { ok: false, error: `未知 action：${action || "（空）"}（可用 inspect / strip_chords / instrumentalize / compare / compile_events）` };
        }
        const loadAbc = async (textKey: string, fileKey: string, label: string): Promise<string> => {
          const direct = str(args[textKey]);
          if (direct) return direct;
          const filePath = str(args[fileKey]);
          if (!filePath) throw new Error(`缺少 ${textKey} 或 ${fileKey}（${label}）`);
          const missing = await ensureFile(filePath, label);
          if (missing) throw new Error(missing.error || `${label}不存在`);
          return (await native.readText(filePath)).trim();
        };
        const savePath = str(args.savePath);

        if (action === "inspect") {
          const abc = await loadAbc("abc", "abcFile", "ABC 乐谱");
          const report = inspectYue2Abc(abc);
          return { ok: true, value: { valid: true, report } };
        }
        if (action === "strip_chords") {
          const abc = await loadAbc("abc", "abcFile", "原 ABC 乐谱");
          const keepVoice = (str(args.keepVoice) || "both") as "both" | Yue2VoiceName;
          if (!["both", "Vocal", "Ins"].includes(keepVoice)) {
            return { ok: false, error: `未知 keepVoice：${keepVoice}` };
          }
          const output = stripYue2Chords(abc, keepVoice);
          if (savePath) await native.writeText(savePath, output);
          return {
            ok: true,
            value: {
              abc: output,
              keepVoice,
              report: inspectYue2Abc(output),
              savedPath: savePath || null,
            },
          };
        }
        if (action === "instrumentalize") {
          const abc = await loadAbc("abc", "abcFile", "原 ABC 乐谱");
          const overlap = (str(args.overlap) || "vocal") as "vocal" | "error";
          if (!["vocal", "error"].includes(overlap)) {
            return { ok: false, error: `未知 overlap：${overlap}（可用 vocal / error）` };
          }
          const keepChords = args.keepChords !== false;
          const { abc: output, transfer } = instrumentalizeYue2Abc(abc, { overlap, keepChords });
          if (savePath) await native.writeText(savePath, output);
          return {
            ok: true,
            value: {
              abc: output,
              transfer,
              report: inspectYue2Abc(output),
              savedPath: savePath || null,
            },
          };
        }
        if (action === "compare") {
          const beforeAbc = await loadAbc("abc", "abcFile", "修改前 ABC 乐谱");
          const afterAbc = await loadAbc("afterAbc", "afterAbcFile", "修改后 ABC 乐谱");
          const keepVoice = (str(args.keepVoice) || "both") as "both" | Yue2VoiceName;
          if (!["both", "Vocal", "Ins"].includes(keepVoice)) {
            return { ok: false, error: `未知 keepVoice：${keepVoice}` };
          }
          const allowTempoChange = args.allowTempoChange === true;
          const comparison = compareYue2Abc(beforeAbc, afterAbc, { voices: keepVoice, allowTempoChange });
          return { ok: true, value: comparison };
        }
        // compile_events
        if (!args.events || typeof args.events !== "object") {
          return { ok: false, error: "compile_events 缺少 events 对象（需含 bpm、bars、notes）" };
        }
        const compiled = compileYue2Events(args.events as Yue2EventScoreInput);
        // 额外用 parseYue2Abc 双重确认可逆性
        parseYue2Abc(compiled.abc);
        if (savePath) await native.writeText(savePath, compiled.abc);
        return {
          ok: true,
          value: {
            abc: compiled.abc,
            report: compiled.report,
            savedPath: savePath || null,
          },
        };
      }
      case "submit_transcription":
      case "submit_audio_enhance":
      case "submit_audio_separation":
      case "submit_voice_conversion":
      case "submit_audio_align": {
        const file = str(args.filePath);
        if (!file) return { ok: false, error: "缺少 filePath 参数" };
        const missing = await ensureFile(file, "输入音频");
        if (missing) return missing;
        const toolMap = {
          submit_transcription: "asr",
          submit_audio_enhance: "enhance",
          submit_audio_separation: "separate",
          submit_voice_conversion: "vc",
          submit_audio_align: "align",
        } as const;
        const tool = toolMap[name as keyof typeof toolMap];
        if (!tool) return { ok: false, error: `未知工具：${name}` };
        const settings = await native.getSettings();
        const voices = await listVoices();
        const operation = tool as ModelOperation;
        const hit = await resolveOperationModel(settings, operation, str(args.model));
        // 增强在无模型时可退回内置峰值归一化
        if (!hit.ok && tool !== "enhance") return hit;
        const builtin = tool === "enhance" && !hit.ok;
        const knownText = str(args.knownText);
        if (tool === "align" && hit.ok && !knownText && ["align", "forced_alignment"].includes(audioTask(hit.family, "align"))) {
          return { ok: false, error: `${hit.family.display_name} 是文本对齐模型，需要 knownText（与音频逐字对应的文本，可先用 submit_transcription 转录）。` };
        }
        let targetVoiceId = "";
        if (tool === "vc") {
          targetVoiceId = str(args.targetVoiceId);
          const voice = voices.find((v) => v.id === targetVoiceId);
          if (!voice) return { ok: false, error: `目标音色 ${targetVoiceId || "（空）"} 不存在，请用 list_voices 查询。` };
        }
        const label = { asr: "转录", enhance: "增强", separate: "分离", vc: "声音转换", align: "对齐分析" }[tool]!;
        const fileName = file.split(/[\\/]/).pop() || file;
        return {
          ok: true,
          value: enqueueTask(
            tool,
            `AI 助手 · ${label} ${fileName}`,
            {
              tool,
              family: hit.ok ? hit.family.family : undefined,
              packageId: hit.ok ? hit.pkg.id : undefined,
              precision: hit.ok ? hit.pkg.precision : undefined,
              file,
              language: str(args.language) || undefined,
              targetVoice: targetVoiceId || undefined,
              knownText: tool === "align" ? knownText : undefined,
              builtin: builtin || undefined,
            },
            (task, signal) =>
              executeAudio(task, signal, settings, voices).then(async (patch) => {
                await notifyIfHidden("AudioDesk", "音频处理完成");
                return patch;
              }),
          ),
        };
      }
      case "get_task": {
        const id = str(args.taskId);
        const task = queue.list().find((t) => t.id === id);
        if (!task) return { ok: false, error: `任务 ${id || "（空）"} 不存在，可用 list_tasks 查看最近任务。` };
        return {
          ok: true,
          value: {
            id: task.id,
            title: task.title,
            kind: task.kind,
            status: task.status,
            elapsedMs: task.elapsedMs ?? null,
            error: task.error ?? null,
            textResult: task.textResult ?? null,
            warnings: task.warnings ?? [],
            savedVoiceId: task.savedVoiceId ?? null,
            downloadMessage: task.downloadMessage ?? null,
            downloadPercent: task.downloadPercent ?? null,
            resultPath: task.resultPath ?? null,
            resultDir: task.resultDir ?? null,
            tracks: task.tracks?.map((t) => t.name) ?? [],
          },
        };
      }
      case "list_tasks": {
        const tasks = queue.list().slice(0, 10);
        return {
          ok: true,
          value: tasks.map((t) => ({ id: t.id, title: t.title, kind: t.kind, status: t.status, createdAt: t.createdAt })),
        };
      }
      default:
        return { ok: false, error: `未知工具：${name}` };
    }
  } catch (err) {
    const message = err instanceof AppError ? err.message : err instanceof Error ? err.message : String(err);
    return { ok: false, error: message };
  }
}
