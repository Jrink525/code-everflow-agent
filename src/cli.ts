import { cpSync, existsSync, readFileSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Command } from 'commander'
import { jsonSchema, loadConfig, resolveTask } from './config.ts'
import { runSwarm } from './daemon.ts'
import { discover, glabEnv } from './gitlab.ts'
import { run, tail } from './proc.ts'
import { summarize, toMarkdown } from './report.ts'
import { Store } from './store.ts'

const root = fileURLToPath(new URL('..', import.meta.url))
const version = (JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as { version: string }).version

export type Main = (signal: AbortSignal) => Promise<number>
export const COMMANDS = ['init', 'doctor', 'list', 'run', 'daemon', 'status', 'retry', 'schema', 'help']

const out = (s: string) => { process.stdout.write(`${s}\n`) }
const log = (s: string) => { process.stderr.write(`${new Date().toISOString()} ${s}\n`) }

/**
 * 命令行定义，供独立 bin 与 dsh 插件共用。
 * action 只登记要做的事，由宿主负责运行、信号与退出码。
 */
export function createProgram(name: string, start: (main: Main) => void): Command {
  const program = new Command(name).description('遍历 GitLab 仓库、逐仓运行 agent、门禁检查、异常重拉、垂直整理').version(version)
  const command = (spec: string, description: string) => program.command(spec).description(description)
    .option('-c, --config <file>', '配置文件', process.env.EVERFLOW_CONFIG ?? 'everflow.config.json')
  type Opts = { config: string, json?: boolean }

  program.command('init').argument('[dir]', '目标目录', '.').description('生成配置与提示词模板（不覆盖已有文件）').action((dir: string) => start(async () => {
    cpSync(join(root, 'templates'), resolve(dir), { recursive: true, force: false })
    cpSync(join(root, 'everflow.schema.json'), join(resolve(dir), 'everflow.schema.json'))
    out(`已写入 ${resolve(dir)}，请编辑 everflow.config.json 后运行 everflow doctor`)
    return 0
  }))
  command('doctor', '检查配置、依赖命令与登录状态').action((o: Opts) => start(async () => {
    const config = loadConfig(o.config)
    for (const t of [config.extract, ...config.verticals]) resolveTask(config, t)
    out(`ok    配置 ${resolve(o.config)}`)
    let failed = false
    const probe = async (label: string, cmd: string[], env = process.env) => {
      const r = await run(cmd, { timeoutMs: 90_000, env })
      const ok = r.code === 0
      failed ||= !ok
      out(`${ok ? 'ok   ' : 'FAIL '} ${label}${ok ? '' : `: ${r.spawnError?.message ?? r.killed ?? tail(r.stderr || r.stdout, 300)}`}`)
    }
    await probe('git', ['git', '--version'])
    await probe(`glab 登录 ${config.gitlab.hostname}`, [...config.gitlab.glab, 'api', 'user'], glabEnv(config.gitlab))
    const used = new Set([config.extract, ...config.verticals].map(t => t.runner))
    for (const name of used) {
      const r = config.runners[name]!
      await probe(`runner ${name}`, r.type === 'shell' ? [r.shell, '-c', 'true']
        : r.type === 'dsh' ? [...r.command, '--profile', 'headless', '--help'] : [...r.command, '--version'])
      if (r.type === 'dsh' && !process.env.DEEPSEEK_API_KEY) out('warn  未设置 DEEPSEEK_API_KEY（若写在 $DSH_HOME/.env 或使用其他模型提供方可忽略）')
    }
    return failed ? 1 : 0
  }))
  command('list', '只列出会处理的仓库').action((o: Opts) => start(async signal => {
    const repos = await discover(loadConfig(o.config).gitlab, signal)
    repos.forEach(r => out(`${r.id}\t${r.path}`))
    log(`共 ${repos.length} 个仓库`)
    return 0
  }))
  command('run', '跑完一轮后退出（0 全部通过 / 2 有 dead / 3 基础设施故障）').action((o: Opts) => start(signal => runSwarm(loadConfig(o.config), { once: true, log }, signal)))
  command('daemon', '7x24 常驻').action((o: Opts) => start(signal => runSwarm(loadConfig(o.config), { log }, signal)))
  command('status', '查看进度').option('--json', '输出 JSON').action((o: Opts) => start(async () => {
    const summary = summarize(new Store(loadConfig(o.config).dataDir))
    out(o.json ? JSON.stringify(summary, null, 2) : toMarkdown(summary))
    return 0
  }))
  command('retry', '重新排队匹配的任务，支持通配符').argument('<pattern>').action((pattern: string, o: Opts) => start(async () => {
    const store = new Store(loadConfig(o.config).dataDir)
    if (!existsSync(store.path('state'))) throw new Error('还没有运行记录')
    store.requestRetry(pattern)
    out('已提交；守护进程会立即处理，未运行时在下次启动时处理')
    return 0
  }))
  program.command('schema').description('输出配置的 JSON Schema').action(() => start(async () => { out(JSON.stringify(jsonSchema(), null, 2)); return 0 }))
  return program
}
