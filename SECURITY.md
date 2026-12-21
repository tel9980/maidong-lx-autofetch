# 公网部署安全基线与回滚 / 卸载指引

本服务默认面向局域网设计：**不设 `ACCESS_TOKEN` 时任何能访问到端口的人都能点歌、看曲库、播直播**。
要放到公网，请按下面基线逐条做，不要只开个端口映射就完事。

---

## 一、公网安全基线

### 1. 不要裸奔：反向代理 + HTTPS

服务监听 8080（host 网络模式）。**不要把 8080 直接映射到公网 0.0.0.0**。
用 Caddy / Nginx  termination TLS 后再转发到本机 8080。

Caddy 示例（`Caddyfile`）：

```caddyfile
ktv.example.com {
    reverse_proxy 127.0.0.1:8080
    header {
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options "nosniff"
        Referrer-Policy "no-referrer"
    }
}
```

Nginx 示例要点：

```nginx
location / {
    proxy_pass http://127.0.0.1:8080;
    proxy_set_header Host $host;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;
    add_header X-Content-Type-Options nosniff;
}
```

上层再加防火墙/安全组：只放行 443，8080 与 18888/udp（发现端口）不对公网开放。

### 2. 强制签名密钥

`LIVE_PROXY_SECRET` 生产必填，空值或占位值会拒绝启动。用随机串：

```bash
openssl rand -hex 16
```

不要把生成的串贴进 issue、聊天记录或提交到 git。

### 3. 开启访问鉴权，用 `/login` 登录

在 `.env` 设 `ACCESS_TOKEN` 后，电视 / 手机 / API / 流都需要鉴权。

- 浏览器打开 `https://ktv.example.com/login`，表单输入 token；
- 服务端只回写 HttpOnly cookie 并跳到 `/tv`，token 不进地址栏、浏览器历史、代理日志；
- API 客户端优先用标准 `Authorization: Bearer <token>` 请求头（`X-Access-Token` 仍兼容），不要在 URL 里带 `?token=`；
- 旧的 `?token=` 用法兼容，但校验通过后会 302 到去掉 token 的干净 URL；
- `/login` 按 IP 限制失败次数：5 分钟内输错 10 次返回 429（带 `Retry-After`），并推 `ALERT_WEBHOOK` 告警；
  成功登录会清零该 IP 的计数。

> ⚠️ 开启鉴权后，反向代理的 access log 里不应出现 `token=`。上线后用
> `grep 'token=' /var/log/nginx/access.log` 验证；若有命中，说明还有旧链接在流通，
> 换 token 并通知使用者改走 `/login`。

### 4. 容器以非 root 运行（可选但推荐）

在 `.env` 里填 `PUID` / `PGID` 为挂载卷的属主：

```bash
PUID=$(stat -c %u ./music)
PGID=$(stat -c %g ./music)
```

注意镜像默认 root 是为了兼容 NAS 上 root 属主的挂载卷；改成非 root 后若出现权限错误，
先把 `./music ./data ./mv ./backup` 的属主改成对应 UID/GID。

### 5. 云盘凭证目录

`cloud189-config/` 里是天翼云盘登录凭证，**不要提交、不要外传、不要放进公开目录**。
确认 `.gitignore` 已忽略它，并限制宿主目录权限：

```bash
chmod 700 cloud189-config
```

### 6. 保持上游与镜像更新

- `sh check-upstream.sh` 查看上游是否有新 commit；
- 按 `CONTRIBUTING.md` 的「升级上游」流程更新，重建镜像；
- 订阅本仓库 releases，安全修复会随镜像发布。

### 7. 上线自检清单

```bash
# 1. 健康
curl -fsS https://ktv.example.com/api/v1/health

# 2. 未登录应被拦截（期望 401/403，而不是 200）
curl -s -o /dev/null -w '%{http_code}\n' https://ktv.example.com/api/v1/library

# 3. 登录页可达
curl -fsS https://ktv.example.com/login | grep -q 'token' && echo 'login ok'

# 4. 代理日志里没有 token
grep -c 'token=' /var/log/nginx/access.log || true

# 5. 公网不该直接摸到 8080 / 18888
#    在另一台机器上执行，期望连接超时/拒绝
nc -zv <主机IP> 8080
```

---

## 二、回滚指引

### 回滚到旧镜像

`docker-compose.yml` 里镜像标签由 `.env` 的 `IMAGE_TAG` / `SYNC_IMAGE_TAG` 控制：

```bash
# .env 里改成已验证可用的旧版本（支持 tag 或 digest）
IMAGE_TAG=v1.4.4
SYNC_IMAGE_TAG=sha256:xxxxxxxx

docker compose up -d
docker compose ps
```

回滚后确认健康检查：

```bash
curl -fsS http://127.0.0.1:8080/api/v1/health/ready
```

> 数据目录（`./music ./data ./mv ./backup`）是 bind mount，回滚镜像**不会动数据**。
> 但数据库 schema 若在新版本有迁移，回滚前先看 `data/` 里的备份。

### 回滚配置

`.env` 改坏时，用备份恢复：

```bash
cp .env.bak .env
docker compose up -d
```

建议每次改配置前留一份：

```bash
cp -a .env .env.bak.$(date +%F)
```

### 回滚上游 commit

升级上游后发现问题，把 `Dockerfile` 的 `UPSTREAM_COMMIT` 改回旧值（git 历史里有），
提交推送让 Actions 重建镜像；或用 `git revert <升级提交>` 更干净。

---

## 三、卸载指引

### 只停服务（保留数据，随时可恢复）

```bash
docker compose down
```

数据仍在 `./music ./data ./mv ./backup ./cloud189-config`，重新启动 `docker compose up -d` 即可恢复。

### 彻底卸载

```bash
docker compose down --remove-orphans

# 镜像可选删除（其他项目可能共用，先确认）
docker rmi ghcr.io/tel9980/maidong-lx-autofetch:latest
docker rmi ghcr.io/tel9980/maidong-lx-autofetch-cloud189-sync:latest

# ⚠️ 以下会永久删除歌曲、曲库索引、配置与云盘凭证，先确认已备份
rm -rf music data mv backup cloud189-config .env
```

> `docker compose down -v` 对本项目的 bind mount 无效（不会删宿主目录），
> 真正删数据的是上面的 `rm -rf`。执行前务必确认备份。

### 卸载前备份

```bash
tar czf maidong-backup-$(date +%F).tar.gz \
  .env docker-compose.yml music data mv backup cloud189-config
```

把备份包放到另一台机器或对象存储，不要留在将被清理的目录里。
