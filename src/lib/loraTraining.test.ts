import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  env: {} as Record<string, unknown>,
  snap: {} as Record<string, unknown>,
  tracks: [] as Record<string, unknown>[],
  busy: false,
  start: vi.fn(),
  save: vi.fn(async () => {}),
  adopt: vi.fn(async (runDir: string, step: number, name: string, trigger: string) => ({ runDir, step, name, trigger })),
  unload: vi.fn(async () => {}),
}));

vi.mock("./engineApi", () => ({ unloadAll: state.unload }));
vi.mock("./engineInstall", () => ({ hasActiveQueueTasks: () => state.busy }));
vi.mock("./native", () => ({
  native: {
    loraTrainEnvStatus: async () => state.env,
    loraTrainStatus: async () => state.snap,
    loraTrainScanDataset: async () => state.tracks,
    loraTrainSaveSidecar: state.save,
    loraTrainStart: state.start,
    loraTrainAdoptCheckpoint: state.adopt,
  },
}));

import { manageLoraTraining } from "./loraTraining";

const snap = (status: string) => ({ status, runName: "a", runDir: "D:\\runs\\a", stage: "train", stageIndex: 5, stageTotal: 5, currentStep: 10, totalSteps: 200, startedAt: null, finishedAt: null, error: null, steps: [{ step: 10, loss: 1.5 }], checkpoints: [], logs: Array.from({ length: 50 }, (_, i) => `l${i}`) });
const track = (over = {}) => ({ audioPath: "D:\\songs\\1.wav", durationSec: 60, style: "indie pop", genre: "pop", bpm: "100", key: "C", signature: "4/4", lyrics: "[Verse]\n你好", instrumental: false, ...over });

beforeEach(() => {
  vi.clearAllMocks();
  state.busy = false;
  state.env = { packReady: true, cudaRuntimeReady: true, runs: [{ name: "a", trigger: "t", datasetDir: "D:\\songs", runDir: "D:\\runs\\a", createdAt: "", checkpoints: [{ step: 40 }, { step: 20 }] }] };
  state.snap = snap("idle");
  state.tracks = [track()];
  state.start.mockImplementation(async () => snap("running"));
});

describe("manageLoraTraining", () => {
  it("开始训练前逐项检查环境、排队任务和标注，失败时不会启动", async () => {
    const start = () => manageLoraTraining({ action: "start", datasetDir: "D:\\songs" });
    state.env.packReady = false;
    expect(await start()).toMatchObject({ ok: false, error: expect.stringContaining("训练套件") });
    state.env.packReady = true;
    state.env.cudaRuntimeReady = false;
    expect(await start()).toMatchObject({ ok: false, error: expect.stringContaining("install_runtime") });
    state.env.cudaRuntimeReady = true;
    state.snap = snap("running");
    expect(await start()).toMatchObject({ ok: false, error: expect.stringContaining("已有训练") });
    state.snap = snap("idle");
    state.busy = true;
    expect(await start()).toMatchObject({ ok: false, error: expect.stringContaining("排队") });
    state.busy = false;
    state.tracks = [track({ style: "" })];
    expect(await start()).toMatchObject({ ok: false, error: expect.stringContaining("label") });
    expect(state.start).not.toHaveBeenCalled();
  });

  it("环境就绪后释放模型并按预设启动，只返回精简进度", async () => {
    const r = await manageLoraTraining({ action: "start", datasetDir: "D:\\songs", name: "我的嗓音", trigger: "me", preset: "fast" });
    expect(r.ok).toBe(true);
    expect(state.unload).toHaveBeenCalled();
    expect(state.start.mock.calls[0][0]).toMatchObject({ name: "我的嗓音", trigger: "me", datasetDir: "D:\\songs", resumeRunDir: null, recipe: { preset: "fast" } });
    expect((r as { value: { recentLogs: string[]; loss: number } }).value).toMatchObject({ loss: 1.5, recentLogs: ["l45", "l46", "l47", "l48", "l49"] });
  });

  it("标注只改传入的字段，且只能改数据集里的歌", async () => {
    const r = await manageLoraTraining({ action: "label", datasetDir: "D:\\songs", filePath: "d:\\songs\\1.wav", style: "city pop" });
    expect(r.ok).toBe(true);
    expect(state.save).toHaveBeenCalledWith("D:\\songs\\1.wav", "city pop", "[Verse]\n你好", false, { genre: "pop", bpm: "100", key: "C", signature: "4/4" });
    expect((await manageLoraTraining({ action: "label", datasetDir: "D:\\songs", filePath: "C:\\别处.wav", style: "x" })).ok).toBe(false);
    expect(state.save).toHaveBeenCalledTimes(1);
  });

  it("入库默认取步数最大的检查点，不存在的步数会报出可选项", async () => {
    await manageLoraTraining({ action: "adopt" });
    expect(state.adopt).toHaveBeenCalledWith("D:\\runs\\a", 40, "a step40", "t");
    expect(await manageLoraTraining({ action: "adopt", step: 30 })).toMatchObject({ ok: false, error: expect.stringContaining("40、20") });
  });
});
