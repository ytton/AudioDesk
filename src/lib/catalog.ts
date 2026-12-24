import raw from "@/data/catalog.json";
import rawSizes from "@/data/model-sizes.json";
import { withBuiltinVoices } from "./builtinVoices";
import type { ModelFamily, ModelPackage, SpeechMode, AudioTool } from "./types";

interface CatalogFile {
  schema_version: number;
  families: ModelFamily[];
}

const catalog = raw as CatalogFile;
const bundledSizes = rawSizes.packages as Record<string, { repo: string; revision: string; files: string[]; size_bytes: number }>;

export const families: ModelFamily[] = (catalog.families ?? []).map(withBuiltinVoices);

const CATEGORY_LABELS: Record<string, string> = {
  asr: "语音识别",
  tts: "语音合成",
  voice_conversion: "声音转换",
  audio_generation: "音频生成",
  audio_tools: "音频工具",
  speech_analysis: "语音分析",
  music_analysis: "音乐分析",
  music_training: "LoRA 训练",
  community: "社区模型",
};

const TASK_LABELS: Record<string, string> = {
  asr: "语音识别",
  tts: "语音合成",
  clone: "声音克隆",
  vc: "声音转换",
  svc: "歌声转换",
  sep: "音频分离",
  align: "强制对齐",
  diar: "说话人分离",
  vad: "语音活动检测",
  classify: "音频分类",
  design: "声音设计",
  edit: "音频编辑",
  music: "音乐生成",
  sfx: "音效生成",
  midi: "MIDI 生成",
  s2s: "语音到语音",
  turn: "轮次检测",
  wake_word: "唤醒词",
  speaker: "声纹识别",
  music_caption: "曲风识别",
  music_train: "LoRA 训练",
};

export function categoryLabel(category: string) {
  return CATEGORY_LABELS[category] ?? category;
}

export function taskLabel(task: string) {
  return TASK_LABELS[task] ?? task;
}

export function bundledPackageSize(pkg: ModelPackage): number | undefined {
  if (pkg.download?.kind === "unsupported") return undefined;
  if (pkg.download?.size_bytes && pkg.download.size_bytes > 0) return pkg.download.size_bytes;
  const row = bundledSizes[pkg.id];
  if (!row || row.repo !== (pkg.download?.repo || "audio-cpp/audio.cpp-gguf") ||
      row.revision !== (pkg.download?.revision || "main")) return undefined;
  const files = [...new Set(pkg.files)].sort();
  if (files.length !== row.files.length || files.some((file, index) => file !== row.files[index])) return undefined;
  return Number.isFinite(row.size_bytes) && row.size_bytes > 0 ? row.size_bytes : undefined;
}

export function familyById(id: string) {
  return families.find((f) => f.family === id);
}

export function packageById(id: string): { family: ModelFamily; pkg: ModelPackage } | null {
  for (const family of families) {
    const pkg = family.packages.find((p) => p.id === id);
    if (pkg) return { family, pkg };
  }
  return null;
}

export function tasksOf(family: ModelFamily): string[] {
  return family.tasks.map((t) => t.toLowerCase());
}

export function supportsSpeech(family: ModelFamily, mode: SpeechMode): boolean {
  const tasks = tasksOf(family);
  const caps = family.capabilities || {};
  if (mode === "tts") return tasks.includes("tts") || tasks.includes("text_to_speech");
  if (mode === "clone") {
    const ttsCaps = Array.isArray(caps.tts) ? caps.tts : [];
    return (
      (tasks.includes("clone") || tasks.includes("tts")) &&
      (tasks.includes("clone") || ttsCaps.includes("voice_clone") ||
        ttsCaps.includes("zero_shot") ||
        ttsCaps.includes("reference_audio") ||
        family.options.request.some((o) => /voice_ref|reference|prompt_wav|ref_audio/.test(o.name)))
    );
  }
  const designCaps = Array.isArray(caps.tts) ? caps.tts : [];
  return (
    tasks.includes("design") ||
    (Array.isArray(caps.design) && caps.design.includes("voice_design")) ||
    designCaps.includes("voice_design") ||
    (tasks.includes("tts") && family.options.request.some((o) => /instruct|instruction|voice_desc|description/.test(o.name)))
  );
}

export function supportsAudioTool(family: ModelFamily, tool: AudioTool): boolean {
  const tasks = tasksOf(family);
  if (tool === "asr") return tasks.includes("asr") || tasks.includes("stt") || tasks.includes("transcription");
  if (tool === "vc") {
    return (
      tasks.includes("vc") ||
      tasks.includes("svc") ||
      tasks.includes("voice_conversion") ||
      tasks.includes("voice-conversion")
    );
  }
  if (tool === "separate") return tasks.includes("sep") || tasks.includes("separation") || tasks.includes("mss");
  if (tool === "enhance") return tasks.includes("enhance") || tasks.includes("denoise") || (Array.isArray(family.capabilities.s2s) && family.capabilities.s2s.includes("audio_enhancement"));
  if (tool === "align") return tasks.some((t) => ["align", "forced_alignment", "vad", "diar", "classify", "turn", "wake_word"].includes(t));
  return false;
}

export function supportsMusic(family: ModelFamily): boolean {
  // 训练套件与分析模型名字里也带 yue / music，但不能生成歌曲
  if (family.needs_extra_input || /_training$|_analysis$/.test(family.category || "")) return false;
  const tasks = tasksOf(family);
  return (
    tasks.includes("t2m") ||
    tasks.includes("music") ||
    tasks.includes("text_to_music") ||
    family.category === "music" ||
    /ace_step|yue|minimax_music|stable_audio/.test(family.family)
  );
}

export function supportsSfx(family: ModelFamily): boolean {
  if (family.needs_extra_input || family.family === "liveavatar") return false;
  const tasks = tasksOf(family);
  return tasks.includes("sfx") || family.family === "midashenglm_gen";
}

export function visibleRequestParams(family: ModelFamily): typeof family.options.request {
  const hide = new Set(["phonemes", "exec_plan"]);
  return family.options.request.filter((o) => !hide.has(o.name));
}

export function recommendedPackage(family: ModelFamily): ModelPackage | undefined {
  return (
    family.packages.find((p) => p.id === family.recommended_package) ||
    family.packages.find((p) => p.default) ||
    family.packages.find((p) => /q8|q4|q5/.test(p.id)) ||
    family.packages[0]
  );
}

export function packageLocalDir(modelsRoot: string, pkg: ModelPackage) {
  const target = pkg.target_directory || pkg.id;
  return `${modelsRoot.replace(/[\\/]+$/, "")}\\${target.replace(/\//g, "\\")}`;
}

export function huggingfaceFileUrl(pkg: ModelPackage, file: string) {
  const repo = pkg.download?.repo || "audio-cpp/audio.cpp-gguf";
  const revision = pkg.download?.revision || "main";
  const encodedRevision = revision.split("/").map(encodeURIComponent).join("/");
  const encodedFile = file.split("/").map(encodeURIComponent).join("/");
  return `https://huggingface.co/${repo}/resolve/${encodedRevision}/${encodedFile}`;
}

export function modelFileUrl(pkg: ModelPackage, file: string) {
  return pkg.download?.files?.[file] || huggingfaceFileUrl(pkg, file);
}

export function smallVerifyPackages(): { family: ModelFamily; pkg: ModelPackage }[] {
  const ids = ["kokoro_82m_q8_0", "kitten_tts_nano_q8", "pocket_tts", "fun_asr_nano_2512_q8_0", "citrinet_asr_q8_0"];
  const found: { family: ModelFamily; pkg: ModelPackage }[] = [];
  for (const id of ids) {
    const hit = packageById(id);
    if (hit) found.push(hit);
  }
  if (found.length === 0) {
    for (const family of families.filter((f) => supportsSpeech(f, "tts"))) {
      const pkg = recommendedPackage(family);
      if (pkg) found.push({ family, pkg });
      if (found.length >= 3) break;
    }
  }
  return found;
}
