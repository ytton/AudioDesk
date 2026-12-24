import { ArrowRight, Check, FolderOpen, HardDrive } from "lucide-react";
import { useMemo, useState } from "react";
import { WaveformPlayer } from "@/components/WaveformPlayer";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/input";
import { families } from "@/lib/catalog";
import { AUDIO_TOOLS, kindMeta, type Tone } from "@/lib/kinds";
import { dayLabel, clockTime, isPlayableWork, workTitle, workTracks } from "@/lib/library";
import { navItem } from "@/lib/nav";
import { native } from "@/lib/native";
import type { SettingsSectionId } from "@/lib/settingsSections";
import type { AppTask, AudioTool, HardwareInfo, PageId, ReusePayload, ServiceStatus, Settings, VoiceEntry } from "@/lib/types";
import { useWorkMenu } from "@/lib/workMenu";
import { useInstalledModels } from "@/lib/useInstalledModels";
import { avatarGradientClass, formatBytes } from "@/lib/utils";

type Starter = "speech" | "music" | "sfx";

const STARTERS: Record<Starter, { label: string; tone: Tone; placeholder: string; field: string; action: string; examples: string[] }> = {
  speech: {
    label: "配音",
    tone: "speech",
    placeholder: "写下要说的话，下一步再选音色和语气",
    field: "text",
    action: "去选音色",
    examples: ["清晨的第一缕光落在窗台上，新的一天开始了。", "欢迎收听本期节目，今天我们聊聊声音是怎么被制造出来的。", "请注意，列车即将进站，请站在安全线以内。"],
  },
  music: {
    label: "音乐",
    tone: "music",
    placeholder: "描述你想要的歌：语言、流派、情绪、主唱、乐器、速度",
    field: "prompt",
    action: "去写歌词",
    examples: ["中文流行，温暖治愈，女声，木吉他与钢琴，90 BPM", "Lo-fi hip hop，深夜雨声，电钢琴，慵懒鼓点，纯音乐", "国风电子，古筝与合成器，激昂，男声，128 BPM"],
  },
  sfx: {
    label: "音效",
    tone: "sfx",
    placeholder: "描述一个声音，英文描述通常更准",
    field: "prompt",
    action: "去调参数",
    examples: ["Heavy rain on a tin roof with distant thunder", "Old wooden door creaking open slowly, close-up foley", "Footsteps on gravel, steady walking pace"],
  },
};

export function HomePage(props: {
  settings: Settings;
  status: ServiceStatus;
  hardware: HardwareInfo | null;
  tasks: AppTask[];
  voices: VoiceEntry[];
  onNavigate: (page: PageId) => void;
  onSettings: (section: SettingsSectionId) => void;
  onAudioTool: (tool: AudioTool) => void;
  onUseVoice: (id: string) => void;
  onPrefill: (payload: ReusePayload) => void;
  onNotice: (message: string) => void;
}) {
  const [starter, setStarter] = useState<Starter>("speech");
  const [drafts, setDrafts] = useState<Record<Starter, string>>({ speech: "", music: "", sfx: "" });
  const { installed, ready, error } = useInstalledModels(props.settings.paths.modelsRoot, families);
  const openMenu = useWorkMenu();
  const works = useMemo(() => props.tasks.filter(isPlayableWork).slice(0, 6), [props.tasks]);
  const config = STARTERS[starter];
  const text = drafts[starter];

  const steps = [
    { done: Boolean(props.settings.engine.activeVersionDir), label: "安装推理引擎", desc: "audio.cpp，按显卡自动挑选版本", action: "去安装", run: () => props.onSettings("engine") },
    { done: installed.size > 0, label: "下载一个模型", desc: "不确定选哪个时，认准「推荐」标记", action: "挑选模型", run: () => props.onNavigate("models") },
    { done: works.length > 0, label: "做出第一段声音", desc: "写一句话，听它被说出来", action: "开始配音", run: () => props.onNavigate("speech") },
  ];
  const onboarding = ready && steps.some((step) => !step.done) && works.length === 0;
  const nextStep = steps.findIndex((step) => !step.done);

  function submit() {
    if (!text.trim()) {
      props.onNavigate(starter);
      return;
    }
    props.onPrefill({
      page: starter,
      ...(starter === "speech" ? { mode: "tts" as const } : {}),
      snapshot: { [config.field]: text.trim() },
      prefill: true,
    });
  }

  const gpu = props.hardware?.gpus?.[0];

  return (
    <div className="tool-scroll sd-home">
      {onboarding && (
        <section className="sd-steps" aria-label="开始使用">
          {steps.map((step, index) => (
            <div key={step.label} className={`sd-step${step.done ? " is-done" : index === nextStep ? " is-next" : ""}`}>
              <span className="sd-step-mark">{step.done ? <Check aria-label="已完成" /> : index + 1}</span>
              <div>
                <strong>{step.label}</strong>
                <p>{step.desc}</p>
              </div>
              {!step.done && <Button size="sm" variant={index === nextStep ? "default" : "outline"} onClick={step.run}>{step.action}</Button>}
            </div>
          ))}
        </section>
      )}

      <div className="sd-home-top">
        <section className="sd-composer" style={{ "--tone": `var(--${config.tone})` } as React.CSSProperties}>
          <div className="sd-composer-tabs" role="tablist" aria-label="创作类型">
            {(Object.keys(STARTERS) as Starter[]).map((id) => {
              const Icon = navItem(id).icon;
              return (
                <button key={id} type="button" role="tab" aria-selected={starter === id} style={{ "--tone": `var(--${STARTERS[id].tone})` } as React.CSSProperties} onClick={() => setStarter(id)}>
                  <Icon aria-hidden="true" />{STARTERS[id].label}
                </button>
              );
            })}
          </div>
          <Textarea
            className="sd-composer-input ad-bare-input"
            aria-label={`${config.label}内容`}
            placeholder={config.placeholder}
            value={text}
            onChange={(event) => setDrafts((prev) => ({ ...prev, [starter]: event.target.value }))}
            onKeyDown={(event) => {
              if (event.ctrlKey && event.key === "Enter") { event.preventDefault(); submit(); }
            }}
          />
          <div className="sd-composer-foot">
            <div className="sd-examples">
              {config.examples.map((example) => (
                <button key={example} type="button" title={example} onClick={() => setDrafts((prev) => ({ ...prev, [starter]: example }))}>{example}</button>
              ))}
            </div>
            <Button onClick={submit}>{config.action}<ArrowRight /></Button>
          </div>
        </section>

        <section className="sd-device" aria-label="设备与资源">
          <dl>
            <div>
              <dt>显卡</dt>
              <dd title={gpu?.name}>{gpu?.name ?? "未检测到独立显卡"}</dd>
            </div>
            <div>
              <dt>显存</dt>
              <dd className="sd-mono">{gpu?.dedicatedBytes ? formatBytes(gpu.dedicatedBytes) : "–"}</dd>
            </div>
            <div>
              <dt>推理后端</dt>
              <dd className="sd-mono">{(props.status.backend || props.settings.engine.backend.replace("auto", "") || props.hardware?.recommendedBackend || "–").toUpperCase()}</dd>
            </div>
            <div>
              <dt>已装模型</dt>
              <dd><button type="button" className="sd-link sd-mono" onClick={() => props.onNavigate("models")} title={error || "打开模型管理"}>{error ? "读取失败" : ready ? installed.size : "…"}</button></dd>
            </div>
          </dl>
          <div className="sd-device-voices">
            <div className="flex items-center justify-between">
              <span>音色库</span>
              <button type="button" className="sd-link" onClick={() => props.onNavigate("voices")}>{props.voices.length ? `全部 ${props.voices.length} 张` : "去制作"}</button>
            </div>
            {props.voices.length > 0 ? (
              <div className="sd-voice-strip">
                {props.voices.slice(0, 5).map((voice) => (
                  <button key={voice.id} type="button" title={`用「${voice.displayName}」配音`} onClick={() => props.onUseVoice(voice.id)}>
                    <span className={`ad-voice-avatar ${avatarGradientClass(voice.id)}`}>{voice.displayName.slice(0, 1)}</span>
                    <em>{voice.displayName}</em>
                  </button>
                ))}
              </div>
            ) : <p>录一段或导入一段人声，就能让它说任何话。</p>}
          </div>
          <Button variant="outline" size="sm" onClick={() => void native.openPath(props.settings.paths.resultsDir).catch((err) => props.onNotice(err instanceof Error ? err.message : String(err)))}>
            <FolderOpen /> 打开结果目录
          </Button>
        </section>
      </div>

      <section className="sd-toolstrip" aria-label="处理现有音频">
        {AUDIO_TOOLS.map((tool) => (
          <button key={tool.id} type="button" onClick={() => props.onAudioTool(tool.id)}>
            <tool.icon aria-hidden="true" />
            <span><strong>{tool.label}</strong><em>{tool.hint}</em></span>
          </button>
        ))}
      </section>

      <section className="sd-recent">
        <div className="sd-section-head">
          <h2>最近作品</h2>
          {works.length > 0 && <button type="button" className="sd-link" onClick={() => props.onNavigate("library")}>全部作品 <ArrowRight aria-hidden="true" /></button>}
        </div>
        {works.length ? (
          <div className="sd-recent-grid">
            {works.map((task) => {
              const meta = kindMeta(task.kind);
              const track = workTracks(task)[0];
              return (
                <article key={task.id} className="sd-work-card" onContextMenu={(event) => openMenu(event, task)} style={{ "--tone": `var(--${meta.tone})` } as React.CSSProperties}>
                  <header>
                    <strong title={workTitle(task)}>{workTitle(task)}</strong>
                    <span><meta.icon aria-hidden="true" />{meta.label}</span>
                  </header>
                  <WaveformPlayer src={track.url} trackTitle={workTitle(task)} kind={task.kind} path={track.path} tone={meta.tone} compact />
                  <footer>{dayLabel(task.createdAt)} <span className="sd-mono">{clockTime(task.createdAt)}</span></footer>
                </article>
              );
            })}
          </div>
        ) : (
          <p className="sd-recent-empty"><HardDrive aria-hidden="true" />生成的声音会自动保存到结果目录，并出现在这里。</p>
        )}
      </section>
    </div>
  );
}
