# 贡献指南（Contributing）

## 先理解这个仓库的结构

本仓库**不是**上游 `maidong-ktv` 的 fork，而是叠在上游之上的一层「补丁 + 部署配置」。
镜像构建时（`Dockerfile`）：

1. 从上游锁定 commit（`ARG UPSTREAM_COMMIT`）拉完整源码；
2. 用本仓库的文件覆盖 `server.js`、`src/` 下若干模块（含本仓库原创的 `src/auth.js` 与 `src/routes/`）、`web/tv/` 页面。

因此：

- 本仓库 `src/` 里**只放补丁模块**，其余上游模块（如 `ets.js`、`kw.js`、`hls.js` 等）
   **不入库**，由 CI / 构建时补齐；
- `src/auth.js` 是本仓库原创的鉴权模块（从 `server.js` 抽离），**不是**上游文件，必须入库；
- `src/routes/` 是本仓库原创的 API 路由模块（live / system / library / queue），**不是**上游文件，必须入库；
- 要改上游代码，请改本仓库对应的补丁文件，不要把上游整棵源码拷进来；
- 上游代码**没有开源许可证**，本仓库不对它主张 MIT，详见 `LICENSE`。提交前请留意授权边界。

## 本地开发环境

需要 Node.js 22（与镜像内 `node:22.13.1-alpine3.21` 对齐）、git、可选 Docker。

```bash
git clone https://github.com/tel9980/maidong-lx-autofetch.git
cd maidong-lx-autofetch
```

仓库里没有上游模块，直接跑测试会报 `MODULE_NOT_FOUND`。先补齐：

```bash
UPSTREAM_COMMIT=$(grep -oE 'UPSTREAM_COMMIT=[0-9a-f]+' Dockerfile | head -1 | cut -d= -f2)
git clone --quiet --filter=blob:none --no-checkout https://github.com/Mrtangji/maidong-ktv.git /tmp/upstream
git -C /tmp/upstream checkout --quiet "$UPSTREAM_COMMIT"
COPIED="$(mktemp)"
for f in /tmp/upstream/src/*.js; do
  b=$(basename "$f")
  if [ ! -f "src/$b" ]; then cp "$f" "src/$b"; echo "src/$b" >> "$COPIED"; fi
done
# /m 冒烟测试需要手机页快照（来自上游固定 commit，本仓库不补丁、不入库）
mkdir -p web/m
[ -f web/m/index.html ] || cp /tmp/upstream/web/m/index.html web/m/index.html
node --test test/*.test.js

# 只删这次临时补齐的文件，别用 git ls-files --others 通配——那会误删本仓库新增的补丁模块（如 src/auth.js）
xargs -r rm -f < "$COPIED"; rm -f "$COPIED"
rm -f web/m/index.html; rmdir web/m 2>/dev/null || true
git status --short   # 确认 src/ 下只剩本仓库的补丁文件
```

CI 里的做法完全一致，见 `.github/workflows/docker.yml`。

## 提交前检查

```bash
bash config-check.sh        # 配置一致性：补丁源文件、上游版本、CI、密钥、文档
node --check server.js      # 语法
for f in src/*.js src/routes/*.js web-tv/assets/*.js; do node --check "$f"; done
node --test test/*.test.js  # 单测（先补齐上游依赖）
```

`config-check.sh` 会检查：

- `Dockerfile` 里 `COPY` 的本地补丁文件都存在；
- 上游 commit 是 40 位 sha，且 CI 是从 `Dockerfile` 读取而非硬编码；
- `.env.example` 含生产必填的 `LIVE_PROXY_SECRET`；
- 用户文档里没有残留的陈旧版本号；
- 端口约定一致。

## 代码约定

- `server.js` 是补丁版，**不要**用上游原版覆盖它；
- 新增本地模块请同步在 `Dockerfile` 加一行 `COPY src/xxx.js ./src/xxx.js`，否则镜像里没有；
- 改鉴权逻辑请改 `src/auth.js` 并补 `test/auth-module.test.js`；`/login` 流程另有 `test/auth-login.test.js` 覆盖；
- 新增/修改 API 路由请改 `src/routes/<域>.js`，依赖从 `server.js` 的 `apiCtx` 显式注入，并补 `test/routes.test.js`；
- `/m` 手机页来自上游固定 commit，本仓库只做边界声明与 `GET /m` 冒烟，不要在本地补丁该文件；
- 涉及鉴权、URL 参数、代理转发的改动，请补 `test/` 下的回归测试；
- 公开暴露的凭据（token、签名密钥）不要出现在 URL 里，用 HttpOnly cookie 或请求头；
- 文档里的版本号、端口、命令要与代码一致，改完跑 `config-check.sh`。

## 升级上游

上游有新提交时，不要手改 Dockerfile 碰运气：

```bash
./upgrade-upstream.sh              # 预览：查上游最新 commit，列出改动文件，标出补丁冲突
./upgrade-upstream.sh --apply      # 确认无误后更新 Dockerfile 的 UPSTREAM_COMMIT
```

脚本会提示上游是否改了本仓库有补丁的文件（那些文件会被本仓库版本覆盖，上游改动不会自动生效）。
升级后按上面的「提交前检查」跑一遍，再提交推送，让 GitHub Actions 重建镜像并做 smoke test。

只想看有没有更新、不想拉源码时，用轻量的 `sh check-upstream.sh`。

## 提交与 PR

- 提交信息用简短的祈使句，前缀标注范围，例如 `fix: 登录页 token 清洗`、`docs: 补充升级指引`。
- 一个提交做一件事；配置改动与文档改动可以分开。
- PR 描述里说明：改了什么、为什么、怎么验证的（贴测试命令与结果）。
- 涉及公网安全、鉴权、上游版本升级的改动，请额外说明影响面与回滚方式。

## 授权

见 `LICENSE`：本仓库原创部分 MIT；上游代码授权状态不明，需另行确认。
