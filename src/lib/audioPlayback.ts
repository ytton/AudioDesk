type Stop = () => void;

let active: Stop | null = null;

/**
 * 全页面只允许一处声音在播：新的播放会先停掉上一处。
 *
 * 音色制作页里可能同时存在「原音试听」「卡片预览」「模型试听」三个音源，
 * 不收敛的话会出现两条人声叠在一起。
 */
export function claimAudio(stop: Stop) {
  if (active && active !== stop) active();
  active = stop;
}

export function releaseAudio(stop: Stop) {
  if (active === stop) active = null;
}

export function stopAudio() {
  const stop = active;
  active = null;
  stop?.();
}
