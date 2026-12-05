import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import type { ModelFamily, ModelPackage } from "./types";
import {
  canRemovePackageDirectory,
  exclusiveOwnedFiles,
  isPackageComplete,
  removeExclusivePackageFiles,
  requiredLocalFiles,
} from "./packages";

const root = "E:\\models";

function pkg(partial: Partial<ModelPackage> & Pick<ModelPackage, "id" | "target_directory" | "files">): ModelPackage {
  return {
    format: "gguf",
    precision: "q8_0",
    ...partial,
  };
}

function family(packages: ModelPackage[]): ModelFamily {
  return {
    family: "demo",
    display_name: "Demo",
    description: "",
    category: "tts",
    status: "supported",
    tasks: ["tts"],
    modes: ["offline"],
    languages: [],
    capabilities: {},
    options: { request: [], session: [], load: [] },
    packages,
    builtin_voices: [],
    default_voice: "",
    recommended_package: packages[0]?.id ?? "",
  };
}

describe("package integrity", () => {
  it("preserves nested package directories used by the upstream installer", () => {
    const nested = pkg({ id: "ace", target_directory: "ACE", strip_prefix: "remote", files: ["remote/turbo/weights.gguf"] });
    expect(requiredLocalFiles(root, nested)).toEqual(["E:\\models\\ACE\\turbo\\weights.gguf"]);
  });
  const q8 = pkg({
    id: "kokoro_q8",
    target_directory: "Kokoro-82M-GGUF",
    files: ["Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf"],
    strip_prefix: "Kokoro-82M-GGUF",
  });
  const bf16 = pkg({
    id: "kokoro_bf16",
    target_directory: "Kokoro-82M-GGUF",
    files: ["Kokoro-82M-GGUF/kokoro-82m-bf16.gguf"],
    strip_prefix: "Kokoro-82M-GGUF",
    precision: "bf16",
  });
  const families = [family([q8, bf16])];

  it("does not mark empty directory as installed", () => {
    expect(isPackageComplete(new Set(), root, q8)).toBe(false);
    expect(requiredLocalFiles(root, q8)[0]).toBe("E:\\models\\Kokoro-82M-GGUF\\kokoro-82m-q8_0.gguf");
  });

  it("requires the actual weight file, not just the shared directory", () => {
    const dirOnly = new Set(["e:\\models\\kokoro-82m-gguf"]);
    expect(isPackageComplete(dirOnly, root, q8)).toBe(false);
    expect(isPackageComplete(dirOnly, root, bf16)).toBe(false);
  });

  it("marks a single quant installed when its file exists", () => {
    const files = new Set(["e:\\models\\kokoro-82m-gguf\\kokoro-82m-q8_0.gguf"]);
    expect(isPackageComplete(files, root, q8)).toBe(true);
    expect(isPackageComplete(files, root, bf16)).toBe(false);
  });

  it("treats a half package as incomplete", () => {
    const two = pkg({
      id: "multi",
      target_directory: "Multi",
      files: ["a.gguf", "b.json"],
    });
    const half = new Set(["e:\\models\\multi\\a.gguf"]);
    expect(isPackageComplete(half, root, two)).toBe(false);
  });

  it("deletes only exclusive files in a shared directory", () => {
    const exclusive = exclusiveOwnedFiles(families, q8, root);
    expect(exclusive).toEqual(["E:\\models\\Kokoro-82M-GGUF\\kokoro-82m-q8_0.gguf"]);
    expect(canRemovePackageDirectory(families, q8, root)).toBe(false);
    const alone = [family([q8])];
    expect(canRemovePackageDirectory(alone, q8, root)).toBe(true);
    expect(exclusiveOwnedFiles(alone, q8, root)).toEqual(["E:\\models\\Kokoro-82M-GGUF\\kokoro-82m-q8_0.gguf"]);
  });
});

describe("isolated on-disk package delete", () => {
  function fsIo() {
    return {
      removePath: async (path: string) => {
        if (!existsSync(path)) return;
        rmSync(path, { recursive: true, force: true });
      },
      listDir: async (path: string) => (existsSync(path) ? readdirSync(path) : []),
    };
  }

  it("does not treat an empty directory as a complete package, then can remove it when exclusive", async () => {
    const root = mkdtempSync(join(tmpdir(), "audiodesk-empty-"));
    try {
      const dir = join(root, "Kokoro-82M-GGUF");
      mkdirSync(dir);
      const q8 = pkg({
        id: "kokoro_q8",
        target_directory: "Kokoro-82M-GGUF",
        files: ["Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf"],
        strip_prefix: "Kokoro-82M-GGUF",
      });
      expect(isPackageComplete((p) => existsSync(p), root, q8)).toBe(false);
      const result = await removeExclusivePackageFiles([family([q8])], q8, root, fsIo());
      expect(result.directoryRemoved).toBe(true);
      expect(existsSync(dir)).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("keeps a sibling quant when deleting one package in a shared directory", async () => {
    const root = mkdtempSync(join(tmpdir(), "audiodesk-share-"));
    try {
      const dir = join(root, "Kokoro-82M-GGUF");
      mkdirSync(dir);
      writeFileSync(join(dir, "kokoro-82m-q8_0.gguf"), "q8");
      writeFileSync(join(dir, "kokoro-82m-bf16.gguf"), "bf16");
      writeFileSync(join(dir, "config.json"), "{}");
      const q8 = pkg({
        id: "kokoro_q8",
        target_directory: "Kokoro-82M-GGUF",
        files: ["Kokoro-82M-GGUF/kokoro-82m-q8_0.gguf"],
        strip_prefix: "Kokoro-82M-GGUF",
      });
      const bf16 = pkg({
        id: "kokoro_bf16",
        target_directory: "Kokoro-82M-GGUF",
        files: ["Kokoro-82M-GGUF/kokoro-82m-bf16.gguf"],
        strip_prefix: "Kokoro-82M-GGUF",
        precision: "bf16",
      });
      const families = [family([q8, bf16])];
      await removeExclusivePackageFiles(families, q8, root, fsIo());
      expect(existsSync(join(dir, "kokoro-82m-q8_0.gguf"))).toBe(false);
      expect(existsSync(join(dir, "kokoro-82m-bf16.gguf"))).toBe(true);
      expect(existsSync(join(dir, "config.json"))).toBe(true);
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("treats a half package as incomplete and does not delete sibling files on failed exclusive remove", async () => {
    const root = mkdtempSync(join(tmpdir(), "audiodesk-fail-"));
    try {
      const dir = join(root, "Multi");
      mkdirSync(dir);
      writeFileSync(join(dir, "a.gguf"), "a");
      writeFileSync(join(dir, "shared.bin"), "s");
      const two = pkg({
        id: "multi",
        target_directory: "Multi",
        files: ["a.gguf", "b.json"],
      });
      expect(isPackageComplete((p) => existsSync(p), root, two)).toBe(false);
      const io = {
        removePath: async (path: string) => {
          if (path.toLowerCase().endsWith("a.gguf")) throw new Error("access denied");
          if (existsSync(path)) rmSync(path, { recursive: true, force: true });
        },
        listDir: async (path: string) => (existsSync(path) ? readdirSync(path) : []),
      };
      await expect(removeExclusivePackageFiles([family([two])], two, root, io)).rejects.toThrow("access denied");
      expect(existsSync(join(dir, "a.gguf"))).toBe(true);
      expect(existsSync(join(dir, "shared.bin"))).toBe(true);
      expect(existsSync(dir)).toBe(true);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
