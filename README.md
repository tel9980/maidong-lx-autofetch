# maidong-ktv 音源自动拉取 + 电视直播（对接 tel9980/LunaTV-config）

让 [Mrtangji/maidong-ktv](https://github.com/Mrtangji/maidong-ktv) 服务端启动时自己拉取
[tel9980/LunaTV-config](https://github.com/tel9980/LunaTV-config) 每周更新的 `lx.js` 和 `live.m3u`，
不再需要手动粘贴脚本。音源拉取后校验通过才替换（失败保留现有）；直播订阅解析成频道表，电视端多一个「📺 直播」入口。

## 快速开始：Docker 镜像（推荐，NAS 上直接 pull）

本仓库已配好 GitHub Actions，每次 push 自动构建镜像推到 GHCR。NAS 上不用自己构建：

```bash
docker pull ghcr.io/tel9980/maidong-lx-autofetch:latest
docker login ghcr.io -u <你的GitHub用户名>   # 私有仓库需要先登录，token 在 GitHub Settings → Developer settings → PAT（包读权限）
```

把本仓库的 `docker-compose.yml` 放到 NAS 上，改一下 `LIVE_PROXY_SECRET`（用 `openssl rand -hex 16` 生成），然后：

```bash
docker compose up -d
```

镜像里已包含上游完整源码（`server.js` + `src/` + `web/`）+ 本仓库补丁（音源自拉、直播、K 歌/直播优化），
上游版本锁定在固定 commit（`3c7b4c853`），可复现。构建方式见 `Dockerfile`（多阶段：clone 上游 → 补丁覆盖）。

> 想本地自行构建也可以：`docker compose build`（把 compose 里的 `image:` 换成 `build: .`），
> 需要本机有 git + ffmpeg（Dockerfile 会自动装）。

## 本版优化（v1.2.0+）

- **K 歌**：酷我直链加 3 分钟 TTL 缓存 + inflight 去重，同一首歌并发点歌不会重复打酷我接口；
   过期缓存每 10 分钟自动清理，避免长期运行内存只增不减；
   `/api/v1/health` 增加直播频道数 / 拉取时间 / 音源状态 / uptime / 缓存条目数 / 命中率 / 队列长度，方便排查。
- **直播**：频道列表支持按名称/分组实时筛选（输入防抖，不丢遥控器焦点）；播放失败自动在当前列表顺延换台（最多 3 次）。
- **音源自拉**：拉取/校验失败后指数退避快速重试（30s→1m→2m→4m，`LX_RETRY_MAX` 控制，默认 4 次），
  不再死等 24 小时定时刷新；成功后计数归零。
- **访问鉴权（可选）**：设置 `ACCESS_TOKEN` 后，电视/手机/API/流都要在 URL 带 `?token=` 或请求头带
  `X-Access-Token`；本地回环与 UDP 发现不受影响。默认关闭，局域网不必开。
- **上游更新检查**：`sh check-upstream.sh` 一键对比锁定的上游 commit 与最新 commit，提示是否该升级。
- **天翼云盘同步**：独立 `cloud189-sync` 容器把云盘增量拉进共享卷（详见下方「天翼云盘」一节）。

### 可选环境变量（都设了才有对应行为，默认不影响现有部署）

| 变量 | 作用 | 默认 |
|---|---|---|
| `ACCESS_TOKEN` | 打开 HTTP 访问鉴权 | 空（关闭） |
| `LX_RETRY_MAX` | 音源拉取失败指数退避重试次数 | `4` |
| `LIVE_PROXY_SECRET` | 固定直播反代签名密钥（建议部署前设随机值） | 每次启动随机 |

电视端用法：开启鉴权后，用 `http://NAS_IP:8080/tv?token=你的token` 打开一次，页面会把 token
记到 localStorage，之后播放/换台/API 自动带上，不用每次输。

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

> **Dockge 用户**：下面所有 `docker compose ...` 命令，在 Dockge 里等价操作是——
> **新建 Stack → 把 `docker-compose.cloud189.yml` 整段粘进 Compose 框 → Deploy**。
> 扫码登录那步：容器起来后点容器的 **Terminal** 按钮，执行
> `cloud189 --config /config/config.json qrlogin`，把打印出的链接用浏览器打开扫码。
> 登录后回到 Stack 编辑页删掉 `command` 那行 → Save & Update 即恢复定时同步。
> 卷路径 `./music`、`./data` 要和 maidong-lx 那个 Stack 指向**同一个宿主机目录**
> （Dockge 各 stack 的相对路径基准不同，务必填绝对路径如 `/vol1/1000/docker/maidong-ktv/music`，
> 否则两个容器看到的不是同一份数据）。

1. 打开 `docker-compose.cloud189.yml`，把注释里的登录 command 临时启用（或直接按文件顶部说明操作）：

   ```bash
   # 临时改成登录模式
   # command: ["sh", "-c", "cloud189 --config /config/config.json qrlogin; sleep 3600"]
   docker compose -f docker-compose.cloud189.yml up -d
   docker logs cloud189-sync        # 打印二维码链接，浏览器打开扫码登录
   docker exec cloud189-sync ls -l /config/config.json   # 确认凭证已生成
   ```

2. 把 `command` 那行删掉（恢复默认定时同步），重建：

   ```bash
   docker compose -f docker-compose.cloud189.yml up -d --force-recreate
   ```

3. 按下面「云盘目录结构」在云盘建好目录（歌曲放 `/K歌歌曲`、音源放 `/ktv-data`，可用 `CLOUD_SONGS_DIR` / `CLOUD_DATA_DIR` 改）。

### 日常用法

```bash
docker exec cloud189-sync python3 /app/sync.py           # 立即手动同步一次
docker exec -e DRY_RUN=1 cloud189-sync python3 /app/sync.py  # 只看不下载
docker exec cloud189-sync tail -f /var/log/sync.log      # 看定时任务日志
```

默认每天 03:00（北京时间）同步，改 `CRON` 环境变量即可。同步只补本地缺失的文件（`OVERWRITE=0`），
不覆盖服务端已加工的曲库；要大小不一致就重下设 `OVERWRITE=1`。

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

## 方案 A：手动改服务端源码（不用镜像）

1. 把本目录的 `server.js` **直接覆盖** 你服务端项目根目录的 `server.js`（已改好，版本号 1.2.0，
   含音源自动拉取 + 直播支持，从上游 master 生成并通过 `node --check`）。原始文件另存为 `server.js.bak-autofetch`。
2. 把 `src/lx-autofetch.js` 和 `src/live-source.js` 复制到你服务端项目的 `src/` 目录。
   把 `web/tv/index.html`（本目录的 `tv.html`）复制到服务端项目的 `web/tv/index.html`（电视端直播入口）。

   > 若你想自己打补丁而不用现成文件：`python3 patch_server.py /你的路径/maidong-ktv/server.js`
   > （幂等，会自动备份）。版本号改成 1.2.0 是为了在 `/api/v1/health` 里确认新代码生效。
3. 在 `docker-compose.nas.yml` 的 `environment:` 里加：

   ```yaml
   - LX_SOURCE_URL=https://raw.githubusercontent.com/tel9980/LunaTV-config/main/lx.js,https://hy.663.de5.net/lx/lx.js
   - LX_REFRESH_HOURS=24
   - LIVE_SOURCE_URL=https://raw.githubusercontent.com/tel9980/LunaTV-config/main/live.m3u,https://hy.663.de5.net/live.m3u
   - LIVE_REFRESH_HOURS=24
   - LIVE_PROXY_SECRET=换成一个随机字符串          # 固定反代签名密钥，避免重启后签名失效（可选但推荐）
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
  跳转（最多 5 次），并把 m3u8 里的相对分片 / KEY / MAP 地址改写成带 HMAC 签名的绝对代理地址，
  这样第三方源用相对路径也能正常播。签名密钥可用环境变量 `LIVE_PROXY_SECRET` 固定（跨重启有效），
  不设则每次启动随机生成。
- 相关接口：`GET /api/v1/live/channels?group=央视&keyword=CCTV&limit=3000` 看频道表；
  `POST /api/v1/live/refresh` 手动强制刷新。
- 说明：很多频道源是第三方公开 m3u8，稳定性取决于上游；个别台播不出来属正常，换一个即可。

## 方案 B：不改镜像（用现有 API 热更新）

如果你用的是预构建镜像、不想改源码，把 `lx-refresh.sh` 放到 NAS 上，在 NAS 的「定时任务 /
计划任务」里设每天跑一次：

```bash
sh /你的路径/lx-refresh.sh
```

脚本拉取 `lx.js` 后 POST 到 `/api/v1/lx/import` —— 这个接口本身就会 `sandbox.load()` 校验并
持久化到 `/data/lx/script.js`，立即生效、不用重启容器。

> 方案 B 依赖容器里的 `curl` 和 `python3`。若镜像里没有（node:22-alpine 默认没有 python3），
> 用方案 A，或把脚本改成 node 版。

## 验证

```bash
curl http://127.0.0.1:8080/api/v1/health              # version 1.2.0，ready:true，live.channels>0
curl http://127.0.0.1:8080/api/v1/lx/current           # 看 name / sources / hash
curl http://127.0.0.1:8080/api/v1/live/channels | head -c 300   # 看直播频道表
cat /vol1/1000/docker/maidong-ktv/data/lx/autofetch.json        # 音源拉取时间、来源 URL、源数量
cat /vol1/1000/docker/maidong-ktv/data/live/channels.json | head -c 300  # 直播缓存
```

手机 `http://NAS_IP:8080/m` 搜一首歌点播，能出播放地址就通了。
电视 `http://NAS_IP:8080/tv` 首页点「📺 直播」，能选台出画面就通了。

## 注意

- 聚合源带试听片段过滤（`minSeconds: 90`）和 Range 探活，解析会比单源慢一点，属于正常。
- 若某些平台播放失败，是聚合源里的子源直链失效，等它周日自动重测即可；急的话换静态备份地址。
- 手动导入仍然可用：POST `/api/v1/lx/import` 会覆盖自动拉取的脚本；下次定时刷新会再覆盖回来。
