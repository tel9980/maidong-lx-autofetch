FROM alpine:3.20

# 可选：传入官方 tarball 的 sha256 做完整性校验（不传则只记录日志）
ARG CLOUD189_CLI_SHA256=""

RUN apk add --no-cache python3 curl tar \
 && ARCH=$(uname -m) \
 && case "$ARCH" in x86_64) A=amd64;; aarch64) A=arm64;; armv7l) A=armv7;; *) echo "unsupported arch $ARCH" >&2; exit 1;; esac \
 && curl -fsSL "https://github.com/gowsp/cloud189/releases/download/v0.7.0/cloud189_0.7.0_linux_${A}.tar.gz" \
      -o /tmp/cloud189.tgz \
 && echo "cloud189 CLI sha256: $(sha256sum /tmp/cloud189.tgz | cut -d' ' -f1)" \
 && if [ -n "$CLOUD189_CLI_SHA256" ]; then echo "$CLOUD189_CLI_SHA256  /tmp/cloud189.tgz" | sha256sum -c -; fi \
 && tar -xzf /tmp/cloud189.tgz -C /usr/local/bin cloud189 \
 && chmod +x /usr/local/bin/cloud189 \
 && rm /tmp/cloud189.tgz

ENV CLOUD189_CONFIG=/config/config.json \
    MUSIC_DIR=/music \
    DATA_DIR=/data \
    TZ=Asia/Shanghai

COPY sync.py /app/sync.py

# 默认每天 03:00 同步一次；可用 CRON 环境变量覆盖
ENV CRON="0 3 * * *"

RUN mkdir -p /config /music /data /var/spool/cron/crontabs
COPY crontab-entry /etc/crontabs/root

CMD ["sh", "-c", "echo \"$CRON /usr/bin/python3 /app/sync.py >> /var/log/sync.log 2>&1\" > /etc/crontabs/root && crond -f -l 2"]
