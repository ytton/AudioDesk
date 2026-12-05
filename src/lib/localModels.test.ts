import { describe, expect, it } from "vitest";
import {
  applyLocalModelPackages,
  localModelId,
  localModelPackage,
  parseLocalModelsJson,
  type LocalModelRecord,
} from "./localModels";
import { localFileName, requiredLocalFiles } from "./packages";
import type { ModelFamily } from "./types";

const record: LocalModelRecord = {
  id: "local_bs_roformer_alicen_abc123",
  family: "bs_roformer",
  displayName: "AliceN 微调",
  fileName: "speech_alicen-f16.gguf",
  sizeBytes: 102_202_176,
  precision: "f16",
  tensors: 675,
  source: "E:\\downloads\\speech_alicen-f16.gguf",
  addedAt: "2026-11-10T00:00:00.000Z",
};

function family(id: string, packages: ModelFamily["packages"] = []): ModelFamily {
  return {
    family: id,
    display_name: id,
    description: "",
    category: "audio_tools",
    status: "supported",
    tasks: ["sep"],
    modes: ["offline"],
    languages: [],
    capabilities: {},
    options: { request: [], session: [], load: [] },
    packages,
    builtin_voices: [],
    default_voice: "",
    recommended_package: "",
  };
}

describe("localModelPackage", () => {
  it("落位路径与导入目录一致，安装检测能直接命中", () => {
    const pkg = localModelPackage(record);
    expect(pkg.id).toBe(record.id);
    expect(pkg.target_directory).toBe(`Local-Models/${record.id}`);
    expect(localFileName(pkg, pkg.files[0])).toBe(record.fileName);
    expect(requiredLocalFiles("E:\\models", pkg)).toEqual([
      `E:\\models\\Local-Models\\${record.id}\\${record.fileName}`,
    ]);
  });

  it("不走下载，标成仅本地", () => {
    expect(localModelPackage(record).download?.kind).toBe("unsupported");
  });
});

describe("localModelId", () => {
  it("同一来源重复导入算出同一个 id", () => {
    const a = localModelId("bs_roformer", "x.gguf", "E:\\Downloads\\x.gguf");
    const b = localModelId("bs_roformer", "X.GGUF", "e:\\downloads\\x.gguf");
    expect(a).toBe(b);
  });

  it("不同来源不会撞 id，且只用安全字符", () => {
    const a = localModelId("bs_roformer", "x.gguf", "E:\\a\\x.gguf");
    const b = localModelId("bs_roformer", "x.gguf", "E:\\b\\x.gguf");
    expect(a).not.toBe(b);
    expect(a).toMatch(/^local_[a-z0-9_]+$/);
  });

  it("中文文件名也能落到安全 id", () => {
    expect(localModelId("kokoro", "我的音色.gguf", "E:\\x.gguf")).toMatch(/^local_kokoro_model_[a-z0-9]+$/);
  });
});

describe("applyLocalModelPackages", () => {
  it("挂到对应家族，并清掉上一次注入的本地包", () => {
    const target = [family("bs_roformer"), family("kokoro")];
    applyLocalModelPackages([record], target);
    expect(target[0].packages.map((p) => p.id)).toEqual([record.id]);
    applyLocalModelPackages([], target);
    expect(target[0].packages).toHaveLength(0);
  });

  it("家族不认识时跳过，不塞到别的家族里", () => {
    const target = [family("bs_roformer")];
    applyLocalModelPackages([{ ...record, family: "unknown" }], target);
    expect(target[0].packages).toHaveLength(0);
  });
});

describe("parseLocalModelsJson", () => {
  it("两种存法都能读", () => {
    expect(parseLocalModelsJson(JSON.stringify({ schema_version: 1, models: [record] }))).toHaveLength(1);
    expect(parseLocalModelsJson(JSON.stringify([record]))).toHaveLength(1);
  });

  it("坏数据不会让启动失败", () => {
    expect(parseLocalModelsJson("{}")).toEqual([]);
    expect(parseLocalModelsJson(JSON.stringify([{ id: "官方包", family: "x", fileName: "y" }]))).toEqual([]);
  });
});
