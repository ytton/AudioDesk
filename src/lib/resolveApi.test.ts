import { describe, expect, it } from "vitest";
import { buildTimelineSrt, nameStems, pickStems } from "./resolveApi";

const SR = 16000;
// 片段：时间线 96~192 帧（25fps → 3.84s~7.68s），源内偏移 50 帧（2s）
const clip = { fps: 25, start: 96, clipEnd: 192, leftOffset: 50 };

function seg(startSec: number, endSec: number, text: string) {
  return { start_sample: Math.round(startSec * SR), end_sample: Math.round(endSec * SR), text };
}

describe("buildTimelineSrt", () => {
  it("把源相对时间映射到时间线并过滤窗口外分段", () => {
    const { srt, count } = buildTimelineSrt(
      [seg(0.5, 1.5, "窗口前"), seg(2.5, 3.5, "第一条"), seg(5.0, 6.0, "第二条"), seg(7.5, 8.5, "窗口后")],
      SR,
      clip,
    );
    expect(count).toBe(2);
    // 源 2.5s（片段左缘源内 2s + 时间线 3.84s）→ 时间线 4.34s
    expect(srt).toContain("00:00:04,340 --> 00:00:05,340");
    expect(srt).toContain("第一条");
    // 源 5~6s 超出窗口终点 5.84s，终点被裁剪到时间线 7.68s
    expect(srt).toContain("00:00:06,840 --> 00:00:07,680");
    expect(srt).toContain("第二条");
    expect(srt).not.toContain("窗口前");
    expect(srt).not.toContain("窗口后");
  });

  it("跨越窗口边界的分段被裁剪到窗口内", () => {
    const { srt, count } = buildTimelineSrt([seg(1.0, 3.0, "跨左界")], SR, clip);
    expect(count).toBe(1);
    // 起点 1s 被裁到源窗口起点 2s → 时间线 3.84s；终点 3s 未超界
    expect(srt).toContain("00:00:03,840 --> 00:00:04,840");
  });

  it("没有命中窗口时返回 0 条", () => {
    const { count } = buildTimelineSrt([seg(0, 1, "早于片段")], SR, clip);
    expect(count).toBe(0);
  });
});

describe("pickStems", () => {
  it("按名字认出人声与伴奏", () => {
    const { vocals, music } = pickStems([{ name: "instrumental.wav" }, { name: "vocals.wav" }]);
    expect(vocals?.name).toBe("vocals.wav");
    expect(music?.name).toBe("instrumental.wav");
  });

  it("no_vocals 不会被当成人声", () => {
    const { vocals, music } = pickStems([{ name: "no_vocals.wav" }, { name: "vocal.wav" }]);
    expect(vocals?.name).toBe("vocal.wav");
    expect(music?.name).toBe("no_vocals.wav");
  });

  it("名字认不出时第一轨当人声、第二轨当伴奏", () => {
    const { vocals, music } = pickStems([{ name: "stem_1.wav" }, { name: "stem_2.wav" }]);
    expect(vocals?.name).toBe("stem_1.wav");
    expect(music?.name).toBe("stem_2.wav");
  });

  it("单轨结果没有伴奏", () => {
    expect(pickStems([{ name: "vocals.wav" }]).music).toBeUndefined();
  });
});

describe("nameStems", () => {
  it("引擎的英文名换成中文的人声与伴奏", () => {
    const named = nameStems([{ name: "instrumental.wav", base64: "b" }, { name: "vocals.wav", base64: "a" }]);
    expect(named.map((track) => track.name)).toEqual(["伴奏.wav", "人声.wav"]);
    // 只改名字，音频数据与顺序都不动
    expect(named[0].base64).toBe("b");
    expect(named[1].base64).toBe("a");
  });

  it("单轨结果只产出人声", () => {
    expect(nameStems([{ name: "vocals.wav" }]).map((track) => track.name)).toEqual(["人声.wav"]);
  });

  it("改名后仍能被 pickStems 认出来", () => {
    const named = nameStems([{ name: "vocal.wav" }, { name: "no_vocals.wav" }]);
    const { vocals, music } = pickStems(named);
    expect(vocals?.name).toBe("人声.wav");
    expect(music?.name).toBe("伴奏.wav");
  });
});
