# 安装部署

## 选哪种

| 场景 | 方式 |
|---|---|
| 本机试用 | [A. npm 全局安装](#a-npm-全局安装) |
| 已在使用 dsh，想在会话里查看和操作 | [B. DSH 插件](#b-dsh-插件) |
| 服务器长期运行（推荐） | [C. Docker / Compose](#c-docker--compose) |
| Linux 服务器，不用容器 | [D. systemd](#d-systemd) |
| Mac 常驻 | [E. launchd](#e-macos-launchd) |
| 集群 | [F. Kubernetes](#f-kubernetes) |
| 没有服务器，只需每天跑一次 | [G. GitLab CI 定时任务](#g-gitlab-ci-定时任务) |
| 目标机器不能联网安装 | [H. 离线](#h-离线环境) |

## 依赖版本

| 组件 | 要求 | 说明 |
|---|---|---|
| Node.js | dsh runner：24.22.3 以上的 24.x，或 ≥ 26.13.1；仅用 claude / shell runner：≥ 22.18 | 前者是 dsh 自身的要求 |
| dsh | `>=0.3.0-rc.4 <0.4.0` | 在 0.3.0-rc.4 上测试。0.x 版本变化快，请固定版本 |
| pnpm | 任意近期版本 | 仅 `dsh plugin add` 需要 |
| glab | 在 1.141.0 上测试 | 需支持 `api --output ndjson` 与 `auth git-credential` |
| git | 近期版本 | |
| 操作系统 | Linux、macOS | 依赖 bash 与进程组；Windows 请用 WSL2 或 Docker |

## 准备凭证

**GitLab**，二选一：

- `glab auth login`（自建实例加 `--hostname gitlab.corp.com`），适合本机。
- 环境变量 `GITLAB_TOKEN`，适合服务器。只需 `read_api` 和 `read_repository` 权限。

自建实例还要在配置中设置 `gitlab.hostname`，可带端口。

只提供 HTTP 的自建实例，还需执行 `glab config set api_protocol http --host <主机:端口>`；容器部署时把含该设置的 glab 配置目录挂载进去，并用 `GLAB_CONFIG_DIR` 指向它（需对容器用户 UID 1000 可写）。

**模型**：dsh 用 `DEEPSEEK_API_KEY`；claude 用 `ANTHROPIC_API_KEY`（或事先登录）。

## 构建安装包

所有非 Docker 方式都使用同一个 tarball：

```sh
git clone <本仓库> && cd code-everflow-agent
npm ci
npm pack          # 得到 dsh-everflow-0.1.0.tgz，可拷到其他机器
```

请不要用 `npm i -g git+https://…` 直接安装：npm 对带构建步骤的 git 全局安装支持有缺陷。也可以把 tarball 发布到公司的 npm registry（先去掉 `package.json` 中的 `"private": true`），之后按包名安装。

## A. npm 全局安装

```sh
npm i -g @deepseek-ai/dsh@0.3.0-rc.4 ./dsh-everflow-0.1.0.tgz
mkdir ~/everflow && cd ~/everflow
everflow init && everflow doctor
everflow run
```

不使用 dsh runner 时可以不装 dsh。配置文件默认取当前目录的 `everflow.config.json`，可用 `-c` 或环境变量 `EVERFLOW_CONFIG` 指定。

## B. DSH 插件

**独立 profile**，与命令行等价：

```sh
npm i -g pnpm
dsh plugin --profile everflow add ./dsh-everflow-0.1.0.tgz
cd ~/everflow
dsh --profile everflow init
dsh --profile everflow doctor
dsh --profile everflow daemon
```

**装进 web profile**，可在会话里问“知识抽取进度如何”“重跑 group/app”：

```sh
dsh plugin --profile web add ./dsh-everflow-0.1.0.tgz
cd ~/everflow && dsh --profile web
```

默认只提供工具，不启动任务；想让任务随 dsh 一起常驻，用 `EVERFLOW_AUTOSTART=1 dsh --profile web`。也可以写进 `$DSH_HOME/profiles/web/cordis.patch.yml`：

```yaml
- id: everflow
  config:
    configFile: /home/me/everflow/everflow.config.json
    autostart: true
```

守护进程已在别处运行时不要再开 autostart：同一数据目录只允许一个实例，第二个会报错退出。

不要把插件装进 `headless` profile，那是 everflow 派出的 agent 自己使用的。

升级：对新 tarball 重新执行 `add`。卸载：`dsh plugin --profile web remove dsh-everflow`。

## C. Docker / Compose

镜像内含 dsh、glab、git 和 everflow，以非 root 用户运行。

```sh
# 1. 生成配置
npm ci && npm run build && node lib/bin.js init config
# 2. 编辑 config/everflow.config.json：
#      "dataDir": "/data"
#      "http": { "host": "0.0.0.0", "port": 9464 }
# 3. 凭证
cp deploy/env.example deploy/.env && chmod 600 deploy/.env   # 填写后保存
# 4. 启动
docker compose -f deploy/compose.yml build
docker compose -f deploy/compose.yml run --rm everflow doctor
docker compose -f deploy/compose.yml up -d
docker compose -f deploy/compose.yml logs -f
```

没有 Node 时，第 1 步可以在构建镜像后执行 `mkdir config && docker run --rm --user "$(id -u):$(id -g)" -v "$PWD/config:/out" everflow init /out`。

取出文档：`docker compose -f deploy/compose.yml cp everflow:/data/knowledge ./knowledge`。

不用 Compose：

```sh
docker build -f deploy/Dockerfile -t everflow .
docker run -d --name everflow --restart unless-stopped --env-file deploy/.env \
  -v "$PWD/config:/config:ro" -v everflow-data:/data -p 127.0.0.1:9464:9464 everflow
```

说明：

- 指定版本：`--build-arg DSH_VERSION=… --build-arg GLAB_VERSION=…`。ARM 机器用 BuildKit 构建会自动选对架构。
- 自建 GitLab 使用私有 CA：挂载证书并设置 `NODE_EXTRA_CA_CERTS`、`SSL_CERT_FILE`、`GIT_SSL_CAINFO`。
- 要用 claude runner，在镜像里追加 `npm i -g @anthropic-ai/claude-code`。
- dsh 的 bash 工具需要 bubblewrap 或内核 Landlock 做沙箱。两者都不可用时 bash 会被拒绝，agent 仍可用文件工具读代码。不建议为此改成 `danger-full-access`。
- `/healthz` 供容器健康检查使用，因此需要保留 `http` 配置且端口为 9464。Docker 本身不会重启 unhealthy 的容器，请配合监控告警。

## D. systemd

```sh
sudo npm i -g @deepseek-ai/dsh@0.3.0-rc.4 ./dsh-everflow-0.1.0.tgz
sudo useradd --system --create-home everflow
sudo mkdir -p /etc/everflow /var/lib/everflow
sudo chown everflow: /var/lib/everflow
sudo everflow init /etc/everflow       # 编辑配置，"dataDir": "/var/lib/everflow"
sudo install -m 600 deploy/env.example /etc/everflow/everflow.env   # 填写凭证
sudo cp deploy/systemd/everflow.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now everflow
journalctl -u everflow -f
```

Node 要装在 systemd 能找到的位置（如 `/usr/bin`、`/usr/local/bin`）。用 nvm 安装的需在 unit 里加 `Environment=PATH=…`。

## E. macOS launchd

```sh
mkdir -p ~/everflow && cd ~/everflow && everflow init     # 编辑配置
cp <源码>/deploy/env.example everflow.env && chmod 600 everflow.env   # 填写凭证
sed "s/YOU/$USER/g" <源码>/deploy/launchd/com.everflow.daemon.plist > ~/Library/LaunchAgents/com.everflow.daemon.plist
launchctl bootstrap gui/$(id -u) ~/Library/LaunchAgents/com.everflow.daemon.plist
tail -f everflow.log
```

停止：`launchctl bootout gui/$(id -u)/com.everflow.daemon`。电脑睡眠时任务会暂停。

## F. Kubernetes

先按 C 准备 `config/` 和 `deploy/.env`，把镜像推到你的仓库，并修改 `deploy/kubernetes/everflow.yaml` 里的 `image`：

```sh
kubectl create secret generic everflow --from-env-file=deploy/.env
kubectl create configmap everflow-config --from-file=config/everflow.config.json
kubectl create configmap everflow-prompts --from-file=config/prompts/
kubectl apply -f deploy/kubernetes/everflow.yaml
kubectl logs -f everflow-0
```

副本数必须为 1，提高吞吐请调 `swarm.concurrency`。修改 ConfigMap 后执行 `kubectl rollout restart statefulset/everflow`。

## G. GitLab CI 定时任务

把 `deploy/gitlab-ci.yml` 复制到一个项目中作为 `.gitlab-ci.yml`，同时提交配置和提示词，再在 **Build > Pipeline schedules** 建立计划。文档和报告作为 artifacts 产出，门禁结果显示在流水线的 Tests 页。

进度依靠 CI cache 保留；cache 丢失会导致全部仓库重新抽取。对费用敏感时请改用常驻方式。

## H. 离线环境

在能联网的机器上构建镜像，再拷贝过去：

```sh
docker build -f deploy/Dockerfile -t everflow . && docker save everflow | gzip > everflow.tar.gz
# 目标机器
docker load < everflow.tar.gz
```

目标机器仍需能访问你的 GitLab 和模型接口。内网模型网关可通过 `DEEPSEEK_BASE_URL` 指定。

## 升级与备份

- 升级：停止 → 安装新版本 → 启动。状态文件会沿用，已通过且未变化的仓库不会重跑；修改提示词或门禁则会触发全部重跑。
- 备份：`dataDir` 下的 `state/` 与 `knowledge/`。其余目录可重建。
