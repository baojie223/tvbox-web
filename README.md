<div align="center">

# 放映室 · TVBox Web

**面向浏览器与移动设备的本地影院级 Web 播放器**

内置 Node.js 原生 4K 网盘点播解析、实时直播代理与原画无损封装，开箱即用，支持局域网与 Tailscale 安全访问。

![Node.js](https://img.shields.io/badge/Node.js-%3E%3D22-339933?logo=node.js&logoColor=white)
![React](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)
![TypeScript](https://img.shields.io/badge/TypeScript-7-3178C6?logo=typescript&logoColor=white)
![Vite](https://img.shields.io/badge/Vite-8-646CFF?logo=vite&logoColor=white)
![Hono](https://img.shields.io/badge/Hono-4-E36002?logo=hono&logoColor=white)
![pnpm](https://img.shields.io/badge/pnpm-12-F69220?logo=pnpm&logoColor=white)

</div>

---

## 核心特性

- **内置 8 大原生 4K 网盘点播源**：无需手动配置订阅地址，Node 服务端直接解析分类、详情、选集与网盘取流，支持 **NDJSON 流式全站聚合搜索** 与单源精准检索。
- **原画直出与无损封装**：保留原视频编码（`-c:v copy`），遇到 Matroska（MKV）或 E-AC-3 等浏览器不兼容音轨时自动通过 FFmpeg 转为 AAC 立体声并以约 0.5 秒 MP4 分片流式输出；自动提取内嵌 SRT / ASS / SSA 字幕并转为 WebVTT（优先默认简体中文），同时支持本地字幕加载、倍速、音量增益与画中画。
- **高可用直播代理**：内置 IPv4 央卫直播与虎牙、斗鱼、YY 直播清单；支持 **HLS 302 边缘节点固定**与失效线路快速自动切换，并通过 FFmpeg 将 **HTTP-FLV 实时无损转封装为 fragmented MP4** 直接在浏览器播放。
- **网盘扫码与会话加密存储**：支持夸克网盘（`/quark-login`）与百度网盘（`/baidu-login`）手机 App 扫码登录；在 Windows 上使用当前用户 **DPAPI** 加密保存在 `%LOCALAPPDATA%\TVBoxWeb\`，服务重启自动恢复。
- **局域网与外网安全访问**：启动时自动探测局域网 IPv4 地址，同 Wi-Fi 下手机/平板扫码或直接输入地址即可观看；结合 Tailscale Serve 与严格 `Host` / `Origin` / 同子网校验，可安全穿透至外网。

---

## 快速开始

### 环境要求

- **Node.js** `>= 22`
- **pnpm**（可通过 `corepack enable pnpm` 启用）
- **FFmpeg**（Windows x64 在 `pnpm install` 时自动安装可选依赖 `@ffmpeg-installer/win32-x64`，也可通过环境变量 `TVBOX_FFMPEG` 指定路径）

### Windows 一键启动

双击仓库根目录的 `启动放映室.cmd`，脚本会自动检查依赖、构建前端并启动服务，随后在默认浏览器打开 `http://127.0.0.1:4380`。关闭终端窗口即可停止服务。

### 命令行运行

```powershell
# 1. 安装依赖
pnpm install --frozen-lockfile

# 2. 构建前端静态资源
pnpm build

# 3. 启动生产服务（默认监听 4380 端口）
pnpm start
```

开发调试模式（同时启动后端服务与 Vite 热更新开发服务器）：

```powershell
pnpm dev
```

---

## 手机、平板与外网访问

### 局域网访问

服务启动时会自动选择本机局域网网卡并在终端输出访问地址（例如 `http://192.168.0.102:4380`）。

- 保持电脑运行，在同一 Wi-Fi 下使用手机或平板浏览器打开该地址即可。
- 如被 Windows 防火墙拦截，请在专用网络放行对应端口（默认 TCP `4380`）的本地子网入站连接。
- 多网卡环境可通过 `$env:TVBOX_LAN_IP = '192.168.0.102'` 指定网卡 IP；设为 `off` 则仅限本机（或 Tailscale Serve）访问。

> [!NOTE]
> 局域网与 Tailscale 入口会共享服务端保存的网盘登录会话，请仅在受信任的网络与设备环境中使用；观看进度各自保存在浏览器的 `localStorage` 中。

### Tailscale 外网 HTTPS 访问

1. 确保电脑与移动设备登录同一 Tailscale tailnet，在 Windows 管理员 PowerShell 中配置 Serve：

```powershell
tailscale serve --bg http://127.0.0.1:4380
tailscale serve status
```

2. 设置环境变量为输出中的 `https://...ts.net` 域名后启动服务：

```powershell
$env:TVBOX_PUBLIC_ORIGIN = 'https://your-device.your-tailnet.ts.net'
pnpm start
```

---

## 片源一览

### 内置 4K 网盘点播源

| 片源名称    | 实现模块                  | 支持能力                                                      |
| :---------- | :------------------------ | :------------------------------------------------------------ |
| **花卷┃4K** | `src/sources/huajuan.mjs` | 分类浏览、搜索、详情、夸克原画取流 / MKV 无损封装             |
| **玩偶┃4K** | `src/sources/wogg.mjs`    | 分类浏览、搜索、详情、夸克原画取流                            |
| **蜡笔┃4K** | `src/sources/maccms.mjs`  | 分类浏览、搜索、详情、夸克 / 百度网盘取流                     |
| **闪电┃4K** | `src/sources/maccms.mjs`  | 分类浏览、搜索、详情、夸克 / 百度网盘取流                     |
| **虎斑┃4K** | `src/sources/maccms.mjs`  | 分类浏览、搜索、详情、夸克 / 百度网盘取流                     |
| **快影┃4K** | `src/sources/maccms.mjs`  | 分类浏览、搜索、详情、夸克 / 百度网盘取流                     |
| **逸动┃4K** | `src/sources/yidong.mjs`  | 分类浏览、搜索、详情、移动云盘 139 签名 HLS 原画直出          |
| **剧透┃4K** | `src/sources/jutou.mjs`   | 分类浏览、搜索、详情、夸克 / 百度网盘取流（内置串行限流保护） |

### 直播清单

| 清单名称       | 来源说明                                      | 播放处理                                 |
| :------------- | :-------------------------------------------- | :--------------------------------------- |
| **央卫直播**   | `Guovin/iptv-api` IPv4 聚合（双镜像自动切换） | HLS 边缘节点 302 固定 + 快速自动换线     |
| **虎牙一起看** | 直播清单代理                                  | HTTP-FLV 实时无损转封装为 fragmented MP4 |
| **斗鱼一起看** | 直播清单代理                                  | HTTP-FLV 实时无损转封装为 fragmented MP4 |
| **YY轮播**     | 直播清单代理                                  | HTTP-FLV 实时无损转封装为 fragmented MP4 |

### 播放器快捷键与登录入口

- **片库页**：`/` 聚焦全站聚合搜索框
- **播放页**：`Space` / `K` 播放或暂停、`←` / `→` 后退 15s 或快进 30s、`M` 静音切换、`F` 系统全屏
- **扫码登录**：夸克网盘 `/quark-login`、百度网盘 `/baidu-login`

---

## 技术栈与架构

```mermaid
flowchart LR
  Client["React 19 + Vite + shadcn/ui"] -->|"REST / NDJSON / Media"| Server["Hono + Node HTTP Server"]
  Server -->|"CORS / Subnet / Host Guard"| Guard["access.mjs + Zod"]
  Server -->|"VOD & Live"| Sources["src/sources/ (8x 4K + Live)"]
  Server -->|"QR Auth & Share API"| Cloud["src/cloud/ (Quark / Baidu DPAPI)"]
  Server -->|"HLS / Range / Remux"| Media["src/media/ (Proxy + FFmpeg + LRU Cache)"]
```

### 目录结构

```text
tvbox-web/
├── server.mjs               # Hono + Node HTTP 服务入口、API 路由与静态资源托管
├── audit-sources.mjs        # 片源连通性与取流样本批量巡检脚本
├── scripts/dev.mjs          # 前后端并行开发启动脚本
├── src/
│   ├── sources/             # 点播站点爬虫、直播 M3U/文本解析与流式聚合搜索
│   ├── cloud/               # 夸克 / 百度网盘扫码登录、DPAPI 会话加解密与取流
│   ├── media/               # 媒体签名令牌、HLS 重写、分块范围缓存与 FFmpeg 无损封装
│   └── http/                # 访问控制（本机/局域网/Tailscale）、Zod 校验与公网防 SSRF
├── web/                     # Vite + React 19 + TypeScript + Tailwind v4 + shadcn/ui 前端
└── test/                    # node --test 单元测试与媒体封装集成测试
```

---

## 环境变量与常用脚本

### 环境变量

| 变量名                | 默认值              | 说明                                                                |
| :-------------------- | :------------------ | :------------------------------------------------------------------ |
| `TVBOX_PORT`          | `4380`              | 服务监听端口                                                        |
| `TVBOX_LAN_IP`        | 自动探测            | 指定局域网网卡 IPv4 地址；设为 `off` 禁用局域网监听                 |
| `TVBOX_PUBLIC_ORIGIN` | 无                  | Tailscale Serve 对外 HTTPS 地址（如 `https://host.tailnet.ts.net`） |
| `TVBOX_OPEN`          | `0`                 | 设为 `1` 时在 Windows 启动后自动打开默认浏览器                      |
| `TVBOX_FFMPEG`        | 内置依赖或 `ffmpeg` | 自定义 FFmpeg 可执行文件路径                                        |

### 常用命令

| 命令                                   | 用途                                                                                                          |
| :------------------------------------- | :------------------------------------------------------------------------------------------------------------ |
| `pnpm dev`                             | 启动后端服务与 Vite 开发服务器                                                                                |
| `pnpm build`                           | 构建前端产物至 `dist/client`                                                                                  |
| `pnpm start`                           | 启动本地生产服务                                                                                              |
| `pnpm test`                            | 运行 `node --test` 自动化测试套件                                                                             |
| `pnpm typecheck`                       | 运行 TypeScript 类型检查（`tsc --noEmit`）                                                                    |
| `pnpm lint`                            | 运行 `oxlint` 代码检查                                                                                        |
| `pnpm fmt` / `pnpm fmt:check`          | 使用 `oxfmt` 格式化或校验代码格式                                                                             |
| `node audit-sources.mjs [report.json]` | 对当前运行服务中的所有片源执行取流审计（支持 `TVBOX_AUDIT_PORT`、`TVBOX_AUDIT_FILTER`、`TVBOX_AUDIT_DEEP=1`） |

---

## 免责声明

本项目仅作为本地 Web 播放器与网络协议代理的技术学习及个人自用工具。项目本身不存储、上传、分发或提供任何影视文件与直播流内容；所有片源与网盘资源均来自第三方公开网络或用户自有网盘分享。请遵守当地法律法规，仅在合法合规的范围内使用。
