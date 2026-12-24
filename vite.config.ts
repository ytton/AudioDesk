import path from "node:path";
import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

const host = process.env.TAURI_DEV_HOST;

export default defineConfig(({ mode }) => ({
  publicDir: mode === "check" ? false : "public",
  build: mode === "check" ? { outDir: "artifacts/frontend-build", emptyOutDir: true } : undefined,
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
    },
  },
  clearScreen: false,
  server: {
    port: 1420,
    strictPort: true,
    host: host || "127.0.0.1",
    hmr: host
      ? { protocol: "ws", host, port: 1421 }
      : undefined,
    watch: {
      // logs / artifacts 里有浏览器 profile 和构建产物，监听它们只会拖慢热更新
      ignored: ["**/src-tauri/**", "**/workspace/**", "**/logs/**", "**/artifacts/**", "**/dist/**"],
      // 项目放在网络共享盘时原生 fs.watch 会抛 UNKNOWN，用 `npm run dev:share` 改成轮询
      ...(mode === "share" ? { usePolling: true, interval: 700, binaryInterval: 3000 } : {}),
    },
  },
}));
