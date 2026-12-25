#!/usr/bin/env node
import { createProgram } from './cli.ts'

const controller = new AbortController()
createProgram('everflow', main => {
  for (const s of ['SIGINT', 'SIGTERM'] as const) process.on(s, () => controller.abort())
  main(controller.signal).then(
    code => { process.exitCode = code },
    e => { process.stderr.write(`错误: ${(e as Error).message}\n`); process.exitCode = 1 },
  )
}).parse()
