import { Check, Monitor, Moon, Sun } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { ACCENTS, setAppearance, useAppearance, type ThemeMode } from "@/lib/theme";

const MODES: { id: ThemeMode; label: string; icon: typeof Sun }[] = [
  { id: "system", label: "跟随系统", icon: Monitor },
  { id: "light", label: "浅色", icon: Sun },
  { id: "dark", label: "深色", icon: Moon },
];

export function AppearanceSettings() {
  const appearance = useAppearance();
  return (
    <section className="ad-panel ad-setting-block">
      <div className="sd-theme-grid" role="radiogroup" aria-label="主题">
        {MODES.map((mode) => (
          <button
            key={mode.id}
            type="button"
            role="radio"
            aria-checked={appearance.mode === mode.id}
            className="sd-theme-card"
            onClick={() => setAppearance({ mode: mode.id })}
          >
            <span className={`sd-theme-preview is-${mode.id}`} aria-hidden="true"><i /><b /><b /><b /></span>
            <span className="sd-theme-name"><mode.icon aria-hidden="true" />{mode.label}</span>
          </button>
        ))}
      </div>
      <div className="ad-setting-row mt-3">
        <div>
          <p>强调色</p>
          <p className="text-[12px] text-muted-foreground">用于主要按钮和选中状态。各创作领域的音轨色保持不变</p>
        </div>
        <div className="flex gap-2" role="radiogroup" aria-label="强调色">
          {ACCENTS.map((accent) => (
            <button
              key={accent.id}
              type="button"
              role="radio"
              aria-checked={appearance.accent === accent.id}
              aria-label={accent.label}
              title={accent.label}
              className="sd-swatch"
              style={{ background: accent.swatch }}
              onClick={() => setAppearance({ accent: accent.id })}
            >
              {appearance.accent === accent.id && <Check />}
            </button>
          ))}
        </div>
      </div>
      <div className="ad-setting-row">
        <div>
          <p>收起侧栏</p>
          <p className="text-[12px] text-muted-foreground">只显示图标，给创作区更多空间。快捷键 Ctrl+B</p>
        </div>
        <Switch checked={appearance.compactNav} onCheckedChange={(compactNav) => setAppearance({ compactNav })} aria-label="收起侧栏" />
      </div>
    </section>
  );
}
