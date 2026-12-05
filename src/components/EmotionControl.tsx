import { useState } from "react";
import { Input, Textarea } from "@/components/ui/input";
import { AppSelect } from "@/components/ui/select";
import type { ParamSpec } from "@/lib/types";

/**
 * 情绪 / 风格控制面板。
 *
 * 只在当前模型真的声明了相关参数时才渲染，且只渲染该模型支持的控件，
 * 避免出现「填了也没用」的输入框。所有值直接透传给引擎的 options。
 */
export type EmotionValues = Record<string, string>;

/** 把模型声明的情绪相关参数挑出来。 */
export function emotionParams(params: ParamSpec[]): ParamSpec[] {
  return params.filter((p) =>
    /^(instruct|instruction|voice_desc|emotion|emotion_text|emotion_vector|emotion_alpha|use_emotion_text|style|style_text)$/.test(p.name),
  );
}

/** 该模型是否具备「用文字/数值描述语气」的能力。 */
export function hasEmotionControl(params: ParamSpec[]): boolean {
  return emotionParams(params).some((p) => p.name !== "emotion_alpha" && p.type !== "bool");
}

const PRESETS = ["平静", "温柔", "开心", "激动", "生气", "悲伤", "紧张", "低语", "严肃", "惊讶"];

export function EmotionControl(props: {
  params: ParamSpec[];
  values: EmotionValues;
  onChange: (values: EmotionValues) => void;
}) {
  const specs = emotionParams(props.params);
  const [showPresets, setShowPresets] = useState(false);
  if (!specs.length) return null;

  const set = (name: string, value: string) => props.onChange({ ...props.values, [name]: value });
  const textSpec = specs.find((s) => /^(instruct|instruction|voice_desc|emotion_text|style|style_text)$/.test(s.name));
  const enumSpec = specs.find((s) => s.name === "emotion" && s.values?.length);
  const vectorSpec = specs.find((s) => s.name === "emotion_vector");
  const alphaSpec = specs.find((s) => s.name === "emotion_alpha");
  const useTextSpec = specs.find((s) => s.name === "use_emotion_text");

  return (
    <div className="ad-emotion">
      <div className="ad-emotion-head">
        <span className="ad-emotion-title">语气</span>
        <span className="ad-emotion-hint">当前模型支持语气控制，音色保持不变</span>
      </div>

      {enumSpec && (
        <label className="ad-field">
          <span>情绪</span>
          <AppSelect
            value={props.values[enumSpec.name] ?? ""}
            onValueChange={(v) => set(enumSpec.name, v)}
            allowEmpty
            emptyLabel="不指定"
            items={(enumSpec.values ?? []).map((v) => ({ value: v, label: v }))}
          />
        </label>
      )}

      {textSpec && (
        <div className="ad-field">
          <span className="flex items-center justify-between">
            <span>{textSpec.name === "instruct" ? "语气描述" : "情绪描述"}</span>
            <button
              type="button"
              className="ad-emotion-toggle"
              onClick={() => setShowPresets((v) => !v)}
            >
              {showPresets ? "收起常用" : "常用语气"}
            </button>
          </span>
          <Textarea
            className="min-h-[62px]"
            value={props.values[textSpec.name] ?? ""}
            onChange={(e) => set(textSpec.name, e.target.value)}
            placeholder="例如：平静但略带疲惫，语速偏慢，尾音下沉"
          />
          {showPresets && (
            <div className="ad-emotion-presets">
              {PRESETS.map((p) => (
                <button
                  key={p}
                  type="button"
                  className={`ad-chip ad-chip-btn ${props.values[textSpec.name] === p ? "is-on" : ""}`}
                  onClick={() => set(textSpec.name, p)}
                >
                  {p}
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      {vectorSpec && (
        <label className="ad-field">
          <span>情绪强度向量</span>
          <Input
            value={props.values[vectorSpec.name] ?? ""}
            onChange={(e) => set(vectorSpec.name, e.target.value)}
            placeholder="8 个逗号分隔的数值，留空则由文字推断"
          />
        </label>
      )}

      {useTextSpec && (
        <label className="ad-check">
          <input
            type="checkbox"
            checked={props.values[useTextSpec.name] === "true"}
            onChange={(e) => set(useTextSpec.name, e.target.checked ? "true" : "")}
          />
          <span>由语气描述自动推断情绪</span>
        </label>
      )}

      {alphaSpec && (
        <label className="ad-field">
          <span>情绪强度 {props.values[alphaSpec.name] ? `· ${props.values[alphaSpec.name]}` : ""}</span>
          <input
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={props.values[alphaSpec.name] || "0.5"}
            onChange={(e) => set(alphaSpec.name, e.target.value)}
            className="ad-range"
          />
        </label>
      )}
    </div>
  );
}
