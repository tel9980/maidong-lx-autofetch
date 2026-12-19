#!/bin/sh
# 检查上游 maidong-ktv 是否有更新，便于决定是否升级本项目的固定 commit。
# 用法：sh check-upstream.sh
#   有更新时按提示改 Dockerfile 的 ARG UPSTREAM_COMMIT 再 push，Actions 会重建镜像。

set -e
LOCAL_COMMIT=$(grep -oE 'UPSTREAM_COMMIT=[0-9a-f]+' Dockerfile | head -1 | cut -d= -f2)
UPSTREAM=${UPSTREAM_REPO:-https://github.com/Mrtangji/maidong-ktv.git}
BRANCH=${UPSTREAM_BRANCH:-master}

echo "本地锁定 commit: ${LOCAL_COMMIT:-未找到}"
echo "查询上游 $UPSTREAM ($BRANCH) ..."

# 优先用 gh / git 远程查询；都没有则回退到 GitHub API
if command -v git >/dev/null 2>&1; then
  REMOTE_COMMIT=$(git ls-remote "$UPSTREAM" "refs/heads/$BRANCH" 2>/dev/null | awk '{print $1}' || true)
fi
if [ -z "$REMOTE_COMMIT" ] && command -v curl >/dev/null 2>&1; then
  REMOTE_COMMIT=$(curl -s "https://api.github.com/repos/Mrtangji/maidong-ktv/commits/$BRANCH" | grep -oE '"sha": "[0-9a-f]{40}"' | head -1 | grep -oE '[0-9a-f]{40}' || true)
fi

if [ -z "$REMOTE_COMMIT" ]; then
  echo "无法查询上游（需要 git 或 curl + 网络）。请手动到 $UPSTREAM 查看。"
  exit 1
fi

echo "上游最新 commit: $REMOTE_COMMIT"
if [ "$LOCAL_COMMIT" = "$REMOTE_COMMIT" ]; then
  echo "✅ 已是最新，无需升级。"
else
  echo "🔵 上游有新提交。"
  echo "   升级方法：把 Dockerfile 里 ARG UPSTREAM_COMMIT=... 改为 $REMOTE_COMMIT"
  echo "   改完 git commit && git push，GitHub Actions 会自动重建镜像。"
  echo "   注意：上游若改了 server.js / web/tv/index.html 结构，需同步核对本仓库的补丁是否仍适用。"
fi
