# dsh-everflow

7x24 遍历你的 GitLab 仓库，为每个仓库派一个 agent 执行同一任务，用门禁检查产出，异常自动重新拉起，最后把各仓知识整理成跨仓库的垂直专题。

它既是 [DSH](https://www.npmjs.com/package/@deepseek-ai/dsh)（DeepSeek Harness）插件，也是独立命令行工具 `everflow`。

```
glab 列仓库 ──► 每仓一个任务 ──► 独立 agent 进程（dsh / claude / shell，并发受控）
                    ▲                      │
      退避后重拉，附上问题与草稿             ▼
                    └────── 不通过 ◄──── 门禁：章节 / 引用核验 / 密钥 / 自定义命令
                                           │ 通过
                                           ▼
            knowledge/repos/<仓库>.md ──► 垂直 agent ──► knowledge/verticals/<主题>.md
```

## 快速开始

需要 Node ≥ 24.22.3、git、[glab](https://gitlab.com/gitlab-org/cli)、dsh 和 pnpm。其他部署方式（Docker、Compose、systemd、macOS、K8s、GitLab CI、离线）见 **[安装部署文档](docs/INSTALL.md)**。

```sh
# 构建并安装
npm ci && npm pack
npm i -g pnpm @deepseek-ai/dsh@0.3.0-rc.4 ./dsh-everflow-0.1.0.tgz

# 凭证
glab auth login
export DEEPSEEK_API_KEY=...

# 生成配置，检查环境，先小范围试跑
mkdir ~/everflow && cd ~/everflow
everflow init
everflow doctor
everflow list      # 核对会处理哪些仓库，用 gitlab.include 缩小范围
everflow run       # 跑一轮后退出
everflow daemon    # 7x24 常驻
```

> 每个仓库至少消耗一次完整的 agent 会话。首次请把 `gitlab.include` 限制在两三个仓库，确认质量和费用后再放开。

## 命令

| 命令 | 作用 |
|---|---|
| `init [目录]` | 生成配置与提示词模板 |
| `doctor` | 检查配置、依赖命令和 GitLab 登录 |
| `list` | 只列出会处理的仓库 |
| `run` | 跑一轮后退出。退出码：0 全部通过，2 有任务最终失败，3 基础设施持续故障 |
| `daemon` | 常驻 |
| `status [--json]` | 查看进度 |
| `retry <通配符>` | 重新排队，如 `retry 'group/**'` |
| `schema` | 输出配置的 JSON Schema |

作为 DSH 插件安装后，也可以用 `dsh --profile everflow <命令>` 执行，或在 dsh web 会话里让 agent 调用 `everflow_status`、`everflow_retry` 工具。

配置项、故障处理和运维见 **[配置与运维](docs/OPERATIONS.md)**。

## 采用的标准与组件

| 能力 | 实现 |
|---|---|
| 插件 | DSH bundle（`dsh.bundle` + Cordis 服务 / 工具） |
| agent 调用 | dsh headless NDJSON、Claude Code stream-json |
| 熔断与退避 | cockatiel（circuit breaker / exponential backoff） |
| 配置校验 | zod，导出 JSON Schema |
| 事件日志 | CloudEvents 1.0 |
| 监控 | Prometheus 指标、`/healthz` |
| 门禁报告 | JUnit XML，GitLab CI 可直接展示 |
| 单实例 | proper-lockfile |

## 开发

```sh
npm ci --ignore-scripts
npm run typecheck
npm test               # 用本地 git 仓库和假 glab / dsh，不需要网络与密钥
npm run schema         # 修改 src/config.ts 后更新 everflow.schema.json
```

`src/swarm.ts` 是调度核心，不依赖 dsh；`src/plugin/` 是 DSH 适配层。
