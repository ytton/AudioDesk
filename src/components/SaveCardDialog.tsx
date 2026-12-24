import { Check, CopyPlus, Plus } from "lucide-react";
import { useEffect, useState } from "react";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "./ui/dialog";
import { AppSelect } from "./ui/select";
import { Button } from "./ui/button";
import { Input } from "./ui/input";
import { validateCard } from "@/lib/voiceCard";
import type { CardTakeDraft, VoiceEntry } from "@/lib/types";

export type CardSaveTarget = "new" | "append";

/**
 * 保存音色卡：明确引导「建一张新卡」还是「给已有卡补语气」。
 *
 * 两个分支的界面差异很大（新卡要名字和标签，补丁要选目标卡），所以先让用户
 * 选意图，再显示对应字段，而不是把所有输入框堆在一起。
 */
export function SaveCardDialog(props: {
  open: boolean;
  takes: CardTakeDraft[];
  voices: VoiceEntry[];
  /** 从音色库「用于创作」带过来的音色，作为补丁的默认目标。 */
  preferredVoiceId?: string;
  saving: boolean;
  onClose: () => void;
  onSave: (input: { target: CardSaveTarget; displayName: string; tags: string[]; voiceId: string }) => void;
}) {
  const [target, setTarget] = useState<CardSaveTarget>(props.preferredVoiceId ? "append" : "new");
  const [displayName, setDisplayName] = useState("");
  const [tags, setTags] = useState("");
  const [voiceId, setVoiceId] = useState(props.preferredVoiceId ?? "");
  // 每次重新打开都回到默认分支：否则上次选的「补充到已有卡」会被带到下一次，
  // 而那次可能根本没有目标卡可选。
  useEffect(() => {
    if (!props.open) return;
    setTarget(props.preferredVoiceId ? "append" : "new");
    setDisplayName("");
    setTags("");
    setVoiceId(props.preferredVoiceId ?? "");
  }, [props.open, props.preferredVoiceId]);
  const blocked = validateCard(props.takes);

  const targetVoice = props.voices.find((voice) => voice.id === voiceId);
  // 补丁模式下与已有语气撞名（包括代表段）都允许覆盖——保存前先把后果说清楚。
  // 覆盖代表段时新音频会接任代表段，原代表段降级成普通语气保留。
  const primaryTone = targetVoice?.takes.find((t) => t.primary)?.tone;
  const existingTones = new Set((targetVoice?.takes ?? []).map((t) => t.tone));
  const incoming = props.takes.map((take) => take.tone.trim()).filter(Boolean);
  const overwrites = target === "append" ? incoming.filter((tone) => existingTones.has(tone)) : [];
  const overwritesPrimary = Boolean(primaryTone && overwrites.includes(primaryTone));
  const ready = !blocked && !props.saving
    && (target === "new" ? displayName.trim().length > 0 : Boolean(voiceId));

  return (
    <Dialog open={props.open} onOpenChange={(open) => { if (!props.saving && !open) props.onClose(); }}>
      <DialogContent>
        <DialogTitle>保存音色卡</DialogTitle>
        <DialogDescription>
          本次收集了 {props.takes.length} 段语气。先确认要新建一张卡，还是补充到已有卡上。
        </DialogDescription>

        <div className="ad-save-choice" role="radiogroup" aria-label="保存方式">
          <button
            type="button"
            role="radio"
            aria-checked={target === "new"}
            className={`ad-save-option ${target === "new" ? "is-on" : ""}`}
            onClick={() => setTarget("new")}
            disabled={props.saving}
          >
            <span className="ad-save-option-title"><Plus className="inline size-3.5" /> 新建一张音色卡</span>
            <span className="ad-save-option-desc">这 {props.takes.length} 段语气一起成为一张新卡，代表段对外可播放</span>
          </button>
          <button
            type="button"
            role="radio"
            aria-checked={target === "append"}
            className={`ad-save-option ${target === "append" ? "is-on" : ""}`}
            onClick={() => setTarget("append")}
            disabled={props.saving || props.voices.length === 0}
          >
            <span className="ad-save-option-title"><CopyPlus className="inline size-3.5" /> 补充到已有音色卡</span>
            <span className="ad-save-option-desc">
              {props.voices.length === 0
                ? "音色库还没有音色，先新建一张"
                : "同名语气会覆盖，代表段可被替换"}
            </span>
          </button>
        </div>

        {target === "new" ? (
          <div className="grid gap-3">
            <label className="ad-field">
              <span>音色卡名称</span>
              <Input value={displayName} onChange={(event) => setDisplayName(event.target.value)}
                placeholder="例如：陈千语" disabled={props.saving} />
            </label>
            <label className="ad-field">
              <span>标签（可选）</span>
              <Input value={tags} onChange={(event) => setTags(event.target.value)}
                placeholder="逗号分隔，如：女声, 旁白" disabled={props.saving} />
            </label>
          </div>
        ) : (
          <div className="grid gap-3">
            <label className="ad-field">
              <span>目标音色卡</span>
              <AppSelect value={voiceId} onValueChange={setVoiceId} allowEmpty emptyLabel="选择音色"
                items={props.voices.map((voice) => ({
                  value: voice.id,
                  label: `${voice.displayName}（${voice.takes.length} 段）`,
                }))} />
            </label>
            {targetVoice && (
              <p className="text-[12px] text-muted-foreground">
                当前代表段是「{primaryTone || "未知"}」。
              </p>
            )}
            {overwrites.length > 0 && (
              <p className="text-[12px] text-warning">
                将覆盖原有语气：{overwrites.map((tone) => `「${tone}」`).join("、")}。
                {overwritesPrimary
                  ? "代表段会换成这次的新录音，原代表段降级为普通语气保留，不会丢。"
                  : "其他语气和代表段不受影响。"}
              </p>
            )}
          </div>
        )}

        {blocked && <p className="text-[12px] text-warning">{blocked}</p>}
        <p className="text-[12px] text-muted-foreground">转录词必须与各自录音逐字一致，克隆效果才有保障。</p>

        <div className="flex justify-end gap-2">
          <Button variant="outline" disabled={props.saving} onClick={props.onClose}>取消</Button>
          <Button
            disabled={!ready}
            onClick={() => props.onSave({
              target,
              displayName: displayName.trim(),
              tags: tags.split(/[,，]/).map((tag) => tag.trim()).filter(Boolean),
              voiceId,
            })}
          >
            <Check className="size-4" />
            {props.saving ? "正在保存…" : target === "new" ? "新建音色卡" : "补充语气"}
          </Button>
        </div>
      </DialogContent>
    </Dialog>
  );
}
