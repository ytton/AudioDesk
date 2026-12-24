// 首帧之前应用外观，避免深色用户启动时闪白。CSP 禁止内联脚本，所以单独成文件。
// 键名与取值规则与 src/lib/theme.ts 保持一致。
(function () {
  var root = document.documentElement;
  var saved = {};
  try {
    saved = JSON.parse(localStorage.getItem("audiodesk.appearance") || "{}") || {};
  } catch (e) {
    saved = {};
  }
  var dark = saved.mode === "dark" || (saved.mode !== "light" && window.matchMedia("(prefers-color-scheme: dark)").matches);
  root.dataset.theme = dark ? "dark" : "light";
  if (saved.accent && saved.accent !== "cobalt") root.dataset.accent = saved.accent;
})();
