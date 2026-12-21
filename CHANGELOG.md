# 更新日志（Changelog）

记录本仓库相对上游 `maidong-ktv` 的补丁与部署层的变更。上游源码的变更见上游仓库；
本仓库锁定的上游版本见 `Dockerfile` 中的 `UPSTREAM_COMMIT`。

格式参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)。

## [Unreleased]

## [1.5.0] - 2026-12-21

### Added
- `src/fatal-guard.js` + `flushCriticalState()`：未捕获异常/未处理 rejection 先落盘点歌队列、收藏、
  曲库索引、计数与批量进度（3s 超时兜底）再退出；10 分钟内异常超 5 次才退出，避免启动即崩时重启死循环。
- `scripts/with-upstream.sh`：本地与 CI 共用「按 Dockerfile 锁定 commit 补齐上游文件」逻辑，
  `docker.yml` 的 Node 单测步骤改为调用该脚本，本地 `npm test` 前可同样补齐。
- `/metrics` 指标扩充到 30+：音源直链命中/失败（muse / 酷我 / lx）、`/stream` 缓存命中/未命中、
  缓存下载失败与重试、失败待重试歌曲数、直播频道数与刷新失败次数、批量下载进度、最近一次备份是否成功；
  备份失败也会触发 `ALERT_WEBHOOK`。
- 新增单测：`test/dockerfile-deps.test.js`（Dockerfile COPY 依赖闭包校验）、
  `test/auth-hardening.test.js`（`safeEqual` / Bearer / 登录限速）、`test/cache.test.js`（索引、等待队列、失败重试计数）、
  `test/bulk-control.test.js`（start 校验、scan/mv 模式、stop 中止、重启状态复位）。Node 单测共 134 项。
- `src/db-backup.js` + `test/db-backup.test.js`（6 项）：SQLite WAL 模式下用 `VACUUM INTO` 生成一致性快照，
  修复 `backupData()` 直接 copyFile 会漏未 checkpoint 数据的问题；`test/grafana-config.test.js`（6 项）
  校验看板/告警指标名与 `/metrics` 对齐；`test/url-safety.test.js`（12 项）、`test/lx-sandbox.test.js`（13 项）、
  `test/vendor-ktv-api.test.js`（12 项）补齐三个安全模块的单测。本轮 Node 单测共 115 项。
- APK 正式签名支持：CI 从 GitHub Secrets 解出 release keystore 构建已签名 release 变体，未配置时回退 debug。
- `web-tv/assets/lyric.js` + `app.js` 逐字歌词：QRC/YRC 内嵌字级时间戳逐字高亮，普通 LRC 按字数均分近似，rAF 平滑重绘。
- `web-tv/assets/vocal.js` + `app.js` 原唱/伴奏即时切换：Web Audio 中置人声抵消（L-R），MV 模式自动禁用并提示。
- **客人限时邀请**：`src/auth.js` 新增 HMAC 签名短期 token（g.<expiry>.<sig>）+ 独立 `md_guest` cookie + 搜索/点歌白名单；
  `src/routes/system.js` 新增 `POST /api/v1/guest/invite`（仅管理员可签发）与 `GET` 校验查询；
  电视端扫码弹窗新增时长选择与邀请二维码。敏感管理接口对客人一律 403。
- `test/guest.test.js`（5 项）、`test/lyric.test.js`（6 项）、`test/vocal.test.js`（2 项）：共 13 个纯函数单测。
- `src/routes/{live,system,library,queue}.js`：把 30+ 个 `/api/v1/*` 路由从 `server.js` 按域拆出，
  依赖经 `apiCtx` 显式注入。
- `test/routes.test.js`：7 个路由级单测（匹配、参数钳制、prefs 冲突、鉴权拒绝、404 兜底）。
- `docs/grafana/`：Grafana 看板 JSON（`maidong-ktv`）、Prometheus 告警规则与接入说明。
- `LICENSE`：分层授权声明——本仓库原创部分采用 MIT；上游代码授权状态不明，不主张 MIT。
- `upgrade-upstream.sh`：上游升级助手，预览补丁冲突后可选更新 `Dockerfile` 的锁定 commit。
- `config-check.sh`：提交前一致性检查（补丁源文件、上游版本、CI 配置、必需密钥、文档版本号）。
- `CHANGELOG.md` / `CONTRIBUTING.md`：变更记录与贡献指南。
- `GET/POST /login` 一次性登录页：表单提交 token，服务端只回写 HttpOnly cookie 并 302 到干净 URL，
  token 不进地址栏、浏览器历史或代理日志。
- `test/auth-login.test.js`：登录页、错误 token、302 清洗与 cookie 属性的回归测试。
- `docs/老人使用说明.md`：给家里老人看的一页纸（每天两步 + 出问题怎么办），README / TUTORIAL 已链接；
  并补充「小主机坏了怎么办」备用节——用电视上已有的 TVBox 填 `https://hy.663.de5.net/live.txt` 直接看电视。

### Fixed
- `/login` 无失败限速：按 IP 固定窗口计数（`LOGIN_MAX_FAILS`，默认 10 次 / 5 分钟），超限返回 429 +
  `Retry-After` 并触发 `ALERT_WEBHOOK` 告警；登录成功清零。
- 访问 token 比较非恒定时间：`src/auth.js` 新增 `safeEqual()`，`/login`、`authorize`、系统路由的
  `ACCESS_TOKEN` 比较全部改用 `timingSafeEqual`（长度不同直接判不等）。
- SSRF 校验与连接间的 DNS rebinding 时间窗：`assertPublicUrl()` 校验域名后 `lib.request({hostname})` 会二次解析，
  两次之间域名可 rebinding 到私网。新增 `safeRequestTarget()` 钉住已校验 IP，代理缓存与直播反代两处请求点改用它。
- 版本号三处硬编码漂移：`server.js` 改从 `package.json` 读版本，`docker.yml` 同步，`config-check.sh` 加校验。
- `bulk.js` 的 `_saveState()` 空 catch 静默吞进度写失败：加 60s 节流错误日志。
- `CHANGELOG.md` 的 `[Unreleased]` 重复 `### Fixed` 标题；`docs/grafana/README.md` 的指标名写全为 `maidong_cache_max_bytes`。
- 电视端（`MainActivity.kt`）小主机重启后不再弹回设置页、不再删除已保存地址：
  启动时连不上会显示「小主机正在启动，请稍候…」并每 3 秒自动重试，起来后自动加载；
  播放中断线也走同一自动重连流程。遥控器「菜单」键仍可随时改地址。
- `setup.sh` 在 systemd 主机上自动 `systemctl enable docker`（容器 restart 策略只管容器，
  Docker 服务本身开机自启是另一回事）；NAS 无 systemd 时安全跳过。
- 遥控器弹窗返回键语义错乱：`web-tv/assets/app.js` 新增 `mdBack()` 统一入口（弹窗 > 子页），
  APK `MainActivity.kt` 通过 `mdBridge.onModal()` 同步弹窗状态，返回键优先关弹窗，不再误退出应用。
- 列表刷新/切页焦点丢失：`app.js` 新增 `withFocusRestore()`，歌曲行用 `songId|title`、直播行用频道 URL
  作为 `data-fkey`，重建后按身份恢复焦点；可见性判断改用 `getBoundingClientRect` + computed style，
  覆盖 `position:fixed` 元素。
- 直播失败态太弱：直播页新增 `#liveStatus` 缓冲/失败提示条，播放时显示「缓冲中」，`playing/canplay` 后清除，
  自动换台与最终失败分别显示中文提示。
- 所有 API 请求加 8s 超时（`fetchTimeout` + `AbortController`），NAS 卡住时不再永久停在「加载中」。
- 回环地址鉴权在 host 网反代下失效：`src/auth.js` 的 `isLoopback()` 对带 `x-forwarded-for` / `x-real-ip` /
  `forwarded` 头的请求不再豁免（fail-closed），避免反代把公网请求伪装成本机。
- 同尺寸污染文件永不纠正：`cloud189-sync/sync.py` 新增独立 SHA256 清单，本地文件同尺寸但哈希变化时触发重下，
  下载内容哈希不符则保留 `.part` 不覆盖正式文件；远端合法换源（尺寸变化）与本地文件缺失时放行新内容，
  不会被旧哈希卡住。
- 直播源整批替换无防护：`src/live-source.js` 新增 `looksCorrupt()`，频道数骤降（<旧 60%）或域名集合
  Jaccard 重合度 <20% 时拒绝替换、保留旧数据且不写缓存；可选 `LIVE_TRUSTED_HOSTS` 白名单。
- `test/live-source.test.js`（7 项）、`test/auth-module.test.js` 增回环代理头回归测试、
  `cloud189-sync/test_sync.py` 增哈希与换源回归测试。
- `README.md` 验证命令中的陈旧版本号（原写 1.2.0，与 `server.js` 的 1.4.5 不符）。
- 访问 token 经 URL query 传递导致的凭据泄漏路径（见上方 `/login`）。

### Changed
- 鉴权新增标准 `Authorization: Bearer <token>` 请求头（`suppliedToken` 同步支持；`X-Access-Token`、
  `?token=`、cookie 继续兼容）；`docs/grafana/README.md` 的 Prometheus 抓取示例从 `params: token:`
  改为 `authorization: { type: Bearer, credentials: ... }`，避免 token 留在 URL 与访问日志里。
- 静态资源 gzip 结果增加内存 LRU 缓存（`STATIC_GZIP_CACHE_MB`，默认 32；`STATIC_GZIP_CACHE_ENTRIES`，默认 200），
  同一文件重复请求不再同步 `gzipSync` 阻塞事件循环；HTML 的 ETag 追加版本号，发版后自动失效。
- 所有 HTTP 响应加安全头：`X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、
  `Referrer-Policy: no-referrer`、`Content-Security-Policy: frame-ancestors 'self'`；CORS `Allow-Headers` 加入 `Authorization`。
- `server.js` 只保留启动装配与 `handleApi` 分发；`prefsUpdatedAt` 改为 `prefsState.updatedAt` 对象引用。
- Dockerfile 补 `COPY src/routes/`；CI 语法检查覆盖 `src/routes/*.js`。
- 文档中的鉴权用法改为优先 `/login`；旧的 `?token=` 仍兼容，但校验通过后 302 到去掉 token 的干净 URL。
- CI 不再硬编码上游 commit，改为从 `Dockerfile` 读取，避免与镜像构建锁定版本不一致。
- `.env.example` 的 `ACCESS_TOKEN` 注释同步为 `/login` 用法。
- `OPTIMIZATION.md` 标注已修复/已处理的项，并记录上游无许可证的核对结果。

## [1.4.5] - 2026-12-20

### Fixed
- 被本地缓存上限淘汰的文件不再被天翼云盘同步拉回（`data/evicted.json` + `SYNC_RESPECT_EVICTED`）。

## [1.4.4] - 2026-12-20

### Added
- 本地缓存上限与 LRU 淘汰（`CACHE_MAX_GB`），超出后按「最久没唱」清理本地文件，云盘原件不受影响。

## 安全与稳定性修复（2026-12-20，未单独标版本号）

### Fixed
- 15 项安全与稳定性修复：SSRF 防护、强制签名密钥、访问鉴权、健康探针等。
- CI 的 compose 校验步骤注入临时 `LIVE_PROXY_SECRET`（必填密钥引入后的连锁修复）。

## [1.4.3] - 2026-12-19

### Added
- SSE 队列推送、队列调序、收藏上云、Range 拖动、gzip、上游缓存、备份双落点、扫码点歌、一键部署。

### Changed
- `cloud189-sync` 与主服务合并为同一份 `docker-compose.yml`，Dockge 一个 Stack 搞定。

## [1.4.2] - 2026-12-19

### Added
- 下载优先级、重试、健康检查、备份、Prometheus 指标等稳定性与效率增强。

## [1.4.1] - 2026-12-19

### Fixed
- 稳定性与效率优化。

## [1.4.0] - 2026-12-19

### Changed
- 稳定性与性能优化（12 项）。

## [1.3.0] - 2026-12-19

### Changed
- 同步稳定性与部署体验优化（16 项）。

## 更早（2026-12-19 及以前）

- 天翼云盘方案改为 Docker 同步容器（`cloud189` CLI + 共享卷），移除旧的 NAS 挂载脚本。
- README 补充 Dockge 部署、云盘目录结构、曲库刷新机制与常见问题排查。
- 加入 `android-tv` 源码与自动编译发布 APK 的 Actions。
- 音源自动拉取 + 电视直播（对接 `tel9980/LunaTV-config`）。
