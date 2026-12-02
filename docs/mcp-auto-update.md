# crater-mcp 自动更新

2026-12-02。目标是**不再手工 build + 手工分发**：每次 agent 客户端启动 MCP 时，
先对齐到平台上的最新运行包，再启动它。

## 1. 为什么这样做

MCP 是被客户端以 `node <脚本>` 拉起的子进程，运行中无法替换自己的文件；
让服务端「自己更新自己」没有可靠实现。真正可行的是**把取新版前移到启动前**：
入口换成一个零依赖启动器，它在启动 MCP 之前完成比对与下载。

## 2. 组成

| 部件 | 位置 | 作用 |
| --- | --- | --- |
| 启动器 | `bin/launcher.mjs` | 只用 Node 内置模块：读本地状态 → 拉清单 → 按 sha256 比对 → 下载校验 → 原子落盘 → 启动运行包（stdio 直通，信号与退出码透传） |
| 打包脚本 | `scripts/build-release.mjs` | esbuild 把 `dist` 打成**单文件 ESM**（SDK/zod 已内联），生成版本清单；产物写进门户静态目录 |
| 运行包 | `_crater_src/frontend/public/downloads/crater-mcp.bundle.mjs` | 约 1.1 MB，目标机器**不需要 node_modules** |
| 版本清单 | 同目录 `crater-mcp.bundle.json` | `version / tools / bytes / sha256 / url`，启动器按 `sha256` 判新旧 |
| 安装目录 | 默认 `%LOCALAPPDATA%\crater-mcp` | `state.json` + `bundles/crater-mcp-<sha12>.mjs`，只保留当前版本 |

分布走的是**平台静态下载**（`<平台>/downloads/...`），不需要鉴权、内网可直连，
和门户「MCP 接入指南」页同一个通道。

## 3. 生效时机

每次 MCP 启动/重连前都会检查一次，因此**新版本在下一次启动生效**；
运行中的会话不会被中断（不退出、不断连）。

## 4. 兜底（全部 fail-open）

| 情况 | 行为 |
| --- | --- |
| 未配置平台地址 / feed 404 / 网络超时（默认 4 s） | 记一条 stderr，继续用本地已安装版本 |
| 下载内容与清单 sha256 不符 | 丢弃、不落盘，继续用本地版本 |
| 本地还没有安装包 | 退回源码仓库的 `dist/index.js`（开发机场景） |
| 两者都没有 | 明确报错，并提示下载或 `npm ci && npm run build` |

`CRATER_MCP_AUTOUPDATE=false` 可完全关闭联网检查。

## 5. 发布新版本

```bash
cd crater_ai_helper
npm run release:bundle          # = npm run build + node scripts/build-release.mjs
```

然后把 `_crater_src/frontend/public/downloads/` 下的两个文件随前端一起发版。
**URL 固定，内容按 sha256 判定**，所以客户端无需改配置。

## 6. 客户端配置

```yaml
- id: mcp-crater
  name: '@deepseek-ai/dsh-mcp-client'
  config:
    serverName: crater
    transport: stdio
    command: 'C:\Program Files\nodejs\node.exe'
    args: ['...\crater_ai_helper\bin\launcher.mjs']
```

可选环境变量：`CRATER_MCP_AUTOUPDATE`、`CRATER_MCP_FEED`、`CRATER_MCP_HOME`、
`CRATER_MCP_UPDATE_TIMEOUT_MS`。平台地址优先取 `CRATER_BASE_URL` / `CRATER_BASE`，
其次读 `CRATER_ENV_FILE` 指向的 `.env`。

自检：

```bash
node bin/launcher.mjs --print-status   # 本地版本与安装目录
node bin/launcher.mjs --check          # 执行一次更新检查后退出
```

## 7. 实测（2026-12-02，本地静态服务模拟平台）

| 场景 | 结果 |
| --- | --- |
| 冷启动（无安装包） | `installed`，落盘 sha256 与清单一致 |
| 再检查（内容未变） | `current`，不重复下载 |
| 经启动器启动 MCP | 190 个工具 + 登录成功（stdio 直通正常） |
| 发布新内容后再启动 | `updated`，旧包被清理（目录只留 1 个） |
| feed 不可用 | `fallback`，仍用本地版本正常启动 |
| `CRATER_MCP_AUTOUPDATE=false` | `disabled`，不联网 |

> 已知前提：feed 由前端静态目录提供，因此**首次启用需要一次前端发版**把这两个文件带到线上；
> 在此之前启动器会走「本地版本」兜底，不影响使用。
