// 生成「自动更新」制品：把 dist 打成**单文件 ESM**（依赖已内联），
// 连同版本清单一起放进门户静态目录，供 bin/launcher.mjs 自动拉取。
//
// 用法（先编译）：
//   npm run build && node scripts/build-release.mjs
//
// 产物：
//   _crater_src/frontend/public/downloads/crater-mcp.bundle.mjs   运行包
//   _crater_src/frontend/public/downloads/crater-mcp.bundle.json  版本清单（feed）
//
// 说明：URL 固定不变，内容按 sha256 判定新旧；发布新版本 = 重跑本脚本 + 前端发版。
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "..");
const entry = path.join(root, "dist", "index.js");
const publicDir = path.resolve(root, "..", "_crater_src", "frontend", "public", "downloads");

function git(args) {
  return execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
}

if (!existsSync(entry)) {
  console.error("缺少 dist/index.js，请先运行 npm run build");
  process.exit(1);
}

const shortSha = git(["rev-parse", "--short", "HEAD"]);
const dirty = git(["status", "--porcelain"]) !== "";
const now = new Date();
const stamp = now.toISOString().replace(/[-:T]/g, "").slice(0, 12);
const version = `${shortSha}-${stamp}`;

// 工具总数直接从编译产物取，避免文档与清单各写一份而漂移
const { allSpecs } = await import(`file://${path.join(root, "dist", "tools", "index.js").replace(/\\/g, "/")}`);

const outDir = path.join(root, ".release");
await fs.mkdir(outDir, { recursive: true });
const bundlePath = path.join(outDir, "crater-mcp.bundle.mjs");

const esbuild = await import("esbuild");
await esbuild.build({
  entryPoints: [entry],
  outfile: bundlePath,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node20",
  // 依赖全部内联，目标机器不需要 node_modules
  legalComments: "none",
  // 不加 shebang：源码首行已有，重复会变成第二行导致 SyntaxError
  banner: { js: "// 由 scripts/build-release.mjs 生成，请勿手改；源码见 crater_ai_helper 仓库。" },
  logLevel: "warning",
});

const bytes = (await fs.stat(bundlePath)).size;
const sha256 = createHash("sha256").update(await fs.readFile(bundlePath)).digest("hex");

const manifest = {
  schema: 1,
  name: "crater-mcp",
  version,
  tools: allSpecs.length,
  bytes,
  sha256,
  url: "crater-mcp.bundle.mjs",
  builtAt: now.toISOString(),
  minNode: 20,
  dirty,
  notes: "单文件 ESM 运行包（依赖已内联），由 crater-mcp bin/launcher.mjs 启动时自动拉取并按 sha256 校验",
};

await fs.mkdir(publicDir, { recursive: true });
await fs.copyFile(bundlePath, path.join(publicDir, "crater-mcp.bundle.mjs"));
await fs.writeFile(path.join(publicDir, "crater-mcp.bundle.json"), `${JSON.stringify(manifest, null, 2)}\n`);

console.log(`✅ crater-mcp ${version}｜${allSpecs.length} 个工具｜${(bytes / 1024).toFixed(0)} KB`);
console.log(`   sha256 ${sha256}`);
if (dirty) console.log("⚠️  工作区有未提交改动，本次制品不等于任何一个提交，便于自测但不要发布");
console.log(`   ${path.join(publicDir, "crater-mcp.bundle.json")}`);
