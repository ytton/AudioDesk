import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "./types";

const installed = vi.hoisted(() => new Set<string>());
vi.mock("./db", () => ({ saveHistory: vi.fn(async () => {}) }));
vi.mock("./engineApi", async original => ({
  ...await original<typeof import("./engineApi")>(),
  packageIsInstalled: vi.fn(async (_root: string, pkg: { id: string }) => installed.has(pkg.id)),
  missingPackageFiles: vi.fn(async () => []),
  downloadPackageFiles: vi.fn(() => new Promise(() => {})),
}));
vi.mock("./native", async original => ({
  ...await original<typeof import("./native")>(),
  native: { cancelDownload: vi.fn(async () => {}), serviceStatus: vi.fn(async () => ({ healthy: false, uiManagement: false })) },
  onEvent: vi.fn(async () => () => {}),
}));

import { families } from "./catalog";
import { ensureCompanionsForModel, ensureMusicCompanions, waitForMusicCompanions } from "./musicCompanions";
import { queue } from "./queue";

const settings = { paths: { modelsRoot: "C:\\models" } } as Settings;
const downloads = () => queue.list().map((task) => String(task.snapshot.packageId)).sort();
const COMPANIONS = ["htdemucs_q8_0", "moss_transcribe_diarize_q8_0"];

beforeEach(() => { installed.clear(); queue.restore([]); });

describe("音乐配套模型", () => {
  it("两个都没装时一起下载，重复触发不会重复排队", async () => {
    expect((await ensureMusicCompanions(settings)).map((pkg) => pkg.id).sort()).toEqual(COMPANIONS);
    await ensureMusicCompanions(settings);
    expect(downloads()).toEqual(COMPANIONS);
  });

  it("已经装了同类模型就不再下载推荐的那一个", async () => {
    installed.add("mel_band_roformer_f16");
    installed.add("moss_transcribe_diarize_bf16");
    expect(await ensureMusicCompanions(settings)).toEqual([]);
    expect(downloads()).toEqual([]);
  });

  it("用户取消过的下载不会自动加回来", async () => {
    await ensureMusicCompanions(settings);
    const separator = queue.list().find((task) => task.snapshot.packageId === "htdemucs_q8_0")!;
    queue.update(separator.id, { status: "cancelled" });
    expect((await ensureMusicCompanions(settings)).map((pkg) => pkg.id)).toEqual(["moss_transcribe_diarize_q8_0"]);
    expect(downloads()).toEqual(COMPANIONS);
  });

  it("只有下载音乐模型时才顺带安装", async () => {
    const pkg = (name: string) => families.find((family) => family.family === name)!.packages[0];
    expect(await ensureCompanionsForModel(pkg("qwen3_asr"), settings)).toEqual([]);
    expect(downloads()).toEqual([]);
    expect(await ensureCompanionsForModel(pkg("yue2"), settings)).toHaveLength(2);
  });

  it("没有正在进行的下载时不等待，超时后也会放行", async () => {
    const stage = vi.fn();
    await waitForMusicCompanions(settings, { cancelled: () => false }, stage);
    expect(stage).not.toHaveBeenCalled();
    await ensureMusicCompanions(settings);
    await waitForMusicCompanions(settings, { cancelled: () => false }, stage, 20);
    expect(stage).toHaveBeenCalled();
  });
});
