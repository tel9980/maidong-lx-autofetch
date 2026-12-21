#!/usr/bin/env bash
# 提交前一致性检查：Dockerfile 源文件、上游版本、CI 配置、必需密钥、陈旧版本号、端口约定。
# 用法：./config-check.sh   （CI 与本地开发都能跑）
set -euo pipefail
cd "$(dirname "$0")"

FAIL=0
pass() { printf '✅ %s\n' "$1"; }
fail() { printf '❌ %s\n' "$1"; FAIL=1; }

# 1. Dockerfile 里 COPY 的本地源文件必须存在
missing=""
while IFS= read -r f; do
  case "$f" in --from=*) continue ;; esac
  [ -e "$f" ] || missing="$missing $f"
done < <(grep -oE '^COPY [^ ]+ ' Dockerfile | awk '{print $2}')
if [ -n "$missing" ]; then
  fail "Dockerfile COPY 源文件缺失:$missing"
else
  pass "Dockerfile 引用的本地补丁文件齐全"
fi

# 2. 上游 commit 格式 + CI 不再硬编码
commit=$(grep -oE 'UPSTREAM_COMMIT=[0-9a-f]+' Dockerfile | head -1 | cut -d= -f2 || true)
if echo "$commit" | grep -qE '^[0-9a-f]{40}$'; then
  pass "Dockerfile 上游 commit 格式正确: $commit"
else
  fail "Dockerfile 的 UPSTREAM_COMMIT 不是 40 位 sha"
fi
if grep -qE 'checkout --quiet [0-9a-f]{40}' .github/workflows/docker.yml; then
  fail "CI 里仍有硬编码的上游 commit，应改为从 Dockerfile 读取"
else
  pass "CI 从 Dockerfile 读取上游 commit（无硬编码）"
fi

# 2b. CI 单测与本地共用上游补齐脚本（不内联 clone）
if grep -q 'scripts/with-upstream.sh' .github/workflows/docker.yml && [ -f scripts/with-upstream.sh ]; then
  pass "CI 与本地共用 scripts/with-upstream.sh 补齐上游"
else
  fail "CI 的 Node 单测应调用 scripts/with-upstream.sh（本地/CI 对齐）"
fi
if grep -q 'git clone' .github/workflows/docker.yml; then
  fail "docker.yml 仍在工作流里内联 clone 上游，应改用 scripts/with-upstream.sh"
else
  pass "docker.yml 无内联上游 clone"
fi

# 3. .env.example 必须含生产必填的密钥键
if grep -q '^LIVE_PROXY_SECRET=' .env.example; then
  pass ".env.example 含 LIVE_PROXY_SECRET"
else
  fail ".env.example 缺少 LIVE_PROXY_SECRET"
fi

# 4. 用户文档不应残留已修正的陈旧版本号
if grep -n '1\.2\.0' README.md TUTORIAL.md 2>/dev/null | grep -q .; then
  fail "文档中残留陈旧版本号 1.2.0"
else
  pass "用户文档无陈旧版本号"
fi

# 5. 版本号单一真源：server.js 必须从 package.json 读，不得硬编码
if grep -qE "^const VERSION = require\('\./package\.json'\)\.version" server.js; then
  pass "server.js 版本号从 package.json 读取（单一真源）"
else
  fail "server.js 仍硬编码 VERSION，应改为 require('./package.json').version"
fi
pkg_ver=$(grep -oE '"version": *"[^"]+"' package.json | head -1 | cut -d'"' -f4)
if [ -n "$pkg_ver" ] && grep -q "v${pkg_ver}" README.md; then
  pass "README 版本号与 package.json 一致: $pkg_ver"
else
  fail "README 未标注与 package.json 一致的版本号 v$pkg_ver"
fi
if grep -q "require('./package.json').version" .github/workflows/docker.yml; then
  pass "docker.yml 从 package.json 读版本（与 server.js 同源）"
else
  fail "docker.yml 仍从 server.js 提取版本，应改为 package.json"
fi

# 6. CHANGELOG 每个版本块内不应有重复的 ### Fixed 标题
changelog_dup=$(awk '
  /^## / { section=$0; delete seen }
  /^### Fixed/ { if (seen[section]++) print section }
' CHANGELOG.md)
if [ -n "$changelog_dup" ]; then
  fail "CHANGELOG.md 版本块内存在重复 ### Fixed:$changelog_dup"
else
  pass "CHANGELOG.md 无重复 ### Fixed 标题"
fi

# 7. 端口约定一致（compose 默认端口出现在 README）
if grep -q '8080' docker-compose.yml && grep -q '8080' README.md; then
  pass "端口 8080 约定一致"
else
  fail "端口约定不一致"
fi

if [ "$FAIL" = "1" ]; then
  echo
  echo "存在不一致，请修好后重跑。"
  exit 1
fi
echo
echo "✅ 所有一致性检查通过。"
