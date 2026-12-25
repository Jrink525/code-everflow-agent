/** 让 dsh 会话里的 agent 查询进度与要求重跑。 */
import type { Context } from '@deepseek-ai/cordis'
import { defineTool } from '@deepseek-ai/dsh-tools'
import type {} from './index.ts'

export const name = 'everflow-tools'
export const inject = ['tools', 'everflow']

const output = { schema: { type: 'string' }, render: (_: unknown, value: string) => [{ type: 'text' as const, text: value }] } as const

export function apply(ctx: Context) {
  ctx.tools.register(defineTool({
    name: 'everflow_status',
    description: '查看 everflow 知识抽取进度：各状态数量，以及任务的名称、状态、错误和文档路径。',
    parameters: {
      status: { type: 'string', enum: ['pending', 'running', 'retry', 'passed', 'dead', 'skipped', 'gone'], description: '只看某个状态' },
    },
    output,
    async execute(args) {
      const { counts, jobs } = ctx.everflow.summary()
      const hits = jobs.filter(j => !args.status || j.status === args.status)
      return JSON.stringify({
        counts, total: hits.length,
        jobs: hits.slice(0, 100).map(({ name, kind, status, runs, error, artifact }) => ({ name, kind, status, runs, error: error?.slice(0, 500), artifact })),
      })
    },
  }))
  ctx.tools.register(defineTool({
    name: 'everflow_retry',
    description: '让 everflow 重新处理匹配的仓库或垂直主题。会消耗模型额度，仅在用户要求时使用。',
    parameters: { pattern: { type: 'string', required: true, description: '仓库路径或主题名，支持通配符，如 group/**' } },
    output,
    async execute(args) {
      ctx.everflow.retry(args.pattern)
      return `已提交重跑请求：${args.pattern}`
    },
  }))
}
