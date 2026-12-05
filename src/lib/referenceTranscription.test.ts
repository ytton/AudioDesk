import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Settings } from "./types";

const mocks = vi.hoisted(() => ({ loadDraft: vi.fn(), fileSize: vi.fn() }));
vi.mock("./db", () => ({ loadDraft: mocks.loadDraft }));
vi.mock("./native", async original => ({ ...await original<typeof import("./native")>(), native: { fileSize: mocks.fileSize } }));

import { packageById } from "./catalog";
import { requiredLocalFiles } from "./packages";
import { referenceTranscriptionModel } from "./referenceTranscription";

const qwen = "qwen3_asr_1_7b_q8_0";
const qwenF16 = "qwen3_asr_1_7b_f16";
const citrinet = "citrinet_asr_q8_0";
const root = "E:\\custom-models";
const files = new Set<string>();
const settings = (asr = "") => ({ paths: { modelsRoot: root }, modelDefaults: { asr } } as Settings);
function install(packageId: string) {
  for (const path of requiredLocalFiles(root, packageById(packageId)!.pkg)) files.add(path);
}

beforeEach(() => {
  vi.clearAllMocks();
  files.clear();
  mocks.loadDraft.mockResolvedValue(undefined);
  mocks.fileSize.mockImplementation(async (path: string) => files.has(path) ? 100 : null);
});

describe("reference audio transcription model", () => {
  it("finds Qwen3-ASR when it is the only installed ASR package", async () => {
    install(qwen);
    const result = await referenceTranscriptionModel(settings());
    expect(result).toMatchObject({ family: { family: "qwen3_asr" }, pkg: { id: qwen }, installed: true });
    expect(mocks.loadDraft).toHaveBeenCalledWith("audio", "asr");
    expect(mocks.fileSize.mock.calls.every(([path]) => path.startsWith(root))).toBe(true);
  });

  it("uses the explicitly configured quantization before the transcription page choice", async () => {
    install(qwenF16);
    install(citrinet);
    mocks.loadDraft.mockResolvedValue({ data: { packageId: citrinet } });
    const result = await referenceTranscriptionModel(settings(qwenF16));
    expect(result?.pkg.id).toBe(qwenF16);
    expect(result?.installed).toBe(true);
    expect(mocks.loadDraft).not.toHaveBeenCalled();
  });

  it("returns a missing explicit default for the download confirmation instead of substituting another model", async () => {
    install(citrinet);
    const result = await referenceTranscriptionModel(settings(qwen));
    expect(result).toMatchObject({ pkg: { id: qwen }, installed: false });
  });

  it("prefers the installed quantization selected on the transcription page", async () => {
    install(qwenF16);
    install(citrinet);
    mocks.loadDraft.mockResolvedValue({ data: { familyId: "qwen3_asr", packageId: qwenF16 } });
    expect((await referenceTranscriptionModel(settings()))?.pkg.id).toBe(qwenF16);
  });

  it("can reuse a legacy transcription draft containing only the family", async () => {
    install(qwen);
    install(citrinet);
    mocks.loadDraft.mockResolvedValue({ data: { familyId: "qwen3_asr" } });
    expect((await referenceTranscriptionModel(settings()))?.pkg.id).toBe(qwen);
  });

  it("falls back from an uninstalled recent model to another installed ASR package", async () => {
    install(qwen);
    mocks.loadDraft.mockResolvedValue({ data: { packageId: citrinet } });
    expect((await referenceTranscriptionModel(settings()))?.pkg.id).toBe(qwen);
  });

  it("does not use a speech generation model as ASR when it is the only installed model", async () => {
    install("kokoro_82m_q8_0");
    expect(await referenceTranscriptionModel(settings())).toBeUndefined();
  });

  it.each(["kokoro_82m_q8_0", "removed-package"])("rejects incompatible or unavailable defaults: %s", async id => {
    install(qwen);
    await expect(referenceTranscriptionModel(settings(id))).rejects.toMatchObject({
      payload: { category: "operational", code: "model" }, message: expect.stringContaining("重新选择"),
    });
  });

  it("does not treat a different installed Qwen quantization as the configured package", async () => {
    install(qwenF16);
    expect(await referenceTranscriptionModel(settings(qwen))).toMatchObject({ pkg: { id: qwen }, installed: false });
  });
});
