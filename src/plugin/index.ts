/** DSH 服务插件：提供 ctx.everflow；autostart 时在 dsh 进程内常驻 swarm。 */
import { Service, type Context } from '@deepseek-ai/cordis'
import Schema from '@deepseek-ai/schemastery'
import { loadConfig } from '../config.ts'
import { runSwarm } from '../daemon.ts'
import { summarize } from '../report.ts'
import { Store } from '../store.ts'

declare module '@deepseek-ai/cordis' {
  interface Context { everflow: Everflow }
}

export interface Config { configFile: string, autostart: boolean }

export default class Everflow extends Service {
  static override name = 'everflow'
  static Config: Schema<Config> = Schema.object({
    configFile: Schema.string().default('everflow.config.json').description('everflow 配置文件；相对路径以 dsh 启动目录为准'),
    autostart: Schema.boolean().default(false).description('随 dsh 启动常驻 swarm'),
  })

  private readonly file: string

  constructor(ctx: Context, config: Config) {
    super(ctx, 'everflow')
    this.file = config.configFile
    if (!config.autostart) return
    const loaded = loadConfig(this.file) // 配置错误时让插件加载失败
    ctx.effect(() => {
      const controller = new AbortController()
      const done = runSwarm(loaded, { log: s => process.stderr.write(`[everflow] ${s}\n`) }, controller.signal)
        .catch(e => { process.stderr.write(`[everflow] 已停止: ${(e as Error).message}\n`) })
      return async () => { controller.abort(); await done }
    }, 'everflow swarm')
  }

  private store() { return new Store(loadConfig(this.file).dataDir) }
  summary() { return summarize(this.store()) }
  retry(pattern: string) { this.store().requestRetry(pattern) }
}
