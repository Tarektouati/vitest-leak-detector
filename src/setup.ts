import { AsyncLocalStorage, createHook } from 'node:async_hooks'
import { subscribe } from 'node:diagnostics_channel'
import { writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { aroundEach, type RunnerTestCase } from 'vitest'
import type { LeakDetectorOptions, LeakRecord } from './types.js'
import { shouldTrack, filterStack, hasLocatableFrame } from './utils.js'

// The reporter (main process) generates a run ID and exports it via the
// environment before workers fork; namespacing the file with it keeps
// concurrent runs from reading and deleting each other's output (#26).
// 'orphan' covers setup imported without the reporter — those files are
// garbage-collected by a later run's 24h staleness sweep.
const RUN_ID = process.env.VITEST_LEAK_RUN_ID ?? 'orphan'
export const LEAK_FILE = join(tmpdir(), `vitest-leaks-${RUN_ID}-${process.pid}.ndjson`)

let opts: Required<LeakDetectorOptions> = {
  trackPromises: false,
  trackTimers: true,
  trackNetwork: true,
  trackFs: true,
  stackDepth: 6,
  warnInline: true,
  ignoreTypes: [],
}

export function configureLeakDetector(overrides: LeakDetectorOptions): void {
  opts = { ...opts, ...overrides }
}

interface RefCountedResource {
  hasRef?: () => boolean
  // FILEHANDLE resources expose no hasRef(); their fd turns negative on close.
  fd?: number
}

// Identity of the test that owns a resource. Everything a test attempt runs —
// user beforeEach/afterEach hooks, inner aroundEach hooks and the body —
// carries the exact owner via AsyncLocalStorage, even under it.concurrent.
// Only resources created from contexts that descend from no test (e.g. the
// callback of a timer started in beforeAll) fall back to the last-started
// test. Reporting matches on the task object, not testName: names
// are not describe-qualified, so same-named tests in different describe
// blocks would collide on strings (#25).
interface TestRef {
  task: RunnerTestCase
  testName: string
  testFile: string
}

interface ResourceInfo {
  type: string
  stack: string
  owner: TestRef
  ref?: WeakRef<RefCountedResource>
}

const testContext = new AsyncLocalStorage<TestRef>()
// Tracking is active while any test is running. A Set instead of a boolean:
// under it.concurrent one test finishing must not disable tracking for the
// others (#25). Both reportLeaks and the aroundEach safety net delete the
// task — idempotent.
const runningTasks = new Set<RunnerTestCase>()
let fallbackOwner: TestRef | undefined
// Suppresses tracking of the detector's own async operations (drain timers,
// report promise): under it.concurrent they are created while other tests
// keep tracking enabled and would be falsely reported as their leaks. Must
// never stay set across an await — that would blind the detector to resources
// other concurrent tests create in the meantime.
let inInternalOp = false
const activeResources = new Map<number, ResourceInfo>()

const hook = createHook({
  init(asyncId, type, _triggerAsyncId, resource) {
    if (inInternalOp || runningTasks.size === 0 || !shouldTrack(type, opts)) return
    // init runs synchronously in the creating execution context, so the store
    // is the owner of whichever test body is executing right now.
    const owner = testContext.getStore() ?? fallbackOwner
    if (owner === undefined) return
    const stack = filterStack(new Error().stack ?? '', opts.stackDepth)
    // FILEHANDLE is created when the async open() completes, so V8 cuts the
    // stack at the async boundary and no user frame is ever present. Keep the
    // record anyway — testName/testFile still identify the leaking test.
    if (type !== 'FILEHANDLE' && !hasLocatableFrame(stack)) return
    const refCounted = resource as RefCountedResource
    // Do NOT touch resource.fd here: the FILEHANDLE fd getter is native and
    // segfaults (SIGBUS in StreamBase::GetFD) when invoked during init, while
    // the object is still mid-construction. Gate on the type instead; fd is
    // only safe to read later, at report time.
    const refCheckable = typeof refCounted?.hasRef === 'function' || type === 'FILEHANDLE'
    activeResources.set(asyncId, {
      type,
      stack,
      owner,
      // WeakRef only: holding the resource strongly would itself leak memory.
      ref: refCheckable ? new WeakRef(refCounted) : undefined,
    })
  },
  destroy(asyncId) {
    activeResources.delete(asyncId)
  },
  promiseResolve(asyncId) {
    activeResources.delete(asyncId)
  },
})

hook.enable()

// fetch() goes through Node's bundled undici and never hits the async_hooks
// network types, so in-flight requests are tracked separately via undici's
// diagnostics_channel events and reported as the synthetic type FETCH.
interface FetchInfo {
  stack: string
  owner: TestRef
}

const pendingFetches = new Map<object, FetchInfo>()

function onFetchRequestCreate(message: unknown): void {
  if (inInternalOp || runningTasks.size === 0 || !shouldTrack('FETCH', opts)) return
  // The publish happens synchronously inside the user's fetch() call, so the
  // ALS store identifies the calling test body.
  const owner = testContext.getStore() ?? fallbackOwner
  if (owner === undefined) return
  const { request } = message as { request: object }
  // undici's dispatch chain between the user's fetch() call and this publish
  // is deeper than the default stackTraceLimit of 10 — without raising it the
  // user frame is cut off and every fetch would be unlocatable.
  const previousLimit = Error.stackTraceLimit
  Error.stackTraceLimit = 30
  const holder = { stack: '' }
  Error.captureStackTrace(holder, onFetchRequestCreate)
  Error.stackTraceLimit = previousLimit
  // Everything between here and the user's fetch() call is undici-internal,
  // so anonymous frames (undici's own `new Promise`) are noise, not the
  // resource's origin — drop them so the user frame surfaces first.
  const raw = holder.stack
    .split('\n')
    .filter((line) => !line.trimEnd().endsWith('(<anonymous>)'))
    .join('\n')
  const stack = filterStack(raw, opts.stackDepth)
  if (!hasLocatableFrame(stack)) return
  pendingFetches.set(request, {
    stack,
    owner,
  })
}

function onFetchRequestSettled(message: unknown): void {
  const { request } = message as { request: object }
  pendingFetches.delete(request)
}

subscribe('undici:request:create', onFetchRequestCreate)
// trailers = response fully received; error = failure or AbortSignal abort.
subscribe('undici:request:trailers', onFetchRequestSettled)
subscribe('undici:request:error', onFetchRequestSettled)

// aroundEach wraps one test attempt: beforeEach hooks, the body, afterEach
// hooks and onTestFinished callbacks all run inside runTest(). Entering the
// owner's AsyncLocalStorage context around it binds every resource the
// attempt creates to this test, no matter how many concurrent tests
// interleave (#25). It runs once per attempt, so retries and repeats get a
// fresh owner without stacking wrappers.
//
// Deliberately not async: an async callback's implicit promise, or an await
// on runTest(), would still be pending when the report runs (the report runs
// inside runTest()) and, with trackPromises, be flagged as a phantom leak
// (#24). For the same reason, the promises vitest creates synchronously while
// entering runTest() are suppressed via inInternalOp. That is safe: vitest
// awaits before invoking any user hook or the test body, so no user code
// runs in this synchronous window, and neither can a concurrent test's.
aroundEach((runTest, ctx) => {
  const { task } = ctx
  const owner: TestRef = {
    task,
    testName: task.name,
    testFile: task.file?.filepath ?? '<unknown>',
  }
  fallbackOwner = owner
  runningTasks.add(task)
  // Report via onTestFinished, not afterEach: under the default
  // sequence.hooks 'stack' mode a report registered as afterEach would run
  // before user cleanup hooks (Testing Library cleanup(), MSW
  // resetHandlers(), ...) whenever the detector is not first in setupFiles
  // (#23). onTestFinished runs after all afterEach hooks in every mode, for
  // every attempt whose runTest() reaches the test (ctx.skip() in a hook or
  // the body included). The context-bound variant is used because the global
  // one looks up the current test, which is ambiguous under it.concurrent.
  ctx.onTestFinished(() => reportLeaks(task))
  inInternalOp = true
  try {
    // .finally is the safety net for attempts whose runTest() never reaches
    // the test — an inner aroundEach throwing or calling ctx.skip() first —
    // where onTestFinished never fires and the task would otherwise keep
    // tracking enabled for the rest of the file. Created inside the
    // inInternalOp window, so the detector never tracks its own promise.
    return testContext.run(owner, runTest).finally(() => runningTasks.delete(task))
  } finally {
    inInternalOp = false
  }
})

// A resource is reported by the drain of the test that owns it. Entries owned
// by a skipped test are swept along too, in case no drain of their own ever
// claims them.
// Entries owned by other tests must be left alone — a concurrent test that
// just finished may have cleared resources whose async_hooks destroy has not
// been emitted yet, and reporting them here would be a false positive.
function isOwnedBy(owner: TestRef, task: RunnerTestCase): boolean {
  return owner.task === task || owner.task.mode === 'skip'
}

function hasOwnedEntries(task: RunnerTestCase): boolean {
  for (const [, resource] of activeResources) {
    if (isOwnedBy(resource.owner, task)) return true
  }
  for (const [, fetchInfo] of pendingFetches) {
    if (isOwnedBy(fetchInfo.owner, task)) return true
  }
  return false
}

// The callback must stay synchronous up to the early return: an async
// function's implicit promise is created at invocation, before the first body
// statement runs — if tracking were still active, with trackPromises it would
// be tracked and reported as a phantom leak on every test (#24). This test's
// tracking is switched off synchronously here; only then is the drain/report
// promise created, shielded by inInternalOp from the tracking that other
// concurrent tests keep enabled.
function reportLeaks(task: RunnerTestCase): void | Promise<void> {
  runningTasks.delete(task)
  if (!hasOwnedEntries(task)) return
  inInternalOp = true
  const report = drainAndReport(task)
  inInternalOp = false
  return report
}

// Creates the drain timer with tracking suppressed: the promise and its
// Timeout are detector internals, not test resources. The flag is cleared
// before the await so other concurrent tests' resources stay tracked.
function internalDelay(ms: number): Promise<void> {
  inInternalOp = true
  const delay = new Promise<void>((resolve) => setTimeout(resolve, ms))
  inInternalOp = false
  return delay
}

// clearTimeout()/close() emit async_hooks `destroy` on a later tick, so a
// synchronous snapshot reports correctly-cleaned resources as leaks. Drain the
// destroy queue (same approach as Jest's collectHandles) before reporting.
// Only this test's entries are reported and removed: under it.concurrent the
// maps also hold other still-running tests' resources, which their own drains
// will judge (#25). The report loop is synchronous, so two overlapping drains
// cannot double-report an entry.
async function drainAndReport(task: RunnerTestCase): Promise<void> {
  // The drains also give a user afterEach that aborts a fetch time for the
  // undici:request:error event to remove it from pendingFetches.
  await internalDelay(0)
  if (!hasOwnedEntries(task)) return
  await internalDelay(30)
  if (!hasOwnedEntries(task)) return

  const timestamp = Date.now()
  let ndjson = ''

  for (const [asyncId, resource] of activeResources) {
    if (!isOwnedBy(resource.owner, task)) continue
    activeResources.delete(asyncId)

    // A resource that was GC'd or reports hasRef() === false (unref'd or
    // already closed) no longer keeps the event loop alive — not a leak.
    if (resource.ref) {
      const live = resource.ref.deref()
      if (live === undefined || live.hasRef?.() === false) continue
      // FILEHANDLE never emits destroy on close() (only on GC), so re-check
      // the fd: it turns negative once the handle is closed.
      if (live.hasRef === undefined && typeof live.fd === 'number' && live.fd < 0) continue
    }

    const record: LeakRecord = {
      testName: resource.owner.testName,
      testFile: resource.owner.testFile,
      type: resource.type,
      stack: resource.stack,
      timestamp,
    }

    if (opts.warnInline) {
      console.warn(
        `[leak-detector] "${resource.owner.testName}": ${resource.type}\n${resource.stack}`,
      )
    }

    ndjson += JSON.stringify(record) + '\n'
  }

  for (const [request, fetchInfo] of pendingFetches) {
    if (!isOwnedBy(fetchInfo.owner, task)) continue
    pendingFetches.delete(request)

    const record: LeakRecord = {
      testName: fetchInfo.owner.testName,
      testFile: fetchInfo.owner.testFile,
      type: 'FETCH',
      stack: fetchInfo.stack,
      timestamp,
    }

    if (opts.warnInline) {
      console.warn(`[leak-detector] "${fetchInfo.owner.testName}": FETCH\n${fetchInfo.stack}`)
    }

    ndjson += JSON.stringify(record) + '\n'
  }

  if (ndjson !== '') writeFileSync(LEAK_FILE, ndjson, { flag: 'a' })
}
