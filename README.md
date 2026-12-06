# cdt-monitor

阿里云 ECS + CDT 流量监控 Bot：按地域统计 CDT 公网流量，超过阈值自动关机、低于阈值自动开机，每日推送状态和账单，并可通过 Telegram 远程控制实例。

运行在 Cloudflare Workers + Durable Objects 上，不需要服务器。Cloudflare 免费计划即可运行（每天约 1,500 次请求，远低于 10 万次的额度）。

## 部署

有两种方式，任选其一：全程在网页上完成，或者用本地命令行。

### 方式一：网页端部署（不需要命令行）

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/wangqgcn/cdt-monitor)

1. **部署 Worker**：点击上面的按钮，用 GitHub 账号授权。Cloudflare 会把本仓库复制到你的 GitHub 账号，自动创建 Durable Object 并完成部署。
   - 部署页面会要求填写 `CONFIG`：粘贴整个 `config.json` 的内容（格式见 [config.example.json](config.example.json) 和下文的[配置](#配置)说明）。暂时没准备好可以先填 `{}`，后面再改。
   - 你也可以 fork 本仓库，再在 Cloudflare 控制台的 **Workers & Pages → Create application → GitHub** 中选择 fork 出来的仓库，Worker 名称保持 `cdt-monitor`（要和 `wrangler.jsonc` 一致），部署后在第 2 步添加 `CONFIG`。
2. **填写或修改配置**：在 Cloudflare 控制台打开 **Workers & Pages → cdt-monitor → Settings → Variables and Secrets**，添加或编辑 `CONFIG`（类型选 Secret），粘贴 `config.json` 的内容后保存。
3. **把 Bot 接到 Worker**：在浏览器打开 `https://cdt-monitor.<你的子域>.workers.dev/setup`（Worker 地址可以在控制台的 Worker 概览页看到），输入 Bot Token 并提交。页面会校验 `CONFIG`，如果有字段写错会指出是哪一个；校验通过后自动设置 Telegram Webhook 并注册命令菜单，同时显示程序所在的 Cloudflare 机房和当前出口 IP。
4. **验证**：在 Telegram 发送 `/status`，能正常返回就说明部署成功。运行日志在控制台的 **Worker → Logs** 中查看。

之后在控制台保存 `CONFIG` 就会生效，不需要重新部署代码；改完建议打开 `/setup` 提交一次做校验。更换 Bot Token 后必须再提交一次 `/setup`。

### 方式二：命令行部署

需要 Node.js 22.18 或更高版本。

1. 下载代码并登录 Cloudflare：

   ```bash
   git clone https://github.com/wangqgcn/cdt-monitor.git && cd cdt-monitor
   npm ci
   npx wrangler login
   ```

2. 填写配置并离线校验。`config.json` 已在 `.gitignore` 中，不会被提交：

   ```bash
   cp config.example.json config.json
   npm run check -- config.json
   ```

3. 部署 Worker 并上传配置。`wrangler deploy` 结束时会打印 Worker 地址，形如 `https://cdt-monitor.<你的子域>.workers.dev`：

   ```bash
   npx wrangler deploy
   npm run push-config -- config.json
   ```

4. 把 Bot 接到 Worker（也可以在浏览器打开 `/setup` 完成）：

   ```bash
   npm run set-webhook -- config.json https://cdt-monitor.<你的子域>.workers.dev
   ```

5. 在 Telegram 发送 `/status` 验证。用 `npm run logs` 查看实时日志，出现类似 `[香港] 流量安全（12.34/180 GiB），实例运行中` 的内容，说明巡检在正常运行（默认每 2 分钟一次）。

Webhook 的校验密钥由 Bot Token 派生，不需要另外配置。

## 从旧的 Docker 版迁移

1. 先在服务器上停掉旧容器：`docker compose down`。两边同时运行时，旧版的长轮询会和 Webhook 冲突。
2. 把旧的 `config/config.json` 复制过来，删掉账号里的 `proxy` 字段（已不再支持），然后按上面的步骤部署。
3. 暂停标记和定时计划不会自动迁移：部署后用 `/pause`、`/timer_add` 重新设置。

## 工作方式

- Cron 每分钟触发一次：执行到期的定时计划，按 `monitor_interval_seconds` 巡检，在日报时间窗口内发送日报。
- 巡检达到阈值时停止实例（不强制、不删除），低于阈值时启动处于 `Stopped` 状态的实例。
- 每天 `report_time` 推送实例状态、当月账单和余额，失败时在 10 分钟窗口内最多重试 3 次。
- 同一账号、同一地域的实例共享该地域的流量值。
- 所有运行状态（暂停标记、定时计划、巡检状态、待确认的操作）保存在一个 Durable Object 中，开关机操作在其中串行执行。
- 这个 Durable Object 首次创建时会放在亚太地区，离阿里云更近，之后位置固定不变。所在机房和当前出口 IP 可以在 `/setup` 提交后的结果页看到；出口 IP 是 Cloudflare 共享的，会变化。
- 阈值只是止损设置，不代表免费额度，计费请以阿里云控制台为准。CDT 数据可能会延迟更新。

## 配置

修改后立即生效：网页端在控制台编辑 `CONFIG` 后打开 `/setup` 提交一次即可校验；命令行执行 `npm run push-config -- config.json`，上传前会先校验，写错的配置不会被上传。以 `_` 开头的字段视为注释。

| 字段 | 说明 |
| --- | --- |
| `telegram.bot_token` | BotFather 提供的 Token |
| `telegram.chat_id` | 接收通知的会话 ID（群组为负数） |
| `telegram.admin_users` | 允许控制实例的用户 ID 列表 |
| `bark.url` | Bark 推送地址，可留空 |
| `settings.timezone` | 时区，默认 `Asia/Shanghai` |
| `settings.monitor_interval_seconds` | 巡检间隔，默认 `120`，范围 60–86400；按分钟执行 |
| `settings.report_time` | 日报时间，默认 `09:00` |
| `settings.log_level` | 日志级别：`DEBUG` / `INFO` / `WARNING` / `ERROR` |
| `accounts.<名称>` | `access_key_id`、`access_key_secret`、`site`（`international` 或 `china`） |
| `instances[]` | `name`（唯一备注）、`account`、`region`、`instance_id`、`traffic_limit_gib`（阈值；内地建议 18，香港及境外建议 180）、可选 `resource_group_id`、`enabled` |

配置不能超过 5 KB（Workers secret 的上限）。命令行上传时会自动去掉注释，`npm run check` 会显示实际大小；在控制台粘贴时可以先删掉注释字段。

### 创建最小权限的 AccessKey

建议为每个阿里云账号单独创建一个 RAM 用户，只授予程序需要的权限。RAM 控制台地址：中国站为 `ram.console.aliyun.com`，国际站为 `ram.console.alibabacloud.com`。

1. 打开 **权限管理 → 权限策略 → 创建权限策略 → 脚本编辑**，粘贴下面的内容，名称填 `cdt-monitor`：

   ```json
   {
     "Version": "1",
     "Statement": [
       {
         "Effect": "Allow",
         "Action": [
           "cdt:ListCdtInternetTraffic",
           "ecs:DescribeInstances",
           "ecs:StartInstance",
           "ecs:StopInstance",
           "ecs:RebootInstance",
           "bssapi:QueryInstanceBill",
           "bssapi:QueryBillOverview",
           "bssapi:QueryAccountBalance"
         ],
         "Resource": "*"
       }
     ]
   }
   ```

2. 打开 **身份管理 → 用户 → 创建用户**，访问方式只勾选“使用永久 AccessKey 访问”。创建后保存 AccessKey ID 和 Secret（Secret 只显示一次）。
3. 在该用户上点击 **添加权限**，选择自定义策略 `cdt-monitor`。
4. 把 AccessKey 填入配置并更新 `CONFIG` 后，在 Telegram 发送 `/status` 验证。

Cloudflare 的出口 IP 不固定，RAM 策略中不要用 `acs:SourceIp` 限制来源 IP。

## Telegram 命令

仅 `admin_users` 中的用户可以使用。控制类操作需要点击确认按钮（2 分钟内有效）。下表中的“实例”可以填实例 ID 或备注。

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
| `/report` | 立即生成一份日报，发到当前会话 |

定时关机会同时暂停监控，避免实例被立即重新拉起。定时开机前也会检查流量阈值。

## 升级与维护

| 操作 | 网页端 | 命令行 |
| --- | --- | --- |
| 升级 | 向连接的 GitHub 仓库推送更新后，Cloudflare 自动重新部署。fork 的仓库可以在 GitHub 上点 **Sync fork** 同步上游；部署按钮创建的是独立副本，需要自行合并上游更新 | `git pull && npm ci && npx wrangler deploy` |
| 修改配置 | 控制台编辑 `CONFIG`，再打开 `/setup` 校验 | `npm run push-config -- config.json` |
| 查看日志 | 控制台 **Worker → Logs** | `npm run logs` |
| 重新设置 Webhook | 打开 `/setup` 提交 Bot Token | `npm run set-webhook -- config.json <Worker 地址>` |
| 删除 Webhook | — | `node scripts/cli.ts delete-webhook config.json` |

## 开发

```bash
npm ci
npm test            # vitest 单元测试
npm run typecheck   # TypeScript 类型检查
npm run dev         # 本地运行；需要在 .dev.vars 中写 CONFIG='<config.json 内容>'
```

本地运行时可以用 `curl "http://localhost:8787/__scheduled?cron=*+*+*+*+*"` 手动触发一次 Cron。
