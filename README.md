# maidong-ktv 音源自动拉取 + 电视直播（对接 tel9980/LunaTV-config）

让 [Mrtangji/maidong-ktv](https://github.com/Mrtangji/maidong-ktv) 服务端启动时自己拉取
[tel9980/LunaTV-config](https://github.com/tel9980/LunaTV-config) 每天更新（北京时间）的 `lx.js` 和 `live.m3u`：`live.m3u` 05:00 更新，`lx.js` 05:30 更新，
不再需要手动粘贴脚本。音源拉取后校验通过才替换（失败保留现有）；直播订阅解析成频道表，电视端多一个「📺 直播」入口。

## 🚀 小白上手：从头到尾照着做（Dockge 用户看这段就够了）

> 这一段用大白话写，按顺序做就行。懂 Docker 的可以跳过，看下面的「快速开始」。

### 这套东西是干嘛的

一句话：**让电视能看 K 歌和直播、手机能点歌，歌从你的天翼云盘（10T）自动搬过来，不用手动导。**

一共三样东西，你不用管它们内部怎么跑：

| 名字 | 作用 | 你要做的 |
|---|---|---|
| **maidong-lx**（主服务） | 管点歌、曲库、直播 | 装一次，之后不用管 |
| **cloud189-sync**（云盘搬运工） | 每天把云盘里的歌搬进主服务 | 装一次 + 扫码登录一次 |
| 电视 / 手机 | 打开网址就能用 | 记住两个网址 |

### 第 0 步：先查一个数字（主机 IP）

在你的小主机上查 IP。用 Dockge 的话，点主服务容器的 **Terminal（终端）** 按钮，执行：

```bash
hostname -I
```

会打印出类似 `192.168.2.23` 这样的地址。**这个数字记住，下面凡写「主机IP」就换成它**（比如 `192.168.2.23`）。

> 前提是电视、手机、小主机都在同一个网（都是 `192.168.2.x`）。手机一定连同一个 WiFi，别开流量。

### 第 1 步：装主服务（只做一次）

1. 打开 Dockge → 点 **+ New Stack**，名字随便填，比如 `maidong`。
2. 把本仓库 `docker-compose.yml` 文件里的**全部内容**复制进 Compose 输入框。
3. 在 `.env`（或在 Dockge 的 Stack 环境变量里）设置随机签名密钥，生成方法：
   ```bash
   openssl rand -hex 16
   ```
   `docker-compose.yml` 已用 `${LIVE_PROXY_SECRET:?...}` 强制要求该变量，未设置时 compose 会直接报错：
   ```yaml
   LIVE_PROXY_SECRET: "${LIVE_PROXY_SECRET:?请设置 LIVE_PROXY_SECRET 为随机串}"
   ```
4. **建议**：把最下面 `volumes` 三行开头的 `./` 改成绝对路径（不写也行，相对路径默认以 Stack 目录为基准；两个服务都在同一份 compose 里，天然指向同一对目录）。例子（路径按你自己实际的改，不知道就先在主机上建好 `maidong/music`、`maidong/data`、`maidong/mv` 三个文件夹）：
   ```yaml
   volumes:
     - /vol1/1000/docker/maidong/music:/music
     - /vol1/1000/docker/maidong/data:/data
     - /vol1/1000/docker/maidong/mv:/mv
   ```
   > 写全路径的好处：以后换 Stack 目录、或者临时单跑某一个容器，都不会把数据指错地方。
5. 点 **Deploy**，等容器变成绿色（跑起来了）。
6. 验证：浏览器打开 `http://主机IP:8080/api/v1/health`，看到 `"ready":true` 就成功了。

### 第 2 步：电视和手机打开（以后每天就用这两个网址）

| 设备 | 浏览器打开 | 用来干嘛 |
|---|---|---|
| 电视 | `http://主机IP:8080/tv` | 看直播、点歌、放 MV |
| 手机 | `http://主机IP:8080/m` | 点歌、导入曲库 |

举例：主机 IP 是 `192.168.2.23`，电视就开 `http://192.168.2.23:8080/tv`。

- 电视首页有两张卡片：**「🎵 K歌」** 和 **「📺 直播」**，用遥控器选，回车进入。
- 直播点进去就能选台看，央视/卫视/地方台都有，**这一步不用额外设置**。

### 电视装个 APK（可选，老人更省心）

不想让老人记网址 / 用浏览器输地址的话，可以给电视装一个「麦动KTV TV」APK。它就是个电视专用外壳，装一次后：

- 开机用遥控器选「**自动搜索局域网**」，会自动找到小主机，不用输 IP；
- 之后每次开机自动连，全屏、遥控器方向键、屏幕常亮都处理好了；
- 遥控器上的「**菜单**」/「**设置**」键可随时回到服务器地址设置页（换 IP / 换 NAS 时用）；
- **服务端更新（音源/直播/曲库/界面）不用重装 APK**，下次打开就是新的。

**下载地址**：打开本仓库的 [Releases](https://github.com/tel9980/maidong-lx-autofetch/releases/tag/tv-apk-latest)，下载 `maidong-ktv-tv.apk`，拷到 U 盘插电视上安装（电视要允许「未知来源」安装）。

> 没有 U 盘时：在电视设置里打开「开发者选项 → USB 调试 / ADB 调试」（部分品牌叫「网络调试」），
> 手机和电视连同一个 Wi-Fi，用支持无线 ADB 的工具连接电视的 `IP:5555` 安装同一个 APK 即可。
> 装完建议把电视的 ADB 开关关掉。运营商定制盒子通常没有开发者选项，这种情况还是用 U 盘。

> 这个 APK 由 GitHub Actions 自动编译，每次更新 `android-tv/` 源码会自动重建。装好 APK 后，上面第 2 步的浏览器网址就不用记了。

> **APK 签名**：正式发布用 release keystore 签名。仓库维护者需在 repo Settings → Secrets and variables → Actions 配 4 个 secret：
> `ANDROID_KEYSTORE_BASE64`（keystore 文件 base64 编码）、`ANDROID_KEYSTORE_PASSWORD`、
> `ANDROID_KEY_ALIAS`、`ANDROID_KEY_PASSWORD`。没配这些 secret（如 fork）时自动回退 debug 签名，
> 仍可本地安装，只是升级时系统可能要求先卸载旧版。versionCode 随 CI 运行号递增，装新版能覆盖升级。

> **给老人用**：把 [docs/老人使用说明.md](docs/老人使用说明.md) 打印出来贴电视旁，上面只有「每天两步 + 出问题怎么办」。
> 小主机断电 / 重启后，容器会自动拉起、电视会自动重连，**不用重新设置地址**。

### 第 3 步（可选）：把天翼云盘的歌接进来

不接云盘也能用（点歌时服务会自己上网找歌），接上后歌更多、播得更快，还能把 10T 用起来。

**不用另外建 Stack**：`docker-compose.yml` 里已经带了一个 `cloud189-sync` 服务，和主服务共用同一份
`MUSIC_DIR` / `DATA_DIR`，所以不会出现「搬过来了但主服务读不到」。

1. 第 1 步 Deploy 完之后，`cloud189-sync` 容器已经一起起来了（不需要额外操作）。
2. **扫码登录一次**：点 `cloud189-sync` 容器的 **Terminal**，执行
   `cloud189 --config /config/config.json qrlogin`，用浏览器打开打印出的链接扫码，
   确认生成了 `/config/config.json` 即可（不用改 compose、不用重建容器）。
3. 云盘里建两个文件夹：歌曲放 `/K歌歌曲`，音源放 `/ktv-data`（可用 `.env` 里的
   `CLOUD_SONGS_DIR` / `CLOUD_DATA_DIR` 改）。
4. 不接云盘：把 `docker-compose.yml` 里 `cloud189-sync` 整段删掉即可。

想手动立刻搬一次：点容器 Terminal 执行 `python3 /app/sync.py`。之后每天凌晨 3 点会自动搬。

### 电视上怎么看到新歌

- **放的是 MV（`.ts` 文件）**：先把一个叫 `muse.db` 的文件放进云盘 `/ktv-data`（手机天翼云盘 App 里能从「我的 K 歌」导出），同步下来后，手机开 `http://主机IP:8080/m` → 曲库页 → 点「导入 muse.db」，电视重新进一次曲库页就能看到新歌了。
- **放的是普通歌曲（`.mp3` 等）**：不用导入，电视/手机正常点歌即可，服务会自动用本地文件播放。

### 出问题了先看这里

| 现象 | 多半是 | 怎么办 |
|---|---|---|
| 网页打不开 | IP 写错 / 容器没起来 / 端口不对 | 重查 `hostname -I`；看容器是不是绿色；确认地址里有 `:8080` |
| 手机连不上但电视能连 | 手机用了流量 | 手机连同一个 WiFi |
| 电视搜不到歌 | 还没导入 muse.db | 按上面「电视上怎么看到新歌」导入一次 |
| 云盘的歌没出现 | 还没扫码登录 / 还没同步 / 云盘目录放错 | 先看 `docker logs cloud189-sync`，手动跑一次 `docker exec cloud189-sync python3 /app/sync.py`；确认歌曲在云盘 `/K歌歌曲` |
| 直播个别台播不出 | 第三方源不稳定 | 正常的，换一个台即可 |

---

## 快速开始：Docker 镜像（懂 Docker 的看这段）

本仓库已配好 GitHub Actions，每次 push 自动构建镜像推到 GHCR。NAS 上不用自己构建：

```bash
docker pull ghcr.io/tel9980/maidong-lx-autofetch:latest
docker login ghcr.io -u <你的GitHub用户名>   # 私有仓库需要先登录，token 在 GitHub Settings → Developer settings → PAT（包读权限）
```

把本仓库的 `docker-compose.yml` 放到 NAS 上，改一下 `LIVE_PROXY_SECRET`（用 `openssl rand -hex 16` 生成），然后：

```bash
docker compose up -d
```

或者直接跑一键脚本（自动生成 `.env`、随机密钥、建目录、启动）：

```bash
./setup.sh
```

> `./setup.sh --no-start` 只准备 `.env` 和目录，不启动容器。

镜像里已包含上游完整源码（`server.js` + `src/` + `web/`）+ 本仓库补丁（音源自拉、直播、K 歌/直播优化），
上游版本锁定在固定 commit（`3c7b4c853`），可复现。构建方式见 `Dockerfile`（多阶段：clone 上游 → 补丁覆盖）。

> 想本地自行构建也可以：`docker compose build`（把 compose 里的 `image:` 换成 `build: .`），
> 需要本机有 git + ffmpeg（Dockerfile 会自动装）。

## 本版优化（v1.5.0）

- **访问鉴权加固**：`/login` 加按 IP 失败限速（10 次 / 5 分钟，超限 429 + `Retry-After` 并推
  `ALERT_WEBHOOK`）；token 比较统一改常量时间 `safeEqual()`；新增标准 `Authorization: Bearer` 头
  （Prometheus 抓取不再需要把 token 放 URL）。
- **未捕获异常先落盘再退出**：`src/fatal-guard.js` 在进程因未捕获异常/未处理 rejection 退出前，
  先 flush 点歌队列、收藏偏好、曲库索引、指标计数与批量进度（3s 超时兜底；10 分钟内超 5 次才退出）。
  正常 `SIGTERM` 优雅退出走同一套 `flushCriticalState()`。
- **镜像依赖防回归**：新增 `test/dockerfile-deps.test.js`，沿 `server.js` 的 require 闭包校验每个运行时
  文件都在 Dockerfile `COPY` 覆盖范围内（之前漏 `COPY package.json` 只会在镜像里才暴露）。
- **静态资源更快**：gzip 结果进内存 LRU 缓存（`STATIC_GZIP_CACHE_MB`，默认 32MB），
  同一文件重复请求不再同步压缩阻塞事件循环；HTML ETag 带版本号。
- **安全响应头**：`nosniff`、`X-Frame-Options: SAMEORIGIN`、`Referrer-Policy: no-referrer`、
  `CSP frame-ancestors 'self'`；CORS 允许 `Authorization` 头。
- **监控更全**：`/metrics` 增音源直链命中/失败、`/stream` 缓存命中/未命中、缓存失败与重试、
  失败待重试歌曲数、直播频道数/刷新失败、批量下载进度、最近备份是否成功；备份失败也推告警。
- **本地/CI 共用上游补齐**：`scripts/with-upstream.sh` 按 Dockerfile 锁定 commit 补齐缺失的上游文件
  （不覆盖本仓库文件），本地 `npm test` 与 CI 行为一致。

## 本版优化（v1.4.5）

- **工程化收尾（同版本内）**：`server.js` 的鉴权逻辑抽到 `src/auth.js`（登录表单、cookie、
  token 优先级、回环豁免、LX 导入专用鉴权），新增 6 个纯函数单测；`/login`、`Authorization` 行为不变。
- **API 路由按域拆分**：`/api/v1/*` 从 `server.js` 搬到 `src/routes/{live,system,library,queue}.js`，
  依赖通过 `apiCtx` 显式注入；`server.js` 只保留装配与分发，新增 `test/routes.test.js` 7 个路由级单测。
  接口路径、方法、响应结构与拆分前一致。
- **手机端 `/m` 边界声明**：手机点歌页来自上游固定 commit `3c7b4c8` 的 `web/m/index.html`，
  本仓库不补丁、只负责服务端路由与冒烟校验（`GET /m` 返回 200）。上游仓库无 LICENSE，按固定 commit 引用。
- **监控配置示例**：`docs/grafana/` 提供 Grafana 看板 JSON（`maidong-ktv`）与 Prometheus 告警规则示例，
  全部基于本服务自带的 `/metrics`（`maidong_*` 指标），不需要往运行镜像里塞 exporter。详见
  [docs/grafana/README.md](docs/grafana/README.md)。
- **淘汰的文件不再被云盘同步拉回来**：LRU 淘汰时把文件名记到 `data/evicted.json`，
  `cloud189-sync` 同步时跳过这些文件；等你在电视/手机再点这首歌、重新缓存落盘后，
  记录会自动解除，同步恢复正常。开关 `SYNC_RESPECT_EVICTED`（默认开，`0` 关闭）。
  这样「小主机只当缓存」时不会出现「今晚删、明晚又拉回来」的来回折腾。

## 本版优化（v1.4.4）

- **本地缓存上限 + LRU 淘汰**：设 `CACHE_MAX_GB`（如 `20`）后，歌曲缓存 + MV（`music/ts`）
  合计超过上限就按「最久没唱」淘汰本地文件（队列里/正在下载的不动）。淘汰只删本地副本和索引条目，
  云盘原件与在线音源不受影响，下次点歌自动重新缓存——小主机可以只当缓存用。

## 本版优化（v1.4.3）

- **队列实时推送**：新增 `GET /api/v1/events`（SSE），电视端点歌列表从 5 秒轮询改为订阅推送，
  手机点歌后电视端几乎立刻出现；断线时自动退回 5 秒轮询。队列落盘改为 debounce + 异步原子写，
  并新增 `POST /api/v1/queue/move`（`{from, to}`）支持队列内调序，电视端「置顶」不再删了重加。
- **收藏 / 播放次数上云**：新增 `GET/POST /api/v1/prefs`，收藏与播放次数存到 `data/prefs.json`，
  多台设备共享，清浏览器数据也不丢（本地 localStorage 仍作为离线兜底）。
- **未缓存歌曲支持拖动**：带 `Range` 的请求若歌曲还没缓存，会先排下载、等落盘后返回 206；
  等不到则 503 + `Retry-After`（`RANGE_WAIT_MS` 控制等待上限，默认 60 秒）。
- **省流量 / 省上游**：JSON 与文本静态资源 gzip；酷我搜索/榜单/歌词结果加 TTL 缓存
  （`KW_CACHE_TTL_MS`，默认 60 秒，同一关键词多设备不再重复打上游）；静态资源带版本号
  `?v=1.4.3`，升级后电视端不会吃旧 JS/CSS 缓存。
- **备份双落点**：设 `BACKUP_DEST`（如 `/backup`）后每次备份同时写两份，本机盘坏了还有一份。
- **云盘同步更稳**：下载前先按待下总大小做磁盘预检（`SYNC_MIN_FREE_MB`），不够直接终止并通知；
  `SYNC_LIST_TTL` 可复用 `ls -R` 列表结果（默认 0 关闭）。
- **电视端扫码点歌**：弹窗里显示真二维码（内置零依赖 QR 生成器 `qr.js`），手机扫码直接进 `/m`。
- **一键部署**：新增 `.env.example` + `setup.sh`；compose 里的端口/目录/并发都可用 `.env` 覆盖。
- **健康检查**：Docker healthcheck 改打 `/api/v1/health/ready`（未就绪时不再误判为健康）。
## 本版优化（v1.3.0）

- **云盘同步更稳**：下载先写 `.part` 再原子改名 + 校验大小，断网不会留下半截文件被当成"已完成"；
   单文件失败自动重试（默认 3 次，指数退避）；多文件并发下载（默认 4 个）；可选 `PRUNE=1`
   清理云盘已删、本地残留的文件（默认关，保护本地数据）。
- **同步结果可见 + 失败提醒**：同步结果写到 `data/sync-status.json`，`/api/v1/health` 的 `sync`
   字段直接能看到（含 `ageMinutes`、`stale`）；配了 `SYNC_WEBHOOK_URL` 会发企业微信/钉钉/飞书通知，
   登录过期这类静默失败也能第一时间知道。
- **电视页面拆分**：`tv.html` 一个 1300 行的单文件拆成 `web-tv/index.html` + `assets/app.css` +
   `assets/app.js`，改样式/改脚本不用在同一个大文件里翻。
- **访问鉴权支持 cookie**：带 `?token=` 打开一次后服务端写 cookie，CSS/JS/音频等子请求自动带上
   （原来只有页面 URL 带 token，子资源会被 401）。
- **默认密钥拒绝启动**：`LIVE_PROXY_SECRET` 没设或仍是 `change-me-to-a-random-hex` 时服务拒绝启动（打印 `openssl rand -hex 16` 指引）。
- **可选非 root 运行**：设置 `PUID` / `PGID` 后容器降权运行（默认 root，兼容 NAS 上 root 属主的卷）。
- **多架构镜像**：主镜像与 cloud189-sync 镜像都构建 `linux/amd64` + `linux/arm64`，ARM NAS 直接拉。
- **镜像带版本号**：除 `latest` 外还会打 `v1.4.5` 标签（从 `package.json` 的 `version` 读，与 `server.js` 单一真源），方便回滚。
- **CI 加了校验**：推镜像前跑 `node --check`（server.js、src/*.js、电视端 app.js），构建后启动容器
   请求 `/api/v1/health` 做冒烟；上游有新 commit 时每周一自动开 issue 提醒升级。
- **APK**：`versionCode` 跟随 CI 运行号自动递增（装新版能覆盖升级）；首次扫描局域网并发提到 64、
   超时降到 800ms（最坏约 3 秒扫完）；遥控器「菜单」/「设置」键可随时回到服务器地址设置页。
- **cloud189-sync 也发镜像**：`ghcr.io/tel9980/maidong-lx-autofetch-cloud189-sync:latest`，
   compose 默认直接拉镜像，不用本地 build。

- **K 歌**：酷我直链加 3 分钟 TTL 缓存 + inflight 去重，同一首歌并发点歌不会重复打酷我接口；
   过期缓存每 10 分钟自动清理，避免长期运行内存只增不减；
   `/api/v1/health` 增加直播频道数 / 拉取时间 / 音源状态 / uptime / 缓存条目数 / 命中率 / 队列长度，方便排查。
- **直播**：频道列表支持按名称/分组实时筛选（输入防抖，不丢遥控器焦点）；播放失败自动在当前列表顺延换台（最多 3 次）。
- **音源自拉**：拉取/校验失败后指数退避快速重试（30s→1m→2m→4m，`LX_RETRY_MAX` 控制，默认 4 次），
  不再死等 24 小时定时刷新；成功后计数归零。
- **访问鉴权（可选）**：设置 `ACCESS_TOKEN` 后，电视/手机/API/流都要鉴权。浏览器打开 `/login`
  表单提交 token（服务端只回写 HttpOnly cookie，token 不进地址栏），API 客户端用 `X-Access-Token` 头；
  本地回环与 UDP 发现不受影响。默认关闭，局域网不必开。公网部署请先读 `SECURITY.md`。
- **上游更新检查**：`sh check-upstream.sh` 对比锁定的上游 commit 与最新；`./upgrade-upstream.sh`
  预览补丁冲突并可选升级（详见 `CONTRIBUTING.md`）。
- **天翼云盘同步**：独立 `cloud189-sync` 容器把云盘增量拉进共享卷（详见下方「天翼云盘」一节）。
- **稳定性/效率（v1.4.1）**：
  - 全局下载并发预算 `DOWNLOAD_BUDGET`（默认 8）：缓存自动下载、边下边存代理、批量下载共用，防把 NAS 和上游打满；
  - 落盘前检查磁盘余量 `MIN_FREE_DISK_MB`（默认 512MB），不够直接报错不写坏文件；下载校验 Content-Length，不完整自动删 `.part`；
  - 目录扫描 / 曲库索引 / 批量下载目录 / 记录文件都按 mtime 缓存，不再每次请求全量 `readdir`；
  - 多段下载拼接改流式（不再把整首歌读进内存），内存占用更稳；
  - 内存缓存加容量上限（酷我直链 1000、直播地址 500、HLS 256），长期运行不涨内存；
  - 新增 `/api/v1/metrics`（请求数、5xx、慢请求、下载并发、HLS 并发、缓存条目），可选 `ALERT_WEBHOOK` 在 5xx 时推送；
  - 优雅退出（SIGTERM 时停新任务、清半截文件）、HTTP 超时/连接数上限、单 IP 直播并发限制 `LIVE_MAX_PER_IP`（默认 4）；
  - 电视端轮询改 5 秒 + ETag/304，状态没变不重复传 JSON；
  - 加 `node --test` 单测（server-utils / 索引缓存 / 目录缓存），CI 自动跑。
- **稳定性/效率（v1.4.2）**：
  - 下载预算加优先级：点播 > 自动缓存 > 批量；批量最多占 `DOWNLOAD_BUDGET - DOWNLOAD_RESERVED`（默认预留 2 个），批量跑满也不会把电视点播饿死；
  - 云盘同步子进程加超时 `SYNC_CMD_TIMEOUT`（默认 1800s），CLI 卡死不会一直占着 flock；0 字节残留文件视为上次中断、自动重下；
  - `muse.db` 句柄按 inode/mtime/size 自动重开（覆盖数据库不用重启服务），排行榜 COUNT 结果按文件签名缓存；
  - 自动缓存失败按 30s / 2min / 5min 退避重试（最多 3 次，解析失败不重试）；
  - 索引落盘改 debounce + 异步原子写（`CACHE_SAVE_DEBOUNCE_MS`，默认 500ms），优雅退出时 flush；
  - `/api/v1/health` 增加 `checks`（磁盘余量 / ffmpeg / LX / 酷我最近成功时间），新增 `/api/v1/health/live`（liveness）与 `/api/v1/health/ready`（readiness，503 表示未就绪）；
  - 磁盘水位监控：`DISK_WARN_MB`（默认 2048）以下触发 `ALERT_WEBHOOK`（6 小时最多一次），`/api/v1/health` 与 `/metrics` 可看；
  - 新增 Prometheus 文本指标 `/metrics`（请求数 / 5xx / 慢请求 / 下载并发与排队 / 直播并发 / 磁盘余量 / uptime），`/api/v1/metrics` 计数持久化到 `DATA_DIR/metrics.json`，重启不归零；
  - 数据自动备份到 `DATA_DIR/backup/<时间戳>/`（library-index.json、queue.json、muse.db、lx、live），默认每 24 小时一份、保留 3 份（`BACKUP_ENABLED=0` 可关）；
  - 直播分片加 5 秒短 TTL 缓存（`LIVE_SEG_TTL_MS`，默认 5000），同频道多设备看同一分片不重复回源；
  - 直播源刷新失败后 5min 起指数退避重试（最长 30min），不再等满 24 小时；LX 音源拉取成功后清掉残留重试定时器；
  - `tsLibraryAll` 改异步扫描；未知 `/api/*` 路由返回 404（之前会挂到超时）；CORS 允许 `X-Access-Token`；
  - 容器入口只在顶层目录属主不对时才 `chown -R`，曲库大时启动不再卡几分钟；
  - 新增端到端冒烟测试（真实起 server 进程，跑 health / ready / library / library/ts / live / metrics / Prometheus）与下载预算优先级单测；`npm test` 一键跑全部测试。

### 可选环境变量（都设了才有对应行为，默认不影响现有部署）

| 变量 | 作用 | 默认 |
|---|---|---|
| `ACCESS_TOKEN` | 打开 HTTP 访问鉴权 | 空（关闭） |
| `LX_RETRY_MAX` | 音源拉取失败指数退避重试次数 | `4` |
| `LIVE_PROXY_SECRET` | 固定直播反代签名密钥（必填，用 `openssl rand -hex 16` 生成） | 无（空值拒绝启动） |
| `CORS_ALLOW_ORIGIN` | 配置后回显该 origin；默认不返回 CORS 头（同源访问无需配置） | 空 |
| `LIVE_ALLOW_PRIVATE_HOSTS` | 直播源允许私网/内网地址（仍禁 169.254.169.254）；默认严格公网校验 | `false` |
| `PUID` / `PGID` | 以指定 uid/gid 运行容器（非 root） | `0`（root） |
| `MAX_CONCURRENT_DOWNLOADS` | 同时进行的「边下边存」代理下载上限（防多台电视同时点歌打满 CDN/磁盘） | `4` |
| `DOWNLOAD_QUEUE_TIMEOUT` | 排队超过该毫秒数直接返回 503「下载队列繁忙」 | `30000` |
| `MAX_CONCURRENT_HLS` | 同时进行的 MV→HLS 转封装上限（ffmpeg 进程数） | `2` |
| `PART_TTL_HOURS` | 启动时清理超过该小时数的遗留 `.part` 半截文件 | `6` |
| `SLOW_LOG_MS` | 请求耗时 ≥ 该毫秒数（或 5xx）时打一行 `[slow]` 日志 | `2000` |
| `DOWNLOAD_BUDGET` | 全局下载并发上限（缓存自动缓存 / 代理下载 / 批量下载共用） | `8` |
| `MIN_FREE_DISK_MB` | 落盘前要求的最小磁盘余量（MB），不足则拒绝写入 | `512` |
| `REQUEST_TIMEOUT_MS` | 单个 HTTP 请求最长处理时间 | `300000` |
| `LIVE_MAX_PER_IP` | 单个 IP 同时进行的直播流数量上限 | `4` |
| `ALERT_WEBHOOK` | 5xx 时 POST `{text, at}` 到该地址（企业微信/钉钉/飞书机器人），1 条/分钟限流 | 空（不推送） |
| `DOWNLOAD_RESERVED` | 给点播预留的下载名额（批量下载最多占 `DOWNLOAD_BUDGET - DOWNLOAD_RESERVED`） | `2` |
| `CACHE_SAVE_DEBOUNCE_MS` | 曲库索引落盘 debounce 毫秒数 | `500` |
| `STATIC_GZIP_CACHE_MB` | 静态资源 gzip 结果内存缓存上限（MB），`0` 关闭缓存 | `32` |
| `STATIC_GZIP_CACHE_ENTRIES` | 静态资源 gzip 缓存最大条目数 | `200` |
| `DISK_WARN_MB` | 磁盘余量低于该值（MB）告警 | `2048` |
| `DISK_CHECK_INTERVAL_MS` | 磁盘水位检查间隔（毫秒，最小 60000） | `300000` |
| `DISK_ALERT_INTERVAL_MS` | 磁盘告警最小间隔（毫秒） | `21600000`（6h） |
| `BACKUP_ENABLED` | `0` 关闭数据自动备份 | 开 |
| `BACKUP_INTERVAL_HOURS` | 自动备份间隔（小时，最小 1） | `24` |
| `BACKUP_KEEP` | 保留最近几份备份 | `3` |
| `BACKUP_DEST` | 备份第二落点（另一块盘/同步目录的路径），留空只用 `data/backup` | 空 |
| `KW_CACHE_TTL_MS` | 酷我搜索/榜单/歌词结果缓存毫秒数，`0` 关闭 | `60000` |
| `RANGE_WAIT_MS` | 未缓存歌曲带 Range 时等待落盘的上限（毫秒） | `60000` |
| `QUEUE_SAVE_DEBOUNCE_MS` | 队列落盘 debounce 毫秒数 | `300` |
| `LIVE_SEG_TTL_MS` | 直播分片缓存 TTL（毫秒，`0` 关闭） | `5000` |
| `CACHE_MAX_GB` | 本地缓存上限（GB，歌曲 + MV 合计），超出按最久未使用淘汰本地文件；`0` 关闭 | `0`（compose 默认 `20`） |
| `SYNC_RESPECT_EVICTED` | 云盘同步跳过被 LRU 淘汰过的文件（读 `data/evicted.json`）；`0` 关闭 | `1` |

**推荐用法**：开启鉴权后，浏览器打开 `http://NAS_IP:8080/login`，在表单里输入 token 登录。服务端只回写
HttpOnly cookie 并自动进入电视端，token 不进地址栏、浏览器历史或代理日志（登录页与跳转均带
`Cache-Control: no-store`）。旧的 `?token=` 用法仍兼容，但校验通过后会 302 到去掉 token 的干净 URL；
API 客户端可用 `Authorization: Bearer <token>` 或 `X-Access-Token` 请求头（Prometheus、脚本都推荐前者）。
连续输错 10 次 token 后该 IP 会被暂时限流 5 分钟（返回 429，`Retry-After` 秒数）。

**客人限时邀请**：电视端「扫码点歌」弹窗里选好时长（30 分 / 2 小时 / 6 小时 / 24 小时）点「生成邀请码」，
得到一个二维码/链接。朋友扫码后即可用手机点歌，到期自动失效，且**只能搜索和点歌**——音源导入、曲库删除、
清空队列、管理接口等敏感操作一律拒绝（返回 403）。邀请链接用 HMAC 签名，无法伪造或延长有效期；
管理员轮换 `ACCESS_TOKEN` 后旧邀请自动失效。也可用 `GUEST_SECRET` 单独固定邀请签名密钥。

### cloud189-sync 环境变量

| 变量 | 作用 | 默认 |
|---|---|---|
| `CRON` | 同步时间（5 段 cron，北京时间） | `0 3 * * *` |
| `OVERWRITE` | `1`=大小不一致就重下；`0`=只补缺失 | `0` |
| `PRUNE` | `1`=清理云盘已删、本地残留的文件 | `0`（关） |
| `SYNC_JOBS` | 并发下载文件数 | `4` |
| `SYNC_RETRIES` | 单文件失败重试次数 | `3` |
| `SYNC_WEBHOOK_URL` | 企业微信/钉钉/飞书机器人 webhook，同步结果通知 | 空（不通知） |
| `SYNC_WEBHOOK_ON_SUCCESS` | `0`=只在失败时通知 | `1`（成功也发） |
| `SYNC_MIN_FREE_MB` | 下载前要求保留的最小磁盘余量（MB），不够直接终止 | `512` |
| `SYNC_LIST_TTL` | `ls -R` 列表结果缓存秒数，`0` 关闭 | `0` |
| `DRY_RUN` | `1`=只列不下载 | `0` |

## 天翼云盘（10T 当片源仓库用）

云盘**不直接对电视可见**——电视只认 maidong 服务的 HTTP 地址。正确链路是：

```
天翼云盘 →(cloud189-sync 容器每天定时拉取)→ 共享卷 ./music + ./data → maidong-lx 服务 → 电视
```

为什么单独跑一个容器：DSH 的网盘桥接只有 list/read/search/upload/write 五个端点，`read` 对二进制
（歌曲/视频）只返回占位文本，没法下载大文件；而 maidong 镜像也不该塞进云盘客户端。所以用
[gowsp/cloud189](https://github.com/gowsp/cloud189) 这个活跃维护的 CLI 做一个**独立同步容器**，
和 maidong-lx 共享 `./music`、`./data` 两个卷，一次登录、每天定时增量拉取。

### 首次配置（只做一次）

`cloud189-sync` 和主服务在**同一份 `docker-compose.yml`** 里，同一次 Deploy 就一起起来，共用
`MUSIC_DIR` / `DATA_DIR`（同一个宿主目录，不存在两个 Stack 路径不一致的问题）。

1. Dockge 里 Deploy 完这个 Stack，确认 `cloud189-sync` 容器在跑（主服务能跑它就能跑）。
2. **扫码登录一次**（容器里自带 CLI，不用改 compose、不用重建）：

   ```bash
   docker exec -it cloud189-sync cloud189 --config /config/config.json qrlogin
   # 打印出的链接用浏览器打开扫码；也可以 docker logs cloud189-sync 看输出
   docker exec cloud189-sync ls -l /config/config.json   # 确认凭证已生成
   ```

   在 Dockge 里就是点 `cloud189-sync` 容器的 **Terminal**，执行第一行命令。
3. 按下面「云盘目录结构」在云盘建好目录（歌曲放 `/K歌歌曲`、音源放 `/ktv-data`，可用 `CLOUD_SONGS_DIR` / `CLOUD_DATA_DIR` 改）。

### 日常用法

```bash
docker exec cloud189-sync python3 /app/sync.py           # 立即手动同步一次
docker exec -e DRY_RUN=1 cloud189-sync python3 /app/sync.py  # 只看不下载
docker exec cloud189-sync tail -f /var/log/sync.log      # 看定时任务日志
```

默认每天 03:00（北京时间）同步，改 `CRON` 环境变量即可。同步只补本地缺失的文件（`OVERWRITE=0`），
不覆盖服务端已加工的曲库；要大小不一致就重下设 `OVERWRITE=1`。

同步结果会写到 `data/sync-status.json`（`/api/v1/health` 的 `sync` 字段可看，超过 30 小时没更新会标 `stale`）。
想让失败自动提醒，在 `.env`（或 `docker-compose.yml` 的 `cloud189-sync.environment`）里填 `SYNC_WEBHOOK_URL`（企业微信/钉钉/飞书机器人
webhook 均可，失败必发，成功默认也发，设 `SYNC_WEBHOOK_ON_SUCCESS: "0"` 可只发失败）。
注意：登录过期时同步会失败并触发通知，重新扫码登录即可（见「首次配置」）。

> ⚠️ `cloud189-config/` 目录存登录凭证，已在 `.gitignore` 排除，**不要提交或外传**。

### 云盘目录结构（重要：放错位置电视看不到）

云盘目录与容器内卷是一一对应的，同步脚本会**保留相对路径**：

| 云盘目录 | 同步到容器 | 里面放什么 |
|---|---|---|
| `/K歌歌曲/` | `/music/` | 点歌视频。**要被"服务器曲库"识别，必须放 `.ts` 且文件名用官方原样编号**（如 `1234567890.ts`），或直接放 `歌手 - 歌名.ts` |
| `/K歌歌曲/ts/` | `/music/ts/` | 同上，两种命名都认；批量下载器默认就写这里 |
| `/ktv-data/` | `/data/` | 音源脚本、`muse.db`（曲库库文件）、`bulk-catalog.json` 等索引数据 |

要点：

- **普通歌曲（`.mp3/.flac` 等）同步进 `/music` 不会自动出现在电视"服务器曲库"里**。电视曲库列表读的是 `muse.db` 导入出的目录（`bulk-catalog.json`），再按文件名比对磁盘上的 `.ts`。所以云盘里请放 **`.ts` MV**，别只放音频文件。
- 文件名二选一：① muse.db 里的原文件名（`编号.ts`，与 app 缓存同名）；② `歌手 - 歌名.ts`（批量下载器的落盘名）。两种服务端都能对上号，混用也行。
- `/ktv-data/muse.db` 放进去后，还需要在手机上导入一次目录（见下），电视列表才会更新。

### 曲库怎么刷新（没有"一键刷新"按钮）

电视端（`/tv`）和手机端（`/m`）**没有独立的"刷新曲库"按钮**——列表是每次进入分页页时实时读服务端的，状态每 15 秒自动刷新。所以让新歌出现在电视上，按来源分两种情况：

**情况一：云盘里放的是 `.ts` MV（走曲库目录）**

1. 先把 `/ktv-data/muse.db` 同步下来（云盘同步会自动拉）。
2. 手机打开 `/m` → 曲库页 → 点「导入 muse.db」（对应 `POST /api/v1/bulk/import`），服务端解析出 `bulk-catalog.json`。
3. 回到电视 `/tv` → 服务器曲库页，新歌就在列表里了（点播时服务端按文件名找到磁盘上的 `.ts` 直接放，找不到会自动换链下载）。
4. 以后只加歌不改 muse.db：同步完 `.ts` 后，服务端按文件名比对是实时的，**重新进一次曲库页即可**，不用重新导入。

**情况二：云盘里放的是普通音频（`.mp3/.flac`）**

这类文件同步进 `/music` 后**不会进"服务器曲库"列表**。它们的使用方式是：电视/手机正常点歌 → 服务端 `resolveSongUrl` 解析直链 → 命中同名本地文件就直接从 NAS 播（`handleStream` 的缓存命中分支）。也就是说音频靠"点过一次歌后被自动登记进缓存"来入库，不是靠扫描 `/music` 目录。

**快速自检**（同步完在浏览器里开）：

- `http://主机IP:8080/api/v1/library/status` → 看 `cached`（已登记曲目数）、`pending`（待缓存）。
- `http://主机IP:8080/api/v1/library/ts?page=1&pageSize=10` → 看 `total` 是否包含你新加的 `.ts`；`total=0` 说明还没导入 muse.db 或文件名对不上。
- `http://主机IP:8080/api/v1/bulk/status` → 看 `catalog`（目录条目数），为 0 就是还没导入 muse.db。

一句话：**云盘只管把 `.ts` 和 `muse.db` 同步进共享卷；「刷新」的实际动作是手机端导入一次 muse.db，电视端重新进曲库页。**

## 数据备份（重要）

需要备份的只有这几样，其余都能重新下载或重建：

| 位置 | 里面是什么 | 丢了会怎样 |
|---|---|---|
| `./data/library-index.json` | 曲库索引（编号、歌手、歌名） | 电视端曲库列表空了，重新扫库/导入 muse.db 可重建 |
| `./data/muse.db`（你手动拷进来的那份） | 手机端曲库库文件 | 需要再从手机导一次 |
| `./data/live/channels.json` | 直播频道表缓存 | 服务会重新拉取，不致命 |
| `./data/bulk-antipiracy.txt` | 反盗版占位记录（MV 补下用） | 丢了不影响播放，只是补下 MV 会重新记 |
| `./cloud189-config/config.json` | 天翼云盘登录凭证 | 需要重新扫码登录 |
| `./music/`、`./mv/` | 歌和 MV 文件 | 体积大，丢了可从云盘重新同步 |

最简单的做法：定时把 `data/` 和 `cloud189-config/` 打包备份到别处（云盘/另一块盘），
例如 NAS 计划任务里 `tar czf /volume1/backup/maidong-$(date +%F).tar.gz -C /你的路径 data cloud189-config`。
`music/`、`mv/` 不用备，云盘里有源。

## 方案 A：手动改服务端源码（不用镜像）

1. 把本目录的 `server.js` **直接覆盖** 你服务端项目根目录的 `server.js`（已改好，版本号 1.3.0，
   含音源自动拉取 + 直播支持，从上游 master 生成并通过 `node --check`）。
2. 把 `src/lx-autofetch.js` 和 `src/live-source.js` 复制到你服务端项目的 `src/` 目录。
   把本目录 `web-tv/` 里的 `index.html` 复制到服务端项目的 `web/tv/index.html`，
   把 `web-tv/assets/app.css`、`web-tv/assets/app.js` 复制到服务端项目的 `web/tv/assets/`
   （电视端页面拆成了 HTML + CSS + JS 三个文件，`hls.min.js` 仍在 `web/tv/assets/` 里不动）。

   > 版本号改成 1.3.0 是为了在 `/api/v1/health` 里确认新代码生效。
3. 在 `docker-compose.nas.yml` 的 `environment:` 里加：

   ```yaml
   - LX_SOURCE_URL=https://raw.githubusercontent.com/tel9980/LunaTV-config/main/lx.js,https://hy.663.de5.net/lx/lx.js
   - LX_REFRESH_HOURS=24
   - LIVE_SOURCE_URL=https://raw.githubusercontent.com/tel9980/LunaTV-config/main/live.m3u,https://hy.663.de5.net/live.m3u
   - LIVE_REFRESH_HOURS=24
   - LIVE_PROXY_SECRET=换成一个随机字符串          # 必填：openssl rand -hex 16 生成，避免重启后签名失效
   ```

   前两个是 LX 音源地址（按顺序回退：GitHub 静态备份证书正常、内容权威；Cloudflare 在线导入地址备用）。
   后两个是直播订阅地址（同样顺序回退）。GitHub raw 打头是因为 Cloudflare 域名 `hy.663.de5.net`
   的部分证书 CN 是 jsdelivr.net，本机校验会失败；GitHub raw 更稳。
4. 重建并重启容器：

   ```bash
   docker compose -f docker-compose.nas.yml up -d --build
   docker logs -f maidong-ktv
   ```

看到 `[lx-autofetch] 已更新音源: 洛雪聚合音源（路线 B · 在线导入版） (5 源, 947KB)` 和
`[live] 已更新 2163 个频道，43 个分组` 就成了。

## 电视直播（方案 A 自带）

直播订阅 `live.m3u` 由上面第 3 步的 `LIVE_SOURCE_URL` 自动拉取，约 2163 个频道 / 43 个分组
（原始订阅 2221 条，按播放 URL 去重掉 58 条重复；央视/卫视/港澳台/各省/电影/体育/少儿等），服务端每 `LIVE_REFRESH_HOURS` 小时刷新一次，
解析结果缓存在 `data/live/channels.json`（服务重启后先读缓存、后台再更新，断网也能看缓存频道表）。

- 电视端首页多一张「📺 直播」卡片，点击进入：顶部是分组选择条，中间是频道列表（每页 20 个，
  按遥控器方向键选台、Enter 播放），左侧小窗用 hls.js 播放。返回主页自动停播。
- 播放走服务端反代 `/live/hls?url=<频道地址>`：只放行频道表内的 URL（防 SSRF），跟随上游 3xx
  跳转（最多 5 次，每跳复查 DNS/公网地址），并把 m3u8 里的相对分片 / KEY / MAP 地址改写成带 HMAC 签名的绝对代理地址，
  这样第三方源用相对路径也能正常播。签名密钥必须用环境变量 `LIVE_PROXY_SECRET` 固定（跨重启有效）；未设置时服务拒绝启动。
- 相关接口：`GET /api/v1/live/channels?group=央视&keyword=CCTV&limit=3000` 看频道表；
  `POST /api/v1/live/refresh` 手动强制刷新。
- 说明：很多频道源是第三方公开 m3u8，稳定性取决于上游；个别台播不出来属正常，换一个即可。

## 方案 B：不改镜像（用现有 API 热更新）

如果你用的是预构建镜像、不想改源码，把 `lx-refresh.sh` 放到 NAS 上，在 NAS 的「定时任务 /
计划任务」里设每天跑一次：

```bash
sh /你的路径/lx-refresh.sh
```

脚本拉取 `lx.js` 后 POST 到 `/api/v1/lx/import` —— 这个接口现在强制鉴权：需设置 `ACCESS_TOKEN`，
脚本会读取同目录 `.env` 或环境变量里的 `ACCESS_TOKEN` 并加 `X-Access-Token` 头；接口本身还会
`sandbox.load()` 校验并持久化到 `/data/lx/script.js`，立即生效、不用重启容器。未设置 `ACCESS_TOKEN`
时导入接口返回 503（提示必须先设置 ACCESS_TOKEN）。

## 生产环境镜像标签

compose 默认用 `${IMAGE_TAG:-latest}` / `${SYNC_IMAGE_TAG:-latest}`；生产环境建议在 `.env` 固定
`IMAGE_TAG`（例如 `v1.3.0`）而不是跟随 `latest`，避免上游发布后行为突变，回滚也只需改回旧标签。

> 方案 B 依赖容器里的 `curl` 和 `python3`。若镜像里没有（node:22-alpine 默认没有 python3），
> 用方案 A，或把脚本改成 node 版。

## 验证

```bash
curl http://127.0.0.1:8080/api/v1/health              # version 1.5.0，ready:true，live.channels>0
curl http://127.0.0.1:8080/api/v1/lx/current           # 看 name / sources / hash
curl http://127.0.0.1:8080/api/v1/live/channels | head -c 300   # 看直播频道表
curl http://127.0.0.1:8080/m | head -c 200            # 手机点歌页（上游固定 commit 快照）
curl http://127.0.0.1:8080/metrics | grep maidong_     # Prometheus 指标
cat /vol1/1000/docker/maidong-ktv/data/lx/autofetch.json        # 音源拉取时间、来源 URL、源数量
cat /vol1/1000/docker/maidong-ktv/data/live/channels.json | head -c 300  # 直播缓存
```

手机 `http://NAS_IP:8080/m` 搜一首歌点播，能出播放地址就通了。
电视 `http://NAS_IP:8080/tv` 首页点「📺 直播」，能选台出画面就通了。

## 监控（可选）

服务自带 Prometheus 文本指标 `GET /metrics`（请求数、5xx、慢请求、下载/直播并发、磁盘余量、
音源直链命中/失败、缓存命中/失败重试、直播频道数、批量下载进度、最近备份状态等）。
设了 `ACCESS_TOKEN` 时，抓取用标准 `Authorization: Bearer <token>` 请求头（不需要把 token 放 URL）。
想在 NAS 上配 Prometheus + Grafana 看板与告警，按 [docs/grafana/README.md](docs/grafana/README.md)
抓取配置、导入 `dashboard.json`、加载 `alerts.yml` 即可；本仓库不打包监控容器，不影响现有部署。

## 注意

- 聚合源带试听片段过滤（`minSeconds: 90`）和 Range 探活，解析会比单源慢一点，属于正常。
- 若某些平台播放失败，是聚合源里的子源直链失效，等它周日自动重测即可；急的话换静态备份地址。
- 手动导入仍然可用：POST `/api/v1/lx/import` 会覆盖自动拉取的脚本；下次定时刷新会再覆盖回来。
