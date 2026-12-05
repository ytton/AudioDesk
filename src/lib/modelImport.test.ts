import { describe, expect, it } from "vitest";
import { defaultSelection, matchModelPackages, planImport, type SourceFile } from "./modelImport";
import type { ModelFamily, ModelPackage } from "./types";

function family(id: string, packages: Partial<ModelPackage>[]): ModelFamily {
  return {
    family: id,
    display_name: id,
    description: "",
    category: "tts",
    status: "",
    tasks: ["tts"],
    modes: [],
    languages: [],
    capabilities: {},
    options: { request: [], session: [], load: [] },
    packages: packages as ModelPackage[],
    builtin_voices: [],
    default_voice: "",
    recommended_package: "",
  };
}

function source(rel: string, size = 1000): SourceFile {
  const parts = rel.split(/[\\/]/);
  return { path: `D:\\downloads\\${rel}`, rel, name: parts[parts.length - 1], size };
}

const ROOT = "E:\\models";

describe("matchModelPackages", () => {
  const kokoro = family("kokoro", [
    { id: "kokoro_q8", target_directory: "Kokoro-82M", strip_prefix: "Kokoro-82M", files: ["Kokoro-82M/kokoro-q8.gguf"] },
    { id: "kokoro_f16", target_directory: "Kokoro-82M", strip_prefix: "Kokoro-82M", files: ["Kokoro-82M/kokoro-f16.gguf"] },
  ]);

  it("按文件名匹配到包，并算出目标路径", () => {
    const found = matchModelPackages([source("kokoro-q8.gguf")], ROOT, [kokoro]);
    expect(found).toHaveLength(1);
    expect(found[0].pkg.id).toBe("kokoro_q8");
    expect(found[0].complete).toBe(true);
    expect(found[0].files[0].to).toBe("E:\\models\\Kokoro-82M\\kokoro-q8.gguf");
  });

  it("没对上的姐妹包只作为缺文件的候选，不算可导入", () => {
    const found = matchModelPackages([source("kokoro-q8.gguf")], ROOT, [kokoro]);
    expect(found).toHaveLength(1);
    const all = matchModelPackages([source("kokoro-q8.gguf")], ROOT, [
      family("kokoro", [
        {
          id: "both",
          target_directory: "Kokoro-82M",
          strip_prefix: "Kokoro-82M",
          files: ["Kokoro-82M/kokoro-q8.gguf", "Kokoro-82M/voices.json"],
        },
      ]),
    ]);
    expect(all[0].complete).toBe(false);
    expect(all[0].missing).toEqual(["voices.json"]);
  });

  it("多文件包保留 config/ 与 tokenizer/ 子目录", () => {
    const multi = family("auk", [
      {
        id: "auk_q8",
        target_directory: "AUK",
        strip_prefix: "AUK",
        files: ["AUK/config/auk-base.yaml", "AUK/tokenizer/tokenizer.json", "AUK/auk-q8.gguf"],
      },
    ]);
    const found = matchModelPackages(
      [source("auk-q8.gguf"), source("model\\config\\auk-base.yaml"), source("model\\tokenizer\\tokenizer.json")],
      ROOT,
      [multi],
    );
    expect(found[0].complete).toBe(true);
    expect(found[0].files.map((file) => file.rel).sort()).toEqual([
      "auk-q8.gguf",
      "config\\auk-base.yaml",
      "tokenizer\\tokenizer.json",
    ]);
    expect(found[0].files.find((file) => file.rel === "config\\auk-base.yaml")?.to).toBe(
      "E:\\models\\AUK\\config\\auk-base.yaml",
    );
  });

  it("同名文件优先挑路径结尾一致的那份", () => {
    const multi = family("auk", [
      {
        id: "auk_q8",
        target_directory: "AUK",
        strip_prefix: "AUK",
        files: ["AUK/tokenizer/tokenizer.json", "AUK/auk-q8.gguf"],
      },
    ]);
    const found = matchModelPackages(
      [source("auk-q8.gguf"), source("tokenizer.json"), source("model\\tokenizer\\tokenizer.json")],
      ROOT,
      [multi],
    );
    expect(found[0].files.find((file) => file.rel.endsWith("tokenizer.json"))?.from).toContain("model\\tokenizer\\");
  });

  it("strip_prefix 之外的重复前缀不会重复落到子目录", () => {
    const repo = family("repo", [
      {
        id: "repo_q8",
        target_directory: "Repo-1.5",
        strip_prefix: "Repo-1.5",
        files: ["Repo-1.5/turbo/repo-turbo-q8.gguf"],
      },
    ]);
    const found = matchModelPackages([source("Repo-1.5\\turbo\\repo-turbo-q8.gguf")], ROOT, [repo]);
    expect(found[0].files[0].to).toBe("E:\\models\\Repo-1.5\\turbo\\repo-turbo-q8.gguf");
  });

  it("没有任何相关文件时返回空", () => {
    expect(matchModelPackages([source("holiday-photo.jpg")], ROOT, [kokoro])).toEqual([]);
  });

  it("没有模型目录时不匹配", () => {
    expect(matchModelPackages([source("kokoro-q8.gguf")], "", [kokoro])).toEqual([]);
  });

  it("齐全的排在缺文件的前面", () => {
    const mixed = [
      family("a", [{ id: "a_full", target_directory: "A", strip_prefix: "A", files: ["A/x.gguf"] }]),
      family("b", [{ id: "b_part", target_directory: "B", strip_prefix: "B", files: ["B/y.gguf", "B/z.json"] }]),
    ];
    const found = matchModelPackages([source("x.gguf"), source("y.gguf")], ROOT, mixed);
    expect(found.map((item) => item.pkg.id)).toEqual(["a_full", "b_part"]);
  });
});

describe("defaultSelection / planImport", () => {
  const fam = family("kokoro", [
    { id: "kokoro_q8", target_directory: "Kokoro-82M", strip_prefix: "Kokoro-82M", files: ["Kokoro-82M/kokoro-q8.gguf"] },
    { id: "kokoro_f16", target_directory: "Kokoro-82M", strip_prefix: "Kokoro-82M", files: ["Kokoro-82M/kokoro-f16.gguf"] },
  ]);
  const candidates = matchModelPackages(
    [source("kokoro-q8.gguf", 10), source("kokoro-f16.gguf", 20)],
    ROOT,
    [fam],
  );

  it("默认不勾已安装的包", () => {
    expect([...defaultSelection(candidates, new Set())].sort()).toEqual(["kokoro_f16", "kokoro_q8"]);
    expect([...defaultSelection(candidates, new Set(["kokoro_q8"]))]).toEqual(["kokoro_f16"]);
  });

  it("只复制选中且齐全的包的文件", () => {
    const plan = planImport(candidates, new Set(["kokoro_f16"]));
    expect(plan).toHaveLength(1);
    expect(plan[0].to).toBe("E:\\models\\Kokoro-82M\\kokoro-f16.gguf");
    expect(planImport(candidates, new Set())).toEqual([]);
  });
});
