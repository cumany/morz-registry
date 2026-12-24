// 扫描 GitHub topic（morz-plugin / morz-theme），确定性校验 + AI 审核后生成社区索引。
//
// DSH 自发布流程（docs/PRODUCT-STRATEGY-2026.md §5.2）：
//   作者给仓库加 topic + 根目录 manifest.json → 本脚本每天扫一遍 → 生成默认索引。
// 校验失败的仓库不进索引（理由写入 scan-report.json）；通过校验的条目带 sha256，
// 客户端安装时会校验（审过的内容 = 发布的内容）。
// AI 审核是辅助门禁：LLM_API_KEY 配置后，reject/审核失败不收录；未配置时只做确定性校验。
//
// 用法: GH_TOKEN=<token> node scripts/scan.mjs [输出目录，默认 dist]
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { aiReviewEnabled, reviewPackage } from "./review.mjs";

const API = "https://api.github.com";
const TOKEN = process.env.GITHUB_TOKEN || "";
const OUT_DIR = process.argv[2] || "dist";
const MAX_MAIN_BYTES = 5 * 1024 * 1024;
const MAX_CHANGELOG = 300;

const HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "morz-registry-scan",
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

/** 上一版社区索引：用于复用同一 commit 的 AI 审核结果，避免每天重复付费。 */
const PREVIOUS_INDEX_URL = "https://raw.githubusercontent.com/cumany/morz-registry/gh-pages/index.json";

async function loadPreviousReviews() {
  const map = new Map();
  try {
    const response = await fetch(PREVIOUS_INDEX_URL, { headers: HEADERS });
    if (!response.ok) return map;
    const index = await response.json();
    for (const kind of ["plugins", "themes"]) {
      for (const entry of index?.[kind] ?? []) {
        if (!entry?.repo) continue;
        map.set(entry.repo, {
          ref: entry.tag || entry.commit || "",
          hash: Object.values(entry.sha256 ?? {})[0] || "",
          review: entry.review ?? null,
        });
      }
    }
  } catch { /* 首次运行/离线：没有旧审核，全部重新审 */ }
  return map;
}

/** 同一 repo + 同一 commit + 同一入口哈希时复用旧结论。 */
function cachedReview(previous, repo, ref, hash) {
  const old = previous.get(repo);
  if (!old || !old.review || old.review.status === "error") return null;
  if (old.review.status === "skipped" && aiReviewEnabled()) return null;
  if (old.ref !== (ref || "") || old.hash !== (hash || "")) return null;
  return old.review;
}

// 已知权限词表；未知权限不拒绝（SDK 会扩展），但在报告里标记为 WARN
const KNOWN_PERMISSIONS = new Set(["vault:read", "vault:write", "workspace", "views", "editor:insert", "editor:highlight", "editor:direct", "settings", "http"]);
// 确定性危险模式：命中即排除出索引（不做人身判断，只做机械拦截）
const DANGER_PATTERNS = [/\beval\s*\(/, /\bnew\s+Function\s*\(/];
// 高风险未声明写操作：main.js 里调用但 manifest 未声明 vault:write → 排除
const WRITE_USAGE = [/ctx\.vault\.(write|delete|create|remove|rename|setFrontmatter|writeBlob|trash)/];
// logo/preview 自动探测候选（manifest 未声明时按序找根目录文件）
const ICON_CANDIDATES = ["icon.svg", "icon.png", "logo.svg", "logo.png"];
const PREVIEW_CANDIDATES = ["preview.png", "preview.jpg", "preview.webp", "screenshot.png", "screenshot.jpg"];

const scanLog = [];
const log = (level, repo, message) => {
  scanLog.push({ level, repo, message, at: new Date().toISOString() });
  console.error(`[${level}] ${repo}: ${message}`);
};

async function gh(path) {
  const response = await fetch(API + path, { headers: HEADERS });
  if (!response.ok) throw new Error(`${path}: HTTP ${response.status}`);
  return response.json();
}

async function readRepoFile(repo, ref, path) {
  const response = await fetch(`${API}/repos/${repo}/contents/${path}?ref=${encodeURIComponent(ref)}`, { headers: HEADERS });
  if (!response.ok) return null;
  const json = await response.json();
  if (json.size > MAX_MAIN_BYTES) return null;
  if (json.encoding === "base64") return Buffer.from(json.content, "base64").toString("utf8");
  // GitHub's contents API omits the body for files over 1 MB (encoding "none").
  // Self-contained themes can exceed that once fonts/textures are inlined; read the blob.
  if (!json.sha) return null;
  const blob = await gh(`/repos/${repo}/git/blobs/${json.sha}`);
  if (blob.encoding !== "base64" || typeof blob.content !== "string") return null;
  return Buffer.from(blob.content, "base64").toString("utf8");
}

function sha256(text) {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

/** manifest 的 nameI18n/descriptionI18n → 索引条目；空表按缺失处理。 */
function localizedMap(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out = Object.fromEntries(
    Object.entries(value).filter(([, text]) => typeof text === "string" && text.trim()),
  );
  return Object.keys(out).length ? out : undefined;
}

/** 校验 manifest；返回 { ok, errors, warnings, manifest }。主题无 sdk 字段，插件必须 sdk:1。 */
function validateManifest(raw, repo, kind) {
  const errors = [];
  const warnings = [];
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    return { ok: false, errors: [`manifest.json 不是合法 JSON: ${error.message}`], warnings, manifest: null };
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(String(manifest.id ?? ""))) errors.push("id 缺失或不符合规范");
  if (!manifest.name) errors.push("name 缺失");
  if (!/^v?\d+\.\d+\.\d+/.test(String(manifest.version ?? ""))) errors.push("version 缺失或非 semver");
  if (kind === "plugins" && manifest.sdk !== 1) errors.push("sdk 必须为 1");
  // 规范要求中文界面至少有中文名/说明（见 llm.md / PLUGIN-SDK.md）；只提示不排除，
  // 避免存量插件因为缺译文突然从市场消失。
  if (!manifest.nameI18n?.zh) warnings.push("nameI18n.zh 缺失，中文市场会显示英文名");
  if (!manifest.descriptionI18n?.zh) warnings.push("descriptionI18n.zh 缺失，中文市场会显示英文说明");
  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  for (const permission of permissions) {
    if (typeof permission !== "string") errors.push("permissions 必须是字符串数组");
    else if (!KNOWN_PERMISSIONS.has(permission)) warnings.push(`未知权限: ${permission}`);
  }
  return { ok: errors.length === 0, errors, warnings, manifest };
}

/** 校验入口文件：插件查 activate 导出 + 危险模式；主题查非空 CSS。 */
function validateMainJs(mainJs, kind) {
  const errors = [];
  const warnings = [];
  if (!mainJs || !mainJs.trim()) return { ok: false, errors: ["入口文件为空"], warnings, sha256: "" };
  if (kind === "plugins") {
    if (!/activate/.test(mainJs)) errors.push("main.js 未导出 activate 入口");
    for (const pattern of DANGER_PATTERNS) {
      if (pattern.test(mainJs)) errors.push(`命中确定性危险模式: ${pattern}`);
    }
  }
  return { ok: errors.length === 0, errors, warnings, sha256: sha256(mainJs) };
}

async function scanKind(kind, topic, previous) {
  const search = await gh(`/search/repositories?q=topic:${topic}&per_page=100&sort=updated`);
  const repos = search.items ?? [];
  log("INFO", topic, `发现 ${repos.length} 个仓库`);
  const entries = [];

  for (const repo of repos) {
    const fullName = repo.full_name;
    try {
      // 钉住策略：优先最新 Release 的 tag；无 Release 则钉默认分支 commit
      let ref = null;
      let isRelease = false;
      let releaseDownloads = 0;
      try {
        const release = await gh(`/repos/${fullName}/releases/latest`);
        ref = release.tag_name;
        isRelease = true;
        // GitHub 只统计 Release 资产的下载；源码安装（本市场默认）不会计数。
        releaseDownloads = (release.assets ?? []).reduce((sum, asset) => sum + (Number(asset.download_count) || 0), 0);
      } catch { /* 无 Release：用 HEAD commit 钉住 */ }
      if (!ref) {
        const branch = await gh(`/repos/${fullName}/branches/${encodeURIComponent(repo.default_branch)}`);
        ref = branch.commit.sha;
      }

      // 根目录文件清单：一次调用，用于 logo/preview 自动探测
      const rootFiles = new Set((await gh(`/repos/${fullName}/contents/?ref=${encodeURIComponent(ref)}`)).map(f => f.name));

      const manifestRaw = await readRepoFile(fullName, ref, "manifest.json");
      if (!manifestRaw) { log("SKIP", fullName, "根目录没有 manifest.json"); continue; }
      const manifestCheck = validateManifest(manifestRaw, fullName, kind);
      if (!manifestCheck.ok) { log("EXCLUDE", fullName, manifestCheck.errors.join("; ")); continue; }
      const manifest = manifestCheck.manifest;

      const mainPath = kind === "plugins" ? (manifest.main ?? "main.js") : (manifest.theme ?? "theme.css");
      const mainJs = await readRepoFile(fullName, ref, mainPath);
      const mainCheck = validateMainJs(mainJs, kind);
      if (!mainCheck.ok) { log("EXCLUDE", fullName, mainCheck.errors.join("; ")); continue; }

      // AI 审核：同一 commit + 同一入口哈希复用旧结论；reject/error 不进社区索引。
      let review = cachedReview(previous, fullName, ref, mainCheck.sha256);
      if (!review) {
        review = await reviewPackage({ repo: fullName, ref, kind, manifest, code: mainJs });
        if (review.status === "reject") {
          log("EXCLUDE", fullName, `AI 审核 reject: ${(review.reasons ?? [review.summary]).join("; ")}`);
          continue;
        }
        if (review.status === "error") {
          log("ERROR", fullName, `AI 审核失败，暂不收录: ${review.reason}`);
          continue;
        }
      }

      const warnings = [...manifestCheck.warnings];
      const unknownPerms = (manifest.permissions ?? []).filter(p => !KNOWN_PERMISSIONS.has(p));

      // 自动审核门禁：声明的权限 vs 实际调用。未声明的写操作 → 排除（FAIL 级）
      const declared = new Set(manifest.permissions ?? []);
      const writeUsage = kind === "plugins" && !declared.has("vault:write") && WRITE_USAGE.some(p => p.test(mainJs));
      if (writeUsage) { log("EXCLUDE", fullName, "main.js 使用了写操作但未声明 vault:write 权限"); continue; }
      // 外部域名盘点：进扫描报告（WARN 级，供人工看去向）
      const externalHosts = kind === "plugins"
        ? [...new Set([...mainJs.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)].map(m2 => m2[1]))].filter(h => !/github|jsdelivr|w3\.org/.test(h)).slice(0, 12)
        : [];
      if (externalHosts.length) log("WARN", fullName, "外部域名: " + externalHosts.join(", "));

      // logo/preview：manifest 声明优先，否则根目录自动探测
      const pickExisting = (declaredPath, candidates) => {
        if (typeof declaredPath === "string" && rootFiles.has(declaredPath)) return declaredPath;
        return candidates.find(c => rootFiles.has(c)) || undefined;
      };
      const icon = kind === "plugins" ? pickExisting(manifest.icon, ICON_CANDIDATES) : undefined;
      const preview = kind === "themes" ? pickExisting(manifest.preview, PREVIEW_CANDIDATES) : undefined;

      const nameI18n = localizedMap(manifest.nameI18n);
      const descriptionI18n = localizedMap(manifest.descriptionI18n);
      const entry = {
        id: String(manifest.id),
        name: String(manifest.name ?? manifest.id),
        description: String(manifest.description ?? "").slice(0, MAX_CHANGELOG),
        ...(nameI18n ? { nameI18n } : {}),
        ...(descriptionI18n ? { descriptionI18n } : {}),
        author: String(manifest.author ?? repo.owner.login),
        repo: fullName,
        version: String(manifest.version),
        minAppVersion: manifest.minAppVersion ? String(manifest.minAppVersion) : undefined,
        permissions: manifest.permissions ?? [],
        sha256: { [mainPath]: mainCheck.sha256 },
        stars: repo.stargazers_count,
        ...(releaseDownloads > 0 ? { downloads: releaseDownloads } : {}),
        pushedAt: repo.pushed_at,
        trust: "community",
        review: {
          status: review.status,
          ...(review.risk ? { risk: review.risk } : {}),
          ...(review.reasons?.length ? { reasons: review.reasons } : {}),
          ...(review.summary ? { summary: review.summary } : {}),
          ...(review.model ? { model: review.model } : {}),
          ...(review.at ? { at: review.at } : {}),
        },
      };
      if (icon) entry.icon = icon;
      if (preview) entry.preview = preview;
      if (isRelease) entry.tag = ref; else entry.commit = ref;
      if (manifest.main) entry.main = String(manifest.main);
      if (kind === "themes") {
        if (manifest.modes) entry.modes = manifest.modes;
        if (manifest.preview) entry.preview = String(manifest.preview);
        if (manifest.nameEn) entry.nameEn = String(manifest.nameEn);
        entry.styles = manifest.styles ? String(manifest.styles) : undefined;
      }
      if (manifest.changelog) entry.changelog = String(manifest.changelog).slice(0, MAX_CHANGELOG);
      entries.push(entry);
      log("INCLUDE", fullName, `v${manifest.version} @ ${ref} · AI ${review.status}${review.risk ? "/" + review.risk : ""}${unknownPerms.length ? ` (未知权限: ${unknownPerms.join(",")})` : ""}`);
    } catch (error) {
      log("EXCLUDE", fullName, error instanceof Error ? error.message : String(error));
    }
  }
  return entries;
}

const previous = await loadPreviousReviews();
if (!aiReviewEnabled()) log("WARN", "ai", "LLM_API_KEY 未配置：本次只做确定性校验，review.status=skipped");

const OUT = {
  plugins: await scanKind("plugins", "morz-plugin", previous),
  themes: await scanKind("themes", "morz-theme", previous),
};

const aiReviewErrors = scanLog.filter(entry => entry.level === "ERROR" && entry.message.startsWith("AI 审核失败")).length;
if (aiReviewEnabled() && aiReviewErrors > 0) {
  console.error(`AI 审核失败 ${aiReviewErrors} 个；取消本次发布，保留上一版索引。`);
  process.exit(1);
}

const index = {
  schemaVersion: 1,
  name: "Morz 社区索引（自动生成）",
  updatedAt: Date.now(),
  plugins: OUT.plugins,
  themes: OUT.themes,
};

await mkdir(OUT_DIR, { recursive: true });
await writeFile(join(OUT_DIR, "index.json"), JSON.stringify(index, null, 2) + "\n");
await writeFile(join(OUT_DIR, "scan-report.json"), JSON.stringify({ generatedAt: new Date().toISOString(), log: scanLog, counts: { plugins: OUT.plugins.length, themes: OUT.themes.length } }, null, 2) + "\n");
console.error(`完成: ${OUT.plugins.length} plugins, ${OUT.themes.length} themes → ${OUT_DIR}/index.json`);
