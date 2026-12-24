import { describe, expect, it } from "vitest";
import { parseTaskWarning, summarizeWarnings } from "./taskWarnings";

const lyric = "歌词时间线识别失败（不影响音乐结果）：精准歌词对齐推荐使用 MOSS（原生带时间线），请先安装该模型。";
const translate = "中文双语翻译失败（不影响音乐结果）：还没有可用的文本大模型：请到 设置 → AI 助手 安装。";

describe("taskWarnings", () => {
  it("把结论和原因拆开，只在第一个冒号处断开", () => {
    expect(parseTaskWarning(lyric)).toEqual({
      headline: "歌词时间线识别失败",
      detail: "不影响音乐结果。精准歌词对齐推荐使用 MOSS（原生带时间线），请先安装该模型。",
    });
    expect(parseTaskWarning(translate).detail).toBe("不影响音乐结果。还没有可用的文本大模型：请到 设置 → AI 助手 安装。");
  });
  it("没有原因时不产生空详情", () => {
    expect(parseTaskWarning("音乐已保存，已跳过后续歌词时间线识别与翻译").detail).toBe("");
    expect(parseTaskWarning("已取消中文双语歌词翻译（音乐结果已保留）")).toEqual({ headline: "已取消中文双语歌词翻译", detail: "音乐结果已保留。" });
  });
  it("多条合成一行", () => {
    expect(summarizeWarnings([lyric, translate])).toBe("歌词时间线识别失败、中文双语翻译失败");
  });
});
