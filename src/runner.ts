import type { RunnerConfig, Task } from './config.ts'
import { AbortedError, InfraError, RunError } from './errors.ts'
import { run, tail } from './proc.ts'

/** 仓库内容不可信，agent 可能被提示注入，因此默认拿不到 GitLab token。 */
const GITLAB_SECRETS = ['GITLAB_TOKEN', 'GITLAB_ACCESS_TOKEN', 'OAUTH_TOKEN', 'GL_TOKEN', 'CI_JOB_TOKEN']

const INFRA = /credential|api.?key|unauthori[sz]ed|forbidden|not logged in|please run \/login|\b(401|402|403|429|50[0-4]|529)\b|rate.?limit|usage limit|quota|insufficient|balance|overload|ECONN|ENOTFOUND|ETIMEDOUT|EAI_AGAIN|socket|fetch failed|network|connection error/i

export type RunInput = {
  /** agent 的工作目录；被抽取的内容在其子目录里，避免其 .env / 指令文件被 harness 自动加载。 */
  cwd: string
  /** shell 命令的工作目录。 */
  contentDir: string
  env: Record<string, string>
  prompt: string
  log: string
  timeoutMs: number
  idleMs: number
  signal: AbortSignal
}

function argv(r: RunnerConfig, text: string): string[] {
  switch (r.type) {
    case 'dsh':
      return [...r.command, '--profile', 'headless', '--permission-mode', r.permissionMode, '--approval-policy', 'never', ...r.args, '--json', '-']
    case 'claude':
      // 只读工具；--restricted 忽略仓库自带设置并把文件工具限制在工作目录内。
      return [...r.command, '-p', '--output-format', 'stream-json', '--verbose', '--restricted', '--strict-mcp-config',
        '--tools', 'Read,Grep,Glob', '--no-session-persistence', ...r.args]
    case 'shell':
      return [r.shell, '-c', text]
  }
}

type Outcome = { text: string } | { error: string }

/** 从 NDJSON 事件流取最终答案。 */
export function parseAgentOutput(type: 'dsh' | 'claude', stdout: string): Outcome | undefined {
  let outcome: Outcome | undefined
  for (const line of stdout.split('\n')) {
    let e: any
    try { e = JSON.parse(line) } catch { continue }
    if (type === 'dsh') {
      if (e?.type === 'final') {
        outcome = e.reason?.kind === 'completed' ? { text: String(e.text ?? '') }
          : { error: `${e.reason?.kind ?? 'no-reason'} ${e.reason?.error?.code ?? ''} ${e.reason?.error?.message ?? ''}` }
      } else if (e?.type === 'error') outcome = { error: String(e.message) }
    } else if (e?.type === 'result') {
      outcome = e.is_error || e.subtype !== 'success' ? { error: `${e.subtype}: ${e.result ?? ''}` } : { text: String(e.result ?? '') }
    }
  }
  return outcome
}

/** 模型常把整篇文档包进一个代码块。 */
const unfence = (s: string) => /^```(?:markdown|md)\n([\s\S]*)\n```$/.exec(s.trim())?.[1] ?? s.trim()

/** 运行一次任务并返回产出文本。 */
export async function execute(task: Task, input: RunInput): Promise<string> {
  const r = task.runner
  // 子 dsh 的 profile 若也装了本插件，不能再套娃启动 swarm。
  const env: NodeJS.ProcessEnv = { ...process.env, ...input.env, EVERFLOW_AUTOSTART: '0' }
  for (const key of GITLAB_SECRETS) if (!r.passEnv.includes(key)) delete env[key]
  const isAgent = r.type !== 'shell'
  const p = await run(argv(r, task.text), {
    cwd: isAgent ? input.cwd : input.contentDir,
    env, log: input.log, timeoutMs: input.timeoutMs, signal: input.signal,
    ...(isAgent && { input: input.prompt, idleMs: input.idleMs }),
  })
  if (p.killed === 'aborted') throw new AbortedError()
  if (p.spawnError) throw new InfraError(`无法启动 ${r.type}: ${p.spawnError.message}`)
  if (p.killed) throw new RunError(`${r.type} 被终止: ${p.killed}`)
  if (r.type === 'shell') {
    if (p.code !== 0) throw new RunError(`命令退出码 ${p.code}: ${tail(p.stderr || p.stdout)}`)
    return p.stdout.trim()
  }
  const outcome = parseAgentOutput(r.type, p.stdout)
  if (p.code === 0 && outcome && 'text' in outcome) return unfence(outcome.text)
  const message = outcome && 'error' in outcome ? outcome.error : tail(p.stderr || p.stdout)
  throw INFRA.test(message) ? new InfraError(message) : new RunError(`${r.type} 退出码 ${p.code}: ${message}`)
}
