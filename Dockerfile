# syntax=docker/dockerfile:1
# 两种镜像构建方式：
#   A) 本仓库只含补丁文件 -> 用本 Dockerfile 从上游固定 commit 拉完整源码再覆盖补丁
#   B) 已经把上游源码合进本仓库 -> 可直接用上游的 3 行 Dockerfile
# 这里采用 A，保持本仓库精简、镜像可复现。

# 固定 patch 版本，避免基础镜像漂移；升级时同步改两处
FROM node:22.13.1-alpine3.21 AS upstream

# 上游固定版本（可复现）。升级时只需改这个 ARG。
ARG UPSTREAM_REPO=https://github.com/Mrtangji/maidong-ktv.git
ARG UPSTREAM_COMMIT=3c7b4c8537494d235616ebd07e642c3804b6514e

RUN apk add --no-cache git ffmpeg \
 && git clone --filter=blob:none --no-checkout "$UPSTREAM_REPO" /upstream \
 && cd /upstream \
 && git checkout "$UPSTREAM_COMMIT" \
 && rm -rf .git

FROM node:22.13.1-alpine3.21

WORKDIR /app

# server.js 用 require('./package.json').version 作为版本单一真源，必须把本仓库的 package.json 带进镜像
COPY package.json ./package.json

# 从上游阶段拿完整运行所需源码（src/ + web/；server.js 用本仓库补丁版覆盖）
COPY --from=upstream /upstream/src ./src
COPY --from=upstream /upstream/web ./web

# 用本仓库的补丁覆盖：服务端、两个新增模块、电视端页面（index.html + app.css + app.js）
COPY server.js ./server.js
COPY src/live-source.js ./src/live-source.js
COPY src/lx-autofetch.js ./src/lx-autofetch.js
COPY src/auth.js ./src/auth.js
COPY src/fatal-guard.js ./src/fatal-guard.js
COPY src/routes/ ./src/routes/
COPY src/server-utils.js ./src/server-utils.js
COPY src/dl-budget.js ./src/dl-budget.js
COPY src/cache.js ./src/cache.js
COPY src/url-safety.js ./src/url-safety.js
COPY src/bulk.js ./src/bulk.js
COPY src/db-backup.js ./src/db-backup.js
COPY src/muse-rank.js ./src/muse-rank.js
COPY src/queue.js ./src/queue.js
COPY src/cache-lru.js ./src/cache-lru.js
COPY src/evicted.js ./src/evicted.js
COPY web-tv/index.html ./web/tv/index.html
COPY web-tv/assets/app.css ./web/tv/assets/app.css
COPY web-tv/assets/app.js ./web/tv/assets/app.js
COPY web-tv/assets/qr.js ./web/tv/assets/qr.js
COPY web-tv/assets/lyric.js ./web/tv/assets/lyric.js
COPY web-tv/assets/vocal.js ./web/tv/assets/vocal.js

RUN apk add --no-cache ffmpeg su-exec \
 && mkdir -p /music /data /mv

COPY docker-entrypoint.sh /app/docker-entrypoint.sh
RUN chmod +x /app/docker-entrypoint.sh

ENV PORT=8080 \
    DISCOVERY_PORT=18888 \
    MUSIC_DIR=/music \
    DATA_DIR=/data \
    NODE_ENV=production

EXPOSE 8080
EXPOSE 18888/udp

VOLUME /music /data

HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "require('http').get('http://127.0.0.1:'+process.env.PORT+'/api/v1/health/ready',r=>process.exit(r.statusCode===200?0:1)).on('error',()=>process.exit(1))"

ENTRYPOINT ["/app/docker-entrypoint.sh"]
