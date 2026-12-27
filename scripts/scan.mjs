// 扫描 GitHub topic（morz-plugin / morz-theme），确定性校验 + AI 审核后生成社区索引。
//
// 自发布流程（docs/PRODUCT-STRATEGY-2026.md §5.2）：
//   作者给仓库加 topic + 根目录 manifest.json → 本脚本每天扫一遍 → 生成默认索引。
//   一个仓库也可以放多个样式片段：根目录不放 manifest.json，每个顶层子目录各放
//   manifest.json（kind: "style" + slots）+ modules/<slot>.css，扫描器会逐个子目录收录。
// 校验失败的仓库不进索引（理由写入 scan-report.json）；通过校验的条目带 sha256，
// 客户端安装时会校验（审过的内容 = 发布的内容）。
// AI 审核是辅助门禁：LLM_API_KEY 配置后，reject/审核失败不收录；未配置时只做确定性校验。
//
// 用法: GITHUB_TOKEN=<token> node scripts/scan.mjs [输出目录，默认 dist]
import { mkdir, writeFile } from "node:fs/promises";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { aiReviewEnabled, reviewPackage } from "./review.mjs";

const API = process.env.MORZ_SCAN_GITHUB_API || "https://api.github.com";
const TOKEN = process.env.GITHUB_TOKEN || "";
const OUT_DIR = process.argv[2] || "dist";
const MAX_MAIN_BYTES = 5 * 1024 * 1024;
const MAX_CHANGELOG = 300;
const THEME_SLOTS = ["colors", "typography", "headings", "code", "lists", "quote", "tables", "misc", "sidebar", "titlebar", "statusbar"];
const THEME_SLOT_SET = new Set(THEME_SLOTS);
const STYLE_MIN_APP_VERSION = "0.4.0";

const HEADERS = {
  Accept: "application/vnd.github+json",
  "User-Agent": "morz-registry-scan",
  ...(TOKEN ? { Authorization: `Bearer ${TOKEN}` } : {}),
};

/** 上一版社区索引：用于复用同一 commit 的 AI 审核结果，避免每天重复付费。 */
const PREVIOUS_INDEX_URL = process.env.MORZ_SCAN_PREVIOUS_INDEX
  || "https://raw.githubusercontent.com/cumany/morz-registry/gh-pages/index.json";

const reviewKey = (repo, manifestPath = "manifest.json") =>
  `${String(repo).toLowerCase()}#${String(manifestPath || "manifest.json").replace(/^\.?\//, "").toLowerCase()}`;

async function loadPreviousReviews() {
  const map = new Map();
  try {
    const response = await fetch(PREVIOUS_INDEX_URL, { headers: HEADERS });
    if (!response.ok) return map;
    const index = await response.json();
    for (const kind of ["plugins", "themes"]) {
      for (const entry of index?.[kind] ?? []) {
        if (!entry?.repo) continue;
        const data = {
          ref: entry.tag || entry.commit || "",
          hash: entry.review?.inputHash || Object.values(entry.sha256 ?? {})[0] || "",
          review: entry.review ?? null,
        };
        map.set(reviewKey(entry.repo, entry.manifest), data);
        if (!entry.manifest) map.set(String(entry.repo).toLowerCase(), data);
      }
    }
  } catch { /* 首次运行/离线：没有旧审核，全部重新审 */ }
  return map;
}

/** 同一 repo + 同一 package（manifest 路径）+ 同一 commit + 同一内容哈希时复用旧结论。 */
function cachedReview(previous, repo, manifestPath, ref, hash) {
  const old = previous.get(reviewKey(repo, manifestPath))
    ?? (String(manifestPath || "manifest.json") === "manifest.json" ? previous.get(String(repo).toLowerCase()) : null);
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

function versionParts(value) {
  const match = /^v?(\d+)\.(\d+)\.(\d+)/.exec(String(value ?? "").trim());
  return match ? match.slice(1).map(Number) : null;
}

function versionAtLeast(value, minimum) {
  const left = versionParts(value);
  const right = versionParts(minimum);
  if (!left || !right) return false;
  for (let index = 0; index < 3; index++) {
    if (left[index] !== right[index]) return left[index] > right[index];
  }
  return true;
}

/** 相对仓库/包目录的路径：禁止绝对路径、伪协议与 ..。 */
function safeRelativePath(value) {
  if (typeof value !== "string") return "";
  const text = value.trim();
  if (!text || text.startsWith("/") || /^[a-z][a-z0-9+.-]*:/i.test(text)) return "";
  if (text.replace(/\\/g, "/").split("/").includes("..")) return "";
  return text.replace(/^\.\//, "");
}

/** 合集仓库：读取顶层文件清单（一次 git tree 调用），失败返回 null 走 contents 兜底。 */
async function listRepoTree(fullName, ref) {
  try {
    const tree = await gh(`/repos/${fullName}/git/trees/${encodeURIComponent(ref)}?recursive=1`);
    if (!tree || tree.truncated || !Array.isArray(tree.tree)) return null;
    const files = new Set();
    for (const item of tree.tree) {
      if (item?.type === "blob" && typeof item.path === "string") files.add(item.path);
    }
    return files;
  } catch {
    return null;
  }
}

/** 合集仓库里的一层子目录 manifest：<dir>/manifest.json（忽略隐藏目录）。 */
function collectionManifestPaths(fileSet) {
  return [...fileSet]
    .filter(path => {
      const parts = path.split("/");
      return parts.length === 2 && parts[1] === "manifest.json" && !parts[0].startsWith(".");
    })
    .sort();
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
function validateManifest(raw, repo, kind, options = {}) {
  const errors = [];
  const warnings = [];
  let manifest;
  try {
    manifest = JSON.parse(raw);
  } catch (error) {
    return { ok: false, errors: [`manifest.json 不是合法 JSON: ${error.message}`], warnings, manifest: null };
  }
  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    return { ok: false, errors: ["manifest.json 必须是对象"], warnings, manifest: null };
  }
  if (!/^[a-z0-9][a-z0-9._-]*$/.test(String(manifest.id ?? ""))) errors.push("id 缺失或不符合规范");
  if (!manifest.name) errors.push("name 缺失");
  if (!/^v?\d+\.\d+\.\d+/.test(String(manifest.version ?? ""))) errors.push("version 缺失或非 semver");
  if (kind === "plugins" && manifest.sdk !== 1) errors.push("sdk 必须为 1");
  if (kind === "themes") {
    const style = manifest.kind === "style";
    if (manifest.kind !== undefined && manifest.kind !== "theme" && manifest.kind !== "style") {
      errors.push('kind 只能是 "theme" 或 "style"');
    }
    if (options.requireStyle && !style) {
      errors.push('合集仓库里的子目录片段必须声明 kind: "style"');
    }
    const modularTheme = !style && Array.isArray(manifest.slots) && manifest.slots.length > 0;
    if (style || manifest.slots !== undefined) {
      if (!Array.isArray(manifest.slots) || manifest.slots.length === 0) {
        errors.push("声明 slots 时必须写非空数组（样式片段必填）");
      } else {
        const bad = manifest.slots.filter(slot => typeof slot !== "string" || !THEME_SLOT_SET.has(slot));
        if (bad.length) errors.push(`slots 含未知槽位: ${bad.map(String).join(", ")}（允许：${THEME_SLOTS.join(", ")}）`);
        else if (new Set(manifest.slots).size !== manifest.slots.length) errors.push("slots 不能重复");
      }
    }
    if ((style || modularTheme) && (typeof manifest.minAppVersion !== "string" || !versionAtLeast(manifest.minAppVersion, STYLE_MIN_APP_VERSION))) {
      errors.push(`${style ? "style 片段" : "模块化主题"}必须写 minAppVersion >= ${STYLE_MIN_APP_VERSION}`);
    }
    if (manifest.modes !== undefined && (!Array.isArray(manifest.modes) || manifest.modes.some(mode => mode !== "light" && mode !== "dark"))) {
      errors.push('modes 只能是 "light" / "dark" 的数组');
    }
    if (manifest.preview !== undefined && !/^(https:|data:)/i.test(String(manifest.preview)) && !safeRelativePath(manifest.preview)) {
      errors.push("preview 必须是相对路径或 https/data");
    }
  }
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

/** 校验入口文件：插件查 activate 导出 + 危险模式；主题 / 片段查非空 CSS。 */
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

/** 预览图：manifest.preview 优先（相对片段目录），否则在片段目录里探测候选文件。 */
function pickPreview(dir, manifest, rootFiles, fileSet) {
  const declaredRaw = typeof manifest.preview === "string" ? manifest.preview.trim() : "";
  if (/^(https:|data:)/i.test(declaredRaw)) return declaredRaw;
  const declared = safeRelativePath(declaredRaw);
  if (declared) {
    const full = `${dir}${declared}`;
    if (!dir) {
      if ((fileSet?.has(full)) || rootFiles.has(full)) return full;
    } else if (fileSet ? fileSet.has(full) : true) {
      return full;
    }
  }
  const candidates = PREVIEW_CANDIDATES.map(name => `${dir}${name}`);
  if (fileSet) return candidates.find(candidate => fileSet.has(candidate));
  if (!dir) return candidates.find(candidate => rootFiles.has(candidate));
  return undefined;
}

function packageLabel(fullName, manifestPath) {
  const dir = manifestPath.includes("/") ? manifestPath.slice(0, manifestPath.lastIndexOf("/")) : "";
  return dir ? `${fullName}#${dir}` : fullName;
}

const seenEntryIds = new Set();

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

      // 根目录文件清单：用于 logo/preview 自动探测与合集仓库兜底
      const rootContents = await gh(`/repos/${fullName}/contents/?ref=${encodeURIComponent(ref)}`);
      const rootItems = Array.isArray(rootContents) ? rootContents : [];
      const rootFiles = new Set(rootItems.map(item => item.name));

      const rootManifestRaw = await readRepoFile(fullName, ref, "manifest.json");
      const packages = [];
      if (rootManifestRaw) {
        packages.push({ manifestPath: "manifest.json", manifestRaw: rootManifestRaw, fileSet: null, requireStyle: false });
      } else if (kind === "themes") {
        // 合集仓库：根目录没有 manifest.json 时，扫顶层子目录里的样式片段
        const treeFiles = await listRepoTree(fullName, ref);
        if (treeFiles) {
          for (const manifestPath of collectionManifestPaths(treeFiles)) {
            const manifestRaw = await readRepoFile(fullName, ref, manifestPath);
            if (manifestRaw) packages.push({ manifestPath, manifestRaw, fileSet: treeFiles, requireStyle: true });
          }
        } else {
          const dirs = rootItems
            .filter(item => (item.type === "dir" || !item.type) && typeof item.name === "string" && !item.name.startsWith("."))
            .map(item => item.name);
          for (const dir of dirs) {
            const manifestPath = `${dir}/manifest.json`;
            const manifestRaw = await readRepoFile(fullName, ref, manifestPath);
            if (manifestRaw) packages.push({ manifestPath, manifestRaw, fileSet: null, requireStyle: true });
          }
        }
      }
      if (!packages.length) {
        log("SKIP", fullName, kind === "themes" ? "根目录没有 manifest.json，也没有找到子目录样式片段" : "根目录没有 manifest.json");
        continue;
      }

      for (const pkg of packages) {
        const dir = pkg.manifestPath.includes("/") ? pkg.manifestPath.slice(0, pkg.manifestPath.lastIndexOf("/") + 1) : "";
        const label = packageLabel(fullName, pkg.manifestPath);
        try {
          const manifestCheck = validateManifest(pkg.manifestRaw, label, kind, { requireStyle: pkg.requireStyle });
          if (!manifestCheck.ok) { log("EXCLUDE", label, manifestCheck.errors.join("; ")); continue; }
          const manifest = manifestCheck.manifest;
          const id = String(manifest.id);
          if (seenEntryIds.has(id)) { log("EXCLUDE", label, `id 与本次扫描的其它条目重复: ${id}`); continue; }
          const style = kind === "themes" && manifest.kind === "style";
          const modularTheme = kind === "themes" && !style && Array.isArray(manifest.slots) && manifest.slots.length > 0;

          let mainForReview = "";
          let hashes = {};
          let modSlots = [];
          if (kind === "plugins") {
            const mainPath = manifest.main ?? "main.js";
            const mainJs = await readRepoFile(fullName, ref, mainPath);
            const mainCheck = validateMainJs(mainJs, kind);
            if (!mainCheck.ok) { log("EXCLUDE", label, mainCheck.errors.join("; ")); continue; }
            // 自动审核门禁：声明的权限 vs 实际调用。未声明的写操作 → 排除（FAIL 级）
            const declared = new Set(manifest.permissions ?? []);
            if (!declared.has("vault:write") && WRITE_USAGE.some(pattern => pattern.test(mainJs))) {
              log("EXCLUDE", label, "main.js 使用了写操作但未声明 vault:write 权限");
              continue;
            }
            mainForReview = mainJs;
            hashes = { [mainPath]: mainCheck.sha256 };
          } else if (style || modularTheme) {
            modSlots = manifest.slots;
            const parts = [];
            const moduleHashes = {};
            let failed = false;
            for (const slot of modSlots) {
              const modulePath = `${dir}modules/${slot}.css`;
              const modCss = await readRepoFile(fullName, ref, modulePath);
              if (!modCss || !modCss.trim()) {
                log("EXCLUDE", label, `缺少或为空的样式模块: ${modulePath}`);
                failed = true;
                break;
              }
              moduleHashes[modulePath] = sha256(modCss);
              parts.push(modCss);
              for (const variant of ["dark", "light"]) {
                const variantPath = `${dir}modules/${slot}-${variant}.css`;
                if (pkg.fileSet && !pkg.fileSet.has(variantPath)) continue;
                const variantCss = await readRepoFile(fullName, ref, variantPath);
                if (variantCss && variantCss.trim()) {
                  moduleHashes[variantPath] = sha256(variantCss);
                  parts.push(variantCss);
                }
              }
            }
            if (failed) continue;
            if (style) {
              hashes = { manifest: sha256(pkg.manifestRaw), ...moduleHashes };
              mainForReview = parts.join("\n");
            } else {
              // 模块化完整主题：theme.css 保底 + manifest/模块全部纳入校验与审核
              const mainPath = manifest.theme ?? "theme.css";
              const mainCss = await readRepoFile(fullName, ref, mainPath);
              const mainCheck = validateMainJs(mainCss, kind);
              if (!mainCheck.ok) { log("EXCLUDE", label, mainCheck.errors.join("; ")); continue; }
              hashes = { manifest: sha256(pkg.manifestRaw), [mainPath]: mainCheck.sha256, ...moduleHashes };
              mainForReview = `${mainCss}\n${parts.join("\n")}`;
            }
          } else {
            const mainPath = manifest.theme ?? "theme.css";
            const mainCss = await readRepoFile(fullName, ref, mainPath);
            const mainCheck = validateMainJs(mainCss, kind);
            if (!mainCheck.ok) { log("EXCLUDE", label, mainCheck.errors.join("; ")); continue; }
            mainForReview = mainCss;
            hashes = { [mainPath]: mainCheck.sha256 };
          }

          const reviewHash = sha256(`${pkg.manifestRaw}\n${mainForReview}`);
          // AI 审核：同一 package + 同一 commit + 同一内容哈希复用旧结论；reject/error 不进社区索引。
          let review = cachedReview(previous, fullName, pkg.manifestPath, ref, reviewHash);
          if (!review) {
            review = await reviewPackage({ repo: fullName, ref, kind: style ? "style" : kind, manifest, code: mainForReview });
            if (review.status === "reject") {
              log("EXCLUDE", label, `AI 审核 reject: ${(review.reasons ?? [review.summary]).join("; ")}`);
              continue;
            }
            if (review.status === "error") {
              log("ERROR", label, `AI 审核失败，暂不收录: ${review.reason}`);
              continue;
            }
          }

          const warnings = [...manifestCheck.warnings];
          const unknownPerms = (manifest.permissions ?? []).filter(permission => !KNOWN_PERMISSIONS.has(permission));

          // 外部域名盘点：进扫描报告（WARN 级，供人工看去向）
          const externalHosts = kind === "plugins"
            ? [...new Set([...mainForReview.matchAll(/https?:\/\/([a-zA-Z0-9.-]+)/g)].map(m => m[1]))].filter(h => !/github|jsdelivr|w3\.org/.test(h)).slice(0, 12)
            : [];
          if (externalHosts.length) log("WARN", label, "外部域名: " + externalHosts.join(", "));

          const pickExisting = (declaredPath, candidates) => {
            const safe = safeRelativePath(declaredPath);
            if (safe && rootFiles.has(safe)) return safe;
            return candidates.find(candidate => rootFiles.has(candidate)) || undefined;
          };
          const icon = kind === "plugins" ? pickExisting(manifest.icon, ICON_CANDIDATES) : undefined;
          const preview = kind === "themes" ? pickPreview(dir, manifest, rootFiles, pkg.fileSet) : undefined;

          const nameI18n = localizedMap(manifest.nameI18n);
          const descriptionI18n = localizedMap(manifest.descriptionI18n);
          const entry = {
            id,
            name: String(manifest.name ?? manifest.id),
            description: String(manifest.description ?? "").slice(0, MAX_CHANGELOG),
            ...(nameI18n ? { nameI18n } : {}),
            ...(descriptionI18n ? { descriptionI18n } : {}),
            author: String(manifest.author ?? repo.owner.login),
            repo: fullName,
            version: String(manifest.version),
            minAppVersion: manifest.minAppVersion ? String(manifest.minAppVersion) : undefined,
            permissions: manifest.permissions ?? [],
            sha256: hashes,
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
              inputHash: reviewHash,
            },
          };
          if (icon) entry.icon = icon;
          if (preview) entry.preview = preview;
          if (isRelease) entry.tag = ref; else entry.commit = ref;
          if (kind === "plugins" && manifest.main) entry.main = String(manifest.main);
          if (kind === "themes") {
            if (manifest.modes) entry.modes = manifest.modes;
            if (manifest.nameEn) entry.nameEn = String(manifest.nameEn);
            if (style) {
              entry.kind = "style";
              entry.slots = [...modSlots];
              if (dir) entry.manifest = pkg.manifestPath;
            } else {
              if (modSlots.length) entry.slots = [...modSlots];
              if (manifest.styles) entry.styles = String(manifest.styles);
            }
          }
          if (manifest.changelog) entry.changelog = String(manifest.changelog).slice(0, MAX_CHANGELOG);
          entries.push(entry);
          seenEntryIds.add(id);
          log("INCLUDE", label, `v${manifest.version} @ ${ref}${style ? " · style" : modularTheme ? ` · ${modSlots.length} slots` : ""} · AI ${review.status}${review.risk ? "/" + review.risk : ""}${unknownPerms.length ? ` (未知权限: ${unknownPerms.join(",")})` : ""}${warnings.length ? ` · WARN ${warnings.length}` : ""}`);
        } catch (error) {
          log("EXCLUDE", label, error instanceof Error ? error.message : String(error));
        }
      }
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
