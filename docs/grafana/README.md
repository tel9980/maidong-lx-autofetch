# Prometheus / Grafana 监控（家庭 NAS 轻量版）

本目录给出 **配置示例**，不引入任何运行时依赖：服务本身只暴露 `GET /metrics`，Prometheus 与 Grafana 由你在 NAS 上另起容器（或本机进程）即可。

## 1. 服务暴露的指标

访问 `http://<NAS>:8080/metrics` 可见（每行格式 `maidong_xxx{...} 数值`）：

| 指标 | 含义 |
| --- | --- |
| `maidong_requests_total` | 累计 HTTP 请求数 |
| `maidong_errors_5xx_total` | 累计 5xx 数 |
| `maidong_slow_requests_total` | 累计慢请求数（阈值 `SLOW_LOG_MS`） |
| `maidong_download_active / waiting / bulk_active` | 下载并发 / 等待 / 批量缓存数 |
| `maidong_song_cache_pending` | 待缓存歌曲数 |
| `maidong_live_active` | 直播连接数 |
| `maidong_uptime_seconds` | 进程运行时长 |
| `maidong_disk_free_bytes` | 曲库卷剩余字节（找不到挂载卷时不输出） |
| `maidong_cache_bytes / maidong_cache_max_bytes` | 本地缓存占用 / 上限（缓存未启用时不输出） |
| `maidong_muse_url_hits_total / maidong_muse_url_misses_total` | 音源直链解析（muse）命中 / 未命中计数 |
| `maidong_kw_url_hits_total / maidong_kw_url_misses_total` | 酷我直链缓存命中 / 未命中计数 |
| `maidong_kw_url_failures_total / maidong_lx_url_failures_total` | 酷我直链解析失败 / lx 沙箱解析失败计数 |
| `maidong_song_cache_hits_total / maidong_song_cache_misses_total` | `/stream` 请求命中本地缓存 / 走下载的计数 |
| `maidong_cache_download_failures_total / maidong_cache_retries_total` | 缓存下载失败次数 / 已排期的失败重试次数 |
| `maidong_song_cache_failed` | 当前处于失败待重试状态的歌曲数 |
| `maidong_live_channels` / `maidong_live_refresh_failures` | 直播频道数 / 连续刷新失败次数 |
| `maidong_bulk_running / maidong_bulk_total / maidong_bulk_done / maidong_bulk_failed` | 批量下载状态：是否运行中 / 总量 / 已完成 / 失败数 |
| `maidong_backup_last_ok / maidong_backup_last_run_timestamp_seconds` | 最近一次备份是否成功（1/0）/ 最近一次备份时间（备份未跑过时不输出） |

> 如果设了 `ACCESS_TOKEN`，`/metrics` 同样要鉴权。**推荐用标准 `Authorization: Bearer <ACCESS_TOKEN>` 请求头**（本服务的鉴权同时接受 `X-Access-Token` 头、`?token=` 查询参数和 Cookie；Bearer 头不会像 `?token=` 那样留在 Prometheus 日志和浏览器历史里）。仍推荐把 Prometheus 放在本机回环，由回环豁免直接抓；不要关闭鉴权裸奔在公网。另注意保护 `prometheus.yml` 文件权限。

## 2. Prometheus 抓取配置

在 `prometheus.yml` 的 `scrape_configs` 里加：

```yaml
scrape_configs:
  - job_name: maidong-ktv
    scrape_interval: 30s
    metrics_path: /metrics
    # 仅当服务端设了 ACCESS_TOKEN 时需要；没设就删掉 authorization 两行
    authorization:
      type: Bearer
      credentials: '<把你 ACCESS_TOKEN 填这里>'
    static_configs:
      - targets: ['192.168.1.10:8080']   # 改成 NAS 的 IP:端口
```

重启 Prometheus 后，在 `/targets` 页面确认 `maidong-ktv` 状态为 UP。

## 3. 导入 Grafana 看板

1. Grafana → Dashboards → New → Import → Upload JSON file → 选 `docs/grafana/dashboard.json`。
2. 顶部 `Prometheus` 数据源下拉选你配好的那个（模板变量 `DS_PROMETHEUS`）。
3. 看板含 7 个面板：请求速率、5xx 错误率、慢请求、下载并发/排队、磁盘剩余、直播并发/缓存队列、运行时长。

## 4. 告警规则

`docs/grafana/alerts.yml` 是 Prometheus 原生规则文件格式（不是 Grafana 内置告警）。放到 Prometheus 的 rules 目录并在 `prometheus.yml` 引用：

```yaml
rule_files:
  - /etc/prometheus/rules/maidong-alerts.yml
```

四条规则默认阈值偏保守（5xx > 5%、磁盘 < 2GB、直播并发 > 20、待缓存 > 50），按自家 NAS 的带宽和曲库规模调整 `for` 与表达式。告警通知走 Alertmanager，本仓库不配置。

## 5. GitHub 上可参考的现成资源（本次调研用到）

只做格式/结构参考，**没有把任何第三方 JSON 或规则文件复制进本仓库**，避免引入上游许可证义务：

- [grafana/grafana](https://github.com/grafana/grafana) — AGPL-3.0，官方 dashboard JSON schema 与 panel 字段定义（`schemaVersion`、templating datasource 变量写法即参考此项目）。
- [vegasbrianc/prometheus](https://github.com/vegasbrianc/prometheus) — MIT，现成 Prometheus + Grafana + Alertmanager 的 `prometheus/alert.rules` 分组格式与 `docker-compose` 编排，适合照着搭最小监控栈。
- [stefanprodan/dockprom](https://github.com/stefanprodan/dockprom) — MIT，Docker 主机监控看板（cAdvisor/node_exporter），如果你还想顺带看 NAS 容器 CPU/内存可借用其 panel。
- [prometheus-operator/kube-prometheus](https://github.com/prometheus-operator/kube-prometheus) — Apache-2.0，K8s 场景才需要；家庭 NAS 单机不用装。

> 本仓库对上游 `Mrtangji/maidong-ktv` 是**固定 commit 3c7b4c8 的只读引用**（上游仓库未声明 LICENSE），监控配置全部是本项目自己写的，不混入上游代码。
