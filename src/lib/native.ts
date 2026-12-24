import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  AppUpdateInfo,
  CommandError,
  DatasetTrack,
  EngineProbe,
  EngineRelease,
  GgufInfo,
  HardwareInfo,
  ImportedVoice,
  LoraEntry,
  LoraInventory,
  LoraPair,
  LoraTrainEnvStatus,
  LoraTrainRequest,
  LoraTrainSnapshot,
  MusicStyleAnalysis,
  McpTunnelStatus,
  ProxyJson,
  ResourceSample,
  ServiceStatus,
  Settings,
  VoiceEntry,
  VoicePackageManifest,
  VoiceTake,
} from "./types";

export class AppError extends Error {
  readonly payload: CommandError;
  constructor(payload: CommandError) {
    super(payload.message);
    this.payload = payload;
    this.name = payload.category === "fault" ? "FaultError" : "AppError";
  }
}

function asError(err: unknown, operation: string): AppError {
  if (err instanceof AppError) return err;
  if (typeof err === "object" && err && "message" in err && "category" in err) {
    return new AppError(err as CommandError);
  }
  if (typeof err === "string") {
    try {
      const parsed = JSON.parse(err) as CommandError;
      if (parsed.message) return new AppError(parsed);
    } catch {
      /* keep */
    }
    return new AppError({
      category: "operational",
      code: "invoke",
      message: err,
      operation,
    });
  }
  return new AppError({
    category: "fault",
    code: "invoke",
    message: err instanceof Error ? err.message : String(err),
    operation,
    details: err instanceof Error ? err.stack : undefined,
  });
}

async function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return await invoke<T>(cmd, args);
  } catch (err) {
    throw asError(err, cmd);
  }
}

export const native = {
  getAppInfo: () => call<{ name: string; version: string; paths: Record<string, string> }>("get_app_info"),
  checkAppUpdate: () => call<AppUpdateInfo | null>("check_app_update"),
  downloadAppUpdate: () => call<void>("download_app_update"),
  installAppUpdate: () => call<void>("install_app_update"),
  takeAppUpdatedFrom: () => call<string | null>("take_app_updated_from"),
  getSettings: () => call<Settings>("get_settings"),
  saveSettings: (settings: Settings, recover = false) =>
    call<Settings>("save_settings", { settings, recover }),
  hardware: () => call<HardwareInfo>("hardware_info"),
  sample: () => call<ResourceSample>("resource_sample"),
  autostartStatus: () => call<{ enabled: boolean; command: string | null }>("autostart_status"),
  checkUpdate: () => call<EngineRelease>("check_engine_update"),
  listReleases: () => call<EngineRelease[]>("list_engine_releases"),
  recommendAsset: (release: EngineRelease, backend: string) =>
    call<{ name: string; url: string; size: number; platform: string; arch: string; variant: string } | null>(
      "recommend_engine_asset",
      { release, backend },
    ),
  probe: (dir: string) => call<EngineProbe>("probe_engine", { dir }),
  readEngineModelSpecs: () => call<unknown[]>("read_engine_model_specs"),
  listLocalEngines: () => call<EngineProbe[]>("list_local_engines"),
  deleteEngine: (dir: string) => call<void>("delete_engine", { dir }),
  attach: (dir: string) => call<EngineProbe>("attach_engine", { dir }),
  downloadEngine: (url: string, destDir: string) => call<EngineProbe>("download_engine", { url, destDir }),
  cancelEngineDownload: () => call<void>("cancel_engine_download"),
  serviceStatus: () => call<ServiceStatus>("get_service_status"),
  engineLogs: () => call<string[]>("get_engine_logs"),
  startService: () => call<ServiceStatus>("start_service"),
  stopService: () => call<ServiceStatus>("stop_service"),
  restartService: () => call<ServiceStatus>("restart_service"),
  engineJson: (req: { method: string; path: string; body?: unknown; timeoutMs?: number; audioDir?: string }) =>
    call<ProxyJson>("engine_json", { req }),
  engineBytes: (req: { method: string; path: string; body?: unknown; timeoutMs?: number }, dest: string) =>
    call<{ status: number; path: string; bytes: number; contentType: string; wallMs?: string; rtf?: string }>(
      "engine_bytes",
      { req, dest },
    ),
  transcribe: (model: string, wavPath: string, language?: string, details = true, instruct?: string) =>
    call<unknown>("transcribe_file", { model, wavPath, language, details, instruct }),
  recognizeMusicStyle: (modelsRoot: string, audioPath: string) =>
    call<MusicStyleAnalysis>("recognize_music_style", { modelsRoot, audioPath }),
  listVoices: () => call<{ voices: VoiceEntry[]; warning?: string | null }>("list_voices"),
  importVoice: (source: string, prompt: string, id?: string, overwrite = false, language?: string, tone?: string) =>
    call<VoiceEntry>("import_voice", { source, prompt, id, overwrite, language, tone }),
  activateEngine: (dir: string, busy: boolean) => call<EngineProbe>("activate_engine", { dir, busy }),
  aiFetchModels: (baseUrl: string, apiKey: string) => call<string[]>("ai_fetch_models", { baseUrl, apiKey }),
  aiTestConnection: (baseUrl: string, apiKey: string, model?: string) =>
    call<{ ok: boolean; latencyMs: number; modelCount: number; modelAvailable: boolean | null; message: string }>(
      "ai_test_connection",
      { baseUrl, apiKey, model },
    ),
  aiChat: (req: {
    requestId: string;
    baseUrl: string;
    apiKey: string;
    model: string;
    messages: { role: string; content: unknown; tool_calls?: unknown; tool_call_id?: string }[];
    maxOutput: number;
    reasoningLevel: string;
    reasoningParam: string;
    tools?: unknown[];
    background?: boolean;
  }) => call<void>("ai_chat", { req }),
  aiChatCancel: () => call<void>("ai_chat_cancel"),
  localLlmStatus: () => call<import("./types").LocalLlmStatus>("local_llm_status"),
  installLocalLlmRuntime: () => call<string>("install_local_llm_runtime"),
  downloadLocalLlmModel: (presetId: string) => call<string>("download_local_llm_model", { presetId }),
  cancelLocalLlmDownload: () => call<void>("cancel_local_llm_download"),
  ensureLocalLlmRunning: () => call<import("./types").LocalLlmEndpoint>("ensure_local_llm_running"),
  stopLocalLlm: () => call<void>("stop_local_llm"),
  mcpBridgeComplete: (id: number, result: { ok: boolean; value?: unknown; error?: string }) =>
    call<boolean>("mcp_bridge_complete", { id, result }),
  mcpStatus: () => call<{ running: boolean; port: number | null; error: string | null; host?: string | null }>("mcp_status"),
  mcpTunnelStatus: () => call<McpTunnelStatus>("mcp_tunnel_status"),
  mcpTunnelStart: () => call<McpTunnelStatus>("mcp_tunnel_start"),
  mcpTunnelStop: () => call<McpTunnelStatus>("mcp_tunnel_stop"),
  resolveCall: <T>(func: string, args: Record<string, unknown>) => call<T>("resolve_call", { func, args }),
  resolvePing: () => call<{ ok: boolean; version?: string; scriptVersion?: number; scriptCurrent?: number }>("resolve_ping"),
  resolveInstallScript: () => call<string>("resolve_install_script"),
  readMediaBase64: (path: string) => call<string | null>("read_media_base64", { path }),
  updateVoicePrompt: (id: string, prompt: string) => call<void>("update_voice_prompt", { id, prompt }),
  deleteVoice: (id: string) => call<void>("delete_voice", { id }),
  pickFolder: (title: string) => call<string | null>("pick_folder", { title }),
  pickFile: (title: string, filters?: [string, string[]][]) =>
    call<string | null>("pick_file", { title, filters }),
  pickFiles: (title: string, filters?: [string, string[]][]) =>
    call<string[] | null>("pick_files", { title, filters }),
  scanDirTree: (path: string, maxDepth = 4) =>
    call<{ path: string; rel: string; name: string; size: number }[]>("scan_dir_tree", { path, maxDepth }),
  inspectGguf: (path: string) => call<GgufInfo>("inspect_gguf", { path }),
  importModelFiles: (id: string, files: { src: string; dest: string }[], removeSource = false) =>
    call<{ copied: number; bytes: number }>("import_model_files", { id, files, removeSource }),
  saveFileDialog: (title: string, defaultName: string) =>
    call<string | null>("save_file_dialog", { title, defaultName }),
  saveResult: (taskId: string, audioBase64: string | null, audioName: string, manifest: unknown) =>
    call<{ directory: string; audioPath?: string; manifestPath: string; files?: string[] }>("save_result", {
      taskId,
      audioBase64,
      audioName,
      manifest,
    }),
  commitPending: (pendingDir: string, taskId: string, manifest: unknown, primaryAudio?: string | null, resultsRoot?: string) =>
    call<{ directory: string; audioPath?: string; manifestPath: string; files?: string[] }>("commit_pending", {
      pendingDir,
      taskId,
      manifest,
      primaryAudio,
      resultsRoot,
    }),
  processWav: (src: string, dest: string, op: string) =>
    call<{ path: string; bytes: number }>("process_wav", { src, dest, op }),
  concatWav: (paths: string[], dest: string, gapsMs?: number[]) =>
    call<{ path: string; bytes: number }>(
      "concat_wav",
      gapsMs?.some((g) => g > 0) ? { paths, dest, gapsMs } : { paths, dest },
    ),
  wavDuration: (path: string) => call<number | null>("wav_duration", { path }),
  updateVoiceMeta: (id: string, displayName: string, tags: string[]) =>
    call<void>("update_voice_meta", { id, displayName, tags }),
  exportVoice: (id: string, dest: string) => call<void>("export_voice", { id, dest }),
  listVoiceTakes: (id: string) => call<VoiceTake[]>("list_voice_takes", { id }),
  addVoiceTake: (id: string, source: string, tone: string, promptText: string, language?: string) =>
    call<VoiceTake>("add_voice_take", { id, source, tone, promptText, language }),
  updateVoiceTake: (
    id: string,
    tone: string,
    promptText?: string,
    newTone?: string,
    language?: string,
    newLanguage?: string,
  ) => call<void>("update_voice_take", { id, tone, promptText, newTone, language, newLanguage }),
  removeVoiceTake: (id: string, tone: string, language?: string) =>
    call<void>("remove_voice_take", { id, tone, language }),
  promoteVoiceTake: (id: string, tone: string, language?: string) =>
    call<void>("promote_voice_take", { id, tone, language }),
  saveVoiceCard: (input: {
    id?: string | null;
    displayName: string;
    tags: string[];
    takes: { language?: string; source: string; tone: string; promptText: string }[];
    overwrite?: boolean;
  }) => call<VoiceEntry>("save_voice_card", {
    id: input.id ?? null,
    displayName: input.displayName,
    tags: input.tags,
    takes: input.takes,
    overwrite: input.overwrite ?? false,
  }),
  exportVoicePackage: (id: string, dest: string) => call<void>("export_voice_package", { id, dest }),
  inspectVoicePackage: (path: string) => call<VoicePackageManifest>("inspect_voice_package", { path }),
  importVoicePackage: (source: string, id?: string, overwrite = false) =>
    call<ImportedVoice>("import_voice_package", { source, id, overwrite }),
  listLoras: () => call<LoraInventory>("list_loras"),
  importLora: (source: string, name?: string, role?: string) =>
    call<LoraEntry>("import_lora", { source, name: name || null, role: role || null }),
  deleteLora: (path: string) => call<void>("delete_lora", { path }),
  openLoraDir: () => call<string>("open_lora_dir"),
  loraTrainEnvStatus: () => call<LoraTrainEnvStatus>("lora_train_env_status"),
  loraTrainInstallCuda: () => call<string>("lora_train_install_cuda"),
  loraTrainScanDataset: (dir: string) => call<DatasetTrack[]>("lora_train_scan_dataset", { dir }),
  loraTrainSaveSidecar: (
    audioPath: string,
    style: string,
    lyrics: string,
    instrumental: boolean,
    meta?: { genre?: string; bpm?: string; key?: string; signature?: string },
  ) =>
    call<void>("lora_train_save_sidecar", {
      audioPath,
      style,
      lyrics,
      instrumental,
      genre: meta?.genre ?? "",
      bpm: meta?.bpm ?? "",
      key: meta?.key ?? "",
      signature: meta?.signature ?? "",
    }),
  loraTrainStart: (request: LoraTrainRequest) => call<LoraTrainSnapshot>("lora_train_start", { request }),
  loraTrainCancel: () => call<LoraTrainSnapshot>("lora_train_cancel"),
  loraTrainStatus: () => call<LoraTrainSnapshot>("lora_train_status"),
  loraTrainAdoptCheckpoint: (runDir: string, step: number, displayName: string, trigger: string) =>
    call<LoraPair>("lora_train_adopt_checkpoint", { runDir, step, displayName, trigger }),
  loraTrainDeleteRun: (runDir: string) => call<void>("lora_train_delete_run", { runDir }),
  listDir: (path: string) => call<string[]>("list_dir", { path }),
  copyPath: (src: string, dest: string) => call<void>("copy_path", { src, dest }),
  writeBytes: (path: string, base64Data: string) => call<void>("write_bytes", { path, base64Data }),
  readText: (path: string) => call<string>("read_text", { path }),
  writeText: (path: string, text: string) => call<void>("write_text", { path, text }),
  openPath: (path: string) => call<void>("open_path", { path }),
  revealPath: (path: string) => call<void>("reveal_path", { path }),
  copyFileToClipboard: (path: string) => call<void>("copy_file_to_clipboard", { path }),
  removePath: (path: string) => call<void>("remove_path", { path }),
  cleanPending: (finished: string[], keep: string[]) => call<number>("clean_pending", { finished, keep }),
  fileSize: (path: string) => call<number | null>("file_size", { path }),
  cancelDownload: (id: string) => call<void>("cancel_download", { id }),
  pathExists: (path: string) => call<boolean>("path_exists", { path }),
  ensureDir: (path: string) => call<void>("ensure_dir", { path }),
  downloadUrl: (url: string, dest: string, event?: string, id?: string) =>
    call<number>("download_url", { url, dest, event, id }),
  saveWindowState: (window: Settings["window"]) => call<void>("save_window_state", { window }),
  openMusicPlayer: (taskId: string, title?: string) => call<void>("open_music_player", { taskId, title: title || null, dark: document.documentElement.dataset.theme === "dark" }),
  showMainWindow: () => call<void>("show_main_window"),
  requestExit: (force = false) => call<void>("request_exit", { force }),
  reportNativeFault: (message: string, details?: string) =>
    call<void>("report_native_fault", { message, details }),
  diagnosticsEnabled: () => call<boolean>("diagnostics_enabled"),
};

export function onEvent<T>(name: string, handler: (payload: T) => void): Promise<UnlistenFn> {
  return listen<T>(name, (e) => handler(e.payload));
}

export function isCancelled(err: unknown): boolean {
  return err instanceof AppError && err.payload.category === "cancelled";
}

export function isFault(err: unknown): boolean {
  return err instanceof AppError && err.payload.category === "fault";
}
