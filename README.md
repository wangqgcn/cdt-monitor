# cdt-monitor

阿里云 ECS + CDT 流量监控 Bot：按地域统计 CDT 公网流量，超过阈值自动关机、低于阈值自动开机，每日推送状态和账单，并可通过 Telegram 远程控制实例。

镜像为 `ghcr.io/wangqgcn/cdt-monitor:latest`（amd64 / arm64）。部署不需要源码，也不开放任何端口。

## 部署

在服务器上以 root 执行：

```bash
# 1. 安装 Docker（已安装可跳过）
curl -fsSL https://get.docker.com | sh

# 2. 下载 compose 文件和配置模板
mkdir -p /opt/cdt-monitor/config /opt/cdt-monitor/data && cd /opt/cdt-monitor
curl -fsSLo docker-compose.yml https://raw.githubusercontent.com/wangqgcn/cdt-monitor/main/docker-compose.yml
curl -fsSLo config/config.json https://raw.githubusercontent.com/wangqgcn/cdt-monitor/main/config.example.json

# 3. 修改配置：填入 Bot Token、AccessKey、实例，删掉用不到的示例
vi config/config.json
chmod 600 config/config.json && chown -R 1000:1000 config data

# 4. 校验并启动
docker compose run --rm cdt-monitor check
docker compose up -d
```

启动后执行 `docker compose logs -f`，日志中出现类似 `[香港] 流量安全（12.34/180.00 GiB）` 的内容，再在 Telegram 发送 `/status`，能正常返回就说明部署成功。

> 同一个 Bot Token、同一组实例只能在一处运行。从旧版脚本迁移时，先在旧服务器执行 `sh /root/install-aliyun-monitor.sh stop`。

## 工作方式

- 每 2 分钟巡检一次。达到阈值时停止实例（不强制、不删除），低于阈值时启动处于 `Stopped` 状态的实例。
- 每天 09:00 推送实例状态、当月账单和余额。
- 同一账号、同一地域的实例共享该地域的流量值。
- 阈值只是止损设置，不代表免费额度，计费请以阿里云控制台为准。CDT 数据可能会延迟更新。

## 配置

`config/config.json` 修改后会自动生效，不需要重启。配置写错时，程序会在 Telegram 通知，并继续使用上一份有效配置。以 `_` 开头的字段视为注释。

| 字段 | 说明 |
| --- | --- |
| `telegram.bot_token` | BotFather 提供的 Token |
| `telegram.chat_id` | 接收通知的会话 ID（群组为负数） |
| `telegram.admin_users` | 允许控制实例的用户 ID 列表 |
| `bark.url` | Bark 推送地址，可留空 |
| `settings.timezone` | 时区，默认 `Asia/Shanghai` |
| `settings.monitor_interval_seconds` | 巡检间隔，默认 `120` |
| `settings.report_time` | 日报时间，默认 `09:00` |
| `accounts.<名称>` | `access_key_id`、`access_key_secret`、`site`（`international` 或 `china`） |
| `instances[]` | `name`（唯一备注）、`account`、`region`、`instance_id`、`traffic_limit_gib`（阈值；内地建议 18，香港及境外建议 180）、可选 `resource_group_id`、`enabled` |

AccessKey 需要以下权限：`ListCdtInternetTraffic`、`DescribeInstances`、`StartInstance`、`StopInstance`、`RebootInstance`、`QueryInstanceBill`、`QueryBillOverview`、`QueryAccountBalance`。建议使用只授予这些权限的 RAM 用户。

## Telegram 命令

仅 `admin_users` 中的用户可以使用。控制类操作需要点击确认按钮。下表中的“实例”可以填实例 ID 或备注。

| 命令 | 功能 |
| --- | --- |
| `/menu` | 选择实例并操作 |
| `/list` | 实例列表 |
| `/status 实例` | 状态、流量、账单 |
| `/start_instance 实例` | 检查阈值后开机，并恢复监控 |
| `/stop 实例` | 暂停监控并关机 |
| `/reboot 实例` | 重启 |
| `/pause 实例` / `/resume 实例` | 暂停 / 恢复自动监控 |
| `/timers` | 查看定时计划 |
| `/timer_add 实例 start\|stop HH:MM` | 添加每日定时开机或关机，例如 `/timer_add 上海 stop 23:00` |
| `/timer_del 计划ID` | 删除定时计划 |

定时关机会同时暂停监控，避免实例被立即重新拉起。定时开机前也会检查流量阈值。

## 常用命令

以下命令都在 `/opt/cdt-monitor` 目录下执行。

| 操作 | 命令 |
| --- | --- |
| 升级 | `docker compose pull && docker compose up -d` |
| 查看日志 | `docker compose logs -f --tail 100` |
| 停止 / 启动 | `docker compose stop` / `docker compose start` |
| 校验配置 | `docker compose exec cdt-monitor cdt-monitor check` |
| 立即巡检 | `docker compose exec cdt-monitor cdt-monitor monitor` |
| 立即发日报 | `docker compose exec cdt-monitor cdt-monitor report` |

服务器无法直连 Telegram 时，取消 `docker-compose.yml` 中 `environment` 几行的注释并填写代理地址，然后执行 `docker compose up -d`。

运行状态（暂停标记、定时计划等）保存在 `data/` 中。迁移服务器时，把整个 `/opt/cdt-monitor` 目录复制过去即可。

## 开发

```bash
git clone https://github.com/wangqgcn/cdt-monitor.git && cd cdt-monitor
python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'
.venv/bin/pytest
```
