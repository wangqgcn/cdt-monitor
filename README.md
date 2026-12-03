# cdt-monitor

阿里云 ECS + CDT 流量监控 Bot：按地域统计 CDT 公网流量，超过阈值自动关机止损、低于阈值自动开机，每日推送状态与账单汇报，并通过 Telegram Bot 远程控制实例。

以 Docker 容器运行，用 `docker compose` 部署；配置是一份手工编写的 `config.json`，运行状态单独保存在 `data/` 目录。

镜像基于 `python:3.12-alpine`，运行时只依赖 `requests` 和 `tzdata`（阿里云 API 签名用标准库实现，不引入 `aliyun-python-sdk-core` 及其 `cryptography` 依赖），预计解压后约 55–60 MB、拉取约 20 MB，实际以 GitHub Actions 构建结果为准。

## 默认行为

| 项目 | 默认设置 |
| --- | --- |
| 流量巡检 | 容器启动 10 秒后首次执行，之后每 120 秒一次（`settings.monitor_interval_seconds`） |
| 每日汇报 | 每天 09:00（`settings.report_time`），时区 `Asia/Shanghai`（`settings.timezone`） |
| 定时开关机 | 每天重复，按 `settings.timezone` 执行，每分钟检查 |
| 关机阈值 | 每台实例单独配置 `traffic_limit_gib`，建议中国内地 18 GiB、香港及境外 180 GiB |
| 流量统计 | 按账号、地域分别统计，同账号同地域的多台实例共享该地域流量值 |
| 账单 | 实例 ECS 当月账单、账号当月税前总账单、账号余额 |
| 日志 | 输出到 stdout，用 `docker compose logs` 查看，单文件 10 MB × 3 自动轮转 |
| 修改配置 | 编辑 `config/config.json` 后自动生效，无需重启 |

阈值是程序的止损设置，不是免费额度承诺；免费额度及计费以阿里云控制台为准。CDT 数据可能延迟更新，每 2 分钟巡检不代表流量数据每 2 分钟刷新。

实例启用监控、查询成功且流量低于阈值时，程序会尝试启动处于 `Stopped` 状态的实例；达到阈值时会尝试停止运行中的实例（`ForceStop=false`，不强制关机、不删除、不改计费方式）。启动能否成功取决于云端资源及接口结果，不能恢复已删除的实例。

## 快速开始

需要 Docker 和 Docker Compose v2。

### 1. 准备部署目录

```bash
git clone <本仓库地址> cdt-monitor
```

```bash
cd cdt-monitor
```

```bash
mkdir -p config data
```

```bash
cp config.example.json config/config.json
```

> 使用 GHCR 预构建镜像时，服务器上只需要 `docker-compose.yml`、`config/`、`data/` 三样东西，见[使用 GHCR 镜像](#使用-ghcr-镜像)。

### 2. 编写 config.json

```bash
vi config/config.json
```

字段说明见下一节。改完后收紧权限，并把属主交给容器内的运行用户（uid 1000）：

```bash
chmod 600 config/config.json
```

```bash
sudo chown -R 1000:1000 config data
```

`config.json` 含 AccessKey 和 Bot Token，不要提交到 Git（`.gitignore` 已忽略 `config/` 和 `data/`），也不要公开分享。

### 3. 校验配置（不调用云 API、不发送通知）

```bash
docker compose run --rm cdt-monitor check
```

通过时会列出每台实例的账号、地域、阈值和监控状态；失败时会指出具体字段，例如 `instances[1].account 引用了不存在的账号：cn`。

`check` 只验证本机配置和状态文件，不能验证密钥权限、网络连通或余额接口权限。

### 4. 启动

同一个 Bot Token、同一组实例只能在一处运行。如果是从旧版脚本迁移，先在旧服务器执行 `sh install-aliyun-monitor.sh stop`。

```bash
docker compose up -d --build
```

### 5. 确认运行正常

```bash
docker compose ps
```

```bash
docker compose logs -f --tail 100
```

启动约 10 秒后日志中应出现每台实例的巡检结果，如 `[香港] 流量安全（12.34/180.00 GiB），实例运行中`。容器运行、健康检查为 healthy，不等于云 API 权限和网络已通过；请在 Telegram 发送 `/status` 确认实际查询成功。

## config.json 说明

完整示例见 [config.example.json](config.example.json)。以 `_` 开头的字段视为注释并被忽略；其他未知字段会报错，避免拼写错误被静默忽略（例如把 `enabled` 写成 `enable`）。

### telegram（必填）

| 字段 | 说明 |
| --- | --- |
| `bot_token` | BotFather 提供的 Token，形如 `123456789:AAxxxx` |
| `chat_id` | 接收通知的会话 ID，群组为负数 |
| `admin_users` | 允许控制实例的 Telegram 用户 ID 列表（正整数，不能填群组 ID） |

### bark（可选）

| 字段 | 说明 |
| --- | --- |
| `url` | Bark 推送地址，留空则不推送 |

### settings（可选，均有默认值）

| 字段 | 默认值 | 说明 |
| --- | --- | --- |
| `timezone` | `Asia/Shanghai` | 日报、定时计划、账单月份、日志时间所用时区 |
| `monitor_interval_seconds` | `120` | 巡检间隔，60–86400 秒 |
| `report_time` | `09:00` | 每日汇报时间 `HH:MM` |
| `log_level` | `INFO` | `DEBUG` / `INFO` / `WARNING` / `ERROR` |

### accounts（必填）

以账号名为键，实例通过账号名引用，同一账号的多台实例无需重复填写密钥。

| 字段 | 说明 |
| --- | --- |
| `access_key_id` | AccessKey ID |
| `access_key_secret` | AccessKey Secret |
| `site` | `international`（国际站，账单以 USD 显示）或 `china`（中国站，账单以 CNY 显示） |

AccessKey 需要的权限：CDT `ListCdtInternetTraffic`；ECS `DescribeInstances`、`StartInstance`、`StopInstance`、`RebootInstance`；费用中心 `QueryInstanceBill`、`QueryBillOverview`、`QueryAccountBalance`。建议使用只授予这些权限的 RAM 用户。

### instances（必填）

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 备注，必须唯一；Telegram 命令可用备注代替实例 ID |
| `account` | 是 | `accounts` 中的账号名 |
| `region` | 是 | 地域代码，如 `cn-hongkong`、`cn-shanghai`、`ap-southeast-1` |
| `instance_id` | 是 | 以 `i-` 开头的实例 ID |
| `traffic_limit_gib` | 是 | 该实例所在地域的关机阈值（GiB） |
| `resource_group_id` | 否 | 资源组 ID |
| `enabled` | 否 | 默认 `true`；设为 `false` 时不做自动巡检，且 Telegram 无法恢复，只能改配置 |

### 修改配置

直接编辑 `config/config.json`，程序检测到文件变化后在下一轮自动重新加载，无需重启容器。修改后建议先校验：

```bash
docker compose exec cdt-monitor cdt-monitor check
```

如果改错了（JSON 语法错误、字段不合法），程序会记录错误、在 Telegram 通知一次，并**继续使用上一份有效配置**，不会因为手误停止监控。修正文件后自动恢复。

## 运行状态（data/）

程序对 `config.json` 只读（容器以 `:ro` 挂载 `config/`），所有运行中产生的数据写入 `data/state/`：

| 文件 | 内容 |
| --- | --- |
| `instances.json` | Telegram `/pause`、`/stop`、定时计划写入的暂停标记 |
| `timers.json` | 每日定时开关机计划 |
| `monitor.json` | 巡检失败计数、启动失败冷却、告警冷却 |
| `report.json` | 当日日报是否已发送、尝试次数 |
| `bot_cursor.json` | Telegram 更新游标，避免重启后重复执行命令 |
| `locks/` | 巡检、Bot、定时计划之间的互斥锁 |

实例是否自动巡检 = `config.json` 中 `enabled` 为 `true` **且** `instances.json` 中未暂停。迁移服务器时把 `config/` 和 `data/` 一起复制即可保留暂停状态和定时计划。

## 常用运维命令

| 操作 | 命令 |
| --- | --- |
| 启动 / 更新后重建 | `docker compose up -d --build` |
| 停用整套监控 | `docker compose stop` |
| 重新启用 | `docker compose start` |
| 查看状态 | `docker compose ps` |
| 查看日志 | `docker compose logs -f --tail 100` |
| 校验配置 | `docker compose exec cdt-monitor cdt-monitor check` |
| 立即发送一次日报 | `docker compose exec cdt-monitor cdt-monitor report` |
| 立即执行一次巡检 | `docker compose exec cdt-monitor cdt-monitor monitor` |
| 立即执行到期的定时计划 | `docker compose exec cdt-monitor cdt-monitor timers` |
| 彻底删除容器 | `docker compose down`（`config/`、`data/` 保留） |

- `docker compose stop` 会等待进行中的开关机请求完成（最多 2 分钟）再退出；已提交给云端的异步操作不会撤回。
- 手动 `report` 会实际发送日报，不受每日发送标记限制。
- 手动 `monitor` 会执行实际监控逻辑，可能触发开机或超流量关机；与后台巡检共用锁，不会重叠执行。

### 日报规则

日报在 `report_time` 起 10 分钟窗口内发送（默认 09:00–09:10）；每日最多尝试 3 次，任一通知渠道成功后当天不再自动发送。窗口内容器恢复运行可以补发；超出窗口或三次均失败后，当天不再自动补发，可用上表命令手动发送。网络超时、消息分段发送失败或进程中断时，重试可能重复部分消息，不承诺通知严格只送达一次。

总账单按同一 AccessKey 和账单节点去重；同一阿里云账号若配置了不同 AccessKey，可能显示多组重复总账单，建议同一账号只配置一组凭据。

### 网络代理

服务器无法直连 Telegram 时，在 `docker-compose.yml` 中取消 `environment` 的注释，设置 `HTTPS_PROXY`。代理对容器内所有 HTTPS 请求生效，用 `NO_PROXY: .aliyuncs.com` 让阿里云 API 直连。

## 使用 GHCR 镜像

仓库推送到 GitHub 后，`.github/workflows/docker.yml` 会在推送 `main` 分支或 `v*` 标签时先跑测试，再构建 `linux/amd64`、`linux/arm64` 镜像并推送到 `ghcr.io/<owner>/cdt-monitor`：

| 触发 | 镜像标签 |
| --- | --- |
| 推送 `main` | `latest`、`sha-<短提交号>` |
| 推送标签 `v1.2.3` | `1.2.3`、`1.2`、`sha-<短提交号>` |

服务器上无需源码，只要 `docker-compose.yml`、`config/`、`data/`，并在同目录创建 `.env`：

```bash
echo 'CDT_MONITOR_IMAGE=ghcr.io/<owner>/cdt-monitor:latest' > .env
```

```bash
docker compose pull
```

```bash
docker compose up -d
```

GHCR 包默认私有：在 GitHub 的 Packages 设置中改为 Public，或先在服务器执行 `docker login ghcr.io`。

## Telegram 命令

| 命令 | 功能 |
| --- | --- |
| `/start` 或 `/help` | 显示帮助 |
| `/menu` | 选择实例，查看状态及操作按钮 |
| `/list` | 查看实例列表及暂停状态 |
| `/status 实例ID或唯一备注` | 查询状态、地域流量及账单 |
| `/start_instance 实例ID或唯一备注` | 检查流量阈值后开机，并恢复监控 |
| `/stop 实例ID或唯一备注` | 暂停自动监控并关机，避免下一轮自动拉起 |
| `/reboot 实例ID或唯一备注` | 提交重启请求 |
| `/pause 实例ID或唯一备注` | 暂停自动监控 |
| `/resume 实例ID或唯一备注` | 恢复自动监控，后续可能按阈值自动开关机 |
| `/timers` | 查看全部每日定时计划 |
| `/timers 实例ID或唯一备注` | 查看单台实例的计划 |
| `/timer_add 实例ID或唯一备注 start HH:MM` | 添加每日定时开机计划 |
| `/timer_add 实例ID或唯一备注 stop HH:MM` | 添加每日定时关机计划 |
| `/timer_del 计划ID` | 删除计划 |

仅 `admin_users` 中的用户可使用。控制操作须点击确认按钮，确认在 2 分钟内有效。开关机与重启是异步请求，需刷新状态确认最终结果。`config.json` 中 `enabled: false` 的实例无法通过 `/resume`、`/start_instance` 或定时开机恢复。

### 定时开关机示例

将“上海”换成配置中的唯一备注或实例 ID。每天 08:00 开机：

```text
/timer_add 上海 start 08:00
```

每天 23:00 关机：

```text
/timer_add 上海 stop 23:00
```

添加后点击 Bot 返回的“确认”按钮，计划才会保存。用 `/timers` 查看计划 ID，用 `/timer_del 计划ID` 删除（同样需要确认）。也可通过 `/menu` 选择实例，点击“定时计划”查看。

### 定时计划的行为

- 按 `settings.timezone`（默认北京时间）每天重复，与服务器系统时区无关。
- 每分钟检查一次，可能受接口耗时及巡检锁影响，不保证精确到秒。
- 计划保存在 `data/state/timers.json`，容器或服务器重启后保留。
- 定时关机先暂停自动监控，再提交停止请求，避免巡检立即重新开机。
- 定时开机检查地域流量阈值；查询失败、暂无地域明细或达到阈值时不启动。请求处理成功后恢复自动监控。
- 单独 `/pause` 只暂停流量巡检，不删除定时计划；如不希望计划再开机，请同时删除计划。
- 同一实例、同一时刻不能添加重复或互相冲突的计划；最多 100 条。
- 计划执行失败会告警，本次不自动重放；下一天的计划保留。请按告警核对实例和监控暂停状态。
- 若错过执行时间不超过 5 分钟，会在下一轮尝试执行；超过 5 分钟则跳过本次并通知，避免机器恢复后执行过时的开关机操作。
- 删除计划不改变实例当前运行状态，也不改变监控的暂停设置。
- 修改 `settings.timezone` 后，已有计划在下一次执行后按新时区计算。

## 安全说明

- 容器以非 root 用户（uid 1000）运行，`config/` 只读挂载。
- 阿里云 API 使用 RPC 签名 V1（HMAC-SHA1），参数放在 HTTPS POST 请求体中，AccessKeyId 和签名不会出现在 URL 里。
- 日志和 Telegram 消息只包含错误码，不输出 AccessKey、签名、Bot Token 或接口返回的原始错误信息。
- Bot 启动时若发现该 Token 已设置 Webhook 会拒绝轮询，避免抢占另一套部署；Telegram 游标先持久化再处理，进程崩溃后不会重放开关机命令；超过 2 分钟的旧消息会被忽略。
- 巡检、Bot 确认操作、定时计划之间互斥，巡检不会撤销刚刚执行的手动暂停或关机。
- 与原监控面板等其他程序共存时，请关闭它们的自动启停，避免两个程序发出相反的操作。

## 开发

```bash
python3 -m venv .venv
```

```bash
.venv/bin/pip install -e '.[dev]'
```

```bash
.venv/bin/pytest
```

本地运行时用环境变量指定路径：

```bash
CDT_CONFIG=./config/config.json CDT_DATA_DIR=./data .venv/bin/cdt-monitor check
```

代码结构（`src/cdt_monitor/`）：

| 模块 | 职责 |
| --- | --- |
| `config.py` | `config.json` 模型、校验、热加载 |
| `storage.py` | 路径、原子写 JSON、文件锁、心跳 |
| `state.py` | 运行时暂停标记 |
| `aliyun.py` | 阿里云 RPC 签名与请求；CDT 流量、ECS 状态与开关机、账单接口 |
| `notifier.py` | Telegram 与 Bark 通知 |
| `monitor.py` | 流量巡检与自动开关机 |
| `control.py` | 手动/定时控制操作 |
| `timers.py` | 每日定时计划 |
| `report.py` | 实例状态与每日汇报 |
| `bot.py` | Telegram 长轮询与命令处理 |
| `scheduler.py` | 常驻进程：调度、Bot 线程、优雅退出、健康检查 |
