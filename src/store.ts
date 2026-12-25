import { randomUUID } from 'node:crypto'
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import type { Repo } from './gitlab.ts'

/**
 * pending → running → passed
 *              ├→ retry（退避后重拉）→ running
 *              └→ dead（次数用尽，到期自动复活或人工 retry）
 * skipped：空仓库；gone：不再可见。
 */
export type Status = 'pending' | 'running' | 'retry' | 'passed' | 'dead' | 'skipped' | 'gone'
export type Artifact = { path: string, hash: string, input: string, at: string }
export type Check = { name: string, problem?: string }
export type Job = {
  id: string
  kind: 'repo' | 'vertical'
  name: string
  repo?: Repo
  status: Status
  /** 最近一次观察到的输入（默认分支 commit / 素材哈希）。 */
  head?: string
  /** 上次得出结论时的任务定义与输入（commit / 素材哈希），用于判断是否需要重跑。 */
  settled?: { task: string, input: string, at: string }
  /** 本轮消耗的次数；成功、复活或输入变化后清零。 */
  attempts: number
  infraFailures: number
  /** 历史总运行次数，也是运行日志目录名。 */
  runs: number
  nextAt?: string
  startedAt?: string
  durationMs?: number
  error?: string
  checks?: Check[]
  artifact?: Artifact
}

export function writeAtomic(file: string, data: string) {
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${process.pid}.tmp`
  writeFileSync(tmp, data)
  renameSync(tmp, file)
}

export class Store {
  readonly jobs = new Map<string, Job>()
  readonly dir: string

  constructor(dir: string) {
    this.dir = dir
    if (!existsSync(this.path('state/jobs'))) return
    for (const f of readdirSync(this.path('state/jobs'))) {
      if (!f.endsWith('.json')) continue
      const job = JSON.parse(readFileSync(this.path('state/jobs', f), 'utf8')) as Job
      this.jobs.set(job.id, job)
    }
  }

  path(...parts: string[]) { return join(this.dir, ...parts) }

  save(job: Job) {
    this.jobs.set(job.id, job)
    writeAtomic(this.path('state/jobs', `${job.id}.json`), JSON.stringify(job, null, 2))
  }

  runDir(job: Job) { return this.path('state/runs', job.id, String(job.runs)) }

  pruneRuns(job: Job, keep: number) {
    const dir = this.path('state/runs', job.id)
    if (!existsSync(dir)) return
    for (const n of readdirSync(dir)) if (Number(n) <= job.runs - keep) rmSync(join(dir, n), { recursive: true, force: true })
  }

  /** CloudEvents 1.0 JSON，每行一条。 */
  event(type: string, subject: string | undefined, data: Record<string, unknown>) {
    const file = this.path('state/events.jsonl')
    mkdirSync(dirname(file), { recursive: true })
    if (existsSync(file) && statSync(file).size > 50 * 1024 * 1024) renameSync(file, `${file}.1`)
    appendFileSync(file, JSON.stringify({
      specversion: '1.0', id: randomUUID(), source: '/everflow', type: `everflow.${type}`, time: new Date().toISOString(),
      ...(subject && { subject }), datacontenttype: 'application/json', data,
    }) + '\n')
  }

  /** 其他进程通过请求文件与守护进程通信，避免并发改写状态。 */
  requestRetry(pattern: string) {
    writeAtomic(this.path('state/requests', `${Date.now()}-${randomUUID()}.json`), JSON.stringify({ pattern }))
  }

  takeRequests(): string[] {
    const dir = this.path('state/requests')
    if (!existsSync(dir)) return []
    return readdirSync(dir).filter(f => f.endsWith('.json')).sort().map(f => {
      const { pattern } = JSON.parse(readFileSync(join(dir, f), 'utf8')) as { pattern: string }
      rmSync(join(dir, f))
      return pattern
    })
  }
}
