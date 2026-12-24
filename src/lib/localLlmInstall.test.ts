import { describe, expect, it } from "vitest";
import { localLlmInstallView } from "./localLlmInstall";
import type { AppTask } from "./types";

const task = (patch: Partial<AppTask>): AppTask => ({
  id: "t1", kind: "download", title: "", status: "running", createdAt: "", snapshot: { localLlm: true }, ...patch,
});

describe("localLlmInstallView", () => {
  it("shows the running task and never an undefined message", () => {
    expect(localLlmInstallView([task({ downloadPercent: 80 })])).toEqual({
      activeId: "t1", cancelling: false, message: "正在准备下载…", percent: 80, error: "",
    });
  });

  it("ignores ordinary model downloads", () => {
    expect(localLlmInstallView([task({ snapshot: {} })]).activeId).toBeNull();
  });

  it("drops the progress text once the task ends", () => {
    const ended = { downloadMessage: "正在下载 Qwen", downloadPercent: 80 };
    expect(localLlmInstallView([task({ ...ended, status: "cancelled" })])).toMatchObject({ activeId: null, message: "", percent: null, error: "" });
    expect(localLlmInstallView([task({ ...ended, status: "failed", error: "网络中断" })])).toMatchObject({ activeId: null, error: "网络中断" });
  });

  it("only looks at the newest deployment", () => {
    const tasks = [task({ id: "new", status: "completed" }), task({ id: "old", status: "failed", error: "旧错误" })];
    expect(localLlmInstallView(tasks).error).toBe("");
  });
});
