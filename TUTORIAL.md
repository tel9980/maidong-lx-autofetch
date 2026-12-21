# maidong-lx-autofetch 使用教程

> 面向「只想让电视能点歌、能看直播」的使用者。全程约 15 分钟。
> 部署细节与全部环境变量见 [README.md](README.md)，本文只讲**照着做**。

## 先记住 3 个名字

| 名字 | 一句话 | 你要做的 |
|---|---|---|
| **maidong-lx**（主服务） | 管点歌、曲库、直播 | 装一次，之后不用管 |
| **cloud189-sync**（搬运工） | 每天把云盘里的歌搬进主服务 | 装一次 + 扫码登录一次 |
| **电视 / 手机** | 打开网址就能用 | 记住两个网址 |

它们的关系：

```
天翼云盘 →(cloud189-sync 每天拉取)→ 共享卷 music/ + data/ → maidong-lx 主服务 → 电视 / 手机
```

**云盘不直接对电视可见**，电视只认主服务的 HTTP 地址。这一点搞混是最常见的排障弯路。

---

## 第 0 步：准备

1. 一台小主机 / NAS，已装 Docker 和 Dockge。
2. 电视、手机、主机在**同一个局域网**（都是 `192.168.x.x`）。手机一定连同一个 WiFi，**别开流量**。
3. 查主机 IP：Dockge 里点主服务容器的 **Terminal**，执行：

   ```bash
   hostname -I
   ```

   记下类似 `192.168.2.23` 的地址。下文凡写「主机IP」就换成它。

4. 生成签名密钥（后面要用）：

   ```bash
   openssl rand -hex 16
   ```

   把输出的一串十六进制字符记下来，填到 `LIVE_PROXY_SECRET`。**留空或沿用占位值，服务会拒绝启动**。

---

## 第 1 步：部署主服务（只做一次）

1. Dockge → **+ New Stack**，名字随便填，比如 `maidong`。
2. 把本仓库 `docker-compose.yml` 的**全部内容**复制进 Compose 输入框。
3. 设置环境变量 `LIVE_PROXY_SECRET` 为第 0 步生成的随机串。
4. **建议**：把 compose 末尾 `volumes` 三行开头的 `./` 改成绝对路径，避免以后换 Stack 目录时数据指错地方：

   ```yaml
   volumes:
     - /vol1/1000/docker/maidong/music:/music
     - /vol1/1000/docker/maidong/data:/data
     - /vol1/1000/docker/maidong/mv:/mv
   ```

   路径按你自己实际的改；不知道就先在主机上建好 `maidong/music`、`maidong/data`、`maidong/mv` 三个文件夹。

5. 点 **Deploy**，等容器变绿色。
6. 验证：浏览器打开 `http://主机IP:8080/api/v1/health`，看到 `"ready": true` 就成功了。

> 不用 Docker 一键脚本的方式：把仓库拉到 NAS，执行 `./setup.sh`（自动生成 `.env`、随机密钥、建目录、启动）；`./setup.sh --no-start` 只准备不启动。

---

## 第 2 步：电视和手机打开（每天就用这两个网址）

| 设备 | 浏览器打开 | 用来干嘛 |
|---|---|---|
| 电视 | `http://主机IP:8080/tv` | 看直播、点歌、放 MV |
| 手机 | `http://主机IP:8080/m` | 点歌、导入曲库 |

举例：主机 IP 是 `192.168.2.23`，电视就开 `http://192.168.2.23:8080/tv`。

- 电视首页有两张卡片：「🎵 K歌」和「📺 直播」，遥控器选，回车进入。
- 直播点进去就能选台，央视 / 卫视 / 地方台都有，**这一步不用额外设置**。
- 直播播放失败会自动在当前列表顺延换台（最多 3 次），个别台播不出来是第三方源不稳定，换一个即可。

### 电视装 APK（可选，老人更省心）

不想让老人记网址：给电视装「麦动KTV TV」APK。开机选「自动搜索局域网」会自动找到主机，全屏、遥控器方向键、屏幕常亮都处理好了；遥控器「菜单 / 设置」键可随时回到服务器地址设置页。

下载：打开本仓库 [Releases](https://github.com/tel9980/maidong-lx-autofetch/releases/tag/tv-apk-latest)，下载 `maidong-ktv-tv.apk`，拷到 U 盘插电视安装（电视需允许「未知来源」）。装好后服务端更新不用重装 APK。

没有 U 盘：电视打开「开发者选项 → USB 调试 / ADB 调试」，手机和电视连同一个 Wi-Fi，用支持无线 ADB 的工具连 `IP:5555` 安装，装完关掉 ADB 开关。

### 开机自动恢复（装好后就不用管了）

- 两个容器都是 `restart: unless-stopped`：小主机断电、重启、进程崩了，都会自己起来。
- 还需 **Docker 服务本身开机自启**：普通 Linux 主机跑 `./setup.sh` 会自动 `systemctl enable docker`；NAS 的 Docker 套件一般自带，不用管。
- 电视端保存了地址：小主机重启时电视会停在「小主机正在启动，请稍候…」**自动重连**，不会弹回设置页、不会丢地址。老人什么都不用做。

> 给家里老人看的一页纸：[docs/老人使用说明.md](docs/老人使用说明.md)，可打印贴电视旁。

---

## 第 3 步（可选）：把天翼云盘的歌接进来

不接也能用（点歌时服务会自己上网找歌）；接上后歌更多、播得更快，还能把 10T 用起来。

搬运工已经和主服务写在**同一份 compose** 里，Deploy 时就一起起来了，不用另建 Stack。

1. **扫码登录一次**：点 `cloud189-sync` 容器的 **Terminal**，执行：

   ```bash
   cloud189 --config /config/config.json qrlogin
   ```

   用浏览器打开打印出的链接扫码，确认生成了 `/config/config.json`：

   ```bash
   docker exec cloud189-sync ls -l /config/config.json
   ```

2. 在云盘建两个文件夹：
   - 歌曲放 `/K歌歌曲`
   - 音源放 `/ktv-data`

   （可用 `.env` 里的 `CLOUD_SONGS_DIR` / `CLOUD_DATA_DIR` 改）

3. 想立刻搬一次：

   ```bash
   docker exec cloud189-sync python3 /app/sync.py
   ```

   不接云盘：把 compose 里 `cloud189-sync` 整段删掉即可。

> ⚠️ `cloud189-config/` 存登录凭证，已在 `.gitignore` 排除，**不要提交或外传**。登录过期时同步会失败并触发通知，重新扫码即可。

---

## 第 4 步：让新歌出现在电视上（最容易卡住的一步）

电视端和手机端**没有「刷新曲库」按钮**——列表是每次进入分页页时实时读服务端的，状态每 15 秒自动刷新。所以「刷新」的实际动作是：**手机导入一次 muse.db + 电视重新进一次曲库页**。

按你放的文件类型对号入座：

### 情况 A：放的是 `.ts` MV（走曲库目录，推荐）

1. 把一个叫 `muse.db` 的文件放进云盘 `/ktv-data`（手机天翼云盘 App 里能从「我的 K 歌」导出），同步会自动拉下来。
2. 手机打开 `http://主机IP:8080/m` → 曲库页 → 点「**导入 muse.db**」，服务端解析出 `bulk-catalog.json`。
3. 回到电视 `/tv` → 服务器曲库页，新歌就在列表里了。
4. 以后**只加歌不改 muse.db**：同步完 `.ts` 后，服务端按文件名比对是实时的，**重新进一次曲库页即可**，不用重新导入。

文件名二选一（都能对上号，混用也行）：
- ① `编号.ts`，如 `1234567890.ts`（muse.db 里的原文件名，与手机缓存同名）；
- ② `歌手 - 歌名.ts`（批量下载器的落盘名）。

放对位置：云盘 `/K歌歌曲/` → 容器 `/music/`，`/K歌歌曲/ts/` → `/music/ts/`。

### 情况 B：放的是普通音频（`.mp3` / `.flac`）

这类文件同步进 `/music` **不会进「服务器曲库」列表**。用法是：电视 / 手机正常点歌 → 服务端解析直链 → 命中同名本地文件就直接从主机播放。也就是**靠「点过一次歌后被自动登记进缓存」入库**，不用导入。

### 快速自检

同步完在浏览器里开：

| 地址 | 看什么 |
|---|---|
| `http://主机IP:8080/api/v1/library/status` | `cached`（已登记曲目数）、`pending`（待缓存） |
| `http://主机IP:8080/api/v1/library/ts?page=1&pageSize=10` | `total` 是否包含你新加的 `.ts`；`total=0` 说明还没导入 muse.db 或文件名对不上 |
| `http://主机IP:8080/api/v1/bulk/status` | `catalog`（目录条目数），为 0 就是还没导入 muse.db |

---

## 日常使用

### 点歌与切歌

- 手机 `/m` 搜歌 → 点播，电视端队列**几乎立刻出现**（SSE 推送，断线自动退回 5 秒轮询）。
- 队列支持调序：电视端「置顶」用的是 `/api/v1/queue/move`，不是删了重加。
- 播放次数与收藏存到 `data/prefs.json`，多台设备共享，清浏览器数据也不丢。

### 看直播

- 首页「📺 直播」→ 顶部选分组，中间选台（每页 20 个），左侧小窗播放。
- 顶部支持按名称 / 分组实时筛选（输入防抖，不丢遥控器焦点）。
- 返回主页自动停播。

### 手机扫码点歌

电视端点歌弹窗里会显示真二维码（内置零依赖 QR 生成器），手机扫码直接进 `/m`。

---

## 进阶设置

### 开启访问鉴权（放公网 / 共享网络时必做）

在 `.env` 设置 `ACCESS_TOKEN` 后，电视 / 手机 / API / 流都要鉴权。

**推荐登录方式**：浏览器打开 `http://主机IP:8080/login`，在表单里输入 token。服务端只回写 HttpOnly
cookie 并自动跳到电视端，token 不进地址栏、浏览器历史或代理日志（登录页与跳转都带
`Cache-Control: no-store`）。

旧的 `?token=` 用法仍兼容，但校验通过后会 302 到去掉 token 的干净 URL，避免 token 长期留在地址栏；
API 客户端仍可用 `X-Access-Token` 请求头。

> ⚠️ 局域网使用默认不用开鉴权。开了之后不要在共享电脑上直接粘带 token 的 URL。

### 限制本地缓存（小主机只当缓存用）

设 `CACHE_MAX_GB`（如 `20`），歌曲缓存 + MV 合计超上限就按「最久没唱」淘汰本地文件，云盘原件与在线音源不受影响，下次点歌自动重新缓存。

淘汰的文件会记到 `data/evicted.json`，`cloud189-sync` 同步时跳过它们——不会出现「今晚删、明晚又拉回来」。重新点歌落盘后记录自动解除。开关 `SYNC_RESPECT_EVICTED`（默认开，`0` 关闭）。

### 自动备份

默认每 24 小时备份到 `data/backup/<时间戳>/`，保留 3 份（可用 `BACKUP_ENABLED=0` 关闭，`BACKUP_KEEP` 改份数）。设 `BACKUP_DEST`（如 `/backup`）可让每次备份同时写两份。

**需要手动备份的只有**：`data/`、`cloud189-config/`。`music/`、`mv/` 不用备，云盘里有源。

### 同步失败提醒

在 `.env` 填 `SYNC_WEBHOOK_URL`（企业微信 / 钉钉 / 飞书机器人 webhook），同步结果自动推送；失败必发，成功默认也发，设 `SYNC_WEBHOOK_ON_SUCCESS=0` 可只发失败。登录过期这类静默失败也能第一时间知道。

---

## 命令速查

| 想做的事 | 命令 |
|---|---|
| 查主机 IP | `hostname -I` |
| 看服务健康 | 浏览器开 `http://主机IP:8080/api/v1/health` |
| 登录（开启鉴权后） | 浏览器开 `http://主机IP:8080/login`，表单输入 token |
| 看就绪状态 | `http://主机IP:8080/api/v1/health/ready`（503 = 未就绪） |
| 看直播频道表 | `http://主机IP:8080/api/v1/live/channels` |
| 强制刷新直播源 | POST `http://主机IP:8080/api/v1/live/refresh` |
| 看当前音源 | `http://主机IP:8080/api/v1/lx/current` |
| 云盘扫码登录 | `docker exec -it cloud189-sync cloud189 --config /config/config.json qrlogin` |
| 立刻同步一次 | `docker exec cloud189-sync python3 /app/sync.py` |
| 只看不下载 | `docker exec -e DRY_RUN=1 cloud189-sync python3 /app/sync.py` |
| 看同步日志 | `docker exec cloud189-sync tail -f /var/log/sync.log` |
| 看同步状态 | `http://主机IP:8080/api/v1/health` 的 `sync` 字段 |
| 看监控指标 | `http://主机IP:8080/metrics`（Prometheus 文本） |
| 检查上游更新 | `sh check-upstream.sh` |

---

## 出问题了

| 现象 | 多半是 | 怎么办 |
|---|---|---|
| 网页打不开 | IP 写错 / 容器没起来 / 端口不对 | 重查 `hostname -I`；看容器是不是绿色；确认地址里有 `:8080` |
| 手机连不上但电视能连 | 手机用了流量 | 手机连同一个 WiFi |
| 电视搜不到歌 | 还没导入 muse.db | 按「第 4 步 · 情况 A」导入一次 |
| 云盘的歌没出现 | 没扫码 / 没同步 / 目录放错 | 看 `docker logs cloud189-sync`，手动跑一次 `sync.py`；确认歌曲在云盘 `/K歌歌曲` |
| 直播个别台播不出 | 第三方源不稳定 | 正常的，换一个台即可 |
| 服务拒绝启动 | `LIVE_PROXY_SECRET` 没设或还是占位值 | 用 `openssl rand -hex 16` 生成后重设 |
| 同步一直失败 | 云盘登录过期 | 重新扫码登录一次 |

---

## 安全提醒

1. `LIVE_PROXY_SECRET` 必须随机生成，别用默认值；它是直播反代签名密钥。
2. 服务默认监听 8080，**不要把裸服务直接暴露到公网**。要异地访问，用反向代理加 HTTPS，并开启 `ACCESS_TOKEN`。
3. `cloud189-config/` 是云盘凭证，**不要提交、不要外传**。
4. 优先用 `/login` 表单登录，别在地址栏直接粘 `?token=`；旧用法虽兼容，但仍有短暂暴露风险。

> 更多配置项与原理说明见 [README.md](README.md)；优化建议见 [OPTIMIZATION.md](OPTIMIZATION.md)。
