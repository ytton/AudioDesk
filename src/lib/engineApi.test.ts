import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  statuses: [] as { healthy: boolean; lifecycle: string }[],
  started: 0,
  files: new Map<string, number>(),
  downloads: [] as { url: string; dest: string; id?: string }[],
  requests: [] as string[],
  engineJson: vi.fn(async (_req: { path: string }) => ({ json: {} })),
}));

vi.mock("./native", () => ({
  AppError: class AppError extends Error {
    payload: Record<string, unknown>;
    constructor(payload: Record<string, unknown>) {
      super(String(payload.message));
      this.payload = payload;
    }
  },
  native: {
    engineJson: (req: { path: string }) => {
      state.requests.push(req.path);
      return state.engineJson(req);
    },
    serviceStatus: async () => {
      const next = state.statuses.shift();
      if (!next) throw new Error("serviceStatus 队列已空");
      return next;
    },
    startService: async () => {
      state.started += 1;
      return state.statuses[0] ?? { healthy: true, lifecycle: "ready" };
    },
    fileSize: async (path: string) => state.files.get(path) ?? null,
    ensureDir: async () => {},
    downloadUrl: async (url: string, dest: string, _event?: string, id?: string) => {
      state.downloads.push({ url, dest, id });
      state.files.set(dest, 1);
    },
  },
}));

import { downloadPackageFiles, ensureEngineReady, ensureLoaded, missingPackageFiles, modelPathFor, packageIsInstalled, withEngineSession } from "./engineApi";
import { families, packageLocalDir } from "./catalog";
import { requiredLocalFiles } from "./packages";

beforeEach(() => {
  state.statuses = [];
  state.started = 0;
  state.files.clear();
  state.downloads = [];
  state.requests = [];
  state.engineJson.mockReset().mockResolvedValue({ json: {} });
});

describe("task-scoped model lifetime", () => {
  const family = families.find(item => item.family === "yue2")!;
  const pkg = family.packages.find(item => item.id === "yue2_main_q8_0")!;
  const load = () => ensureLoaded(family, pkg, "E:\\models", "gen");

  it("keeps the model through all segments and waits for release before the next operation", async () => {
    let finishUnload!: () => void;
    const unload = new Promise<void>(resolve => { finishUnload = resolve; });
    state.engineJson.mockImplementation(async req => {
      if (req.path.includes("unload")) await unload;
      return { json: {} };
    });
    const events: string[] = [];
    const first = withEngineSession(async () => {
      await load();
      events.push("segment-1", "segment-2");
      expect(state.requests).toEqual(["/v1/models/load"]);
      return "audio.wav";
    });
    const second = withEngineSession(async () => { events.push("next-task"); });
    await vi.waitFor(() => expect(state.requests).toContain("/v1/tasks/unload_all_models"));
    expect(events).toEqual(["segment-1", "segment-2"]);
    finishUnload();
    await expect(first).resolves.toBe("audio.wav");
    await second;
    expect(events).toEqual(["segment-1", "segment-2", "next-task"]);
    expect(state.requests).toEqual(["/v1/models/load", "/v1/tasks/unload_all_models"]);
  });

  it.each(["failed", "cancelled", "load-failed"])("releases resources when the operation is %s", async outcome => {
    if (outcome === "load-failed") {
      state.engineJson.mockImplementation(async req => {
        if (req.path === "/v1/models/load") throw new Error("load-failed");
        return { json: {} };
      });
    }
    await expect(withEngineSession(async () => {
      await load();
      throw new Error(outcome);
    })).rejects.toThrow(outcome);
    expect(state.requests.at(-1)).toBe("/v1/tasks/unload_all_models");
  });

  it("preserves generated audio if both release endpoints fail and allows later tasks", async () => {
    const warning = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    try {
      state.engineJson.mockImplementation(async req => {
        if (req.path.includes("unload")) throw new Error("engine busy");
        return { json: {} };
      });
      await expect(withEngineSession(async () => { await load(); return "saved.wav"; })).resolves.toBe("saved.wav");
      expect(state.requests.slice(-2)).toEqual(["/v1/tasks/unload_all_models", "/v1/models/unload"]);
      expect(warning).toHaveBeenCalledOnce();
      await expect(withEngineSession(async () => "next")).resolves.toBe("next");
    } finally {
      warning.mockRestore();
    }
  });
});

describe("ensureEngineReady", () => {
  it("服务已健康时直接返回，不触发启动", async () => {
    state.statuses = [{ healthy: true, lifecycle: "ready" }];
    const st = await ensureEngineReady();
    expect(st.healthy).toBe(true);
    expect(state.started).toBe(0);
  });

  it("服务未启动时自动拉起并确认健康", async () => {
    state.statuses = [
      { healthy: false, lifecycle: "stopped" },
      { healthy: true, lifecycle: "ready" },
    ];
    const st = await ensureEngineReady();
    expect(state.started).toBe(1);
    expect(st.healthy).toBe(true);
  });

  it("启动中状态等待而非重复启动", async () => {
    state.statuses = [
      { healthy: false, lifecycle: "starting" },
      { healthy: false, lifecycle: "starting" },
      { healthy: true, lifecycle: "ready" },
    ];
    const st = await ensureEngineReady();
    expect(state.started).toBe(0);
    expect(st.healthy).toBe(true);
  });

  it("startService 返回后仍未健康则继续轮询", async () => {
    state.statuses = [
      { healthy: false, lifecycle: "stopped" },
      { healthy: false, lifecycle: "starting" },
      { healthy: true, lifecycle: "ready" },
    ];
    const st = await ensureEngineReady();
    expect(state.started).toBe(1);
    expect(st.healthy).toBe(true);
  });

  it("等待期间任务取消则中止", async () => {
    state.statuses = [
      { healthy: false, lifecycle: "starting" },
      { healthy: false, lifecycle: "starting" },
    ];
    await expect(ensureEngineReady({ cancelled: () => true })).rejects.toMatchObject({ payload: { category: "cancelled" } });
  });
});

describe("modelPathFor", () => {
  it("loads YuE2 from its component root instead of a sidecar file", () => {
    const pkg = families.find((family) => family.family === "yue2")!.packages.find((item) => item.id === "yue2_main_q8_0")!;
    expect(modelPathFor("E:\\audio.cpp\\models", pkg)).toBe("E:\\audio.cpp\\models\\Yue2-3B-GGUF");
  });
});

describe("model package dependencies", () => {
  const family = families.find((item) => item.family === "yue2")!;
  const main = family.packages.find((item) => item.id === "yue2_main_q8_0")!;
  const vae = family.packages.find((item) => item.id === "yue2_vae_f16")!;
  const modelsRoot = "E:\\audio.cpp\\models";

  it("does not report YuE2 as installed while its VAE dependency is missing", async () => {
    requiredLocalFiles(modelsRoot, main).forEach((file) => state.files.set(file, 1));
    expect(await packageIsInstalled(modelsRoot, main)).toBe(false);
    expect(await missingPackageFiles(modelsRoot, main)).toEqual([
      `${packageLocalDir(modelsRoot, vae)}\\yue2-vae-f16.gguf`,
    ]);
  });

  it("requests only the listed files and does not probe for sidecar files", async () => {
    const pkg = families.flatMap((item) => item.packages).find((item) => item.id === "moss_transcribe_diarize_q8_0")!;
    const before = state.downloads.length;
    await downloadPackageFiles(pkg, modelsRoot);
    expect(state.downloads.slice(before).map((item) => item.dest)).toEqual(requiredLocalFiles(modelsRoot, pkg));
  });

  it("downloads a YuE2 VAE dependency with the parent download id", async () => {
    requiredLocalFiles(modelsRoot, main).forEach((file) => state.files.set(file, 1));
    await downloadPackageFiles(main, modelsRoot);
    expect(state.downloads).toContainEqual(expect.objectContaining({
      dest: `${packageLocalDir(modelsRoot, vae)}\\yue2-vae-f16.gguf`,
      id: main.id,
    }));
    expect(await packageIsInstalled(modelsRoot, main)).toBe(true);
  });
});
