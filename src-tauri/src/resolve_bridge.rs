use crate::error::{CmdResult, CommandError};
use base64::Engine;
use serde_json::Value;
use std::fs;
use std::path::PathBuf;
use std::time::{Duration, Instant};

/// 达芬奇桥接：Lua 常驻脚本（信箱轮询）+ Fusion.prefs 应答通道。
/// 参考 tmoroney/auto-subs 的架构：Resolve 21.1 免费版沙箱中 io/socket 不可用，
/// 文件信箱（loadfile）+ fusion:SetPrefs/SavePrefs 是唯一可行的传输方式。
/// 信箱放在 ProgramData 下保证路径为纯 ASCII，规避 LuaJIT ANSI 路径在中文用户名下的乱码问题。

fn mailbox_dir() -> CmdResult<PathBuf> {
    let base = std::env::var("ProgramData").unwrap_or_else(|_| "C:\\ProgramData".into());
    let dir = PathBuf::from(base).join("AudioDesk").join("resolve-bridge");
    fs::create_dir_all(&dir).map_err(|e| {
        CommandError::operational("io", format!("无法创建桥接目录：{e}"), "resolve_bridge")
    })?;
    Ok(dir)
}

fn fusion_prefs_path() -> PathBuf {
    let appdata = std::env::var("APPDATA").unwrap_or_default();
    let support = PathBuf::from(appdata)
        .join("Blackmagic Design")
        .join("DaVinci Resolve")
        .join("Support")
        .join("Fusion");
    // 新版达芬奇按 Profile 存储偏好；旧版直接在 Fusion 目录下
    let profiled = support.join("Profiles").join("Default").join("Fusion.prefs");
    if profiled.is_file() {
        profiled
    } else {
        support.join("Fusion.prefs")
    }
}

fn resolve_scripts_dir() -> PathBuf {
    let appdata = std::env::var("APPDATA").unwrap_or_default();
    PathBuf::from(appdata)
        .join("Blackmagic Design")
        .join("DaVinci Resolve")
        .join("Support")
        .join("Fusion")
        .join("Scripts")
        .join("Comp")
}

fn lua_escape(s: &str) -> String {
    s.replace('\\', "\\\\")
        .replace('"', "\\\"")
        .replace('\n', "\\n")
        .replace('\r', "\\r")
        .replace('\t', "\\t")
}

fn to_lua(v: &Value) -> String {
    match v {
        Value::Null => "nil".into(),
        Value::Bool(b) => b.to_string(),
        Value::Number(n) => n.to_string(),
        Value::String(s) => format!("\"{}\"", lua_escape(s)),
        Value::Array(a) => {
            format!("{{ {} }}", a.iter().map(to_lua).collect::<Vec<_>>().join(", "))
        }
        Value::Object(o) => format!(
            "{{ {} }}",
            o.iter()
                .map(|(k, val)| format!("[\"{}\"] = {}", lua_escape(k), to_lua(val)))
                .collect::<Vec<_>>()
                .join(", ")
        ),
    }
}

/// 匹配 `["Key"] = "v"` 或裸键 `Key = "v"`（Fusion 对纯标识符键不加方括号）
fn extract_pref_value(text: &str, from: usize, key: &str) -> Option<String> {
    let seg = &text[from..text.len().min(from + 16000)];
    let bracketed = format!("[\"{key}\"]");
    for (marker, bare) in [(bracketed.as_str(), false), (key, true)] {
        let mut search = 0;
        while let Some(rel) = seg[search..].find(marker) {
            let p = search + rel;
            search = p + marker.len();
            if bare {
                // 裸键前一个字符不能是标识符字符，避免匹配到 LastAck 之类的子串
                let bytes = seg.as_bytes();
                let before_ok = p == 0
                    || {
                        let prev = bytes[p - 1];
                        !(prev.is_ascii_alphanumeric() || prev == b'_' || prev >= 0x80)
                    };
                if !before_ok {
                    continue;
                }
            }
            let after = seg[p + marker.len()..].trim_start();
            let Some(rest) = after.strip_prefix('=') else { continue };
            let rest = rest.trim_start();
            let Some(value) = rest.strip_prefix('"') else { continue };
            let Some(q2) = value.find('"') else { continue };
            return Some(value[..q2].to_string());
        }
    }
    None
}

/// 从 Fusion.prefs 文本中提取 AudioDeskBridge 的 Ack / Response（base64）
pub fn parse_bridge_prefs(text: &str) -> Option<(String, String)> {
    let idx = text.find("AudioDeskBridge")?;
    let ack = extract_pref_value(text, idx, "Ack")?;
    let resp = extract_pref_value(text, idx, "Response")?;
    Some((ack, resp))
}

pub async fn call(func: &str, args: Value, timeout: Duration) -> CmdResult<Value> {
    let mailbox = mailbox_dir()?;
    let id = uuid::Uuid::new_v4().to_string();
    let body = format!(
        "return {{ id = \"{}\", func = \"{}\", args = {} }}",
        id,
        lua_escape(func),
        to_lua(&args)
    );
    let tmp = mailbox.join("request.lua.tmp");
    let req = mailbox.join("request.lua");
    fs::write(&tmp, body).map_err(|e| {
        CommandError::operational("io", format!("无法写入请求：{e}"), "resolve_bridge")
    })?;
    fs::rename(&tmp, &req).map_err(|e| {
        CommandError::operational("io", format!("无法提交请求：{e}"), "resolve_bridge")
    })?;

    let prefs = fusion_prefs_path();
    let start = Instant::now();
    loop {
        if start.elapsed() > timeout {
            return Err(CommandError::operational(
                "timeout",
                "达芬奇桥接超时：请在达芬奇的 Workspace → Scripts 菜单中运行 AudioDesk Bridge 脚本",
                "resolve_bridge",
            ));
        }
        tokio::time::sleep(Duration::from_millis(150)).await;
        let Ok(text) = fs::read_to_string(&prefs) else {
            continue;
        };
        if let Some((ack, resp)) = parse_bridge_prefs(&text) {
            if ack != id {
                continue;
            }
            let cleaned: String = resp.chars().filter(|c| !c.is_whitespace()).collect();
            let bytes = base64::engine::general_purpose::STANDARD
                .decode(cleaned.as_bytes())
                .map_err(|e| {
                    CommandError::operational("parse", format!("应答解码失败：{e}"), "resolve_bridge")
                })?;
            let value: Value = serde_json::from_slice(&bytes).map_err(|e| {
                CommandError::operational("parse", format!("应答不是有效 JSON：{e}"), "resolve_bridge")
            })?;
            return Ok(value);
        }
    }
}

/// 桥接脚本版本：递增后已安装的旧脚本会在连接成功时被识别为需更新
pub const SCRIPT_VERSION: u32 = 6;

const LUA_SCRIPT: &str = r##"-- AudioDesk Bridge for DaVinci Resolve
-- 由 AudioDesk 生成安装；在达芬奇 Workspace → Scripts → Comp → AudioDesk Bridge 运行后常驻后台。
-- 通信：读取信箱目录中的 request.lua（loadfile），应答经 fusion:SetPrefs + SavePrefs 写回。
local MAILBOX = [[{MAILBOX}]]
local SCRIPT_VERSION = {SCRIPT_VERSION}

local resolve_app = resolve or bmd.scriptapp("Resolve")

local B64CHARS = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"
local function b64encode(data)
  return ((data:gsub(".", function(ch)
    local n = ch:byte()
    local r = ""
    for i = 1, 8 do
      local bit = math.floor(n / 2 ^ (8 - i)) % 2
      r = r .. (bit >= 1 and "1" or "0")
    end
    return r
  end) .. "0000"):gsub("%d%d%d?%d?%d?%d?", function(x)
    if #x < 6 then return "" end
    local n = 0
    for i = 1, 6 do n = n * 2 + (x:sub(i, i) == "1" and 1 or 0) end
    return B64CHARS:sub(n + 1, n + 1)
  end) .. ({ "", "==", "=" })[#data % 3 + 1])
end

local function json_escape(s)
  local out = s:gsub("[\\\"]", "\\%0"):gsub("\n", "\\n"):gsub("\r", "\\r"):gsub("\t", "\\t")
  out = out:gsub("[%c]", function(c) return string.format("\\u%04x", c:byte()) end)
  return '"' .. out .. '"'
end

local function json_enc(v)
  local t = type(v)
  if v == nil then return "null"
  elseif t == "boolean" then return tostring(v)
  elseif t == "number" then
    if v == math.floor(v) and math.abs(v) < 1e15 then return string.format("%d", v) end
    return string.format("%.14g", v)
  elseif t == "string" then return json_escape(v)
  elseif t == "table" then
    local is_array = (#v > 0)
    if is_array then
      local parts = {}
      for i = 1, #v do parts[i] = json_enc(v[i]) end
      return "[" .. table.concat(parts, ",") .. "]"
    end
    local parts = {}
    for k, val in pairs(v) do
      parts[#parts + 1] = json_escape(tostring(k)) .. ":" .. json_enc(val)
    end
    return "{" .. table.concat(parts, ",") .. "}"
  end
  return "null"
end

local handlers = {}

function handlers.Ping()
  local ver = ""
  pcall(function() ver = tostring(resolve_app:GetVersionString()) end)
  return { ok = true, version = ver, scriptVersion = SCRIPT_VERSION }
end

local function current_project()
  if not resolve_app then return nil end
  local pm = resolve_app:GetProjectManager()
  if not pm then return nil end
  return pm:GetCurrentProject()
end

function handlers.GetTimelineInfo()
  local project = current_project()
  if not project then return { ok = false, error = "达芬奇中没有打开的工程" } end
  local timeline = project:GetCurrentTimeline()
  if not timeline then return { ok = false, error = "没有打开的时间线" } end
  local fps = tonumber(timeline:GetSetting("timelineFrameRate") or "") or 25
  local tracks = {}
  local count = timeline:GetTrackCount("audio") or 0
  for i = 1, count do
    local clips = {}
    local items = timeline:GetItemListInTrack("audio", i) or {}
    for _, item in ipairs(items) do
      local path = ""
      pcall(function()
        local mpi = item:GetMediaPoolItem()
        if mpi then path = tostring(mpi:GetClipProperty("File Path") or "") end
      end)
      clips[#clips + 1] = {
        name = tostring(item:GetName() or ""),
        path = path,
        start = item:GetStart() or 0,
        clipEnd = item:GetEnd() or 0,
        leftOffset = item:GetLeftOffset() or 0,
      }
    end
    tracks[#tracks + 1] = {
      index = i,
      name = tostring(timeline:GetTrackName("audio", i) or ("A" .. i)),
      clips = clips,
    }
  end
  local projectName = ""
  pcall(function() projectName = tostring(project:GetName()) end)
  return {
    ok = true,
    name = tostring(timeline:GetName()),
    projectName = projectName,
    fps = fps,
    startFrame = timeline:GetStartFrame() or 0,
    endFrame = timeline:GetEndFrame() or 0,
    audioTracks = tracks,
  }
end

function handlers.ImportSrt(args)
  local path = tostring(args.path or "")
  if path == "" then return { ok = false, error = "缺少 SRT 路径" } end
  local project = current_project()
  if not project then return { ok = false, error = "没有打开的工程" } end
  local timeline = project:GetCurrentTimeline()
  if not timeline then return { ok = false, error = "没有打开的时间线" } end
  local pool = project:GetMediaPool()
  -- 此版本 API 为 ImportMedia（数组入参）；ImportMediaFromFile 不存在
  local ok, clips = pcall(function() return pool:ImportMedia({ path }) end)
  if not ok or type(clips) ~= "table" or not clips[1] then
    return { ok = false, error = "SRT 导入媒体池失败" }
  end
  if (timeline:GetTrackCount("subtitle") or 0) == 0 then
    pcall(function() timeline:AddTrack("subtitle") end)
  end
  -- recordFrame 指定落点为时间线起点；默认追加会落到时间线末尾导致字幕不可见
  local startFrame = timeline:GetStartFrame() or 0
  local ok2, placed = pcall(function()
    return pool:AppendToTimeline({ { mediaPoolItem = clips[1], recordFrame = startFrame } })
  end)
  if not ok2 or type(placed) ~= "table" or not placed[1] then
    return { ok = false, error = "字幕追加到时间线失败" }
  end
  local placedAt = nil
  pcall(function() placedAt = placed[1]:GetStart() end)
  return { ok = true, placedAt = placedAt, timelineStart = startFrame }
end

-- 原位替换：把原片段换成人声，伴奏放到下方新建的音频轨。
-- AppendToTimeline 不会覆盖已占用的区间，所以必须先删原片段（不触发波纹）再按同长度放回。
function handlers.SeparateStems(args)
  local vocalsPath = tostring(args.vocals or "")
  local musicPath = tostring(args.music or "")
  if vocalsPath == "" then return { ok = false, error = "缺少人声文件" } end
  local project = current_project()
  if not project then return { ok = false, error = "达芬奇中没有打开的工程" } end
  local timeline = project:GetCurrentTimeline()
  if not timeline then return { ok = false, error = "没有打开的时间线" } end
  local pool = project:GetMediaPool()
  local trackIndex = tonumber(args.trackIndex) or 0
  local recordFrame = tonumber(args.recordFrame) or 0
  local trackCount = timeline:GetTrackCount("audio") or 0
  if trackIndex < 1 or trackIndex > trackCount then
    return { ok = false, error = "目标音频轨不存在，请先在达芬奇里刷新时间线" }
  end
  local locked = false
  pcall(function() locked = timeline:GetIsTrackLocked("audio", trackIndex) end)
  if locked then return { ok = false, error = "目标音频轨已锁定，请解锁后重试" } end

  -- 先导入媒体池：这一步失败时时间线完全不动
  local paths = { vocalsPath }
  if musicPath ~= "" then paths[2] = musicPath end
  local okImp, imported = pcall(function() return pool:ImportMedia(paths) end)
  if not okImp or type(imported) ~= "table" or not imported[1] then
    return { ok = false, error = "分离结果导入媒体池失败" }
  end
  local vocalsItem = imported[1]
  local musicItem = imported[2]

  -- 同轨同起点定位原片段（同一轨道不会有两个片段起点相同）
  local target = nil
  local items = timeline:GetItemListInTrack("audio", trackIndex) or {}
  for _, item in ipairs(items) do
    local s = -1
    pcall(function() s = item:GetStart() or -1 end)
    if s >= 0 and math.abs(s - recordFrame) <= 2 then target = item end
  end

  local srcIn = tonumber(args.sourceIn) or 0
  local dur = tonumber(args.duration) or 0
  local original = nil
  local linked = false
  if target then
    pcall(function() srcIn = target:GetLeftOffset() or srcIn end)
    pcall(function() dur = target:GetDuration() or dur end)
    pcall(function() original = target:GetMediaPoolItem() end)
    pcall(function() linked = #(target:GetLinkedItems() or {}) > 0 end)
  end
  if dur <= 0 then return { ok = false, error = "无法确定原片段时长，未改动时间线" } end

  -- 帧号口径不同：GetLeftOffset 是源素材帧，放置用的是分离音轨的帧。
  -- 按秒换算，避免源 30fps / 时间线 25fps 时逐帧搬运造成错位。
  local timelineFps = tonumber(args.fps) or tonumber(timeline:GetSetting("timelineFrameRate") or "") or 25
  if timelineFps <= 0 then timelineFps = 25 end
  local stemFps = 0
  pcall(function() stemFps = tonumber(vocalsItem:GetClipProperty("FPS")) or 0 end)
  if stemFps <= 0 then stemFps = timelineFps end
  local mediaFps = 0
  if original then pcall(function() mediaFps = tonumber(original:GetClipProperty("FPS")) or 0 end) end
  if mediaFps <= 0 then mediaFps = timelineFps end
  srcIn = math.floor((srcIn / mediaFps) * stemFps + 0.5)
  dur = math.floor((dur / timelineFps) * stemFps + 0.5)
  if dur <= 0 then return { ok = false, error = "无法确定原片段时长，未改动时间线" } end

  -- 分离音轨比原区间短时收窄，避免越界放置失败
  local frames = 0
  pcall(function() frames = tonumber(vocalsItem:GetClipProperty("Frames")) or 0 end)
  local clamped = false
  if frames > 0 then
    if srcIn >= frames then srcIn = 0 end
    if srcIn + dur > frames then
      dur = frames - srcIn
      clamped = true
    end
  end
  if dur <= 0 then return { ok = false, error = "分离音轨长度不足，未改动时间线" } end

  local function place(item, track)
    if not item then return false end
    local ok, res = pcall(function()
      return pool:AppendToTimeline({ {
        mediaPoolItem = item,
        startFrame = srcIn,
        endFrame = srcIn + dur - 1,
        trackIndex = track,
        recordFrame = recordFrame,
        mediaType = 2,
      } })
    end)
    return ok and type(res) == "table" and res[1] ~= nil
  end

  -- 删原片段（ripple = false，后续内容不位移）。回读轨道确认真的删掉了，不依赖返回值
  local function present_at()
    local list = timeline:GetItemListInTrack("audio", trackIndex) or {}
    for _, it in ipairs(list) do
      local s = -1
      pcall(function() s = it:GetStart() or -1 end)
      if s >= 0 and math.abs(s - recordFrame) <= 2 then return true end
    end
    return false
  end

  local removed = false
  if target then
    pcall(function() timeline:DeleteClips({ target }, false) end)
    removed = not present_at()
  end
  if target and not removed then
    return { ok = false, error = "无法移除原片段（轨道可能受保护），未改动时间线" }
  end

  if not place(vocalsItem, trackIndex) then
    if removed and original then pcall(function() place(original, trackIndex) end) end
    return { ok = false, error = "人声放回时间线失败，已尝试还原原片段" }
  end

  -- 伴奏：在最下方新增一条音频轨再放。音频轨必须给子类型，不同版本接受的取值不同
  local musicTrack = nil
  if musicItem then
    local subtype = ""
    pcall(function() subtype = tostring(timeline:GetTrackSubType("audio", trackIndex) or "") end)
    local before = timeline:GetTrackCount("audio") or 0
    for _, candidate in ipairs({ subtype, "stereo", "adaptive1", "mono" }) do
      if candidate ~= "" and (timeline:GetTrackCount("audio") or 0) <= before then
        pcall(function() timeline:AddTrack("audio", candidate) end)
      end
    end
    if (timeline:GetTrackCount("audio") or 0) <= before then
      pcall(function() timeline:AddTrack("audio") end)
    end
    local after = timeline:GetTrackCount("audio") or 0
    if after > before then
      musicTrack = after
      pcall(function()
        timeline:SetTrackName("audio", musicTrack, tostring(args.musicTrackName or "伴奏"))
      end)
      if not place(musicItem, musicTrack) then musicTrack = nil end
    end
  end

  return {
    ok = true,
    replaced = removed,
    linked = linked,
    vocalsTrack = trackIndex,
    musicTrack = musicTrack,
    recordFrame = recordFrame,
    duration = dur,
    clamped = clamped,
  }
end

function handlers.AddAudioFiles(args)
  local paths = args.paths or {}
  if #paths == 0 then return { ok = false, error = "缺少音频文件" } end
  local project = current_project()
  if not project then return { ok = false, error = "没有打开的工程" } end
  local pool = project:GetMediaPool()
  local imported = pool:ImportMedia(paths)
  if not imported then return { ok = false, error = "音频导入媒体池失败" } end
  local timeline = project:GetCurrentTimeline()
  if not timeline then return { ok = false, error = "没有打开的时间线" } end
  local ok = timeline:AppendToTimeline(imported)
  if ok == false then return { ok = false, error = "音频追加到时间线失败" } end
  return { ok = true, count = #imported }
end


-- 音乐结构：把段落写进字幕轨，把 loop 写成带时长的紫色标记。
-- 字幕轨只能写一条（Resolve 的 AppendToTimeline 不认 subtitle 的 trackIndex，实测永远落到已有内容的那条），
-- 所以已有字幕时拒绝写入，避免把用户的对白字幕挤走。
function handlers.WriteMusicMap(args)
  local srt = tostring(args.srt or "")
  if srt == "" then return { ok = false, error = "缺少结构字幕文件" } end
  local project = current_project()
  if not project then return { ok = false, error = "达芬奇中没有打开的工程" } end
  local timeline = project:GetCurrentTimeline()
  if not timeline then return { ok = false, error = "没有打开的时间线" } end

  local subtitleTracks = timeline:GetTrackCount("subtitle") or 0
  local existing = 0
  for i = 1, subtitleTracks do
    existing = existing + #(timeline:GetItemListInTrack("subtitle", i) or {})
  end
  if existing > 0 then
    return { ok = false, reason = "occupied", count = existing }
  end

  local created = false
  if subtitleTracks == 0 then
    pcall(function() timeline:AddTrack("subtitle") end)
    if (timeline:GetTrackCount("subtitle") or 0) == 0 then
      return { ok = false, error = "无法新建字幕轨（时间线可能受保护）" }
    end
    created = true
  end
  local trackName = ""
  pcall(function() trackName = tostring(timeline:GetTrackName("subtitle", 1) or "") end)
  if created or trackName == "" then
    pcall(function()
      timeline:SetTrackName("subtitle", 1, tostring(args.trackName or "音乐结构"))
    end)
  end

  local pool = project:GetMediaPool()
  local okImport, imported = pcall(function() return pool:ImportMedia({ srt }) end)
  if not okImport or type(imported) ~= "table" or not imported[1] then
    if created then pcall(function() timeline:DeleteTrack("subtitle", 1) end) end
    return { ok = false, error = "结构字幕导入媒体池失败" }
  end

  local timelineStart = tonumber(args.timelineStart) or timeline:GetStartFrame() or 0
  local okAppend, placed = pcall(function()
    return pool:AppendToTimeline({ { mediaPoolItem = imported[1], recordFrame = timelineStart } })
  end)
  if not okAppend or type(placed) ~= "table" or #placed == 0 then
    if created then pcall(function() timeline:DeleteTrack("subtitle", 1) end) end
    return { ok = false, error = "结构字幕追加到时间线失败" }
  end
  local subtitleStart = nil
  pcall(function() subtitleStart = placed[1]:GetStart() end)
  local subtitleItems = 0
  pcall(function() subtitleItems = #(timeline:GetItemListInTrack("subtitle", 1) or {}) end)

  -- 重跑时先清掉上次写入的标记，只删我们自己的 customData 前缀
  local removedMarkers = 0
  pcall(function()
    local markers = timeline:GetMarkers() or {}
    for frameId, info in pairs(markers) do
      local custom = tostring(info.customData or "")
      if custom:sub(1, 17) == "audiodesk-musicmap" then
        pcall(function() timeline:DeleteMarkerAtFrame(frameId) end)
        removedMarkers = removedMarkers + 1
      end
    end
  end)

  local added = 0
  local skipped = 0
  for index, marker in ipairs(args.markers or {}) do
    local frame = math.floor(tonumber(marker.frame) or -1)
    if frame >= 0 and math.floor(tonumber(marker.duration) or 0) > 0 then
      local okMarker = pcall(function()
        return timeline:AddMarker(
          frame,
          tostring(marker.color or "Purple"),
          tostring(marker.name or "Loop"),
          tostring(marker.note or ""),
          math.max(1, math.floor(tonumber(marker.duration) or 1)),
          "audiodesk-musicmap-" .. tostring(index)
        )
      end)
      if okMarker then added = added + 1 else skipped = skipped + 1 end
    else
      skipped = skipped + 1
    end
  end

  return {
    ok = true,
    createdTrack = created,
    subtitleTrack = 1,
    subtitleStart = subtitleStart,
    subtitles = subtitleItems,
    markers = added,
    skippedMarkers = skipped,
    removedMarkers = removedMarkers,
  }
end

local last_id = ""
while true do
  bmd.wait(0.3)
  local chunk = loadfile(MAILBOX .. "\\request.lua")
  if chunk then
    local ok, req = pcall(chunk)
    if ok and type(req) == "table" and req.id and req.id ~= last_id then
      last_id = req.id
      local handler = handlers[req.func]
      local result
      if handler then
        local h_ok, r = pcall(handler, req.args or {})
        result = h_ok and r or { ok = false, error = tostring(r) }
      else
        result = { ok = false, error = "未知指令: " .. tostring(req.func) }
      end
      pcall(function()
        fusion:SetPrefs("Global.AudioDeskBridge.Ack", req.id)
        fusion:SetPrefs("Global.AudioDeskBridge.Response", b64encode(json_enc(result)))
        fusion:SavePrefs()
      end)
    end
  end
end
"##;

pub fn install_script() -> CmdResult<PathBuf> {
    let mailbox = mailbox_dir()?;
    let script = LUA_SCRIPT
        .replace("{MAILBOX}", &mailbox.display().to_string())
        .replace("{SCRIPT_VERSION}", &SCRIPT_VERSION.to_string());
    let dir = resolve_scripts_dir();
    fs::create_dir_all(&dir).map_err(|e| {
        CommandError::operational("io", format!("无法创建达芬奇脚本目录：{e}"), "resolve_install")
    })?;
    let path = dir.join("AudioDesk Bridge.lua");
    fs::write(&path, script.as_bytes()).map_err(|e| {
        CommandError::operational("io", format!("无法写入脚本文件：{e}"), "resolve_install")
    })?;
    Ok(path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn lua_literal_shapes() {
        assert_eq!(to_lua(&json!(null)), "nil");
        assert_eq!(to_lua(&json!(true)), "true");
        assert_eq!(to_lua(&json!(42)), "42");
        assert_eq!(to_lua(&json!("a\"b\\c\nd")), "\"a\\\"b\\\\c\\nd\"");
        assert_eq!(
            to_lua(&json!({ "path": "e:\\x.wav" })),
            "{ [\"path\"] = \"e:\\\\x.wav\" }"
        );
        assert_eq!(to_lua(&json!(["a", 1])), "{ \"a\", 1 }");
    }

    #[test]
    fn parses_fusion_prefs_bridge_block() {
        let text = "{\n\t[\"Global\"] = {\n\t\t[\"Views\"] = {},\n\t\t[\"AudioDeskBridge\"] = {\n\t\t\t[\"Ack\"] = \"id-1\",\n\t\t\t[\"Response\"] = \"eyJvayI6dHJ1ZX0=\",\n\t\t},\n\t},\n}";
        let (ack, resp) = parse_bridge_prefs(text).unwrap();
        assert_eq!(ack, "id-1");
        assert_eq!(resp, "eyJvayI6dHJ1ZX0=");
        let bytes = base64::engine::general_purpose::STANDARD.decode(resp.as_bytes()).unwrap();
        let value: Value = serde_json::from_slice(&bytes).unwrap();
        assert_eq!(value, json!({ "ok": true }));
    }

    #[test]
    fn parses_bare_key_prefs_format() {
        // 新版达芬奇对纯标识符键序列化为裸键：AudioDeskBridge = { Ack = "..." }
        let text = "{\n\tGlobal = {\n\t\tAudioDeskBridge = {\n\t\t\tAck = \"id-2\",\n\t\t\tResponse = \"eyJvayI6ZmFsc2V9\",\n\t\t},\n\t\tLastAck = \"decoy\",\n\t},\n}";
        let (ack, resp) = parse_bridge_prefs(text).unwrap();
        assert_eq!(ack, "id-2");
        assert_ne!(ack, "decoy");
        assert_eq!(resp, "eyJvayI6ZmFsc2V9");
    }

    #[test]
    fn missing_bridge_block_returns_none() {
        assert!(parse_bridge_prefs("{ [\"Global\"] = {} }").is_none());
    }

    #[test]
    fn generated_script_contains_mailbox_placeholder_only_once() {
        assert_eq!(LUA_SCRIPT.matches("{MAILBOX}").count(), 1);
    }

    #[test]
    fn script_exposes_music_map_writer() {
        assert!(LUA_SCRIPT.contains("handlers.WriteMusicMap"));
        assert!(LUA_SCRIPT.contains("reason = \"occupied\""));
        assert!(LUA_SCRIPT.contains("timeline:AddMarker("));
        assert!(LUA_SCRIPT.contains("audiodesk-musicmap-"));
    }

    #[test]
    fn script_exposes_in_place_stem_replacement() {
        // 原位替换依赖这三个调用：删原片段、按 recordFrame/trackIndex 放回、加新轨
        assert!(LUA_SCRIPT.contains("handlers.SeparateStems"));
        assert!(LUA_SCRIPT.contains("timeline:DeleteClips({ target }, false)"));
        assert!(LUA_SCRIPT.contains("recordFrame = recordFrame"));
        assert!(LUA_SCRIPT.contains("timeline:AddTrack(\"audio\")"));
    }
}
