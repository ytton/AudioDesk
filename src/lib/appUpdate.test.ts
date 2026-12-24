import { beforeEach, describe, expect, it, vi } from "vitest";

const native = vi.hoisted(() => ({ checkAppUpdate: vi.fn(), downloadAppUpdate: vi.fn(), installAppUpdate: vi.fn() }));
vi.mock("./native", () => ({ native, onEvent: vi.fn() }));

const info = { version: "0.3.0", currentVersion: "0.2.1", notes: "", publishedAt: null, downloaded: false };

async function load() {
  vi.resetModules();
  return import("./appUpdate");
}

describe("appUpdate", () => {
  beforeEach(() => vi.resetAllMocks());

  it("keeps quiet when a background check cannot reach the server", async () => {
    const { appUpdate } = await load();
    native.checkAppUpdate.mockRejectedValue(new Error("offline"));
    await appUpdate.check(true);
    expect(appUpdate.get()).toMatchObject({ phase: "idle", error: "", upToDate: false });
    await appUpdate.check();
    expect(appUpdate.get()).toMatchObject({ phase: "idle", error: "offline" });
  });

  it("goes from available to ready and remembers that the user asked to install", async () => {
    const { appUpdate } = await load();
    native.checkAppUpdate.mockResolvedValue(info);
    await appUpdate.check();
    expect(appUpdate.get().phase).toBe("available");
    await appUpdate.download();
    expect(appUpdate.get()).toMatchObject({ phase: "ready", wanted: true });
    appUpdate.postpone();
    expect(appUpdate.get()).toMatchObject({ phase: "ready", wanted: false });
  });

  it("lets the user retry after a failed download and never re-checks while downloading", async () => {
    const { appUpdate } = await load();
    native.checkAppUpdate.mockResolvedValue(info);
    await appUpdate.check();
    let fail!: (error: Error) => void;
    native.downloadAppUpdate.mockReturnValue(new Promise((_, reject) => { fail = reject; }));
    const running = appUpdate.download();
    await appUpdate.check(true);
    expect(native.checkAppUpdate).toHaveBeenCalledTimes(1);
    fail(new Error("bad signature"));
    await running;
    expect(appUpdate.get()).toMatchObject({ phase: "available", error: "bad signature", wanted: false });
  });

  it("computes progress only when the size is known", async () => {
    const { percentOf } = await load();
    expect(percentOf(50, 200)).toBe(25);
    expect(percentOf(300, 200)).toBe(100);
    expect(percentOf(50, 0)).toBeNull();
  });
});
