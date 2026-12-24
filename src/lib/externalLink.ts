/** 用系统浏览器打开网址，避免在应用窗口里跳走。 */
export async function openExternal(url: string) {
  if (!/^https?:\/\//i.test(url)) return;
  try {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
  } catch {
    window.open(url, "_blank", "noopener,noreferrer");
  }
}
