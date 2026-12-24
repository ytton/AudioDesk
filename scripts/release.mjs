// 打包、签名并生成更新清单；加 --publish 才会上传到 GitHub。
//
//   node scripts/release.mjs --notes <发布说明.md> [--skip-build] [--publish]
//
// 签名私钥默认在仓库旁边的 AudioDesk-keys 目录，可用 AUDIODESK_UPDATER_KEY 指定。
// 私钥绝不能放进仓库；丢了以后，已安装的软件就再也收不到更新。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync, copyFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO = "ytton/AudioDesk";
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const fail = (message) => { console.error(`✗ ${message}`); process.exit(1); };
const read = (path) => readFileSync(join(root, path), "utf8");
const tauri = (...argv) => execFileSync(process.execPath, [join(root, "node_modules/@tauri-apps/cli/tauri.js"), ...argv], { cwd: root, stdio: "inherit" });

const config = JSON.parse(read("src-tauri/tauri.conf.json"));
const version = config.version;
const versions = {
  "package.json": JSON.parse(read("package.json")).version,
  "package-lock.json": JSON.parse(read("package-lock.json")).version,
  "Cargo.toml": read("src-tauri/Cargo.toml").match(/^version = "(.+)"/m)?.[1],
  "Cargo.lock": read("src-tauri/Cargo.lock").match(/name = "audiodesk"\r?\nversion = "(.+)"/)?.[1],
};
for (const [file, found] of Object.entries(versions)) if (found !== version) fail(`${file} 的版本是 ${found}，tauri.conf.json 是 ${version}`);

const notesFile = option("--notes");
if (!notesFile || !existsSync(notesFile)) fail("请用 --notes 指定发布说明");
const key = process.env.AUDIODESK_UPDATER_KEY || resolve(root, "../AudioDesk-keys/audiodesk-updater.key");
if (!existsSync(key)) fail(`找不到签名私钥：${key}`);
if (existsSync(`${key}.pub`) && readFileSync(`${key}.pub`, "utf8").trim() !== config.plugins.updater.pubkey) fail("私钥和 tauri.conf.json 里的公钥不是一对，签出来的更新会被用户端拒绝");

if (!args.includes("--skip-build")) tauri("build", "--bundles", "nsis");
const target = process.env.CARGO_TARGET_DIR || join(root, "src-tauri/target");
const name = `AudioDesk_${version}_x64-setup.exe`;
const built = join(target, "release/bundle/nsis", name);
if (!existsSync(built)) fail(`没有找到安装包：${built}`);

const out = join(target, "release/publish", version);
mkdirSync(out, { recursive: true });
const installer = join(out, name);
copyFileSync(built, installer);
tauri("signer", "sign", "--private-key-path", key, "--password", "", "--app-version", version, installer);

const sha = createHash("sha256").update(readFileSync(installer)).digest("hex").toUpperCase();
const body = readFileSync(notesFile, "utf8").replaceAll("\r\n", "\n").trim();
// 软件里只显示更新内容：去掉大标题和安装产物
const notes = body.replace(/^## .*\n+/, "").replace(/\n+### 安装产物[\s\S]*$/, "").trim();
const releaseNotes = `${body.replace(/\n+### 安装产物[\s\S]*$/, "")}\n\n### 安装产物\n- Windows NSIS 安装包：\`${name}\`\n- SHA-256: \`${sha}\`\n`;
const manifest = join(out, "latest.json");
writeFileSync(manifest, JSON.stringify({
  version,
  notes,
  pub_date: new Date().toISOString(),
  platforms: { "windows-x86_64": { signature: readFileSync(`${installer}.sig`, "utf8").trim(), url: `https://github.com/${REPO}/releases/download/v${version}/${name}` } },
}, null, 2));
const releaseNotesFile = join(out, "release-notes.md");
writeFileSync(releaseNotesFile, releaseNotes);
console.log(`✓ ${installer}\n✓ ${manifest}\n  SHA-256 ${sha}`);

// 先建草稿、传完两个文件再公开，避免用户在上传途中查到缺安装包的新版
if (args.includes("--publish")) {
  const gh = (...argv) => execFileSync("gh", argv, { cwd: out, stdio: "inherit" });
  gh("release", "create", `v${version}`, installer, manifest, "--repo", REPO, "--verify-tag", "--draft", "--title", `AudioDesk v${version}`, "--notes-file", releaseNotesFile);
  gh("release", "edit", `v${version}`, "--repo", REPO, "--draft=false", "--latest");
} else {
  console.log("还没有上传。确认无误后加 --skip-build --publish 发布。");
}
