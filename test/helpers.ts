import { execFileSync } from 'node:child_process'
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { TestContext } from 'node:test'
import { rmSync } from 'node:fs'
import { loadConfig } from '../src/config.ts'

/** 临时目录 + 本地 git 仓库 + 假 glab，覆盖除真实网络外的全部流程。 */
export class Fixture {
  readonly dir: string
  private repos: { id: number, path: string }[] = []

  constructor(t: TestContext) {
    this.dir = mkdtempSync(join(tmpdir(), 'everflow-'))
    t.after(() => rmSync(this.dir, { recursive: true, force: true }))
    this.script('glab', `cat "${this.dir}/projects.ndjson"`)
    this.publishList()
  }

  script(name: string, body: string): string {
    const file = join(this.dir, name)
    writeFileSync(file, `#!/usr/bin/env bash\n${body}\n`)
    chmodSync(file, 0o755)
    return file
  }

  git(path: string, ...args: string[]) {
    return execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-C', join(this.dir, 'remote', path), ...args], { encoding: 'utf8' }).trim()
  }

  repo(path: string, files: Record<string, string> = { 'README.md': `# ${path}\n` }) {
    mkdirSync(join(this.dir, 'remote', path), { recursive: true })
    this.git(path, 'init', '-q', '-b', 'main')
    if (Object.keys(files).length) this.commit(path, files)
    this.repos.push({ id: this.repos.length + 1, path })
    this.publishList()
  }

  commit(path: string, files: Record<string, string>) {
    for (const [f, text] of Object.entries(files)) writeFileSync(join(this.dir, 'remote', path, f), text)
    this.git(path, 'add', '-A')
    this.git(path, 'commit', '-q', '-m', 'x')
  }

  hide(path: string) { this.repos = this.repos.filter(r => r.path !== path); this.publishList() }
  show(id: number, path: string) { this.repos.push({ id, path }); this.publishList() }

  private publishList() {
    writeFileSync(join(this.dir, 'projects.ndjson'), this.repos.map(r => JSON.stringify({
      id: r.id, path_with_namespace: r.path, web_url: `https://gitlab.test/${r.path}`,
      http_url_to_repo: `file://${this.dir}/remote/${r.path}`, ssh_url_to_repo: '',
    })).join('\n'))
  }

  config(over: Record<string, any> = {}) {
    const file = join(this.dir, 'config.json')
    writeFileSync(file, JSON.stringify({
      runners: { sh: { type: 'shell' } }, extract: { runner: 'sh', run: 'cat README.md' }, ...over,
      gitlab: { glab: [join(this.dir, 'glab')], ...over.gitlab },
      swarm: { backoffSeconds: 0, breakerCooldownSeconds: 0.3, breakerMaxCooldownSeconds: 0.5, refreshHours: 0, ...over.swarm },
    }))
    return loadConfig(file)
  }

  read(path: string) { return readFileSync(join(this.dir, 'data', path), 'utf8') }
}
