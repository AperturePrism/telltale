# Telltale

**自托管的 Mac 在线状态页。** · [English](README.md)

Telltale 显示你此刻真正在做什么——正在听的歌、眼前开着的网页、终端里跑的命令——页面由你自己托管，配一个原生菜单栏客户端，后端跑在 Cloudflare 边缘，不花钱。

```
┌──────────────┐   Ed25519 签名 HTTPS   ┌─────────────────────────┐
│ Mac 客户端    │ ─────────────────────► │ Cloudflare Worker       │
│ SwiftUI      │      POST /api/ingest  │  ├ D1    热数据          │
│ 菜单栏常驻    │                        │  ├ R2    每日归档        │
└──────────────┘                        │  └ DO    WebSocket 广播  │
                                        └─────────────────────────┘
                                                    │ WebSocket
                                                    ▼
                                            浏览器状态页
```

## 显示什么

- **在线 / 暂离 / 离线**——由锁屏状态、空闲时长和心跳超时共同判定，所以电脑崩溃了也不会显示成在线。
- **电量、CPU、内存、磁盘、网络**——每 30 秒采样一次。
- **系统健康**——负载均值、内存压力、交换分区、热状态、低电量模式、磁盘吞吐、Wi-Fi 信号。全部走公开 API，不碰 SMC，不需要额外权限。
- **正在听**——歌名和歌手。任何向系统上报的播放器都能识别，包括网易云音乐、QQ 音乐、Apple Music、Spotify。
- **正在看**——活动标签页的**域名**，不是完整 URL。
- **终端**——前台标签页里正在运行的**进程名**，不是完整命令行。
- **历史**——按天的时间线、14 天趋势、小时级热力图、可按设备筛选。
- **每日归档**——每个结束的日子都会写成 gzip 压缩的 JSON 存进 R2，可以直接下载、用 `jq` 或 Python 读。

## 设计取舍

**客户端是原生的，不是脚本。** 它要读电量、锁屏状态、空闲时长和前台应用——这些用 shell 脚本都拿不准。

**设备用 Ed25519 认证，不是共享 Token。** 服务端只存公钥。客户端配置泄露了也伪造不了别的设备，而且没有密钥需要轮换。

**历史是事件日志，不是快照表。** 只有状态真正改变时才写一行。一台整天在线的电脑，一天只有一行。

**暴露面在源头就收窄了。** 浏览器只报域名不报 URL，终端只报进程名不报命令行。详细数据只进归档，公开页面看不到。

**D1 是查询数据库，不是数据仓库。** 采样增长很快，所以结束的日子会归档到 R2 再从 D1 删掉。这是这个项目能一直待在 Cloudflare 免费额度里的原因。

## 目录结构

```
server/            Cloudflare Worker
  src/index.ts       路由、签名校验、历史聚合
  src/hub.ts         Durable Object：WebSocket 广播
  src/db.ts          D1 访问
  src/db-v2.ts       应用时长、指标、手动状态、事件
  src/archive.ts     每日 R2 归档
  src/auth.ts        密码哈希与会话
  src/notify.ts      Bark / Telegram / Webhook 推送
  src/time.ts        时区安全的按天切分
  src/crypto.ts      Ed25519 校验
  web/               静态页面，无构建步骤
  schema.sql

client-mac/        SwiftUI 菜单栏应用
  Sources/DeviceMonitor/
    AppState.swift           生命周期、上报、手动状态
    Activity.swift           锁屏 / 空闲 / 电量
    Context.swift            在听什么、看什么、跑什么
    MediaRemoteSampler.swift 当前播放信息的桥
    Metrics.swift            CPU、内存、磁盘、网络
    UsageTracker.swift       前台应用时长
    APIClient.swift          签名 HTTP

scripts/           部署、构建、安装、测试
```

## 快速开始

### 1. 服务端

```bash
cd server
npm install

# 真实配置不入库，因为它带了数据库 ID
cp wrangler.example.jsonc wrangler.jsonc

# 建库
npx wrangler d1 create telltale
npx wrangler r2 bucket create telltale-archive
```

把输出的 `database_id` 填进 `wrangler.jsonc`，然后：

```bash
npx wrangler d1 execute telltale --remote --file=./schema.sql
npx wrangler deploy
```

或者直接跑 `./scripts/deploy.sh`，它会做完上面所有事，并把 ID 自动写回配置。

第一次访问 Worker 的域名会进入初始化页面，创建管理员账号。

### 2. Mac 客户端

```bash
./scripts/make-signing-cert.sh   # 一次性，创建本地签名证书
./scripts/build-app.sh
./scripts/install-mac.sh
```

客户端会问你服务器地址和配对码。配对码在后台「生成配对码」里拿。

> **为什么要自己签证书**：TCC（自动化、辅助功能）的授权绑定代码签名。ad-hoc 签名每次构建哈希都变，权限就失效——每重建一次都要重新点「允许」。固定证书只授权一次。

### 3. 可选：推送通知

后台支持 Bark（iOS）、Telegram、通用 Webhook，可配置的规则有：设备上线、设备离线、低电量、有人访问。

## 安全说明

- **签名私钥不出机器。** 存在 `~/Library/Application Support/dev.telltale.mac/device-key`，权限 0600。
- **请求签名**覆盖方法、路径、时间戳和 body 的 SHA-256。时间戳超过两分钟直接拒绝，抓包也重放不了。
- **密码**用 PBKDF2-SHA256，迭代次数存在每个哈希里，以后想加强度不用让所有人重设密码。
- **会话**是随机不透明 token，数据库只存 SHA-256，可以单条吊销。
- **状态页默认公开。** 不想暴露细节时用手动状态（比如「开会中」），或者在后台把设备设为隐藏。

## 关于 MediaRemote 桥

macOS 15 之后，系统不再回答普通第三方进程的「当前播放」请求：任何直接调用 `MediaRemote.framework` 的方式都返回 nil，无论签名、entitlement 还是音频捕获权限。

Telltale 用的是和开源项目 [mediaremote-adapter](https://github.com/ejbills/mediaremote-adapter) 相同的办法——通过 `/usr/bin/perl` 这个 Apple 签名的系统二进制加载一个小适配器，`mediaremoted` 仍然信任它。适配器从该项目的**源码编译**（BSD-3-Clause，许可证在 `client-mac/Resources/MediaRemoteAdapter/LICENSE`），不是从别的 App 里提取的。

这段逻辑刻意只放在 `MediaRemoteSampler.swift` 一个文件里。如果 Apple 哪天堵上这个口子，只需要替换这一个文件，其他获取播放信息的途径不受影响。

## 其他平台

目前只实现了 macOS。服务端与平台无关——任何能生成 Ed25519 签名并 POST JSON 的客户端都能上报。签名串的格式见 `server/src/crypto.ts`。

## 许可证

MIT，见 [LICENSE](LICENSE)。内置的 MediaRemote 适配器是 BSD-3-Clause。
