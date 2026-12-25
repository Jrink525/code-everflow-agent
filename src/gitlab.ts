import picomatch from 'picomatch'
import type { Config } from './config.ts'
import { AbortedError, InfraError, RunError } from './errors.ts'
import { run, tail, type ProcResult } from './proc.ts'

export type Repo = { id: number, path: string, webUrl: string, httpUrl: string, sshUrl: string }
type GitLab = Config['gitlab']

const NETWORK = /\b(401|429|50[0-4])\b|could not resolve|timed? ?out|connection (refused|reset)|network|TLS|SSL|authentication failed|could not read (username|password)|early EOF|unexpected disconnect/i

/** 用环境变量而非 --hostname 指定实例：后者不接受带端口的地址。 */
export const glabEnv = (g: GitLab) => ({ ...process.env, GITLAB_HOST: g.hostname, GLAB_SEND_TELEMETRY: '0' })

function assertOk(what: string, r: ProcResult) {
  if (r.killed === 'aborted') throw new AbortedError(what)
  if (r.spawnError) throw new InfraError(`${what}: ${r.spawnError.message}`)
  if (r.killed) throw new InfraError(`${what}: ${r.killed}`)
  if (r.code !== 0) {
    const message = `${what} 失败 (exit ${r.code}): ${tail(r.stderr || r.stdout)}`
    throw NETWORK.test(r.stderr) ? new InfraError(message) : new RunError(message)
  }
}

/** 列出我可见的仓库；任何一页失败都整体抛错，避免把残缺列表当成全集。 */
export async function discover(g: GitLab, signal?: AbortSignal): Promise<Repo[]> {
  const q = new URLSearchParams({ simple: 'true', archived: 'false', order_by: 'id', sort: 'asc', per_page: '100' })
  if (g.membership) q.set('membership', 'true')
  if (g.owned) q.set('owned', 'true')
  if (g.minAccessLevel) q.set('min_access_level', String(g.minAccessLevel))
  const r = await run([...g.glab, 'api', `projects?${q}`, '--paginate', '--output', 'ndjson'],
    { timeoutMs: 10 * 60_000, signal, env: glabEnv(g) })
  assertOk('glab 列仓库', r)
  const match = picomatch(g.include, { ignore: g.exclude, dot: true, nocase: true })
  const repos = new Map<number, Repo>()
  for (const line of r.stdout.split('\n')) {
    if (!line.trim()) continue
    const p = JSON.parse(line) as Record<string, string> & { id: number }
    if (typeof p.id !== 'number' || !p.path_with_namespace) throw new InfraError(`glab 返回了意外内容: ${line.slice(0, 200)}`)
    if (!match(p.path_with_namespace)) continue
    repos.set(p.id, { id: p.id, path: p.path_with_namespace, webUrl: p.web_url!, httpUrl: p.http_url_to_repo!, sshUrl: p.ssh_url_to_repo! })
  }
  return [...repos.values()]
}

const quote = (s: string) => `'${s.replaceAll('\'', '\'\\\'\'')}'`

/** 凭证由 glab 现取现用，不落到命令行、URL 或仓库配置里。 */
function git(g: GitLab, args: string[], opts: { signal?: AbortSignal | undefined, timeoutMs: number }) {
  const helper = `!${g.glab.map(quote).join(' ')} auth git-credential`
  return run(['git', '-c', 'credential.helper=', '-c', `credential.helper=${helper}`, ...args], {
    ...opts,
    env: { ...glabEnv(g), LC_ALL: 'C', GIT_TERMINAL_PROMPT: '0', GIT_LFS_SKIP_SMUDGE: '1', GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND ?? 'ssh -o BatchMode=yes' },
  })
}

const urlOf = (g: GitLab, repo: Repo) => g.protocol === 'ssh' ? repo.sshUrl : repo.httpUrl

/** 默认分支的最新 commit；空仓库返回 null。 */
export async function headOf(g: GitLab, repo: Repo, signal?: AbortSignal): Promise<string | null> {
  const r = await git(g, ['ls-remote', '--', urlOf(g, repo), 'HEAD'], { signal, timeoutMs: 60_000 })
  assertOk(`git ls-remote ${repo.path}`, r)
  return /^([0-9a-f]{40,64})\s/.exec(r.stdout)?.[1] ?? null
}

export async function clone(g: GitLab, repo: Repo, dir: string, signal?: AbortSignal): Promise<string> {
  assertOk(`git clone ${repo.path}`,
    await git(g, ['clone', '--quiet', '--depth', String(g.cloneDepth), '--', urlOf(g, repo), dir], { signal, timeoutMs: 15 * 60_000 }))
  const r = await run(['git', '-C', dir, 'rev-parse', 'HEAD'], { timeoutMs: 30_000 })
  assertOk('git rev-parse', r)
  return r.stdout.trim()
}
