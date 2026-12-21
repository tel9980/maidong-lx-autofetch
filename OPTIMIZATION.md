# maidong-lx-autofetch 优化空间分析

> 基于当前仓库（master，`v1.4.5`）的源码、CI 与文档逐项审查。每条都给出**现状 → 问题 → 建议 → 收益**，并附文件定位，方便直接动手，不是泛泛的「加个 CI 就好」。

## 总览

| 优先级 | 条目 | 类型 |
|---|---|---|
| 高 | README 验证命令的版本号与代码不一致 | 文档 bug（已在本提交修正） |
| 高 | 仓库无 LICENSE，授权状态不明 | 法律 / 合规（已在本提交处理） |
| 高 | 访问 token 经 URL query 传递 | 安全（已在本提交修复） |
| 中 | 手机端 `/m` 页面完全依赖上游、无本地补丁 | 可维护性（已在本提交处理：声明边界 + 冒烟） |
| 中 | 上游升级半自动，补丁兼容性靠人肉核对 | 可维护性（已在本提交处理） |
| 中 | `server.js` 单文件 2030 行 / 56 个顶层函数 | 可维护性（已在本提交处理：鉴权 + 路由域拆分） |
| 中 | 配置散落三处，容易不同步 | 一致性（已在本提交处理） |
| 中 | 无独立 CHANGELOG 与贡献指南 | 协作（已在本提交处理） |
| 低 | 公网部署缺安全基线指引 | 文档（已在本提交处理） |
| 低 | 无回滚 / 卸载指引 | 文档（已在本提交处理） |
| 低 | 已有 Prometheus 指标但缺看板示例 | 可观测性（已在本提交处理） |

---

## 高优先级（建议尽快处理）

### 1. README 验证命令的版本号与代码不一致

- **现状**：`README.md:467` 的验证命令注释写 `# version 1.2.0`，但 `package.json` 的 `version` 与 `server.js` 的 `VERSION` 都是 `1.4.5`。README 其余小节标题已更新到 v1.4.5，只有这一处没同步。
- **问题**：新用户按验证命令看到 `1.4.5`，会误以为新代码没生效或部署失败——这是最容易踩的验证陷阱。
- **建议**：改为 `1.4.5`（本提交已修正）；更彻底的做法是验证章节不写死版本号，只说「与 `package.json` 的 version 一致」。
- **收益**：消除误导成本极低的文档 bug。

### 2. 仓库没有 LICENSE（已在本提交处理）

- **现状**：仓库根目录无 `LICENSE` / `LICENSE.md`（`ls LICENSE*` 无结果）。
- **核对结果**：上游 `Mrtangji/maidong-ktv` 同样**没有任何许可证**（无 LICENSE 文件、`package.json` 无 `license` 字段，锁定 commit `3c7b4c853`）。法律上这部分代码默认「保留所有权利」。
- **问题**：不能简单套一个 MIT 了事——那会错误宣称对上游代码有授权；企业用户合规审查仍会卡住。
- **处理**：新增 `LICENSE` 采用**分层声明**：本仓库原创部分（脚本、配置、文档、新增模块、电视端补丁、云盘同步、测试）采用 MIT；上游代码部分如实说明权利归上游作者、需自行联系确认，不主张 MIT 授权。
- **收益**：既给原创部分明确授权，又不掩盖上游授权不明的事实。

### 3. 访问 token 经 URL query 传递（已在本提交修复）

- **现状**：`server.js` 原本从 `?token=` 读取并写 `md_token` cookie（`HttpOnly; SameSite=Lax`，HTTPS 时加 `Secure`）；LX 导入接口同样接受 query token。
- **问题**：首次访问 `?token=xxx` 会残留在浏览器历史、反向代理访问日志、`Referer` 头里。cookie 机制只解决后续子请求，没解决首次入口的暴露。
- **修复**：
  1. 新增一次性登录页 `GET/POST /login`：表单 POST 提交 token，服务端只回写 HttpOnly cookie 并 302 到 `/tv`，token 不进地址栏（登录页与跳转均带 `Cache-Control: no-store`）。
  2. 兼容旧用法：页面入口带 `?token=` 校验通过后，302 到**去掉 token 的干净 URL**（保留其他 query），API / 流请求保持原样不打断。
  3. 新增 `test/auth-login.test.js` 回归测试，覆盖登录页、错误 token、302 清洗与 cookie 属性。
- **收益**：堵住公网部署时最常见的凭据泄漏路径，且老用户的 `?token=` 用法继续可用。

---

## 中优先级（可维护性与协作）

### 4. 手机端 `/m` 页面完全依赖上游，无本地补丁（已在本提交处理）

- **现状**：`server.js:1687` 把 `/m` 指向 `WEB_DIR/m/index.html`；`Dockerfile:28-29` 从上游 `COPY web/ ./web`，本仓库只覆盖 `web/tv/*`（`Dockerfile:38-41`）。也就是说手机端页面 100% 来自上游固定 commit `3c7b4c853...`，本仓库没有任何补丁或测试覆盖。
- **问题**：上游一旦改了手机端结构，服务端路由或本仓库新增的字段（如 `/api/v1/prefs`、`/api/v1/events`）可能与之脱节，而 CI 的冒烟测试只打 `/api/v1/*` 和 `/health`，不验证 `/m` 页面。
- **处理**：选择「声明边界」方案——README 写明 `/m` 来自上游固定 commit `3c7b4c8`、本仓库不补丁；
  `test/smoke.test.js` 加 `GET /m` 返回 200 且正文含「麦动KTV」的断言；CI 在跑测试前从上游快照补齐
  `web/m/index.html`（`.gitignore` 排除该快照，不入库）。Dockerfile 的 `COPY web/ ./web` 仍带入手机页，行为不变。
- **收益**：消除升级时最隐蔽的回归盲区，且不把上游无 LICENSE 的文件复制进本仓库。

### 5. 上游升级半自动，补丁兼容性靠人肉核对（已在本提交处理）

- **现状**：`check-upstream.sh` 只 `git ls-remote` 对比后打印提示；`.github/workflows/upstream-check.yml` 每周一开 issue 提醒；真正升级要手动改 `Dockerfile:12` 的 `ARG UPSTREAM_COMMIT`，再人工核对补丁是否仍适用（`check-upstream.sh:34` 自己也这么写）。
- **问题**：升级是高频维护动作，但完全没有自动化：改 commit、跑测试、生成上游差异、检查补丁冲突全靠人。容易漏跑测试或直接忘记升级。
- **处理**：新增 `upgrade-upstream.sh`：查上游最新 commit（或用 `--commit` 指定），拉取源码后 `git diff`
  列出改动文件、标出与本仓库补丁重叠的文件（`server.js`、`src/*`、`web/tv/*`）；默认只预览，
  加 `--apply` 才更新 `Dockerfile` 的 `UPSTREAM_COMMIT`。CI 同步改为从 `Dockerfile` 读取 commit，
  消除硬编码。测试与构建仍由 CI 在 push 后执行，脚本不自动提交。
- **收益**：把「升级」从高风险人工操作变成可重复流程，且升级只需改一处。

### 6. `server.js` 单文件 2030 行 / 56 个顶层函数（已在本提交处理）

- **现状**：`server.js` 共 2030 行，承载路由分发、鉴权、直播反代、流媒体、音源、健康检查等所有职责；30+ 个 `/api/v1/*` 路由集中定义在 `server.js:704-1076`。虽然已拆出 `src/` 下 12 个模块，但核心仍是大文件。
- **问题**：改动一个路由要在大文件里翻；不同职责互相影响；单测难以 mock（冒烟测试只能起整个进程）。
- **处理（第一步）**：抽 `src/auth.js`（原建议路径 `src/middleware/auth.js`，因现有模块都平铺在 `src/` 而统一为平铺）
  收纳 token 解析、cookie 生成/读取、回环豁免、登录表单与 `/login` 处理、鉴权主流程；
  `server.js` 只保留装配调用。新增 `test/auth-module.test.js` 纯函数回归测试，Dockerfile 补 `COPY src/auth.js`。
  `/login` 行为与 `test/auth-login.test.js` 全部通过，CI 不中断。
- **处理（第二步）**：按域拆 `src/routes/{live,system,library,queue}.js`，30+ 个 `/api/v1/*` 路由从 `server.js`
  全部搬出；依赖通过 `apiCtx` 显式注入，可变状态 `prefsUpdatedAt` 改为 `prefsState.updatedAt` 对象引用
  （避免拆分后值拷贝不同步）；`server.js` 只保留装配与 `handleApi` 分发，未匹配仍由调用方回 404。
  Dockerfile 补 `COPY src/routes/`，CI 语法检查覆盖 `src/routes/*.js`。
- **收益**：路由逻辑可独立 mock 单测（新增 `test/routes.test.js` 7 个用例），改动只影响对应域；
  `server.js` 从 2012 行降到约 1650 行，职责收敛为启动装配。

### 7. 配置散落三处，容易不同步（已在本提交处理）

- **现状**：同一个变量同时出现在 `README.md:236-289` 的三张表、`.env.example`、以及 `docker-compose.yml` 的 environment 映射里。例如 `LIVE_PROXY_SECRET`、`CACHE_MAX_GB`、`SYNC_CRON` 都要改三遍。
- **问题**：新增变量时漏改一处，就会出现「文档说有、compose 没传」或「`.env` 写了、README 查不到」。
- **处理**：新增 `config-check.sh` 并接入 CI：校验 `Dockerfile` 的 `COPY` 源文件齐全、上游 commit 格式正确
  且 CI 不再硬编码、`.env.example` 含必填 `LIVE_PROXY_SECRET`、用户文档无残留陈旧版本号、端口约定一致。
  未逐键比对 README 表格与 compose（那会引入解析复杂度，且键名注释形式多样）。
- **收益**：最容易出问题的几类配置漂移在 CI 阶段就被拦住。

### 8. 无独立 CHANGELOG 与贡献指南（已在本提交处理）

- **现状**：版本记录写在 `README.md:146-234`（「本版优化」小节），没有 `CHANGELOG.md`、没有 `CONTRIBUTING.md`。README 本身已达 481 行 / 34KB。
- **问题**：README 既要教新手部署，又要当变更日志，越写越长；贡献者不知道怎么跑测试、怎么提交补丁、上游补丁怎么维护。
- **处理**：新增 `CHANGELOG.md`（按版本倒序）与 `CONTRIBUTING.md`（本地起服务、补齐上游依赖、跑测试、
  补丁覆盖规则、上游升级流程、授权边界），README 只保留快速上手与链接。
- **收益**：降低新人门槛，README 回归「一页能看懂」。

---

## 低优先级（体验与可观测性）

### 9. 公网部署缺安全基线指引（已在本提交处理）

- **现状**：`ACCESS_TOKEN` 默认关闭（`server.js:84`），README 明说「局域网不必开」；但没写「如果要放公网该怎么做」。服务默认监听 8080，直播反代有 SSRF 防护（`src/url-safety.js`）和签名密钥，但入口鉴权要手动开。
- **处理**：新增 `SECURITY.md`：Caddy / Nginx 的 HTTPS 反代示例、防火墙只放行 443、必设
  `ACCESS_TOKEN` + `LIVE_PROXY_SECRET`、`/login` 登录与代理日志 `grep 'token='` 自检、非 root 运行、
  云盘凭证目录权限、上线自检清单。
- **收益**：避免用户把裸服务暴露公网造成的信息泄漏。

### 10. 无回滚 / 卸载指引（已在本提交处理）

- **现状**：README 建议固定 `IMAGE_TAG`（`README.md:458-459`），但没有「出问题怎么退回旧版本」的具体步骤，也没有「不想用了怎么干净卸载」。
- **处理**：`SECURITY.md` 补「回滚指引」（改 `.env` 的 `IMAGE_TAG` / `SYNC_IMAGE_TAG` → `docker compose up -d`；
  `.env` 备份恢复；上游 commit 用 git revert 回退）与「卸载指引」（`docker compose down` 保留数据；
  彻底卸载前先 `tar` 备份，再 `rm -rf` 数据目录）。明确说明本项目是 bind mount，`down -v` 不会删数据。
- **收益**：升级出问题时用户知道怎么退，而不是直接删库。

### 11. 已有 Prometheus 指标但缺看板示例（已在本提交处理）

- **现状**：`README.md:228` 提到 `/metrics` 输出请求数、5xx、慢请求、下载并发、磁盘余量等；`ALERT_WEBHOOK` 可做 5xx 与磁盘告警，但没有现成的 Grafana dashboard JSON 或告警规则示例。
- **处理**：新增 `docs/grafana/`：`dashboard.json`（uid `maidong-ktv`，7 个面板：请求速率、5xx 率、慢请求、
  下载并发/排队、磁盘余量、直播并发/缓存队列、运行时长），`alerts.yml`（5xx > 5%、磁盘 < 2GB、
  直播并发 > 20、待缓存 > 50 四条规则），`README.md`（Prometheus 抓取配置、导入步骤、GitHub 参考资源）。
  全部基于服务自带 `/metrics`，运行镜像零新增依赖。
- **收益**：把已有的可观测能力真正用起来，而不是只留一个端点。

---

## 已经做得好的地方（不建议动）

- **音源 / 直播拉取**：校验通过才替换、失败保留旧版本、指数退避重试（`src/lx-autofetch.js`、`src/live-source.js`），设计扎实。
- **SSRF 防护**：直播反代限制公网地址、跟随 3xx 每跳复查、HMAC 签名（`src/url-safety.js`），边界清楚。
- **下载与缓存治理**：全局并发预算、优先级预留、LRU 淘汰、淘汰文件不被云盘拉回（`src/dl-budget.js`、`src/cache-lru.js`、`src/evicted.js`），考虑得很细。
- **CI 覆盖面**：syntax check、Node 单测、Python 单测、compose 校验、多架构镜像、容器冒烟测试都齐了（`docker.yml`）。
- **健康探针分离**：`/api/v1/health/live` 与 `/health/ready` 区分，K8s / Dockge 都能正确判断就绪状态。

> 结论：这个项目的短板不在功能，而在**文档一致性与维护流程**。11 条优化项已全部处理完毕（含 `/m` 边界、
> 鉴权抽离、路由域拆分、Grafana 看板）。后续升级继续沿用固定 commit +
> 半自动脚本 + CI 兜底，不再追求一次性重写。

---

## 第二轮：测试覆盖与维护流程加固（2026-12-21，已全部处理）

第一轮 11 项完成后，又做了一轮代码审查，发现 8 处覆盖/一致性缺口，本轮全部修复并补测：

### 12. 安全模块无单测 + SSRF 校验与连接间 DNS rebinding 时间窗（已修复）

- **问题**：`src/url-safety.js`、`src/lx-sandbox.js`、`src/vendor-ktv-api.js` 三个安全/解析模块无任何单测。
  更严重的是 `assertPublicUrl()` 用 `dns.lookup` 校验域名解析到公网，但随后 `lib.request({hostname})`
  让 Node 二次解析——两次之间域名可 rebinding 到私网 IP（TOCTOU），绕过 SSRF 防护。
- **处理**：新增 `safeRequestTarget()` 返回钉住已校验 IP 的 `lookup` 回调（`family`/`all` 选项均支持），
  `proxyAndCache` 与直播反代两处请求点改用它；新增 `test/url-safety.test.js`（12 项，含 rebinding 回归）、
  `test/lx-sandbox.test.js`（13 项）、`test/vendor-ktv-api.test.js`（12 项，含手写 MD5 与 Node crypto 对齐）。
- **收益**：SSRF 信任边界从"校验过"加固到"连接的就是校验过的那个 IP"，且三模块有回归网。

### 13. 版本号三处硬编码（已修复）

- **问题**：`server.js`、`package.json`、`README.md` 各写死 `1.4.5`，易漂移。
- **处理**：`server.js` 改为 `require('./package.json').version`；`docker.yml` 从 `package.json` 读版本打镜像 tag；
  `config-check.sh` 加校验（server/docker/README 同源）。

### 14. CHANGELOG 重复标题 + 校验缺口（已修复）

- **问题**：`[Unreleased]` 里两个 `### Fixed` 块中间夹了一个 `### Changed`，不符合 Keep a Changelog 结构。
- **处理**：合并固定块、Changed 移到末尾；`config-check.sh` 加 awk 检测重复标题。

### 15. APK 用 debug 签名（已修复）

- **问题**：CI 用 debug keystore 签名，升级时系统可能要求先卸载旧版。
- **处理**：`build.gradle.kts` 加 release signingConfig（从环境变量读 keystore），`android-tv-apk.yml`
  从 GitHub Secrets 解出 keystore 构建 release 变体；未配 secret（fork）时回退 debug；
  versionCode 仍随运行号递增。README 补充 4 个 secret 的配置说明。

### 16. bulk.js 进度写失败静默吞掉（已修复）

- **问题**：`_saveState()` 空 catch，磁盘满/只读时用户以为在续跑，重启后进度全丢。
- **处理**：加节流错误日志（60s 一次）；`test/bulk-index.test.js` 增 2 项回归。

### 17. Grafana 配置无测试（已修复）

- **问题**：看板/告警的 PromQL 指标名可能与 `/metrics` 实际暴露漂移，改了端点不会发现。
- **处理**：新增 `test/grafana-config.test.js`（6 项）：JSON/YAML 合法性、看板与告警引用的指标
  必须都被 `/metrics` 暴露、README 指标表与端点一致、无孤儿指标。测试顺带发现并修正了 README
  里 `cache_bytes / max_bytes` 应写全名 `maidong_cache_max_bytes` 的漂移。

### 18. SQLite 备份一致性（已修复）

- **问题**：`backupData()` 对 `muse.db` 直接 `copyFile`，WAL 模式下未 checkpoint 的事务在 `-wal` 文件里，
  备份会拿到过期/不一致快照。
- **处理**：新增 `src/db-backup.js`，用 SQLite 的 `VACUUM INTO` 生成一致性单文件快照（含 WAL 数据），
  非 SQLite/被锁时回退普通拷贝；`backupData()` 对 muse.db 改用它，有 WAL 但回退时打告警。
  `test/db-backup.test.js`（6 项）含"普通拷贝漏数据"的回归对比。

> 本轮后 Node 单测从 78 项增至 **115 项**，Python 单测 20 项，`config-check.sh` 全绿。
> 测试覆盖的短板（安全模块、配置漂移、备份一致性）已补齐。

---

## 第三轮：安全加固、崩溃可恢复与测试补齐（2026-12-21，已全部处理，v1.5.0）

第二轮完成后按「安全小口子 → 防回归 → 稳定性 → 覆盖率」四个方向梳理出 9 项，本轮全部落地：

### 19. `/login` 无失败限速、token 比较非常量时间（已修复）

- **问题**：`/login` POST 没有失败计数，局域网里 MAX 也能被慢慢猜 token；`ACCESS_TOKEN` 比较在
  `/login`、`authorize`、系统路由共有 5 处 `===` / `!==`，耗时可能随前缀长度变化。
- **处理**：`src/auth.js` 新增 `createLoginLimiter()`（按 IP 固定窗口，默认 10 次 / 5 分钟），
  超限返回 429 + `Retry-After` 并回调 `onLimit` 推送 `ALERT_WEBHOOK`；新增 `safeEqual()` 统一
  所有 token 比较；`test/auth-hardening.test.js` + `test/auth-login.test.js` 增 429 回归。

### 20. Prometheus 抓取又把 token 放回 URL（已修复）

- **问题**：`docs/grafana/README.md` 推荐 `params: token:`，token 会留在 Prometheus 配置与访问日志里。
- **处理**：`suppliedToken()` 新增 `Authorization: Bearer <token>` 解析（`findGuestToken` 同样支持）；
  README 抓取配置改为 `authorization: { type: Bearer, credentials: ... }`；401 提示文案同步。

### 21. Dockerfile COPY 与运行时 require 无法自动校验（已修复）

- **问题**：CI smoke 曾因 Dockerfile 漏 COPY `package.json` / `src/db-backup.js` 构建失败，
  本仓库单测只在源码目录跑，发现不了。
- **处理**：`test/dockerfile-deps.test.js` 解析 Dockerfile 的 COPY（本地文件/目录、`--from=upstream`
  目录），从 `server.js` 沿相对 `require` 求闭包，断言每个运行时文件都被覆盖；package.json 必须本地 COPY。

### 22. 未捕获异常直接 `process.exit(1)`，不走收尾（已修复）

- **问题**：`onFatal` 直接退出，点歌队列 debounce 300ms 未落盘、曲库索引/计数器/bulk 进度可能丢失。
- **处理**：新增 `src/fatal-guard.js`：先 `flushCriticalState()`（队列、偏好、缓存索引、metrics、bulk 状态，
  每步独立 try，整体 3s 超时）再退出；同一窗口内异常超过 5 次才退，避免启动即崩时反复重启。
  正常退出（SIGTERM/SIGINT）共用 `flushCriticalState()`。

### 23. 静态资源同步 gzip、每次请求读盘（已修复）

- **问题**：`sendStaticBuffer` 在请求路径里同步 `gzipSync`；重复请求重复压缩、阻塞事件循环。
- **处理**：内存 LRU 缓存 gzip 结果（`STATIC_GZIP_CACHE_MB` 默认 32、`STATIC_GZIP_CACHE_ENTRIES` 默认 200，
  按 ETag+扩展名+长度做 key，异步 `zlib.gzip` 并去重并发的同 key 压缩）；HTML 的 ETag 追加版本号，
  发版后缓存自动失效。

### 24. 响应缺安全头（已修复）

- **处理**：每个响应统一加 `X-Content-Type-Options: nosniff`、`X-Frame-Options: SAMEORIGIN`、
  `Referrer-Policy: no-referrer`、`Content-Security-Policy: frame-ancestors 'self'`；CORS `Allow-Headers`
  加 `Authorization`。

### 25. `cache.js` / `bulk.js` 控制流基本无单测（已修复）

- **处理**：`test/cache.test.js`（5 项：索引登记/持久化/移除、waitUntilCached 三态、失败计数与退避重试、
  解析失败不重试、重试上限 3 次）；`test/bulk-control.test.js`（5 项：start 前置校验、range/scan/mv
  参数计算、重复 start 拒绝、stop 中止与停止中拒绝、重启状态复位）。

### 26. 业务健康度没有指标、备份失败无告警（已修复）

- **处理**：`/metrics` 增音源直链命中/失败（muse、酷我、lx）、`/stream` 缓存命中/未命中、缓存下载失败
  与重试、失败待重试歌曲数、直播频道数与刷新失败次数、批量下载进度、最近备份是否成功与时间；
  `backupData()` 失败推 `ALERT_WEBHOOK`。`docs/grafana/README.md` 指标表同步，`grafana-config.test.js` 守护。

### 27. 本地与 CI 的上游补齐逻辑不一致（已修复）

- **问题**：CI 在 workflow 里内联 clone+copy 上游文件，本地 `npm test` 缺文件无法直接跑。
- **处理**：抽出 `scripts/with-upstream.sh`（commit 从 Dockerfile 读、只补缺失文件、支持 `UPSTREAM_DIR`
  复用本地克隆、临时目录退出清理）；`docker.yml` 的 Node 单测步骤改为调用该脚本。

> 本轮后 Node 单测从 115 项增至 **134 项**，`config-check.sh` 全绿。
