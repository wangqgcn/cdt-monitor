# cdt-monitor

阿里云 ECS + CDT 流量监控 Bot：按地域统计 CDT 公网流量，超过阈值自动关机止损、低于阈值自动开机，每日推送状态与账单汇报，并通过 Telegram Bot 远程控制实例。

- 以 Docker 容器运行，镜像 `ghcr.io/wangqgcn/cdt-monitor:latest`，支持 amd64 / arm64，拉取约 20 MB。
- 部署时**不需要下载源码**：照着下面的步骤，把页面上的文本复制到服务器终端执行即可。
- 配置是一份手工编写的 `config.json`，运行状态单独保存在 `data/` 目录；不需要开放任何端口。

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

## 部署

以下命令都在服务器上以 root 执行，按顺序逐段复制即可。

### 1. 安装 Docker（已安装可跳过）

```bash
curl -fsSL https://get.docker.com | sh
```

需要 Docker Compose v2（`docker compose version` 能输出版本号即可，上面的脚本已包含）。

### 2. 创建部署目录

```bash
mkdir -p /opt/cdt-monitor/config /opt/cdt-monitor/data && cd /opt/cdt-monitor
```

后续命令都在 `/opt/cdt-monitor` 目录下执行。

### 3. 创建 docker-compose.yml

整段复制执行：

```bash
cat > docker-compose.yml <<'EOF'
services:
  cdt-monitor:
    image: ${CDT_MONITOR_IMAGE:-ghcr.io/wangqgcn/cdt-monitor:latest}
    container_name: cdt-monitor
    restart: unless-stopped
    init: true
    # 需与 ./config、./data 的属主一致：chown -R 1000:1000 config data
    user: "${PUID:-1000}:${PGID:-1000}"
    # environment:
    #   HTTPS_PROXY: http://127.0.0.1:7890   # 服务器无法直连 Telegram 时使用
    #   NO_PROXY: .aliyuncs.com               # 阿里云 API 不走代理
    volumes:
      - ./config:/config:ro   # config.json：手工维护，程序只读
      - ./data:/data          # 运行状态：暂停标记、定时计划、巡检状态、Bot 游标
    stop_grace_period: 2m     # 等待进行中的开关机请求完成
    logging:
      driver: json-file
      options:
        max-size: "10m"
        max-file: "3"
EOF
```

### 4. 创建 config.json

先整段复制执行，生成配置模板：

```bash
cat > config/config.json <<'EOF'
{
  "_comment": "以下划线开头的字段是注释，会被忽略。复制为 config/config.json 后按实际情况修改。",
  "telegram": {
    "bot_token": "123456789:REPLACE_WITH_YOUR_BOT_TOKEN",
    "chat_id": -1001234567890,
    "admin_users": [123456789]
  },
  "bark": {
    "url": ""
  },
  "settings": {
    "timezone": "Asia/Shanghai",
    "monitor_interval_seconds": 120,
    "report_time": "09:00",
    "log_level": "INFO"
  },
  "accounts": {
    "intl": {
      "access_key_id": "LTAI_REPLACE_ME",
      "access_key_secret": "REPLACE_ME",
      "site": "international"
    },
    "cn": {
      "access_key_id": "LTAI_REPLACE_ME_TOO",
      "access_key_secret": "REPLACE_ME_TOO",
      "site": "china"
    }
  },
  "instances": [
    {
      "name": "香港",
      "account": "intl",
      "region": "cn-hongkong",
      "instance_id": "i-REPLACEHK",
      "traffic_limit_gib": 180,
      "resource_group_id": "",
      "enabled": true
    },
    {
      "name": "上海",
      "account": "cn",
      "region": "cn-shanghai",
      "instance_id": "i-REPLACESH",
      "traffic_limit_gib": 18,
      "enabled": true
    }
  ]
}
EOF
```

再把模板里的示例值换成你自己的（字段含义见 [config.json 说明](#configjson-说明)）。模板里有国际站、中国站两个账号和两台实例，用不到的整段删掉即可：

```bash
vi config/config.json
```

> 也可以先把上面的模板复制到本地编辑器改好，再替换 `cat` 与 `EOF` 之间的内容后执行，省去在服务器上编辑。

### 5. 设置文件权限

`config.json` 含 AccessKey 和 Bot Token，只允许容器内的运行用户（uid 1000）读取：

```bash
chmod 600 config/config.json && chown -R 1000:1000 config data
```

### 6. 校验配置

首次执行会自动拉取镜像。只检查配置格式，不调用云 API、不发送通知：

```bash
docker compose run --rm cdt-monitor check
```

通过时会列出每台实例的账号、地域、阈值和监控状态；失败时会指出具体字段，例如 `instances[1].account 引用了不存在的账号：cn`，按提示修改后再次执行。

`check` 不能验证密钥权限、网络连通或余额接口权限，这些在启动后确认。

### 7. 启动

同一个 Bot Token、同一组实例只能在一处运行。如果是从旧版脚本迁移，先在旧服务器执行 `sh /root/install-aliyun-monitor.sh stop`，见[从旧版脚本迁移](#从旧版脚本迁移)。

```bash
docker compose up -d
```

### 8. 确认运行正常

```bash
docker compose ps
```

```bash
docker compose logs -f --tail 100
```

启动约 10 秒后日志中应出现每台实例的巡检结果，如 `[香港] 流量安全（12.34/180.00 GiB），实例运行中`，按 `Ctrl+C` 退出日志。容器健康检查显示 healthy 不等于云 API 权限和网络已通过；请在 Telegram 发送 `/status` 确认实际查询成功。

## 升级

```bash
cd /opt/cdt-monitor && docker compose pull && docker compose up -d
```

`config/` 和 `data/` 不受影响。需要固定版本时，把 `docker-compose.yml` 中的 `latest` 换成具体标签，例如 `sha-d650209`；发布 `v1.2.3` 标签后也可以用 `1.2.3`、`1.2`。

## 从旧版脚本迁移

1. 在旧服务器停用旧监控，避免两套程序同时控制同一组实例：

   ```bash
   sh /root/install-aliyun-monitor.sh stop
   ```

2. 按下表把旧的 `/opt/scripts/config.json` 改写成新格式，然后按上面的部署步骤操作：

   | 旧版 `/opt/scripts/config.json` | 新版 `config/config.json` |
   | --- | --- |
   | 顶层 `admin_users` | 移到 `telegram.admin_users` |
   | `telegram.chat_id`（字符串） | `telegram.chat_id`（数字） |
   | `bark.bark_url` | `bark.url` |
   | `users[].ak` / `sk` | 放进 `accounts.<账号名>.access_key_id` / `access_key_secret`，实例里用 `account` 引用账号名 |
   | `bill_endpoint` 为 `business.ap-southeast-1.aliyuncs.com` | 账号里写 `"site": "international"` |
   | `bill_endpoint` 为 `business.aliyuncs.com` | 账号里写 `"site": "china"` |
   | `users[]` | `instances[]` |
   | `traffic_limit` | `traffic_limit_gib` |
   | `resgroup` | `resource_group_id` |
   | `paused` / `disabled` | 删除；要停用实例写 `"enabled": false` |
   | `currency` / `quota` | 删除（新版会报“未知字段”） |

3. 旧版的定时计划和暂停状态不会自动迁移，启动后在 Telegram 用 `/timer_add`、`/pause` 重新设置。

## config.json 说明

以 `_` 开头的字段视为注释并被忽略；其他未知字段会报错，避免拼写错误被静默忽略（例如把 `enabled` 写成 `enable`）。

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

实例是否自动巡检 = `config.json` 中 `enabled` 为 `true` **且** `instances.json` 中未暂停。迁移服务器时把整个 `/opt/cdt-monitor` 目录复制过去即可保留暂停状态和定时计划。

## 常用运维命令

均在 `/opt/cdt-monitor` 目录下执行。

| 操作 | 命令 |
| --- | --- |
| 停用整套监控 | `docker compose stop` |
| 重新启用 | `docker compose start` |
| 查看状态 | `docker compose ps` |
| 查看日志 | `docker compose logs -f --tail 100` |
| 校验配置 | `docker compose exec cdt-monitor cdt-monitor check` |
| 立即发送一次日报 | `docker compose exec cdt-monitor cdt-monitor report` |
| 立即执行一次巡检 | `docker compose exec cdt-monitor cdt-monitor monitor` |
| 立即执行到期的定时计划 | `docker compose exec cdt-monitor cdt-monitor timers` |
| 删除容器 | `docker compose down`（`config/`、`data/` 保留） |

- `docker compose stop` 会等待进行中的开关机请求完成（最多 2 分钟）再退出；已提交给云端的异步操作不会撤回。
- 手动 `report` 会实际发送日报，不受每日发送标记限制。
- 手动 `monitor` 会执行实际监控逻辑，可能触发开机或超流量关机；与后台巡检共用锁，不会重叠执行。

### 日报规则

日报在 `report_time` 起 10 分钟窗口内发送（默认 09:00–09:10）；每日最多尝试 3 次，任一通知渠道成功后当天不再自动发送。窗口内容器恢复运行可以补发；超出窗口或三次均失败后，当天不再自动补发，可用上表命令手动发送。网络超时、消息分段发送失败或进程中断时，重试可能重复部分消息，不承诺通知严格只送达一次。

总账单按同一 AccessKey 和账单节点去重；同一阿里云账号若配置了不同 AccessKey，可能显示多组重复总账单，建议同一账号只配置一组凭据。

### 网络代理

服务器无法直连 Telegram 时，编辑 `docker-compose.yml`，去掉 `environment` 三行开头的 `#` 并填写代理地址，然后执行 `docker compose up -d`。代理对容器内所有 HTTPS 请求生效，`NO_PROXY: .aliyuncs.com` 让阿里云 API 直连。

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

- 容器以非 root 用户（uid 1000）运行，`config/` 只读挂载，不监听任何端口。
- 阿里云 API 使用 RPC 签名 V1（HMAC-SHA1），参数放在 HTTPS POST 请求体中，AccessKeyId 和签名不会出现在 URL 里。
- 日志和 Telegram 消息只包含错误码，不输出 AccessKey、签名、Bot Token 或接口返回的原始错误信息。
- Bot 启动时若发现该 Token 已设置 Webhook 会拒绝轮询，避免抢占另一套部署；Telegram 游标先持久化再处理，进程崩溃后不会重放开关机命令；超过 2 分钟的旧消息会被忽略。
- 巡检、Bot 确认操作、定时计划之间互斥，巡检不会撤销刚刚执行的手动暂停或关机。
- 与原监控面板等其他程序共存时，请关闭它们的自动启停，避免两个程序发出相反的操作。

## 开发

以下内容仅修改代码时需要，部署不需要。

```bash
git clone https://github.com/wangqgcn/cdt-monitor.git && cd cdt-monitor
```

```bash
python3 -m venv .venv && .venv/bin/pip install -e '.[dev]'
```

```bash
.venv/bin/pytest
```

本地运行时用环境变量指定路径：

```bash
CDT_CONFIG=./config/config.json CDT_DATA_DIR=./data .venv/bin/cdt-monitor check
```

本地构建镜像并用它启动（`CDT_MONITOR_IMAGE` 覆盖 `docker-compose.yml` 中的默认镜像）：

```bash
docker build -t cdt-monitor:dev .
```

```bash
CDT_MONITOR_IMAGE=cdt-monitor:dev docker compose up -d
```

`docker-compose.yml` 与 `config.example.json` 是 README 部署步骤中两段模板的原件，修改时需同步更新 README，`tests/test_readme.py` 会检查两者一致。

### 镜像发布

`.github/workflows/docker.yml` 先运行测试，再构建 `linux/amd64`、`linux/arm64` 镜像推送到 `ghcr.io/wangqgcn/cdt-monitor`：

| 触发 | 镜像标签 |
| --- | --- |
| 推送 `main` | `latest`、`sha-<短提交号>` |
| 推送标签 `v1.2.3` | `1.2.3`、`1.2`、`sha-<短提交号>` |

### 代码结构

| 模块（`src/cdt_monitor/`） | 职责 |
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
