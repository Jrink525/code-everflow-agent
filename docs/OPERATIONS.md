# 配置与运维

全部配置项、默认值和说明见 `everflow.schema.json`；`everflow init` 生成的配置已引用它，编辑器会自动补全。以下是常用部分。

## 仓库范围

```json
"gitlab": {
  "hostname": "gitlab.corp.com",
  "membership": true,
  "minAccessLevel": 40,
  "include": ["team-a/**"],
  "exclude": ["**/archive-*"]
}
```

- 默认只取你是成员的仓库；模板再用 `minAccessLevel: 40`（Maintainer）限定为自己管理的，去掉这行即包含所有参与的仓库。
- `membership: false` 会列出全部可见仓库，在 gitlab.com 上意味着所有公开项目，请勿这样用。
- 已归档的仓库始终排除。

## 执行什么

`runners` 定义怎么执行，`extract` 定义对每个仓库执行什么。

```json
"runners": {
  "dsh":    { "type": "dsh" },
  "claude": { "type": "claude", "args": ["--model", "sonnet", "--max-budget-usd", "2"] },
  "sh":     { "type": "shell" }
}
```

- `dsh`、`claude`：执行 `prompt` 文件里的提示词，agent 的最终回复就是文档。
- `shell`：在每个仓库根目录执行 `run` 里的命令，stdout 就是产出。例如只想批量跑同一条命令：

```json
"extract": { "runner": "sh", "run": "git log --oneline -20 && ls" }
```

命令可使用 `EVERFLOW_NAME`、`EVERFLOW_URL`、`EVERFLOW_COMMIT`、`EVERFLOW_ATTEMPT`。

每次执行都在全新的浅克隆（默认 50 个提交）里进行，结束即删，不会改动远端仓库。

## 门禁

| 字段 | 检查 |
|---|---|
| `minChars` / `maxChars` | 长度 |
| `require` / `forbid` | 必须命中 / 不得命中的正则（多行模式） |
| `minCitations` | 有效的 `[src:路径#L行号]` 引用数量 |
| `minCitationAccuracy` | 引用的文件和行真实存在的比例，默认 0.9 |
| `secrets` | 拦截常见密钥格式，默认开启 |
| `command` | 自定义命令，非 0 即不通过；产出文件在 `$EVERFLOW_ARTIFACT` |

自定义示例：用 gitleaks 做更完整的密钥扫描 `"command": "gitleaks stdin --no-banner < \"$EVERFLOW_ARTIFACT\""`。

未通过时，问题清单和草稿会交给下一个 agent 修订。

门禁能保证引用位置真实存在，**不能保证每句话都正确**，重要结论请人工抽查。

## 垂直整理

`verticals` 每项是一个主题。当所有仓库都有结论后，把 `include` 匹配的文档交给一个 agent 归纳，写入 `knowledge/verticals/<name>.md`。新增主题只需加一项配置和一个提示词文件。最终失败的仓库会列在文档头部的 `missing` 中。

## 异常如何处理

| 情况 | 处理 |
|---|---|
| 崩溃、超时、门禁不通过 | 指数退避后重拉，最多 `maxAttempts` 次，之后标为 `dead` |
| agent 卡死（`idleMinutes` 内无输出） | 终止整个进程组后重拉 |
| `dead` | 仓库有新提交、任务定义变化或 `reviveHours` 后自动复活，也可 `everflow retry` |
| 限流、凭证失效、断网 | 连续 `breakerFailures` 次后熔断，暂停派发，定时放一个任务探测，恢复后继续；熔断期间不消耗各仓库的重试次数 |
| 列仓库失败 | 保留现有状态，5 分钟内重试 |
| 进程重启 | 中断的任务重新排队，不计失败 |

仓库有新提交后会重跑，但两次通过之间至少间隔 `refreshHours`（默认 24 小时），避免活跃仓库持续消耗额度。修改提示词、runner 或门禁会让所有仓库重跑。

## 数据目录

```
data/
├── knowledge/            最终文档：INDEX.md、repos/、verticals/
├── reports/              latest.md、latest.json、junit.xml
└── state/
    ├── jobs/             每个任务的当前状态
    ├── runs/<任务>/<n>/   每次运行的提示词、日志、产出、门禁结果（保留最近 keepRuns 次）
    └── events.jsonl      全部事件（CloudEvents）
```

## 监控

配置 `http` 后提供 `/healthz`、`/metrics`、`/status`。端点没有鉴权，且会暴露仓库名，只应监听本机或内网。建议告警：

- `everflow_breaker_open == 1` 持续 30 分钟：凭证、额度或网络问题
- `everflow_jobs{status="dead"} > 0`：需要人工查看
- `time() - everflow_last_tick_timestamp_seconds > 900`：主循环停滞

## 排查

1. `everflow doctor` 检查凭证和依赖。
2. `everflow status` 看错误摘要。
3. 看 `data/state/runs/<任务>/<n>/` 中的 `error.txt`、`gate.json`、`agent.stderr.log`。

## 安全

- 仓库内容视为不可信输入，可能包含针对 agent 的提示注入。agent 在仓库外层目录启动，不会加载仓库自带的 `.env`；环境中的 GitLab token 默认不传给它（确有需要用 `passEnv` 放行）。
- `glab auth login` 保存在主目录的凭证仍可能被有 shell 能力的 agent 读到。服务器上请用只读 token，并优先使用容器部署。
- claude runner 只开放读取类工具；dsh runner 使用 `workspace-write` 沙箱且拒绝一切需要审批的操作；shell runner 没有沙箱，不要用它运行不信任仓库里的脚本。
- 代码内容会发送给所配置的模型服务，请先确认符合公司规定。
