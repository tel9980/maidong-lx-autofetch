#!/usr/bin/env bash
# 上游升级助手：检查上游新 commit，预览升级影响，并（可选）更新 Dockerfile。
# 默认只预览不改动；加 --apply 才写文件。
#
# 用法：
#   ./upgrade-upstream.sh                    # 检查并预览（不改动）
#   ./upgrade-upstream.sh --apply            # 更新 Dockerfile 的 UPSTREAM_COMMIT
#   ./upgrade-upstream.sh --commit <sha>     # 指定目标 commit（默认上游 master 最新）
#   ./upgrade-upstream.sh --apply --commit <sha>
#
# 环境变量：UPSTREAM_REPO / UPSTREAM_BRANCH 可覆盖上游地址与分支。
set -euo pipefail
cd "$(dirname "$0")"

APPLY=0
TARGET=""
while [ $# -gt 0 ]; do
  case "$1" in
    --apply)
      APPLY=1
      shift
      ;;
    --commit)
      shift
      TARGET="${1:?--commit 后面需要一个 40 位 commit sha}"
      shift
      ;;
    -h|--help)
      echo "用法: ./upgrade-upstream.sh [--apply] [--commit <sha>]"
      echo "  --apply       实际修改 Dockerfile（默认只预览）"
      echo "  --commit <sha> 升级到指定 commit（默认取上游 master 最新）"
      exit 0
      ;;
    *)
      echo "未知参数: $1" >&2
      echo "用法: ./upgrade-upstream.sh [--apply] [--commit <sha>]" >&2
      exit 1
      ;;
  esac
done

LOCAL=$(grep -oE 'UPSTREAM_COMMIT=[0-9a-f]+' Dockerfile | head -1 | cut -d= -f2 || true)
if [ -z "$LOCAL" ]; then
  echo "❌ Dockerfile 里找不到 UPSTREAM_COMMIT" >&2
  exit 1
fi

UPSTREAM=${UPSTREAM_REPO:-https://github.com/Mrtangji/maidong-ktv.git}
BRANCH=${UPSTREAM_BRANCH:-master}

if [ -z "$TARGET" ]; then
  echo "==> 查询上游 $UPSTREAM ($BRANCH) ..."
  TARGET=$(git ls-remote "$UPSTREAM" "refs/heads/$BRANCH" | awk '{print $1}')
  if [ -z "$TARGET" ]; then
    echo "❌ 查询失败，检查网络或用 --commit 指定 sha" >&2
    exit 1
  fi
fi

if ! echo "$TARGET" | grep -qE '^[0-9a-f]{40}$'; then
  echo "❌ commit 格式不对（应为 40 位十六进制）: $TARGET" >&2
  exit 1
fi

echo
echo "本地锁定: $LOCAL"
echo "目标版本: $TARGET"
if [ "$LOCAL" = "$TARGET" ]; then
  echo "✅ 已是目标版本，无需升级。"
  exit 0
fi

# 拉上游源码，检查本仓库补丁是否会与目标版本冲突
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
echo "==> 拉取上游源码到临时目录 ..."
git clone --quiet --filter=blob:none --no-checkout "$UPSTREAM" "$TMP/repo"
if ! git -C "$TMP/repo" checkout --quiet "$TARGET"; then
  echo "❌ 上游仓库里没有 commit $TARGET" >&2
  exit 1
fi

echo
echo "==> 上游相对旧版本的改动文件："
CHANGED=$(git -C "$TMP/repo" diff --name-only "$LOCAL" "$TARGET" 2>/dev/null || true)
if [ -z "$CHANGED" ]; then
  echo "   （无法对比，可能旧 commit 不在历史中；请人工核对）"
else
  echo "$CHANGED" | sed 's/^/   /'
fi

PATCHED="server.js
src/live-source.js
src/lx-autofetch.js
src/server-utils.js
src/dl-budget.js
src/cache.js
src/url-safety.js
src/bulk.js
src/muse-rank.js
src/queue.js
src/cache-lru.js
src/evicted.js
web/tv/index.html
web/tv/assets/app.css
web/tv/assets/app.js
web/tv/assets/qr.js"

OVERLAP=""
for f in $PATCHED; do
  echo "$CHANGED" | grep -qx "$f" && OVERLAP="$OVERLAP $f"
done
echo
if [ -n "$OVERLAP" ]; then
  echo "⚠️  上游改动了本仓库有补丁的文件：$OVERLAP"
  echo "   镜像构建时这些文件会被本仓库版本覆盖，上游的新改动不会自动生效。"
  echo "   请人工核对上游 diff，决定是否需要把改动合进本仓库对应文件。"
else
  echo "✅ 上游改动未触及本仓库的补丁文件（或无法对比），风险较低。"
fi

echo
if [ "$APPLY" = "1" ]; then
  sed "s/UPSTREAM_COMMIT=[0-9a-f]\{40\}/UPSTREAM_COMMIT=$TARGET/" Dockerfile > Dockerfile.tmp
  mv Dockerfile.tmp Dockerfile
  echo "✅ Dockerfile 已更新到 $TARGET"
  echo
  echo "下一步："
  echo "  1. 核对上面的补丁冲突（若有）"
  echo "  2. 本地跑测试：补齐上游依赖后 node --test test/*.test.js"
  echo "  3. git add Dockerfile && git commit -m 'chore: 升级上游至 <sha>' && git push"
  echo "  4. 观察 GitHub Actions 构建与 smoke test"
else
  echo "（预览模式，未改动任何文件。确认无误后加 --apply 应用。）"
fi
