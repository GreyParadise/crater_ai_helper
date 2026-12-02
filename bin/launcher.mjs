#!/usr/bin/env node
/**
 * crater-mcp 启动器（自动更新）
 *
 * 为什么需要它：MCP 服务是被 agent 客户端以 `node <脚本>` 拉起的子进程，
 * 自己无法替换正在运行的文件。把「取新版」这一步前移到启动前，
 * 每次客户端启动/重连时都先对齐到线上最新运行包，再启动它。
 *
 * 行为（顺序固定）：
 *   1. 读本地状态 <CRATER_MCP_HOME>/state.json，确定已安装的运行包；
 *   2. 拉取版本清单（feed），按 **sha256** 比对（内容寻址，不依赖语义化版本）；
 *   3. 有新版则下载 → 校验 sha256 → 原子落盘 → 更新状态；
 *   4. 用当前 node 启动运行包，stdio 直通，信号与退出码原样透传。
 *
 * 兜底原则（全部 fail-open，绝不因为更新失败而让 MCP 起不来）：
 *   - 未配置 feed / 网络失败 / 校验不符 → 记一条 stderr，继续用本地已有版本；
 *   - 本地还没有运行包时，退回源码仓库的 dist/index.js（开发机场景）。
 *
 * 环境变量：
 *   CRATER_MCP_AUTOUPDATE       false 关闭自动更新（默认开启）
 *   CRATER_MCP_FEED             清单地址，默认 <平台>/downloads/crater-mcp.bundle.json
 *   CRATER_MCP_HOME             安装目录，默认 Windows %LOCALAPPDATA%\crater-mcp、其他 ~/.local/share/crater-mcp
 *   CRATER_MCP_UPDATE_TIMEOUT_MS 拉清单超时，默认 4000
 *   CRATER_ENV_FILE / CRATER_BASE_URL  用于推导平台地址（也接受 .env 里的 CRATER_BASE）
 *
 * 自检（不启动 MCP）：
 *   node bin/launcher.mjs --print-status    打印本地状态
 *   node bin/launcher.mjs --check           执行一次更新检查后退出
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(here, "..");
const NAME = "crater-mcp";
const MAX_BYTES = 32 * 1024 * 1024;

function log(message) {
  process.stderr.write(`[${NAME}/launcher] ${message}\n`);
}

function envFlag(name, fallback) {
  const raw = (process.env[name] ?? "").trim().toLowerCase();
  if (!raw) return fallback;
  return /^(1|true|yes|on)$/.test(raw);
}

function homeDir() {
  const explicit = (process.env.CRATER_MCP_HOME ?? "").trim();
  if (explicit) return path.resolve(explicit);
  if (process.platform === "win32") {
    const base = process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local");
    return path.join(base, NAME);
  }
  return path.join(os.homedir(), ".local", "share", NAME);
}

/** 从 .env 里只取平台地址，避免启动器依赖凭据文件格式。
 *  查找顺序与服务端一致：CRATER_ENV_FILE > 当前目录 .env > 脚本所在仓库根 .env。 */
function baseUrlFromEnvFile() {
  const candidates = [];
  const explicit = (process.env.CRATER_ENV_FILE ?? "").trim();
  if (explicit) candidates.push(path.resolve(explicit));
  candidates.push(path.resolve(process.cwd(), ".env"), path.join(repoRoot, ".env"));
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    try {
      for (const line of readFileSync(file, "utf8").split(/\r?\n/)) {
        const m = line.match(/^\s*(CRATER_BASE_URL|CRATER_BASE)\s*=\s*(.+?)\s*$/);
        if (m) return m[2].replace(/^["']|["']$/g, "");
      }
    } catch {
      /* 读不到就继续找下一个 */
    }
  }
  return undefined;
}

function feedUrl() {
  const explicit = (process.env.CRATER_MCP_FEED ?? "").trim();
  if (explicit) return explicit;
  const base = (process.env.CRATER_BASE_URL ?? process.env.CRATER_BASE ?? baseUrlFromEnvFile() ?? "").trim();
  if (!base) return undefined;
  return `${base.replace(/\/+$/, "")}/downloads/crater-mcp.bundle.json`;
}

async function readState(home) {
  try {
    const raw = await fs.readFile(path.join(home, "state.json"), "utf8");
    const state = JSON.parse(raw);
    return typeof state === "object" && state ? state : undefined;
  } catch {
    return undefined;
  }
}

function installedPath(home, state) {
  if (!state?.bundle) return undefined;
  const candidate = path.join(home, state.bundle);
  return existsSync(candidate) ? candidate : undefined;
}

function legacyDist() {
  const candidate = path.join(repoRoot, "dist", "index.js");
  return existsSync(candidate) ? candidate : undefined;
}

async function fetchFeed(url, timeoutMs) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), redirect: "follow" });
  if (!res.ok) throw new Error(`清单 HTTP ${res.status}`);
  const text = await res.text();
  let meta;
  try {
    meta = JSON.parse(text);
  } catch {
    // 静态站点未发布该文件时通常回落到 index.html，这里给出可读原因
    throw new Error("清单不是 JSON（该版本清单可能尚未发布）");
  }
  if (!meta || typeof meta !== "object") throw new Error("清单不是对象");
  if (!meta.sha256 || !/^[a-f0-9]{64}$/i.test(String(meta.sha256))) throw new Error("清单缺少合法 sha256");
  if (!meta.url) throw new Error("清单缺少 url");
  if (Number(meta.bytes) > MAX_BYTES) throw new Error("清单声明的体积超出上限");
  return meta;
}

async function downloadBundle(meta, feed, home, timeoutMs) {
  const url = new URL(String(meta.url), feed).toString();
  const res = await fetch(url, { signal: AbortSignal.timeout(Math.max(timeoutMs, 30000)), redirect: "follow" });
  if (!res.ok) throw new Error(`运行包 HTTP ${res.status}`);
  const buf = Buffer.from(await res.arrayBuffer());
  if (buf.length > MAX_BYTES) throw new Error("运行包体积超出上限");
  const sha256 = createHash("sha256").update(buf).digest("hex");
  if (sha256 !== String(meta.sha256).toLowerCase()) throw new Error(`sha256 不符（期望 ${String(meta.sha256).slice(0, 12)}…，实得 ${sha256.slice(0, 12)}…）`);

  const bundles = path.join(home, "bundles");
  await fs.mkdir(bundles, { recursive: true });
  const file = `${NAME}-${sha256.slice(0, 12)}.mjs`;
  const target = path.join(bundles, file);
  const tmp = `${target}.${process.pid}.tmp`;
  await fs.writeFile(tmp, buf);
  await fs.rename(tmp, target);

  // 只保留当前版本，避免目录越积越大
  for (const old of await fs.readdir(bundles)) {
    if (old !== file && old.startsWith(`${NAME}-`)) await fs.rm(path.join(bundles, old), { force: true });
  }

  const state = {
    name: NAME,
    version: meta.version ?? null,
    sha256,
    bytes: buf.length,
    bundle: path.join("bundles", file),
    source: url,
    installedAt: new Date().toISOString(),
  };
  await fs.writeFile(path.join(home, "state.json"), `${JSON.stringify(state, null, 2)}\n`);
  return state;
}

/** 对齐到最新版；返回本次决策，供 --check / --print-status 与日志使用 */
async function sync(home, { force = false } = {}) {
  const state = await readState(home);
  const local = installedPath(home, state);
  const autoUpdate = force || envFlag("CRATER_MCP_AUTOUPDATE", true);
  const feed = feedUrl();
  const decision = { feed: feed ?? null, before: state?.version ?? null, action: "none" };

  if (!autoUpdate) return { ...decision, action: "disabled" };
  if (!feed) return { ...decision, action: "no-feed" };

  const timeoutMs = Number(process.env.CRATER_MCP_UPDATE_TIMEOUT_MS ?? 4000);
  try {
    const meta = await fetchFeed(feed, Number.isFinite(timeoutMs) ? timeoutMs : 4000);
    if (local && String(meta.sha256).toLowerCase() === String(state.sha256).toLowerCase()) {
      return { ...decision, action: "current", version: state.version };
    }
    const next = await downloadBundle(meta, feed, home, timeoutMs);
    return { ...decision, action: local ? "updated" : "installed", version: next.version, sha256: next.sha256 };
  } catch (err) {
    log(`更新检查失败，继续使用本地版本：${err instanceof Error ? err.message : String(err)}`);
    return { ...decision, action: "fallback", reason: err instanceof Error ? err.message : String(err) };
  }
}

async function main() {
  const args = process.argv.slice(2);
  const home = homeDir();
  const passthrough = args.filter((a) => a !== "--check" && a !== "--print-status" && a !== "--force-update");

  if (args.includes("--print-status")) {
    const state = await readState(home);
    process.stdout.write(
      `${JSON.stringify({ home, feed: feedUrl() ?? null, state: state ?? null, legacyDist: legacyDist() ?? null }, null, 2)}\n`,
    );
    return;
  }

  const decision = await sync(home, { force: args.includes("--force-update") });
  const state = await readState(home);
  const bundle = installedPath(home, state);

  if (args.includes("--check")) {
    process.stdout.write(`${JSON.stringify({ ...decision, installed: state ?? null }, null, 2)}\n`);
    if (!bundle && !legacyDist()) process.exitCode = 1;
    return;
  }

  const target = bundle ?? legacyDist();
  if (!target) {
    log(
      "本地没有可用的运行包，且未能从平台获取。请确认能访问平台的 /downloads/crater-mcp.bundle.json，" +
        "或在 crater_ai_helper 里执行 npm ci && npm run build 后重试。",
    );
    process.exit(1);
  }
  if (!bundle) log(`尚无安装包，暂时直接运行源码构建：${target}`);
  else if (decision.action === "updated" || decision.action === "installed")
    log(`已更新到 ${decision.version ?? "最新版本"}（${decision.sha256?.slice(0, 12)}…）`);

  const child = spawn(process.execPath, [target, ...passthrough], { stdio: "inherit", env: process.env });
  for (const signal of ["SIGINT", "SIGTERM"]) {
    process.on(signal, () => child.kill(signal));
  }
  child.on("error", (err) => {
    log(`启动失败：${err.message}`);
    process.exit(1);
  });
  child.on("exit", (code, signal) => {
    process.exit(signal ? 1 : (code ?? 0));
  });
}

await main();
