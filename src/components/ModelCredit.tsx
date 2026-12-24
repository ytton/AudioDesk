import { openExternal } from "@/lib/externalLink";

const ACE_MUSIC_URL = "https://acemusic.ai";

/**
 * ACE Music v1 Flash 社区许可第 3 条要求：创作或播放音乐的界面、「关于」页都要有清晰可点的「ACE Music」链接，
 * 不能只在悬停时出现，也不能放在长页面末尾。移动或改样式时要继续满足这一点。
 */
export function ModelCredit({ family }: { family?: string }) {
  if (family !== "ace_music") return null;
  return (
    <p className="ui-credit">
      模型由{" "}
      <a href={ACE_MUSIC_URL} title={ACE_MUSIC_URL} onClick={(event) => { event.preventDefault(); void openExternal(ACE_MUSIC_URL); }}>ACE Music</a>
      {" "}提供
    </p>
  );
}
