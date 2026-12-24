/**
 * 记录最近一次操作来自鼠标还是键盘，写到 <html data-modality>。
 * 菜单、弹窗关闭时会把焦点还给触发按钮，浏览器常把它判成 :focus-visible；
 * 有了这个标记，鼠标用户就不会看到残留的焦点框，键盘用户不受影响。
 */
export function trackInputModality(root: HTMLElement = document.documentElement) {
  const set = (modality: "pointer" | "key") => {
    if (root.dataset.modality !== modality) root.dataset.modality = modality;
  };
  const onPointer = () => set("pointer");
  const onKey = (event: KeyboardEvent) => {
    if (!event.ctrlKey && !event.metaKey && !event.altKey && event.key !== "Shift") set("key");
  };
  window.addEventListener("pointerdown", onPointer, true);
  window.addEventListener("keydown", onKey, true);
  return () => {
    window.removeEventListener("pointerdown", onPointer, true);
    window.removeEventListener("keydown", onKey, true);
  };
}
