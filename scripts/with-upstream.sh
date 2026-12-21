#!/usr/bin/env bash
# 补齐上游（Mrtangji/maidong-ktv）在 Dockerfile 锁定 commit 的只读源码，再执行给定命令。
#
# 为什么需要：本仓库只提交自己维护的文件，src/ 里有一部分模块来自上游固定 commit
# （ets.js / hls.js / kw-url.js / kw.js / lx-sandbox.js / vendor-ktv-api.js 等），
# web/m/index.html 也属于上游。本地直接 `npm test` 会因缺文件失败，CI 原先在 workflow 里
# 内联了一段 clone+copy，导致「本地能跑 / CI 能跑」不一致、补丁失效要到运行时才暴露。
#
# 用法：
#   bash scripts/with-upstream.sh                       # 默认：node --test test/*.test.js
#   bash scripts/with-upstream.sh npm test
#   UPSTREAM_DIR=/path/to/clone bash scripts/with-upstream.sh node --test test/cache.test.js
#
# 行为：
#   - commit 从 Dockerfile 的 `ARG UPSTREAM_COMMIT=<sha>` 读取（单一真源，CI 不再硬编码）；
#   - 只补「本地不存在」的上游文件，绝不覆盖本仓库已提交的文件；
#   - 临时 clone 放 mktemp 目录，脚本退出即删；同一 commit 可用 UPSTREAM_DIR 复用本地镜像。
set -euo pipefail
cd "$(dirname "$0")/.."

COMMIT="${UPSTREAM_COMMIT:-$(grep -oE 'UPSTREAM_COMMIT=[0-9a-f]+' Dockerfile | head -1 | cut -d= -f2 || true)}"
if ! echo "$COMMIT" | grep -qE '^[0-9a-f]{40}$'; then
  echo "[with-upstream] 无法从 Dockerfile 读到合法的 UPSTREAM_COMMIT（得到: '$COMMIT'）" >&2
  exit 1
fi
echo "[with-upstream] upstream commit: $COMMIT"

TMP_DIR=""
cleanup() { if [ -n "$TMP_DIR" ] && [ -d "$TMP_DIR" ]; then rm -rf "$TMP_DIR"; fi; }
trap cleanup EXIT

UPSTREAM_REPO="${UPSTREAM_DIR:-}"
if [ -n "$UPSTREAM_REPO" ] && [ -d "$UPSTREAM_REPO/.git" ]; then
  echo "[with-upstream] 复用本地仓库: $UPSTREAM_REPO"
else
  TMP_DIR="$(mktemp -d)"
  UPSTREAM_REPO="$TMP_DIR/upstream"
  echo "[with-upstream] 克隆上游到临时目录…"
  git clone --quiet --filter=blob:none --no-checkout https://github.com/Mrtangji/maidong-ktv.git "$UPSTREAM_REPO"
fi
git -C "$UPSTREAM_REPO" checkout --quiet "$COMMIT"

copied=0
for f in "$UPSTREAM_REPO"/src/*.js; do
  [ -e "$f" ] || continue
  b="$(basename "$f")"
  if [ ! -f "src/$b" ]; then
    cp "$f" "src/$b"
    copied=$((copied + 1))
  fi
done
mkdir -p web/m
if [ ! -f web/m/index.html ] && [ -f "$UPSTREAM_REPO/web/m/index.html" ]; then
  cp "$UPSTREAM_REPO/web/m/index.html" web/m/index.html
  copied=$((copied + 1))
fi
if [ "$copied" = "0" ]; then
  echo "[with-upstream] 本地已齐全，无需补齐"
else
  echo "[with-upstream] 已补齐 $copied 个上游文件（本仓库已提交的文件不覆盖）"
fi

if [ "$#" -gt 0 ]; then
  echo "[with-upstream] 执行: $*"
  "$@"
else
  echo "[with-upstream] 执行: node --test test/*.test.js"
  # 让 shell 展开 glob（"$@" 不会展开）
  node --test test/*.test.js
fi
