import { createHash } from 'node:crypto'
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { dirname, join, relative } from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { BrokenCircuitError, CircuitState, ConsecutiveBreaker, ExponentialBackoff, circuitBreaker, handleType, type CircuitBreakerPolicy } from 'cockatiel'
import picomatch from 'picomatch'
import lockfile from 'proper-lockfile'
import { resolveTask, type Config, type Task } from './config.ts'
import { AbortedError, InfraError } from './errors.ts'
import { inspect, linkCitations } from './gate.ts'
import { clone, discover, headOf } from './gitlab.ts'
import { writeReports } from './report.ts'
import { execute } from './runner.ts'
import { Store, writeAtomic, type Check, type Job } from './store.ts'

const MAX_INFRA_FAILURES = 10
const ONCE_MAX_BREAKS = 3
const TICK_MS = 250
const sha = (...parts: string[]) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16)
const now = () => new Date().toISOString()
const message = (e: unknown) => e instanceof Error ? e.message : String(e)

type Outcome =
  | { kind: 'passed', text: string, input: string, checks: Check[] }
  | { kind: 'rejected', input: string, checks: Check[], draft: string }
  | { kind: 'failed', error: string, input?: string }

export type SwarmOptions = { once?: boolean, log?: (line: string) => void }

export class Swarm {
  readonly store: Store
  /** 主循环最近一次活动时间，供健康检查。 */
  beat = Date.now()
  private readonly config: Config & { baseDir: string }
  private readonly once: boolean
  private readonly log: (line: string) => void
  private readonly abort = new AbortController()
  private readonly active = new Map<string, Promise<void>>()
  private readonly breaker: CircuitBreakerPolicy
  private breaks = 0
  private nextPoll = 0
  private discovered = false
  private dirty = true

  constructor(config: Config & { baseDir: string }, options: SwarmOptions = {}) {
    this.config = config
    this.once = options.once ?? false
    this.log = options.log ?? (() => {})
    this.store = new Store(config.dataDir)
    const s = config.swarm
    this.breaker = circuitBreaker(handleType(InfraError), {
      breaker: new ConsecutiveBreaker(s.breakerFailures),
      halfOpenAfter: new ExponentialBackoff({ initialDelay: s.breakerCooldownSeconds * 1000, maxDelay: s.breakerMaxCooldownSeconds * 1000 }),
    })
    this.breaker.onBreak(reason => {
      this.breaks++
      this.emit('breaker.opened', undefined, { reason: 'error' in reason ? message(reason.error) : 'isolated' })
    })
    this.breaker.onReset(() => this.emit('breaker.closed', undefined, {}))
  }

  get breakerState() { return CircuitState[this.breaker.state] }

  stop() { this.abort.abort() }

  /** 运行直到 stop()；once 模式下运行到全部任务有结论。返回进程退出码。 */
  async run(): Promise<number> {
    mkdirSync(this.store.path('state'), { recursive: true })
    const release = await lockfile.lock(this.config.dataDir, {
      stale: 30_000,
      lockfilePath: this.store.path('state/daemon.lock'),
      onCompromised: e => { this.log(`实例锁丢失，停止：${e.message}`); this.stop() },
    }).catch(e => { throw new Error(`数据目录 ${this.config.dataDir} 已被另一个实例使用（异常退出后请等 30 秒）: ${message(e)}`) })
    try {
      rmSync(this.store.path('work'), { recursive: true, force: true })
      for (const job of this.store.jobs.values()) if (job.status === 'running') this.update(job, { status: 'pending' })
      this.emit('started', undefined, { once: this.once, jobs: this.store.jobs.size })
      return await this.loop()
    } finally {
      this.stop()
      await Promise.allSettled(this.active.values())
      writeReports(this.store)
      this.emit('stopped', undefined, {})
      await release().catch(() => {})
    }
  }

  private async loop(): Promise<number> {
    while (!this.abort.signal.aborted) {
      this.beat = Date.now()
      for (const pattern of this.store.takeRequests()) this.retry(pattern)
      if (Date.now() >= this.nextPoll) { await this.poll(); this.dirty = true }
      if (this.dirty) this.planVerticals()
      this.dispatch()
      if (this.dirty) { this.dirty = false; writeReports(this.store) }

      if (this.once) {
        if (this.breaks >= ONCE_MAX_BREAKS) { this.log('基础设施持续故障，放弃本次运行'); return 3 }
        const jobs = [...this.store.jobs.values()]
        if (this.discovered && !this.active.size && !jobs.some(j => j.status === 'pending' || j.status === 'retry')) {
          return jobs.some(j => j.status === 'dead') ? 2 : 0
        }
      }
      await sleep(TICK_MS, undefined, { signal: this.abort.signal }).catch(() => {})
    }
    return 0
  }

  /** 发现仓库并核对每个默认分支的最新 commit。 */
  private async poll() {
    const { gitlab, swarm } = this.config
    this.nextPoll = Date.now() + swarm.pollMinutes * 60_000
    try {
      const repos = await discover(gitlab, this.abort.signal)
      const queue = [...repos]
      await Promise.all(Array.from({ length: 8 }, async () => {
        for (let repo = queue.shift(); repo && !this.abort.signal.aborted; repo = queue.shift()) {
          this.beat = Date.now()
          const id = `repo-${repo.id}`
          let head: string | null | undefined
          try { head = await headOf(gitlab, repo, this.abort.signal) } catch (e) {
            if (e instanceof AbortedError) return
            this.emit('repo.head_failed', repo.path, { error: message(e) })
          }
          const job = this.ensure(id, 'repo', repo.path)
          job.repo = repo
          job.name = repo.path
          if (head === null) {
            if (job.status !== 'running') this.update(job, { status: 'skipped', error: '空仓库' })
          } else this.plan(job, this.task(job), head)
        }
      }))
      if (this.abort.signal.aborted) return
      const seen = new Set(repos.map(r => `repo-${r.id}`))
      for (const job of this.store.jobs.values()) {
        if (job.kind === 'repo' && !seen.has(job.id) && job.status !== 'gone' && job.status !== 'running') this.update(job, { status: 'gone' })
      }
      this.discovered = true
      this.emit('discovered', undefined, { repos: repos.length })
    } catch (e) {
      if (e instanceof AbortedError) return
      this.emit('discover_failed', undefined, { error: message(e) })
      if (this.once && !this.discovered) throw e
      this.nextPoll = Date.now() + Math.min(5, swarm.pollMinutes) * 60_000
    }
  }

  /** 仓库全部有结论后，对变化的素材重新做垂直整理。 */
  private planVerticals() {
    if (!this.discovered) return
    const jobs = [...this.store.jobs.values()]
    const names = new Set(this.config.verticals.map(v => `vertical-${v.name}`))
    for (const j of jobs) if (j.kind === 'vertical' && !names.has(j.id) && j.status !== 'gone' && j.status !== 'running') this.update(j, { status: 'gone' })
    if (jobs.some(j => j.kind === 'repo' && ['pending', 'retry', 'running'].includes(j.status))) return
    for (const v of this.config.verticals) {
      const { docs } = this.sources(v.include)
      if (docs.length < v.minSources) continue
      const job = this.ensure(`vertical-${v.name}`, 'vertical', v.name)
      this.plan(job, this.task(job), sha(...docs.map(d => d.artifact!.path + d.artifact!.hash)))
    }
  }

  private sources(include: string[]) {
    const match = picomatch(include, { dot: true, nocase: true })
    const all = [...this.store.jobs.values()].filter(j => j.kind === 'repo' && j.status !== 'gone' && j.status !== 'skipped' && match(j.name))
      .sort((a, b) => a.name.localeCompare(b.name))
    return { docs: all.filter(j => j.artifact), missing: all.filter(j => !j.artifact).map(j => j.name) }
  }

  private ensure(id: string, kind: Job['kind'], name: string): Job {
    const existing = this.store.jobs.get(id)
    if (existing) return existing
    const job: Job = { id, kind, name, status: 'pending', attempts: 0, infraFailures: 0, runs: 0 }
    this.store.save(job)
    return job
  }

  private task(job: Job): Task {
    const def = job.kind === 'repo' ? this.config.extract : this.config.verticals.find(v => `vertical-${v.name}` === job.id)!
    return resolveTask(this.config, def)
  }

  /** 决定任务是否需要（重新）运行。input 未知时只按任务定义判断。 */
  private plan(job: Job, task: Task, input: string | undefined) {
    if (input !== undefined) job.head = input
    this.store.save(job)
    if (['pending', 'retry', 'running'].includes(job.status)) return
    // 重新可见且文档仍对应上次结论的仓库，不必重跑。
    if (job.status === 'gone' && job.artifact && job.artifact.input === job.settled?.input) this.update(job, { status: 'passed' })
    const { refreshHours, reviveHours } = this.config.swarm
    const s = job.settled
    const age = s ? (Date.now() - Date.parse(s.at)) / 3_600_000 : Infinity
    const taskChanged = s?.task !== sha(JSON.stringify(task))
    const inputChanged = input !== undefined && s?.input !== input
    const due = job.status === 'passed' ? taskChanged || (inputChanged && age >= refreshHours)
      : job.status === 'dead' ? taskChanged || inputChanged || age >= reviveHours
        : true
    if (due) this.requeue(job)
  }

  private requeue(job: Job) {
    delete job.nextAt
    this.update(job, { status: 'pending', attempts: 0, infraFailures: 0 })
  }

  private retry(pattern: string) {
    const match = picomatch(pattern, { dot: true, nocase: true })
    const hits = [...this.store.jobs.values()].filter(j => !['running', 'gone', 'skipped'].includes(j.status) && (match(j.name) || j.id === pattern))
    hits.forEach(j => this.requeue(j))
    this.emit('retry_requested', pattern, { matched: hits.length })
  }

  private dispatch() {
    // 熔断未闭合时只放一个任务去探测。
    const slots = this.breaker.state === CircuitState.Closed ? this.config.swarm.concurrency : 1
    for (const job of this.store.jobs.values()) {
      if (this.active.size >= slots) return
      if (this.active.has(job.id) || (job.status !== 'pending' && job.status !== 'retry')) continue
      if (job.nextAt && Date.parse(job.nextAt) > Date.now()) continue
      this.active.set(job.id, this.attempt(job).finally(() => this.active.delete(job.id)))
    }
  }

  private async attempt(job: Job) {
    const { swarm } = this.config
    const wasClosed = this.breaker.state === CircuitState.Closed
    const previous = { status: job.status, attempts: job.attempts }
    let task: Task | undefined
    try {
      const current = task = this.task(job)
      const result = await this.breaker.execute(() => {
        this.update(job, { status: 'running', attempts: job.attempts + 1, runs: job.runs + 1, startedAt: now() })
        this.emit('job.started', job.name, { attempt: job.attempts, run: job.runs })
        return this.perform(job, current)
      })
      const done = { durationMs: Date.now() - Date.parse(job.startedAt!) }
      if (result.kind === 'passed') {
        const artifact = this.publish(job, result.text, result.input)
        delete job.error; delete job.nextAt
        this.update(job, { ...done, status: 'passed', attempts: 0, infraFailures: 0, checks: result.checks, artifact,
          settled: { task: sha(JSON.stringify(current)), input: result.input, at: now() } })
        this.emit('job.passed', job.name, { run: job.runs, ...done, artifact: artifact.path })
      } else {
        const error = result.kind === 'failed' ? result.error
          : `门禁未通过: ${result.checks.flatMap(c => c.problem ?? []).join('; ')}`
        if (result.kind === 'rejected') job.checks = result.checks; else delete job.checks
        this.fail(job, current, error, done, result.input)
      }
    } catch (e) {
      if (e instanceof BrokenCircuitError) return // 冷却中，任务状态未变
      if (e instanceof AbortedError || this.abort.signal.aborted) {
        this.update(job, { ...previous, status: 'pending' })
        return
      }
      const error = message(e)
      if (e instanceof InfraError && task) {
        // 全局故障期间的失败不算到仓库头上；熔断闭合时的零星故障有上限，防止无限循环。
        const infraFailures = job.infraFailures + (wasClosed ? 1 : 0)
        job.infraFailures = infraFailures
        if (infraFailures < MAX_INFRA_FAILURES) {
          this.update(job, { status: 'retry', attempts: previous.attempts, error, nextAt: this.backoff(Math.max(1, infraFailures)) })
          this.emit('job.infra_failure', job.name, { run: job.runs, error })
          return
        }
      }
      if (task) this.fail(job, task, error, {})
      else {
        // 提示词文件读不到等配置问题：不丢任务，稍后再试。
        this.update(job, { status: 'retry', error, nextAt: this.backoff(3) })
        this.emit('job.config_error', job.name, { error })
      }
    } finally {
      rmSync(this.store.path('work', job.id), { recursive: true, force: true })
      this.store.pruneRuns(job, swarm.keepRuns)
    }
  }

  private fail(job: Job, task: Task, error: string, extra: Partial<Job>, input?: string) {
    if (job.attempts < this.config.swarm.maxAttempts) {
      this.update(job, { ...extra, status: 'retry', error, nextAt: this.backoff(job.attempts) })
      this.emit('job.retry', job.name, { run: job.runs, attempt: job.attempts, error, nextAt: job.nextAt })
    } else {
      delete job.nextAt
      this.update(job, { ...extra, status: 'dead', error,
        settled: { task: sha(JSON.stringify(task)), input: input ?? job.head ?? '', at: now() } })
      this.emit('job.dead', job.name, { run: job.runs, error })
    }
  }

  /** 指数退避 + 抖动。 */
  private backoff(n: number) {
    const { backoffSeconds, backoffMaxSeconds } = this.config.swarm
    const s = Math.min(backoffMaxSeconds, backoffSeconds * 2 ** (n - 1))
    return new Date(Date.now() + s * (0.5 + Math.random() / 2) * 1000).toISOString()
  }

  /** 准备全新工作目录 → 运行 → 门禁。 */
  private async perform(job: Job, task: Task): Promise<Outcome> {
    const { signal } = this.abort
    const cwd = this.store.path('work', job.id)
    const contentDir = join(cwd, job.kind === 'repo' ? 'repo' : 'docs')
    const runDir = this.store.runDir(job)
    rmSync(cwd, { recursive: true, force: true })
    mkdirSync(cwd, { recursive: true })
    mkdirSync(runDir, { recursive: true })
    let input: string | undefined
    try {
      let intro: string
      const env: Record<string, string> = { EVERFLOW_JOB: job.id, EVERFLOW_NAME: job.name, EVERFLOW_ATTEMPT: String(job.attempts) }
      if (job.kind === 'repo') {
        input = await clone(this.config.gitlab, job.repo!, contentDir, signal)
        Object.assign(env, { EVERFLOW_COMMIT: input, EVERFLOW_URL: job.repo!.webUrl })
        intro = `仓库 ${job.name}（commit ${input}）已检出到当前目录下的 ./repo。引用路径以仓库根目录为起点，不带 repo/ 前缀。`
      } else {
        const v = this.config.verticals.find(x => x.name === job.name)!
        const { docs, missing } = this.sources(v.include)
        for (const d of docs) cpSync(this.store.path(d.artifact!.path), join(contentDir, `${d.name}.md`))
        input = sha(...docs.map(d => d.artifact!.path + d.artifact!.hash))
        intro = `主题「${v.title}」。${docs.length} 份仓库知识文档已放在当前目录下的 ./docs，引用路径以 docs 为起点，不带 docs/ 前缀：\n`
          + docs.map(d => `- ${d.name}.md`).join('\n')
          + (missing.length ? `\n以下仓库暂无文档，请在文中注明未覆盖：${missing.join('、')}` : '')
      }
      const prompt = [task.text.trim(), '---', intro, this.feedback(job)].filter(Boolean).join('\n\n')
      writeFileSync(join(runDir, 'prompt.md'), prompt)
      const text = await execute(task, {
        cwd, contentDir, env, prompt, signal, log: join(runDir, 'agent'),
        timeoutMs: this.config.swarm.timeoutMinutes * 60_000, idleMs: this.config.swarm.idleMinutes * 60_000,
      })
      writeFileSync(join(runDir, 'output.md'), text)
      const checks = await inspect(text, task.gate, { root: contentDir, artifact: join(cwd, 'artifact.md'), env, signal })
      writeFileSync(join(runDir, 'gate.json'), JSON.stringify(checks, null, 2))
      return checks.some(c => c.problem) ? { kind: 'rejected', input, checks, draft: text } : { kind: 'passed', text, input, checks }
    } catch (e) {
      writeFileSync(join(runDir, 'error.txt'), message(e))
      if (e instanceof InfraError || e instanceof AbortedError) throw e
      return { kind: 'failed', error: message(e), ...(input && { input }) }
    }
  }

  /** 上次被门禁拒绝时，把问题与草稿交给新 agent 修订，而不是从零重来。 */
  private feedback(job: Job): string {
    const problems = job.checks?.flatMap(c => c.problem ?? []) ?? []
    if (job.attempts <= 1 || !problems.length) return ''
    let draft = ''
    for (let n = job.runs - 1; n > 0 && !draft; n--) {
      const f = this.store.path('state/runs', job.id, String(n), 'output.md')
      if (existsSync(f)) draft = readFileSync(f, 'utf8')
    }
    return `## 上一次产出未通过门禁\n\n${problems.map(p => `- ${p}`).join('\n')}\n\n请核对原始材料后修正，并重新输出完整文档。`
      + (draft ? `\n\n<previous_draft>\n${draft.slice(0, 60_000)}\n</previous_draft>` : '')
  }

  private publish(job: Job, text: string, input: string) {
    const path = join('knowledge', job.kind === 'repo' ? 'repos' : 'verticals', `${job.name}.md`)
    const meta: Record<string, unknown> = { source: job.name, generated_at: now(), run: job.runs }
    let body: string
    if (job.kind === 'repo') {
      Object.assign(meta, { url: job.repo!.webUrl, commit: input })
      body = linkCitations(text, (p, a) => `${job.repo!.webUrl}/-/blob/${input}/${p}${a}`)
    } else {
      const v = this.config.verticals.find(x => x.name === job.name)!
      const { docs, missing } = this.sources(v.include)
      Object.assign(meta, { title: v.title, sources: docs.map(d => d.name), missing })
      body = linkCitations(text, p => `${relative(dirname(path), join('knowledge', 'repos'))}/${p}`)
    }
    const frontMatter = Object.entries(meta).map(([k, v]) => `${k}: ${JSON.stringify(v)}`).join('\n')
    writeAtomic(this.store.path(path), `---\n${frontMatter}\n---\n\n${body}\n`)
    if (job.artifact && job.artifact.path !== path) rmSync(this.store.path(job.artifact.path), { force: true })
    return { path, hash: sha(text), input, at: now() }
  }

  private update(job: Job, patch: Partial<Job>) {
    Object.assign(job, patch)
    this.store.save(job)
    this.dirty = true
  }

  private emit(type: string, subject: string | undefined, data: Record<string, unknown>) {
    this.store.event(type, subject, data)
    this.log(`${type}${subject ? ` ${subject}` : ''} ${JSON.stringify(data)}`)
  }
}
