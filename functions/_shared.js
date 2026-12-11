// Pure Build Launcher 官网服务端共享逻辑（不公开，仅函数内部使用）
// 职责：查最新 Release（成功边缘缓存 6 小时、失败负缓存 10 分钟）、解析并清洗更新日志、提供兜底数据。
const API = "https://api.github.com/repos/demon820308/Pure-Build/releases/latest";
const CHANGELOG_URL = "https://raw.githubusercontent.com/demon820308/Pure-Build/main/CHANGELOG.md";

export const SLUGS = {
  "windows-setup": "x64-setup.exe",
  "windows-msi": ".msi",
  "macos-dmg": ".dmg",
  "linux-deb": ".deb",
  "linux-rpm": ".rpm",
  "linux-appimage": ".AppImage",
};

// 兜底数据：查最新版失败时回这一份，必须与当前最新 Release 保持一致，发布新版时同步更新。
const DL = "https://github.com/demon820308/Pure-Build/releases/download/v0.1.9/";
export const FALLBACK = {
  version: "v0.1.9",
  date_iso: "2026-11-16",
  assets: {
    "windows-setup": { name: "Pure.Build.Launcher_0.1.9_x64-setup.exe", size_mb: 5.6, url: DL + "Pure.Build.Launcher_0.1.9_x64-setup.exe" },
    "windows-msi": { name: "Pure.Build.Launcher_0.1.9_x64_en-US.msi", size_mb: 7.6, url: DL + "Pure.Build.Launcher_0.1.9_x64_en-US.msi" },
    "macos-dmg": { name: "Pure.Build.Launcher_0.1.9_universal.dmg", size_mb: 17.9, url: DL + "Pure.Build.Launcher_0.1.9_universal.dmg" },
    "linux-deb": { name: "Pure.Build.Launcher_0.1.9_amd64.deb", size_mb: 8.0, url: DL + "Pure.Build.Launcher_0.1.9_amd64.deb" },
    "linux-rpm": { name: "Pure.Build.Launcher-0.1.9-1.x86_64.rpm", size_mb: 8.0, url: DL + "Pure.Build.Launcher-0.1.9-1.x86_64.rpm" },
    "linux-appimage": { name: "Pure.Build.Launcher_0.1.9_amd64.AppImage", size_mb: 82.3, url: DL + "Pure.Build.Launcher_0.1.9_amd64.AppImage" },
  },
};

// 边缘缓存：成功缓存 ttl 秒；失败写负缓存 negTtl 秒，期间直接回 fallback、不再调 fetcher，
// 避免上游限流时每个请求都去撞、把限流自我延续。fetcher 只调一次，不做抛错重试。
async function cached(context, key, ttl, negTtl, fetcher, fallback) {
  const cache = caches.default;
  const ck = new Request("https://pbl-cache.internal/" + key);
  try {
    const hit = await cache.match(ck);
    if (hit) {
      const body = await hit.json();
      return body && body.__failed ? fallback : body;
    }
  } catch (e) {
    // 缓存层异常不阻断主流程，继续走 fetcher
  }
  let data;
  let maxAge;
  try {
    data = await fetcher();
    maxAge = ttl;
  } catch (e) {
    data = { __failed: true };
    maxAge = negTtl;
  }
  const resp = new Response(JSON.stringify(data), {
    headers: { "Content-Type": "application/json", "Cache-Control": "max-age=" + maxAge },
  });
  context.waitUntil(cache.put(ck, resp.clone()));
  return data.__failed ? fallback : data;
}

async function fetchLatest() {
  const r = await fetch(API, { headers: { "User-Agent": "pbl-website", "Accept": "application/vnd.github+json" } });
  if (!r.ok) throw new Error("release api " + r.status);
  const rel = await r.json();
  const assets = {};
  for (const [slug, suffix] of Object.entries(SLUGS)) {
    const a = (rel.assets || []).find((x) => x.name.endsWith(suffix));
    if (a) assets[slug] = { name: a.name, size_mb: Math.round((a.size / 1048576) * 10) / 10, url: a.browser_download_url };
  }
  if (!rel.tag_name || Object.keys(assets).length === 0) throw new Error("release payload incomplete");
  return { version: rel.tag_name, date_iso: (rel.published_at || "").slice(0, 10), assets };
}

export async function getRelease(context) {
  return cached(context, "release-v3", 21600, 600, fetchLatest, FALLBACK);
}

// 合规清洗：站内不出现游戏商标词、厂商名与外部仓库字样/链接
export function sanitize(t) {
  return t
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/Minecraft/g, "沙盒游戏")
    .replace(/Mojang\s*/g, "")
    .replace(/GitHub/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

function mdInline(t) {
  t = sanitize(t);
  t = t.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
  t = t.replace(/\*\*([^*]+)\*\*/g, "<b>$1</b>").replace(/`([^`]+)`/g, "<code>$1</code>");
  return t;
}

function parseChangelog(md) {
  const sections = [];
  for (const part of md.split(/^## /m).slice(1)) {
    const head = part.match(/^\[?(v[0-9][^\]\s]*)\]?\s*-\s*(\d{4}-\d{2}-\d{2})/);
    if (!head) continue;
    const groups = [];
    let cur = null;
    for (const line of part.split("\n")) {
      const g = line.match(/^###\s+(.*)/);
      if (g) { cur = { title: mdInline(g[1]), items: [] }; groups.push(cur); continue; }
      const it = line.match(/^\s*-\s+(.*)/);
      if (it && cur) cur.items.push(mdInline(it[1]));
    }
    if (groups.length) sections.push({ version: head[1], date_iso: head[2], groups });
  }
  return sections;
}

async function fetchChangelog() {
  const r = await fetch(CHANGELOG_URL, { headers: { "User-Agent": "pbl-website" } });
  if (!r.ok) throw new Error("changelog " + r.status);
  return parseChangelog(await r.text());
}

export async function getChangelog(context) {
  return cached(context, "changelog-v2", 3600, 600, fetchChangelog, []);
}
