import { spawn } from 'node:child_process'
import { createWriteStream } from 'node:fs'
import { finished } from 'node:stream/promises'

const MAX_CAPTURE = 32 * 1024 * 1024

export type ProcResult = {
  code: number | null
  stdout: string
  stderr: string
  /** 非正常结束的原因；undefined 表示进程自行退出。 */
  killed?: 'timeout' | 'idle' | 'aborted' | 'output-limit'
  /** 进程没能启动（如命令不存在）。 */
  spawnError?: NodeJS.ErrnoException
}

export type ProcOptions = {
  cwd?: string
  env?: NodeJS.ProcessEnv
  input?: string
  timeoutMs: number
  idleMs?: number
  signal?: AbortSignal | undefined
  /** 日志前缀：写入 <log>.stdout.log / <log>.stderr.log。 */
  log?: string
}

/** 在独立进程组中运行命令，超时/卡死/中止时终止整组（agent 会派生子进程）。 */
export async function run(command: string[], opts: ProcOptions): Promise<ProcResult> {
  const child = spawn(command[0]!, command.slice(1), {
    cwd: opts.cwd, env: opts.env ?? process.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'],
  })
  const logs = opts.log ? [createWriteStream(`${opts.log}.stdout.log`), createWriteStream(`${opts.log}.stderr.log`)] : []
  const out: Buffer[] = [], err: Buffer[] = []
  let size = 0
  let killed: ProcResult['killed']
  let spawnError: NodeJS.ErrnoException | undefined
  let forceTimer: NodeJS.Timeout | undefined

  const signalGroup = (sig: NodeJS.Signals) => {
    if (child.pid === undefined) return
    try { process.kill(-child.pid, sig) } catch { /* 组已不存在 */ }
  }
  const kill = (why: NonNullable<ProcResult['killed']>) => {
    if (killed) return
    killed = why
    signalGroup('SIGTERM')
    forceTimer = setTimeout(() => signalGroup('SIGKILL'), 5000)
  }
  const timer = setTimeout(() => kill('timeout'), opts.timeoutMs)
  const idle = opts.idleMs ? setTimeout(() => kill('idle'), opts.idleMs) : undefined
  const onAbort = () => kill('aborted')
  if (opts.signal?.aborted) onAbort()
  opts.signal?.addEventListener('abort', onAbort, { once: true })

  const collect = (sink: Buffer[], log: number) => (chunk: Buffer) => {
    idle?.refresh()
    size += chunk.length
    if (size > MAX_CAPTURE) { kill('output-limit'); return }
    sink.push(chunk)
    logs[log]?.write(chunk)
  }
  child.stdout.on('data', collect(out, 0))
  child.stderr.on('data', collect(err, 1))
  child.stdin.on('error', () => { /* 子进程可能不读 stdin 就退出 */ })
  child.stdin.end(opts.input ?? '')

  const code = await new Promise<number | null>(done => {
    child.on('error', e => { spawnError = e; done(null) })
    child.on('exit', () => {
      // 主进程已退出：清掉同组残留（如遗留的后台进程），否则管道不关闭会一直等待。
      signalGroup('SIGTERM')
      forceTimer ??= setTimeout(() => signalGroup('SIGKILL'), 5000)
    })
    child.on('close', c => done(c))
  })
  clearTimeout(timer); clearTimeout(idle); clearTimeout(forceTimer)
  opts.signal?.removeEventListener('abort', onAbort)
  await Promise.all(logs.map(l => { l.end(); return finished(l).catch(() => {}) }))
  return {
    code, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8'),
    ...(killed && { killed }), ...(spawnError && { spawnError }),
  }
}

export const tail = (s: string, n = 600) => s.trim().slice(-n)
