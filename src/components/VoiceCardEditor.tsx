import { Loader2, Play, Plus, Star, Trash2 } from "lucide-react";
import { ReferenceAudioInput } from "./ReferenceAudioInput";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { MAX_CARD_TAKES, TONE_PRESETS, newCardTake, primaryTakeIndex } from "@/lib/voiceCard";
import type { CardTakeDraft } from "@/lib/types";

/**
 * 多语气音色卡编辑器。
 *
 * 语音创作页允许一次收集多段不同语气的录音，再整体存成一张音色卡。
 * 代表段（普通播放器可播放的那一段）由 `primaryTakeIndex` 决定，这里只做展示，
 * 不提供手选——避免与后端落盘逻辑不一致。
 */
export function VoiceCardEditor(props: {
  takes: CardTakeDraft[];
  onChange: (takes: CardTakeDraft[]) => void;
  onNotice: (message: string) => void;
  onBusyChange: (busy: boolean) => void;
  /** 转录进行中的段落 key，用于禁用对应按钮。 */
  transcribingKey?: string;
  onTranscribe: (take: CardTakeDraft) => void;
  /** 用这一段去试听；不传则隐藏试听按钮。 */
  onPreview?: (take: CardTakeDraft) => void;
  /** 正在试听的那一段 key。 */
  previewKey?: string;
  /** 试听请求进行中，用于把小三角换成 loading。 */
  previewBusy?: boolean;
  disabled?: boolean;
}) {
  const primary = primaryTakeIndex(props.takes);

  const patch = (key: string, partial: Partial<CardTakeDraft>) => {
    props.onChange(props.takes.map((take) => (take.key === key ? { ...take, ...partial } : take)));
  };

  const remove = (key: string) => props.onChange(props.takes.filter((take) => take.key !== key));

  return (
    <div className="grid gap-2.5">
      {props.takes.map((take, index) => {
        const isPrimary = index === primary;
        return (
          <div key={take.key} className={`ad-take-card ${isPrimary ? "is-primary" : ""}`}>
            <div className="ad-take-card-head">
              <span className="ad-take-card-index">{index + 1}</span>
              <Input
                value={take.tone}
                onChange={(event) => patch(take.key, { tone: event.target.value })}
                placeholder="语气名，如 平静 / 生气"
                disabled={props.disabled}
                className="h-8 flex-1"
                list="ad-tone-presets"
              />
              {isPrimary && (
                <span className="ad-tone-badge" title="这张音色卡对外可播放的那一段">
                  <Star className="size-3" /> 代表段
                </span>
              )}
              {props.onPreview && (
                <Button
                  variant={props.previewKey === take.key ? "default" : "ghost"}
                  size="sm"
                  className="shrink-0"
                  disabled={props.disabled || !take.source || props.previewBusy}
                  title={take.source ? "用这一段试听该模型的效果" : "先选择这段的音频"}
                  onClick={() => props.onPreview?.(take)}
                >
                  {props.previewBusy && props.previewKey === take.key
                    ? <Loader2 className="size-3.5 animate-spin" />
                    : <Play className="size-3.5" />}
                </Button>
              )}
              <Button
                variant="ghost"
                size="sm"
                className="shrink-0 text-muted-foreground"
                disabled={props.disabled || props.takes.length <= 1}
                title={props.takes.length <= 1 ? "至少要保留一段语气" : "删除这段语气"}
                onClick={() => remove(take.key)}
              >
                <Trash2 className="size-3.5" />
              </Button>
            </div>
            <ReferenceAudioInput
              dense
              path={take.source}
              name={take.name}
              disabled={props.disabled}
              onNotice={props.onNotice}
              onBusyChange={props.onBusyChange}
              onChange={(source, name) => patch(take.key, {
                source,
                name,
                // 换了音频，旧转录词就不再对应，必须清空重新转录。
                promptText: take.source && source !== take.source ? "" : take.promptText,
                transcribed: false,
              })}
            />
            <label className="ad-field">
              <span>转录词（必须与这段录音逐字一致）</span>
              <textarea
                value={take.promptText}
                onChange={(event) => patch(take.key, { promptText: event.target.value, transcribed: false })}
                rows={2}
                disabled={props.disabled}
                placeholder="填写这段录音里实际说出的内容"
                className="ad-take-textarea"
              />
            </label>
            <div className="flex items-center justify-between gap-2">
              <span className="text-[12px] text-muted-foreground">
                {take.promptText.trim() ? (take.transcribed ? "由转录填入，请校对" : "已填写") : "未填写，无法落库"}
              </span>
              <Button
                variant="outline"
                size="sm"
                disabled={props.disabled || !take.source || props.transcribingKey === take.key}
                onClick={() => props.onTranscribe(take)}
              >
                {props.transcribingKey === take.key
                  ? <><Loader2 className="size-3.5 animate-spin" /> 转录中…</>
                  : "自动转录"}
              </Button>
            </div>
          </div>
        );
      })}
      <datalist id="ad-tone-presets">
        {TONE_PRESETS.map((tone) => <option key={tone} value={tone} />)}
      </datalist>
      <button
        type="button"
        className="ad-tone-add"
        disabled={props.disabled || props.takes.length >= MAX_CARD_TAKES}
        onClick={() => {
          // 新段落给一个不冲突的默认语气名，省得用户每次从空开始想。
          const used = new Set(props.takes.map((take) => take.tone.trim()));
          const suggestion = TONE_PRESETS.find((tone) => !used.has(tone)) ?? "";
          props.onChange([...props.takes, newCardTake({ tone: suggestion })]);
        }}
      >
        <Plus className="size-3.5" /> 再加一段语气
        <span className="text-[12px] text-muted-foreground">（{props.takes.length}/{MAX_CARD_TAKES}）</span>
      </button>
    </div>
  );
}
