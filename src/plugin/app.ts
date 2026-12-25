/** `dsh --profile everflow <命令>`；首个参数不是 everflow 命令时不介入，因此可与 web 等 profile 共存。 */
import type { Context } from '@deepseek-ai/cordis'
import { parseCmdline } from '@deepseek-ai/dsh-cmdline'
import { COMMANDS, createProgram } from '../cli.ts'

export const name = 'everflow-app'
export const inject = ['cmdlineArgs']

export function apply(ctx: Context) {
  if (!COMMANDS.includes(ctx.get('cmdlineArgs')?.get()[0] ?? '')) return
  const exit = ctx.get('appExit')!
  parseCmdline(ctx, createProgram('dsh --profile everflow', main => {
    ctx.effect(() => {
      const controller = new AbortController()
      const done = main(controller.signal).then(exit, e => {
        process.stderr.write(`错误: ${(e as Error).message}\n`)
        exit(1)
      })
      return async () => { controller.abort(); await done }
    }, 'everflow command')
  }))
}
