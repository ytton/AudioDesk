import { describe, expect, it } from "vitest";
import { engineVersionKey, isUnderDir, pickEngineUpdateDest, sameEnginePath } from "./engineUpdate";

const root = "E:\\engines";

describe("pickEngineUpdateDest", () => {
  it("在安装根目录下以 tag-变体创建版本目录", () => {
    expect(pickEngineUpdateDest(root, "v0.9.3", "cuda13.3")).toBe(`${root}\\v0.9.3-cuda13.3`);
  });

  it("缺少 tag 时以 latest 兜底，缺失部分自动省略", () => {
    expect(pickEngineUpdateDest(root, undefined, "cuda13.3")).toBe(`${root}\\latest-cuda13.3`);
    expect(pickEngineUpdateDest(root, "v0.9.3")).toBe(`${root}\\v0.9.3`);
  });

  it("去除根目录末尾的反斜杠", () => {
    expect(pickEngineUpdateDest(`${root}\\`, "v0.9.3", "cpu-portable")).toBe(`${root}\\v0.9.3-cpu-portable`);
  });
});

describe("sameEnginePath", () => {
  it("忽略大小写与斜杠差异", () => {
    expect(sameEnginePath("E:\\Engines\\V0.9.2-cuda13.3", "e:/engines/v0.9.2-cuda13.3/")).toBe(true);
    expect(sameEnginePath("E:\\engines\\a", "E:\\engines\\b")).toBe(false);
    expect(sameEnginePath("", "E:\\engines")).toBe(false);
  });
});

describe("isUnderDir", () => {
  it("判断目录是否位于父目录内", () => {
    expect(isUnderDir("E:\\engines", "E:\\engines\\v0.9.2-cuda13.3")).toBe(true);
    expect(isUnderDir("E:\\engines", "E:\\engines")).toBe(false);
    expect(isUnderDir("E:\\engines", "E:\\audio-v0.9.1")).toBe(false);
    expect(isUnderDir("E:\\engines", "F:\\engines\\x")).toBe(false);
  });
});

describe("engineVersionKey", () => {
  it("从文件夹名或 tag 中提取版本号", () => {
    expect(engineVersionKey("audio-v0.9.1")).toBe("0.9.1");
    expect(engineVersionKey("v0.9.2-drama3-base-small")).toBe("0.9.2");
    expect(engineVersionKey("0.10.0")).toBe("0.10.0");
    expect(engineVersionKey("未知版本")).toBe("");
    expect(engineVersionKey(undefined)).toBe("");
  });
});
