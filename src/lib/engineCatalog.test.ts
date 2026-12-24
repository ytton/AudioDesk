import { beforeEach, describe, expect, it, vi } from "vitest";
import type { ModelFamily } from "./types";

const read = vi.hoisted(() => vi.fn());
vi.mock("./native", () => ({ native: { readEngineModelSpecs: read } }));
import { families, supportsMusic, supportsSfx } from "./catalog";
import { applyEngineSpecs, familyFromSpec, syncEngineCatalog } from "./engineCatalog";

const download = { kind: "huggingface_snapshot", repo: "audio-cpp/x", revision: "main" };
const pack = (id: string, extra = {}) => ({ id, format: "gguf", precision: "q8_0", target_directory: "X", files: [`${id}.gguf`], ...extra });
const spec = (family: string, extra = {}) => ({
  family, display_name: family, category: "audio_generation", tasks: ["music"], capabilities: { music: ["lyrics"] },
  options: { request: [] }, packages: [pack(`${family}_q8`)], package_defaults: { download }, ...extra,
});
const base = (): ModelFamily[] => [{ ...familyFromSpec(spec("old"))!, recommended_package: "old_q8" }];

beforeEach(() => { applyEngineSpecs([], []); });

describe("applyEngineSpecs", () => {
  it("补上新家族和老家族的新版本，不改快照里已有的内容", () => {
    const target = base();
    const kept = target[0].packages[0];
    const added = applyEngineSpecs([
      spec("old", { display_name: "改名", packages: [pack("old_q8", { files: ["other.gguf"] }), pack("old_q4", { default: true })] }),
      spec("fresh"),
    ], target);
    expect(added).toEqual({ families: 1, packages: 2 });
    expect(target.map((family) => family.family)).toEqual(["old", "fresh"]);
    expect(target[0].display_name).toBe("old");
    expect(target[0].packages[0]).toBe(kept);
    expect(target[0].packages[1]).toMatchObject({ id: "old_q4", default: false, download });
  });

  it("换引擎后撤掉上一个引擎补进来的模型", () => {
    const target = base();
    applyEngineSpecs([spec("fresh"), spec("old", { packages: [pack("old_q4")] })], target);
    applyEngineSpecs([spec("newer")], target);
    expect(target.map((family) => family.family)).toEqual(["old", "newer"]);
    expect(target[0].packages.map((pkg) => pkg.id)).toEqual(["old_q8"]);
  });

  it("跳过不能下载、不是 GGUF、路径越界的版本", () => {
    const bad = [
      pack("a", { format: "safetensors" }), pack("b", { download: { kind: "unsupported" } }),
      pack("c", { target_directory: "../x" }), pack("d", { files: ["C:\\x.gguf"] }), pack("e", { files: ["/x.gguf"] }),
    ];
    expect(familyFromSpec(spec("fresh", { packages: bad }))).toBeNull();
    expect(familyFromSpec({})).toBeNull();
  });
});

describe("创作页只列文字就能生成的模型", () => {
  const usable = (extra: object) => { const family = familyFromSpec(spec("m", extra))!; return supportsMusic(family) || supportsSfx(family); };
  it("需要参考素材的不列", () => {
    expect(usable({})).toBe(true);
    expect(usable({ options: { request: [{ name: "pianoroll_file", type: "string", description: "Optional JSON array." }] } })).toBe(true);
    expect(usable({ options: { request: [{ name: "melody_file", type: "string", description: "Melody MIDI file path." }] } })).toBe(false);
    expect(usable({ options: { request: [{ name: "reference_image_file", type: "string", required: true }] } })).toBe(false);
    expect(usable({ tasks: ["sfx"], capabilities: {} })).toBe(false);
  });
});

it("读不到引擎配置时保留快照", async () => {
  const before = families.length;
  read.mockRejectedValueOnce(new Error("x"));
  await syncEngineCatalog();
  expect(families.length).toBe(before);
  read.mockResolvedValueOnce([spec("zz_fresh")]);
  await syncEngineCatalog();
  expect(families.at(-1)?.family).toBe("zz_fresh");
  read.mockResolvedValueOnce(null);
  await syncEngineCatalog();
  expect(families.length).toBe(before);
});
