import type { Job, Status, Store } from './store.ts'
import { writeAtomic } from './store.ts'

const ORDER: Status[] = ['dead', 'retry', 'running', 'pending', 'passed', 'skipped', 'gone']

export function summarize(store: Store) {
  const jobs = [...store.jobs.values()]
  const counts = Object.fromEntries(ORDER.map(s => [s, jobs.filter(j => j.status === s).length])) as Record<Status, number>
  return {
    generatedAt: new Date().toISOString(),
    counts,
    jobs: jobs.sort((a, b) => ORDER.indexOf(a.status) - ORDER.indexOf(b.status) || a.name.localeCompare(b.name)).map(j => ({
      id: j.id, kind: j.kind, name: j.name, status: j.status, attempts: j.attempts, runs: j.runs, durationMs: j.durationMs,
      nextAt: j.nextAt, error: j.error, artifact: j.artifact?.path, commit: j.kind === 'repo' ? j.artifact?.input : undefined, checks: j.checks,
    })),
  }
}

const cell = (s: string) => s.replace(/\s+/g, ' ').replaceAll('|', '\\|').slice(0, 300)

export function toMarkdown(s: ReturnType<typeof summarize>): string {
  return `# Everflow 运行报告\n\n${s.generatedAt}\n\n${Object.entries(s.counts).map(([k, v]) => `${k}: ${v}`).join(' · ')}\n\n`
    + '| 状态 | 类型 | 名称 | 运行次数 | 产出 | 说明 |\n|---|---|---|---|---|---|\n'
    + s.jobs.map(j => `| ${j.status} | ${j.kind} | ${cell(j.name)} | ${j.runs} | ${j.artifact ? `[文档](../${j.artifact})` : ''} | ${cell(j.error ?? '')} |`).join('\n') + '\n'
}

const xml = (s: string) => s.replace(/[^\t\n\r\x20-\uD7FF\uE000-\uFFFD]/g, '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

/** 每个任务一个 testsuite，每项门禁一个 testcase，可直接作为 GitLab CI 的 junit 报告。 */
export function toJUnit(jobs: Job[]): string {
  const suites = jobs.filter(j => ['passed', 'retry', 'dead'].includes(j.status)).map(j => {
    const cases = j.checks?.length ? j.checks : [{ name: 'run', ...(j.error && { problem: j.error }) }]
    return `  <testsuite name="${xml(j.name)}" tests="${cases.length}" failures="${cases.filter(c => c.problem).length}" time="${(j.durationMs ?? 0) / 1000}">\n`
      + cases.map(c => `    <testcase classname="${xml(j.name)}" name="${xml(c.name)}">${c.problem ? `<failure message="${xml(c.problem)}"/>` : ''}</testcase>`).join('\n')
      + '\n  </testsuite>'
  })
  return `<?xml version="1.0" encoding="UTF-8"?>\n<testsuites name="everflow">\n${suites.join('\n')}\n</testsuites>\n`
}

function toIndex(jobs: Job[]): string {
  const list = (kind: Job['kind']) => jobs.filter(j => j.kind === kind && j.artifact && j.status !== 'gone')
    .sort((a, b) => a.name.localeCompare(b.name))
    .map(j => `- [${j.name}](${j.artifact!.path.replace(/^knowledge\//, '')})`).join('\n') || '（暂无）'
  return `# 知识库\n\n## 垂直主题\n\n${list('vertical')}\n\n## 仓库\n\n${list('repo')}\n`
}

export function writeReports(store: Store) {
  const summary = summarize(store)
  const jobs = [...store.jobs.values()]
  writeAtomic(store.path('reports/latest.json'), JSON.stringify(summary, null, 2))
  writeAtomic(store.path('reports/latest.md'), toMarkdown(summary))
  writeAtomic(store.path('reports/junit.xml'), toJUnit(jobs))
  writeAtomic(store.path('knowledge/INDEX.md'), toIndex(jobs))
}
