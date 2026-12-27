// 扫描器测试：用本地 mock GitHub API 验证普通主题、模块化主题、样式片段与合集仓库被正确收录。
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";

const here = dirname(fileURLToPath(import.meta.url));
const scanScript = join(here, "scan.mjs");

function b64(text) {
  return Buffer.from(text, "utf8").toString("base64");
}

function manifest(extra) {
  return {
    name: "Fragment",
    version: "1.0.0",
    author: "Tester",
    minAppVersion: "0.4.0",
    kind: "style",
    ...extra,
  };
}

const repos = {
  "tester/plugin-one": {
    root: ["manifest.json", "main.js"],
    files: {
      "manifest.json": JSON.stringify({
        id: "morz.plugin-one", name: "Plugin One", version: "1.0.0", sdk: 1,
        description: "Plugin", author: "Tester", main: "main.js",
      }),
      "main.js": "module.exports = { async activate() {} };",
    },
  },
  "tester/theme-root": {
    release: "v1.0.0",
    root: ["manifest.json", "theme.css", "preview.png"],
    files: {
      "manifest.json": JSON.stringify({
        id: "root-theme", name: "Root Theme", version: "1.0.0", description: "Theme", author: "Tester",
      }),
      "theme.css": "#write { --primary-color: #123456; }",
    },
  },
  "tester/modular-theme": {
    release: "v1.1.0",
    root: ["manifest.json", "theme.css", "modules", "preview.jpg"],
    files: {
      "manifest.json": JSON.stringify({
        id: "modular-theme", name: "Modular Theme", version: "1.1.0", description: "Module theme",
        author: "Tester", preview: "preview.jpg", minAppVersion: "0.4.0",
        slots: ["colors", "headings"],
      }),
      "theme.css": ":root { --ui-font: sans-serif; }",
      "modules/colors.css": "#write { --bg-color: #fafafa; }",
      "modules/colors-dark.css": "#write { --bg-color: #111111; }",
      "modules/headings.css": "#write h1 { color: #123456; }",
    },
  },
  "tester/style-root": {
    root: ["manifest.json", "modules", "preview.png"],
    files: {
      "manifest.json": JSON.stringify(manifest({
        id: "root-snippet", name: "Root Snippet", description: "Root style snippet",
        slots: ["colors"],
      })),
      "modules/colors.css": "#write { --bg-color: #fafafa; }",
      "modules/colors-dark.css": "#write { --bg-color: #111111; }",
    },
  },
  "tester/style-mono": {
    root: ["a", "b", "c", "d", "e", "README.md"],
    files: {
      "README.md": "# collection",
      "a/manifest.json": JSON.stringify(manifest({
        id: "mono-folder", name: "Mono Folder", description: "Sidebar snippet",
        slots: ["sidebar"], preview: "preview.png",
      })),
      "a/modules/sidebar.css": ".sidebar { color: red; }",
      "a/modules/sidebar-dark.css": ".sidebar { color: pink; }",
      "a/preview.png": "png",
      "b/manifest.json": JSON.stringify(manifest({
        id: "mono-code", name: "Mono Code", description: "Code snippet",
        slots: ["code"],
      })),
      "b/modules/code.css": "code { color: blue; }",
      "b/modules/code-light.css": "code { color: navy; }",
      "b/preview.png": "png",
      // 合集仓库里的子目录必须是 kind: style；theme 应被排除
      "c/manifest.json": JSON.stringify({
        id: "mono-theme", name: "Not Style", version: "1.0.0", author: "Tester", kind: "theme",
      }),
      "c/theme.css": "#write { color: black; }",
      // 缺 minAppVersion / 缺模块的空槽位应被门禁排除
      "d/manifest.json": JSON.stringify(manifest({
        id: "mono-old", name: "Old Snippet", description: "old", slots: ["lists"], minAppVersion: "0.3.24",
      })),
      "d/modules/lists.css": "li { color: green; }",
      "e/manifest.json": JSON.stringify(manifest({
        id: "mono-missing", name: "Missing Module", description: "missing", slots: ["tables"],
      })),
    },
  },
};

function treeFor(repo) {
  const paths = new Set();
  for (const path of Object.keys(repo.files)) paths.add(path);
  // 目录本身不需要列；blob 路径足够定位 manifest 与预览图。
  return [...paths].map(path => ({ path, type: "blob" }));
}

function startMock() {
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, "http://127.0.0.1");
    const send = (status, body) => {
      response.writeHead(status, { "Content-Type": "application/json" });
      response.end(typeof body === "string" ? body : JSON.stringify(body));
    };
    if (url.pathname === "/previous.json") return send(200, {});
    if (url.pathname === "/search/repositories") {
      const topic = url.searchParams.get("q")?.match(/topic:([\w-]+)/)?.[1];
      const names = Object.keys(repos).filter(name => {
        if (topic === "morz-plugin") return repos[name].files["manifest.json"] && JSON.parse(repos[name].files["manifest.json"]).sdk === 1;
        if (topic === "morz-theme") return !repos[name].files["manifest.json"] || JSON.parse(repos[name].files["manifest.json"]).sdk !== 1;
        return false;
      });
      return send(200, {
        items: names.map(fullName => ({
          full_name: fullName,
          owner: { login: fullName.split("/")[0] },
          default_branch: "main",
          stargazers_count: 3,
          pushed_at: "2026-12-27T00:00:00Z",
        })),
      });
    }
    const match = /^\/repos\/([^/]+\/[^/]+)(\/.*)$/.exec(url.pathname);
    if (!match) return send(404, { message: "not found" });
    const repoName = match[1];
    const rest = match[2];
    const repo = repos[repoName];
    if (!repo) return send(404, { message: "no repo" });
    if (rest === "/releases/latest") {
      if (!repo.release) return send(404, { message: "no release" });
      return send(200, { tag_name: repo.release, assets: [] });
    }
    if (rest.startsWith("/branches/")) {
      return send(200, { commit: { sha: "1234567890abcdef1234567890abcdef12345678" } });
    }
    if (rest === "/contents/") {
      const dirs = new Set();
      for (const path of Object.keys(repo.files)) {
        const parts = path.split("/");
        if (parts.length > 1) dirs.add(parts[0]);
      }
      const names = new Set([...(repo.root ?? []), ...dirs]);
      return send(200, [...names].map(name => ({
        name,
        type: dirs.has(name) ? "dir" : "file",
      })));
    }
    if (rest.startsWith("/git/trees/")) {
      return send(200, { tree: treeFor(repo), truncated: false });
    }
    if (rest.startsWith("/contents/")) {
      const path = decodeURIComponent(rest.slice("/contents/".length));
      const text = repo.files[path];
      if (text === undefined) return send(404, { message: "missing" });
      return send(200, { size: Buffer.byteLength(text, "utf8"), encoding: "base64", content: b64(text) });
    }
    return send(404, { message: "unhandled" });
  });
  return new Promise(resolve => {
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve({ server, base: `http://127.0.0.1:${address.port}` });
    });
  });
}

function runScan(env) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [scanScript, env.OUT], {
      cwd: join(here, ".."),
      env: { ...process.env, ...env },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stderr = "";
    child.stderr.on("data", chunk => { stderr += chunk; });
    child.on("close", code => resolve({ code, stderr }));
  });
}

test("扫描器：单包样式片段 + 合集仓库多片段 + 字段门禁", async () => {
  const { server, base } = await startMock();
  const out = await mkdtemp(join(tmpdir(), "morz-scan-test-"));
  try {
    const result = await runScan({
      GITHUB_TOKEN: "test-token",
      LLM_API_KEY: "",
      MORZ_SCAN_GITHUB_API: base,
      MORZ_SCAN_PREVIOUS_INDEX: `${base}/previous.json`,
      OUT: out,
    });
    assert.equal(result.code, 0, result.stderr);
    const index = JSON.parse(await readFile(join(out, "index.json"), "utf8"));
    const report = JSON.parse(await readFile(join(out, "scan-report.json"), "utf8"));

    // 单包仓库（插件 / 主题）不受影响
    assert.deepEqual(index.plugins.map(entry => entry.id), ["morz.plugin-one"]);
    assert.ok(index.themes.some(entry => entry.id === "root-theme" && entry.tag === "v1.0.0" && entry.preview === "preview.png"));

    // 模块化完整主题：索引带 slots，manifest/主题/模块（含明暗补丁）都进入 sha256
    const modularTheme = index.themes.find(entry => entry.id === "modular-theme");
    assert.ok(modularTheme, "modular theme missing");
    assert.equal(modularTheme.kind, undefined);
    assert.equal(modularTheme.tag, "v1.1.0");
    assert.deepEqual(modularTheme.slots, ["colors", "headings"]);
    assert.ok(modularTheme.sha256.manifest && modularTheme.sha256["theme.css"]);
    assert.ok(modularTheme.sha256["modules/colors.css"] && modularTheme.sha256["modules/colors-dark.css"]);
    assert.ok(modularTheme.sha256["modules/headings.css"]);

    // 根目录单包样式片段
    const rootSnippet = index.themes.find(entry => entry.id === "root-snippet");
    assert.ok(rootSnippet, "root style snippet missing");
    assert.equal(rootSnippet.kind, "style");
    assert.deepEqual(rootSnippet.slots, ["colors"]);
    assert.equal(rootSnippet.manifest, undefined);
    assert.equal(rootSnippet.preview, "preview.png");
    assert.ok(rootSnippet.sha256.manifest && rootSnippet.sha256["modules/colors.css"] && rootSnippet.sha256["modules/colors-dark.css"]);
    assert.equal(rootSnippet.minAppVersion, "0.4.0");

    // 合集仓库：两个合法片段都收录，且各自带 manifest 子路径 / 预览 / 模块哈希
    const monoFolder = index.themes.find(entry => entry.id === "mono-folder");
    const monoCode = index.themes.find(entry => entry.id === "mono-code");
    assert.ok(monoFolder && monoCode, "monorepo snippets missing");
    assert.equal(monoFolder.repo, "tester/style-mono");
    assert.equal(monoFolder.manifest, "a/manifest.json");
    assert.equal(monoFolder.preview, "a/preview.png");
    assert.deepEqual(monoFolder.slots, ["sidebar"]);
    assert.equal(monoFolder.kind, "style");
    assert.equal(monoFolder.tag, undefined);
    assert.equal(monoFolder.commit, "1234567890abcdef1234567890abcdef12345678");
    assert.ok(monoFolder.sha256["a/manifest.json"] === undefined); // manifest 哈希使用固定键
    assert.ok(monoFolder.sha256.manifest && monoFolder.sha256["a/modules/sidebar.css"] && monoFolder.sha256["a/modules/sidebar-dark.css"]);
    assert.equal(monoCode.manifest, "b/manifest.json");
    assert.equal(monoCode.preview, "b/preview.png");
    assert.ok(monoCode.sha256["b/modules/code.css"] && monoCode.sha256["b/modules/code-light.css"]);

    // 门禁排除：kind 不对 / minAppVersion 过低 / 缺模块
    assert.equal(index.themes.some(entry => ["mono-theme", "mono-old", "mono-missing"].includes(entry.id)), false);
    assert.ok(report.log.some(line => line.repo === "tester/style-mono#c" && /kind|style/.test(line.message)));
    assert.ok(report.log.some(line => line.repo === "tester/style-mono#d" && /minAppVersion/.test(line.message)));
    assert.ok(report.log.some(line => line.repo === "tester/style-mono#e" && /缺少或为空的样式模块/.test(line.message)));
    assert.ok(report.log.some(line => line.level === "INCLUDE" && line.repo === "tester/style-mono#a"));
    assert.ok(report.log.some(line => line.level === "INCLUDE" && line.repo === "tester/style-mono#b"));
  } finally {
    server.close();
    await rm(out, { recursive: true, force: true });
  }
});
