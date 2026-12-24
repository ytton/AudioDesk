import { ArrowLeft, CircleArrowUp, PanelLeftClose, PanelLeftOpen } from "lucide-react";
import { useAppUpdate } from "@/lib/appUpdate";
import { NAV_GROUPS, SETTINGS_ITEM, shortcutOf, type NavItem } from "@/lib/nav";
import { setAppearance, useAppearance } from "@/lib/theme";
import type { PageId } from "@/lib/types";
import { SETTINGS_SECTIONS, type SettingsSectionId } from "@/lib/settingsSections";

export function Sidebar(props: {
  page: PageId;
  settingsSection: SettingsSectionId;
  onNavigate: (page: PageId) => void;
  onSettingsSection: (section: SettingsSectionId) => void;
  onLeaveSettings: () => void;
  /** 每个导航项右侧的计数；0 不显示 */
  counts: Partial<Record<PageId, number>>;
  loraRunning: boolean;
  onOpenUpdate: () => void;
}) {
  const { compactNav } = useAppearance();
  const update = useAppUpdate();
  const updateLabel = !update.info ? ""
    : update.phase === "downloading" ? `下载中${update.percent === null ? "…" : ` ${update.percent}%`}`
    : update.phase === "ready" || update.phase === "installing" ? "安装更新"
    : `有新版 ${update.info.version}`;

  function item(entry: NavItem) {
    const active = props.page === entry.id;
    const count = props.counts[entry.id] ?? 0;
    const busy = entry.id === "lora" && props.loraRunning;
    const shortcut = shortcutOf(entry.id);
    return (
      <button
        key={entry.id}
        type="button"
        className="sd-nav-item"
        aria-current={active ? "page" : undefined}
        aria-label={entry.label}
        title={`${entry.label}${shortcut ? `（${shortcut.replace(" ", "+")}）` : ""}`}
        style={entry.tone ? ({ "--tone": `var(--${entry.tone})` } as React.CSSProperties) : undefined}
        onClick={() => props.onNavigate(entry.id)}
      >
        <entry.icon aria-hidden="true" />
        <span className="sd-nav-label">{entry.label}</span>
        {count > 0 && <span className="sd-nav-count" title={`${count} 个任务进行中`}>{count}</span>}
        {busy && <span className="sd-nav-dot" title="LoRA 训练正在后台运行" />}
      </button>
    );
  }

  if (props.page === "settings") {
    return (
      <nav className={`sd-sidebar${compactNav ? " is-compact" : ""}`} aria-label="设置导航">
        <button type="button" className="sd-nav-item" title="返回工作台" aria-label="返回" onClick={props.onLeaveSettings}>
          <ArrowLeft aria-hidden="true" />
          <span className="sd-nav-label">返回</span>
        </button>
        <div className="sd-nav-scroll" role="tablist" aria-label="设置分类" aria-orientation="vertical">
          <p className="sd-nav-heading">设置</p>
          {SETTINGS_SECTIONS.map((section) => (
            <button
              key={section.id}
              type="button"
              role="tab"
              aria-selected={props.settingsSection === section.id}
              aria-label={section.label}
              title={section.label}
              className="sd-nav-item"
              onClick={() => props.onSettingsSection(section.id)}
            >
              <section.icon aria-hidden="true" />
              <span className="sd-nav-label">{section.label}</span>
            </button>
          ))}
        </div>
      </nav>
    );
  }

  return (
    <nav className={`sd-sidebar${compactNav ? " is-compact" : ""}`} aria-label="主导航">
      <div className="sd-nav-scroll">
        {NAV_GROUPS.map((group, index) => (
          <div key={group.label || index} className="sd-nav-group">
            {group.label && <p className="sd-nav-heading">{group.label}</p>}
            {group.items.map(item)}
          </div>
        ))}
      </div>
      <div className="sd-nav-foot">
        {updateLabel && (
          <button type="button" className="sd-nav-item is-update" title={updateLabel} aria-label={updateLabel} onClick={props.onOpenUpdate}>
            <CircleArrowUp aria-hidden="true" />
            <span className="sd-nav-label">{updateLabel}</span>
          </button>
        )}
        {item(SETTINGS_ITEM)}
        <button
          type="button"
          className="sd-nav-item sd-nav-collapse"
          title={`${compactNav ? "展开" : "收起"}侧栏（Ctrl+B）`}
          aria-label={compactNav ? "展开侧栏" : "收起侧栏"}
          onClick={() => setAppearance({ compactNav: !compactNav })}
        >
          {compactNav ? <PanelLeftOpen aria-hidden="true" /> : <PanelLeftClose aria-hidden="true" />}
          <span className="sd-nav-label">收起侧栏</span>
        </button>
      </div>
    </nav>
  );
}
