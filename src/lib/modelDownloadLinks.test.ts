import { describe, expect, it } from "vitest";
import { modelDownloadIdmCommandText, modelDownloadLinks, modelDownloadLinkText } from "./modelDownloadLinks";
import type { ModelPackage } from "./types";

function pkg(partial: Partial<ModelPackage> = {}): ModelPackage {
  return {
    id: "demo",
    target_directory: "Demo",
    files: ["Demo/model q8.gguf", "Demo/config.json"],
    strip_prefix: "Demo",
    download: { repo: "owner/repo", revision: "release/v1" },
    ...partial,
  };
}

describe("modelDownloadLinks", () => {
  it("生成外部下载器可用的编码链接，并保留目标文件名", () => {
    expect(modelDownloadLinks(pkg())).toEqual([
      {
        file: "Demo/model q8.gguf",
        name: "model q8.gguf",
        url: "https://huggingface.co/owner/repo/resolve/release/v1/Demo/model%20q8.gguf",
      },
      {
        file: "Demo/config.json",
        name: "config.json",
        url: "https://huggingface.co/owner/repo/resolve/release/v1/Demo/config.json",
      },
    ]);
  });

  it("复制文本按行输出并去重", () => {
    const value = modelDownloadLinkText(pkg({ files: ["Demo/config.json", "Demo/config.json"] }));
    expect(value).toBe("https://huggingface.co/owner/repo/resolve/release/v1/Demo/config.json");
  });

  it("不为仅本地模型生成链接", () => {
    expect(modelDownloadLinks(pkg({ download: { kind: "unsupported" } }))).toEqual([]);
  });

  it("支持一个包中的文件来自不同上游，并生成不自动启动队列的 IDM 命令", () => {
    const value = pkg({
      files: ["runtime.zip", "model.gguf"],
      download: {
        files: {
          "runtime.zip": "https://example.com/runtime.zip",
          "model.gguf": "https://example.com/model.gguf",
        },
      },
    });
    expect(modelDownloadLinks(value).map(item => item.url)).toEqual([
      "https://example.com/runtime.zip",
      "https://example.com/model.gguf",
    ]);
    expect(modelDownloadIdmCommandText(value, "E:\\models\\Music Style")).toContain(
      '"E:\\Program Files (x86)\\Internet Download Manager\\IDMan.exe" /d "https://example.com/runtime.zip" /p "E:\\models\\Music Style" /f "runtime.zip" /n',
    );
    expect(modelDownloadIdmCommandText(value, "E:\\models\\Music Style")).not.toContain(" /s");
  });
});
