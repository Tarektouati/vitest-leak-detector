// An inner aroundEach that skips (or throws) before calling runTest() keeps
// Vitest from ever reaching the test, so onTestFinished — and with it the
// report that removes the task from runningTasks — never fires. Without the
// aroundEach safety net the task stayed "running" for the rest of the file:
// tracking stayed on between tests and in later beforeAll hooks, and those
// resources were filed under the long-finished (skipped) owner and swept
// into the next drain as false leaks.
import '../setup.js'
import { existsSync, readFileSync, unlinkSync } from 'node:fs'
import { describe, it, expect, afterAll, aroundEach, beforeAll } from 'vitest'
import { configureLeakDetector, LEAK_FILE } from '../setup.js'
import type { LeakRecord } from '../types.js'

// Suppress inline warnings so a regression doesn't pollute test output.
configureLeakDetector({ warnInline: false })

const SKIPPED = 'never reaches its body'

let beforeAllInterval: NodeJS.Timeout | undefined

afterAll(() => {
  clearInterval(beforeAllInterval)
  if (existsSync(LEAK_FILE)) unlinkSync(LEAK_FILE)
})

describe('inner aroundEach skipping before runTest()', () => {
  aroundEach((_runTest, ctx) => {
    ctx.skip()
  })

  it(SKIPPED, () => {
    throw new Error('unreachable: the inner aroundEach skips the test')
  })
})

describe('after the skipped test (sequential — order matters)', () => {
  beforeAll(() => {
    // Ref'd interval created while no test runs: must not be tracked.
    beforeAllInterval = setInterval(() => {}, 60_000)
  })

  it('runs after the skipped test', () => {})

  it('reports nothing: tracking stopped when the skipped attempt ended', () => {
    const records = existsSync(LEAK_FILE)
      ? readFileSync(LEAK_FILE, 'utf-8')
          .split('\n')
          .filter(Boolean)
          .map((line) => JSON.parse(line) as LeakRecord)
      : []
    expect(records).toEqual([])
  })
})
