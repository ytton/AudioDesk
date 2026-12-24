import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("./llm", () => ({ chatComplete: vi.fn(), resolveEffectiveAi: vi.fn(async () => ({})) }));

import { chatComplete, resolveEffectiveAi } from "./llm";
import { buildRefineMessages, structureRecognizedLyrics } from "./lyricStructure";
import { formatRecognizedLyrics, recognizedStructure } from "./musicAnalysis";
import { AppError } from "./native";
import type { Settings } from "./types";

const texts = [
  "天没亮就爬起来干活", "刮风下雨咬牙撑着过", "口袋空空没米下锅", "拼死拼活受尽折磨", "谁不想安稳吃饱饭", "老天专挑苦命人刁难",
  "这世道太难闯", "挣的钱不够填饱肚", "风吹日晒不敢哭", "生场病全家跟着输",
  "大冷天穿着破棉袄", "街边低声陪着笑", "半夜眼泪往肚里落", "不知明天去哪讨生活", "见人还得装作体面", "转过身去全是苦愁",
  "这世道太难闯", "挣的钱不够填饱肚", "风吹日晒不敢哭", "生场病全家跟着输",
];
const value = { sample_rate: 10, segments: texts.map((text, index) => ({ text, start_sample: index * 40, end_sample: index * 40 + 35 })) };
const settings = {} as Settings;
const base = formatRecognizedLyrics(value);
const answer = (rows: [number, number, string][]) => vi.mocked(chatComplete).mockResolvedValue(
  `好的：\n\`\`\`json\n${JSON.stringify(rows.map(([from, to, label]) => ({ from, to, label })))}\n\`\`\``);
const labels = (text: string) => text.split("\n\n").map((block) => `${block.split("\n")[0]}${block.split("\n").length - 1}`).join(" ");
const good: [number, number, string][] = [[1, 4, "verse"], [5, 6, "pre-chorus"], [7, 10, "chorus"], [11, 14, "主歌"], [15, 16, "pre-chorus"], [17, 20, "副歌"]];

beforeEach(() => { vi.clearAllMocks(); vi.spyOn(console, "warn").mockImplementation(() => {}); });

describe("AI 细化歌词段落", () => {
  it("采用合格的结果，歌词文字一字不改", async () => {
    answer(good);
    const refined = await structureRecognizedLyrics(value, settings);
    expect(labels(base)).toBe("[Intro]0 [Verse 1]6 [Chorus]4 [Verse 2]6 [Chorus]4");
    expect(labels(refined)).toBe("[Intro]0 [Verse 1]4 [Pre-Chorus]2 [Chorus]4 [Verse 2]4 [Pre-Chorus]2 [Chorus]4");
    expect(refined.split("\n").filter((line) => line && !line.startsWith("["))).toEqual(texts);
    expect(vi.mocked(chatComplete).mock.calls[0][4]).toBe(true);
  });

  it.each<[string, [number, number, string][]]>([
    ["漏了几句", good.slice(0, 5)],
    ["句子重叠", [[1, 6, "verse"], [6, 20, "chorus"]]],
    ["编号越界", [...good.slice(0, 5), [17, 21, "chorus"]]],
    ["不认识的标签", [[1, 6, "说唱"], ...good.slice(2)]],
    ["全都并成一段", [[1, 20, "verse"]]],
    ["拆出单独一句", [[1, 1, "verse"], [2, 4, "verse"], ...good.slice(1)]],
    ["同样的歌词标成不同段落", [...good.slice(0, 5), [17, 20, "outro"]]],
  ])("%s时退回基础分段", async (_name, rows) => {
    answer(rows);
    expect(await structureRecognizedLyrics(value, settings)).toBe(base);
  });

  it("没配大模型、出错或答非所问时退回基础分段", async () => {
    vi.mocked(resolveEffectiveAi).mockRejectedValueOnce(new Error("还没有配置大模型"));
    expect(await structureRecognizedLyrics(value, settings)).toBe(base);
    expect(chatComplete).not.toHaveBeenCalled();
    vi.mocked(chatComplete).mockRejectedValueOnce(new Error("超时"));
    expect(await structureRecognizedLyrics(value, settings)).toBe(base);
    vi.mocked(chatComplete).mockResolvedValueOnce("这首歌写得真好");
    expect(await structureRecognizedLyrics(value, settings)).toBe(base);
  });

  it("用户取消时照常中止", async () => {
    vi.mocked(chatComplete).mockRejectedValueOnce(new AppError({ category: "cancelled", code: "cancelled", message: "已取消", operation: "t" }));
    await expect(structureRecognizedLyrics(value, settings)).rejects.toThrow("已取消");
  });

  it("歌词太短时不调用大模型", async () => {
    await structureRecognizedLyrics({ sample_rate: 10, segments: value.segments.slice(0, 5) }, settings);
    expect(resolveEffectiveAi).not.toHaveBeenCalled();
  });

  it("提示词带上停顿和重复信息", () => {
    const prompt = buildRefineMessages(recognizedStructure(value)!)[1].content;
    expect(prompt).toContain("17. 这世道太难闯（与第7句相同）");
    expect(prompt).toContain("【第 7-10 句，初步标为 chorus】");
  });
});
