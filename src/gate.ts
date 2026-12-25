import { readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs'
import { join, sep } from 'node:path'
import type { GateConfig } from './config.ts'
import type { Check } from './store.ts'
import { AbortedError } from './errors.ts'
import { run, tail } from './proc.ts'

export type { Check }

const SECRETS: [string, RegExp][] = [
  ['GitLab token', /\bgl(?:pat|dt|rt|ptt|cbt|soat|ft|oas)-[\w-]{20,}/],
  ['GitHub token', /\b(?:gh[pousr]_[A-Za-z0-9]{36,}|github_pat_\w{22,})/],
  ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/],
  ['私钥', /-----BEGIN (?:[A-Z]+ )*PRIVATE KEY-----/],
  ['LLM API key', /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{24,}/],
  ['Slack token', /\bxox[abprs]-[A-Za-z0-9-]{10,}/],
  ['JWT', /\beyJ[\w-]{10,}\.eyJ[\w-]{10,}\.[\w-]{10,}/],
  ['带密码的 URL', /\b[a-z][a-z0-9+]*:\/\/[^\s:/@<>{}$*]+:(?!\*+@|x+@|password@|<|\$|\{)[^\s:/@]{6,}@/i],
]

/** [src:path/to/file#L10-L20]，锚点格式与 GitLab 一致。 */
const CITATION = /\[src:([^\]\s#]+)(?:#L(\d+)(?:-L?(\d+))?)?\]/g

function citationProblem(root: string, path: string, line?: string): string | undefined {
  let file: string
  try { file = realpathSync(join(root, path)) } catch { return '文件不存在' }
  if (file !== root && !file.startsWith(root + sep)) return '路径越界'
  const stat = statSync(file)
  if (!line) return
  if (!stat.isFile()) return '不是文件'
  if (stat.size < 10_000_000 && readFileSync(file, 'utf8').split('\n').length < Number(line)) return '行号超出文件'
  return
}

/** 对产出逐项检查。problem 会原样反馈给下一次尝试，因此不得包含密钥本身。 */
export async function inspect(text: string, gate: GateConfig, ctx: {
  root: string, artifact: string, env: Record<string, string>, signal: AbortSignal
}): Promise<Check[]> {
  const checks: Check[] = []
  const add = (name: string, problem?: string | false | null) => { checks.push(problem ? { name, problem } : { name }) }

  add('length', text.length < gate.minChars ? `产出仅 ${text.length} 字符，至少需要 ${gate.minChars}`
    : text.length > gate.maxChars && `产出 ${text.length} 字符，超过上限 ${gate.maxChars}`)
  for (const re of gate.require) add(`require ${re}`, !new RegExp(re, 'mu').test(text) && `缺少必需内容 /${re}/`)
  for (const re of gate.forbid) {
    const hit = new RegExp(re, 'mu').exec(text)
    add(`forbid ${re}`, hit && `出现禁止内容 /${re}/`)
  }
  if (gate.secrets) {
    const found = SECRETS.filter(([, re]) => re.test(text)).map(([name]) => name)
    add('secrets', found.length > 0 && `产出疑似包含密钥：${found.join('、')}。请删除或脱敏`)
  }

  const cites = new Map<string, string | undefined>()
  const root = realpathSync(ctx.root)
  for (const [raw, path, from, to] of text.matchAll(CITATION)) cites.set(raw, citationProblem(root, path!, to ?? from))
  const bad = [...cites].filter(([, p]) => p)
  if (gate.minCitations) {
    const good = cites.size - bad.length
    add('citations', good < gate.minCitations && `有效引用 ${good} 条，至少需要 ${gate.minCitations} 条 [src:路径#L行号]`)
  }
  if (cites.size) {
    add('citation-accuracy', 1 - bad.length / cites.size < gate.minCitationAccuracy
      && `引用不实：${bad.slice(0, 20).map(([c, p]) => `${c}（${p}）`).join('；')}`)
  }

  if (gate.command) {
    writeFileSync(ctx.artifact, text)
    const env = { ...process.env, ...ctx.env, EVERFLOW_ARTIFACT: ctx.artifact }
    const r = await run(['bash', '-c', gate.command], { cwd: ctx.root, env, timeoutMs: 5 * 60_000, signal: ctx.signal })
    if (r.killed === 'aborted') throw new AbortedError()
    add('command', (r.code !== 0 || r.killed) && `自定义门禁未通过 (${r.killed ?? `exit ${r.code}`}): ${tail(r.stdout + r.stderr)}`)
  }
  return checks
}

export function linkCitations(text: string, toUrl: (path: string, anchor: string) => string): string {
  return text.replace(CITATION, (_, path: string, from?: string, to?: string) => {
    const anchor = from ? `#L${from}${to ? `-${to}` : ''}` : ''
    return `[${path}${anchor}](${toUrl(path.split('/').map(encodeURIComponent).join('/'), anchor)})`
  })
}
