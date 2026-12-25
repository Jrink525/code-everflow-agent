import { readFileSync } from 'node:fs'
import { dirname, resolve } from 'node:path'
import { z } from 'zod'

const regex = z.string().refine(s => { try { new RegExp(s, 'mu'); return true } catch { return false } }, '不是合法的正则表达式')
const command = z.array(z.string().min(1)).min(1)

const Common = { passEnv: z.array(z.string()).default([]).describe('默认剥离 GitLab token；此处列出的变量会保留') }

const Runner = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('dsh'),
    command: command.default(['dsh']).describe('dsh 启动命令，可写成 ["npx","-y","@deepseek-ai/dsh"]'),
    permissionMode: z.string().default('workspace-write'),
    args: z.array(z.string()).default([]),
    ...Common,
  }),
  z.strictObject({
    type: z.literal('claude'),
    command: command.default(['claude']),
    args: z.array(z.string()).default([]).describe('例如 ["--model","sonnet","--max-budget-usd","2"]'),
    ...Common,
  }),
  z.strictObject({ type: z.literal('shell'), shell: z.string().default('bash'), ...Common }),
])

const Gate = z.strictObject({
  minChars: z.int().min(0).default(1),
  maxChars: z.int().min(1).default(200_000),
  require: z.array(regex).default([]).describe('产出必须命中的正则（多行模式）'),
  forbid: z.array(regex).default([]).describe('产出不得命中的正则（多行模式）'),
  secrets: z.boolean().default(true).describe('拦截产出中的密钥'),
  minCitations: z.int().min(0).default(0).describe('至少多少条可核验的 [src:路径#L行] 引用'),
  minCitationAccuracy: z.number().min(0).max(1).default(0.9).describe('引用真实存在的最低比例'),
  command: z.string().optional().describe('自定义门禁命令；$EVERFLOW_ARTIFACT 为产出文件，非 0 退出即不通过'),
})

const task = {
  runner: z.string().describe('runners 中的名字'),
  prompt: z.string().optional().describe('提示词文件路径（dsh / claude）'),
  run: z.string().optional().describe('命令（shell），stdout 即产出'),
  gate: Gate.prefault({}),
}

export const ConfigSchema = z.strictObject({
  $schema: z.string().optional(),
  dataDir: z.string().default('./data'),
  gitlab: z.strictObject({
    hostname: z.string().default('gitlab.com').describe('可带端口，如 gitlab.corp.com:8443；需先 glab auth login --hostname'),
    glab: command.default(['glab']),
    membership: z.boolean().default(true).describe('只列出我是成员的项目；false 则为全部可见项目（gitlab.com 上是全部公开项目）'),
    owned: z.boolean().default(false),
    minAccessLevel: z.int().optional().describe('10 Guest / 20 Reporter / 30 Developer / 40 Maintainer / 50 Owner'),
    include: z.array(z.string()).default(['**']),
    exclude: z.array(z.string()).default([]),
    protocol: z.enum(['https', 'ssh']).default('https'),
    cloneDepth: z.int().min(1).default(50),
  }).prefault({}),
  swarm: z.strictObject({
    concurrency: z.int().min(1).default(3),
    pollMinutes: z.number().positive().default(30),
    refreshHours: z.number().min(0).default(24).describe('通过后，因新提交而重跑的最短间隔'),
    reviveHours: z.number().positive().default(24).describe('dead 任务隔多久自动复活'),
    timeoutMinutes: z.number().positive().default(30),
    idleMinutes: z.number().positive().default(10).describe('agent 多久没有任何输出视为卡死'),
    maxAttempts: z.int().min(1).default(3),
    backoffSeconds: z.number().min(0).default(60),
    backoffMaxSeconds: z.number().min(0).default(3600),
    keepRuns: z.int().min(1).default(5),
    breakerFailures: z.int().min(1).default(3).describe('连续多少次基础设施故障后熔断'),
    breakerCooldownSeconds: z.number().positive().default(300),
    breakerMaxCooldownSeconds: z.number().positive().default(3600),
  }).prefault({}),
  runners: z.record(z.string(), Runner),
  extract: z.strictObject(task),
  verticals: z.array(z.strictObject({
    name: z.string().regex(/^[a-z0-9][a-z0-9-]*$/),
    title: z.string(),
    include: z.array(z.string()).default(['**']).describe('参与整理的仓库'),
    minSources: z.int().min(1).default(2),
    ...task,
  })).default([]),
  http: z.strictObject({ host: z.string().default('127.0.0.1'), port: z.int().min(0).max(65535) }).optional()
    .describe('开启 /healthz /metrics /status'),
}).superRefine((c, ctx) => {
  const check = (t: { runner: string, prompt?: string | undefined, run?: string | undefined }, path: (string | number)[]) => {
    const runner = c.runners[t.runner]
    if (!runner) { ctx.addIssue({ code: 'custom', path: [...path, 'runner'], message: `runners 中没有 "${t.runner}"` }); return }
    const need = runner.type === 'shell' ? 'run' : 'prompt'
    const other = need === 'run' ? 'prompt' : 'run'
    if (!t[need]) ctx.addIssue({ code: 'custom', path: [...path, need], message: `${runner.type} runner 需要 ${need}` })
    if (t[other]) ctx.addIssue({ code: 'custom', path: [...path, other], message: `${runner.type} runner 不使用 ${other}` })
  }
  check(c.extract, ['extract'])
  c.verticals.forEach((v, i) => check(v, ['verticals', i]))
  if (new Set(c.verticals.map(v => v.name)).size !== c.verticals.length) {
    ctx.addIssue({ code: 'custom', path: ['verticals'], message: 'name 重复' })
  }
})

export type RunnerConfig = z.output<typeof Runner>
export type GateConfig = z.output<typeof Gate>
export type Config = z.output<typeof ConfigSchema>
/** prompt 已从文件读入。 */
export type Task = { runner: RunnerConfig, text: string, gate: GateConfig }

export function loadConfig(file: string): Config & { baseDir: string } {
  const path = resolve(file)
  let raw: unknown
  try { raw = JSON.parse(readFileSync(path, 'utf8')) } catch (e) { throw new Error(`读取配置失败 ${path}: ${(e as Error).message}`) }
  const parsed = ConfigSchema.safeParse(raw)
  if (!parsed.success) throw new Error(`配置无效 ${path}\n${z.prettifyError(parsed.error)}`)
  const baseDir = dirname(path)
  return { ...parsed.data, dataDir: resolve(baseDir, parsed.data.dataDir), baseDir }
}

export function resolveTask(config: Config & { baseDir: string }, t: { runner: string, prompt?: string | undefined, run?: string | undefined, gate: GateConfig }): Task {
  return {
    runner: config.runners[t.runner]!,
    text: t.run ?? readFileSync(resolve(config.baseDir, t.prompt!), 'utf8'),
    gate: t.gate,
  }
}

export const jsonSchema = () => z.toJSONSchema(ConfigSchema, { io: 'input' })
