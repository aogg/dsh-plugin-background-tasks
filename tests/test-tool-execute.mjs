/**
 * Integration regression for the `run_command` orchestration layer: drives the
 * compiled lib/tools.js through a hand-built fake composition (shell, jobs,
 * shellEnv, workingDirectory, approval fakes) and asserts the full execute()
 * behavior — path selection driven by the DEPLOYMENT wait window (the model
 * has no timing parameter), job registration shape across BOTH supported job
 * registry dialects (legacy Agent-owner + readOutput hook, dsh 0.1.7+
 * session-id owner + output pull sources) and BOTH executor dialects (sync
 * `start`, dsh 1.x-style async `execute`), workdir/policy stamping, the
 * escalation flow through the REAL approveEscalation code, and fail-loud
 * branches.
 *
 * Note: defineTool normalizes the per-property parameter dialect into
 * `{ type, properties, required }`, so parameter assertions read
 * `def.parameters.properties.<name>`.
 */
import assert from 'node:assert/strict'
import { tmpdir } from 'node:os'
import { isAbsolute } from 'node:path'
import { registerBackgroundTools } from '../lib/tools.js'

const failures = []
let passed = 0

async function test(name, fn) {
  try {
    await fn()
    passed++
    console.log(`ok - ${name}`)
  } catch (err) {
    failures.push({ name, err })
    console.error(`FAIL - ${name}: ${err?.message ?? err}`)
  }
}

// --- fakes -----------------------------------------------------------------

/** Process handle fake; settle()/kill() resolve `done` exactly like the seam promises. */
function makeProc({ output = '', exitCode = null, status = null, signal = null, sandbox, observed } = {}) {
  let resolveDone
  const done = new Promise((resolve) => { resolveDone = resolve })
  const proc = {
    status: 'running',
    exitCode,
    signal,
    sandbox,
    done,
    ...(observed !== undefined ? { observed } : {}),
    readOutput() { return { delta: output, lossy: false } },
    kill() {
      if (proc.status !== 'running') return false
      proc.status = 'killed'
      resolveDone()
      return true
    },
    /** Settle as a finished command (test driver only). */
    settle() {
      proc.status = status ?? 'completed'
      resolveDone()
    },
  }
  return proc
}

function makeShell(nextProc) {
  const started = []
  const resolvedSpecs = []
  const shell = {
    started,
    resolvedSpecs,
    resolve(request) {
      const spec = { ...request }
      resolvedSpecs.push(spec)
      return spec
    },
    start() {
      const proc = nextProc()
      started.push(proc)
      return proc
    },
  }
  return shell
}

/** Shell fake in the dsh 0.0.1-rc.5+ dialect: async `execute`, no `start`. */
function makeExecuteShell(nextProc) {
  const shell = makeShell(nextProc)
  delete shell.start
  // `execute` is the spawner in this dialect: each call spawns one proc.
  shell.execute = async () => {
    const proc = nextProc()
    shell.started.push(proc)
    return proc
  }
  return shell
}

/**
 * Job registry fake. The default shape is the legacy dialect (no `readAt`,
 * `run()` called without a producer face); `modern: true` switches it to the
 * 0.1.7+ session-scoped dialect (`readAt` present, `run(face)` receives a
 * producer face whose `append` lands in `appended`).
 */
function makeJobs({ modern = false } = {}) {
  const started = []
  const appended = []
  const registry = {
    started,
    appended,
    start(spec) {
      const face = { id: `command-${started.length + 1}`, append: (text) => appended.push(text), updateProgress() {} }
      const hooks = modern ? spec.run(face) : spec.run()
      started.push({ id: face.id, spec, hooks })
      return face.id
    },
  }
  if (modern) registry.readAt = () => { throw new Error('readAt is dialect-detection only in this fake') }
  return registry
}

function makeCtx({ shell, jobs = makeJobs(), shellEnv, approval, workingDirectory } = {}) {
  const registered = []
  const warnings = []
  // `null` means "service deliberately absent" (destructuring defaults would
  // resurrect makeJobs() on an explicit undefined).
  const services = { jobs, shellEnv, approval, workingDirectory }
  const ctx = {
    shell,
    tools: {
      register(def) {
        registered.push(def)
        return () => {}
      },
    },
    get(name) {
      const value = services[name]
      return value === null ? undefined : value
    },
    logger() {
      return { info() {}, warn(msg) { warnings.push(String(msg)) }, error() {} }
    },
  }
  return { ctx, registered, warnings }
}

function makeExec() {
  const controller = new AbortController()
  return {
    controller,
    exec: {
      agent: { id: 'sess-A', session: { header: { cwd: 'D:\\DEEPSEEK' } } },
      callId: 'call-1',
      rootCallId: 'root-1',
      signal: controller.signal,
    },
  }
}

const NO_POLICY_SEAM = { escalationModes: [], resolveSandboxPolicy: () => undefined }

function confiningSeam(mode = 'workspace-write', root = 'D:\\DEEPSEEK') {
  return {
    escalationModes: ['workspace-write', 'danger-full-access'],
    resolveSandboxPolicy: () => ({ mode, workspaceRoot: root }),
  }
}

const SYNC_WINDOW_CONFIG = { waitMsBeforeAsync: 10_000 }

// --- parameter surface -------------------------------------------------------

await test('model-facing schema has NO timing parameter (window is deployment-owned)', () => {
  const { ctx, registered } = makeCtx({ shell: makeShell(() => makeProc()) })
  registerBackgroundTools(ctx, SYNC_WINDOW_CONFIG, confiningSeam())
  const props = registered.at(-1).parameters.properties
  assert.equal(props.wait_ms, undefined)
  assert.equal(props.run_in_background, undefined)
})

await test('confining composition advertises the escalation pair', () => {
  const { ctx, registered } = makeCtx({ shell: makeShell(() => makeProc()) })
  registerBackgroundTools(ctx, SYNC_WINDOW_CONFIG, confiningSeam())
  const props = registered.at(-1).parameters.properties
  assert.ok(props.sandbox_permissions !== undefined)
  assert.ok(props.justification !== undefined)
})

await test('non-confining composition hides the escalation pair', () => {
  const { ctx, registered } = makeCtx({ shell: makeShell(() => makeProc()) })
  registerBackgroundTools(ctx, SYNC_WINDOW_CONFIG, NO_POLICY_SEAM)
  const props = registered.at(-1).parameters.properties
  assert.equal(props.sandbox_permissions, undefined)
  assert.equal(props.justification, undefined)
})

// --- synchronous path --------------------------------------------------------

await test('fast command returns synchronously without touching ctx.jobs', async () => {
  const shell = makeShell(() => {
    const proc = makeProc({ output: 'hello world', exitCode: 0 })
    proc.settle()
    return proc
  })
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, SYNC_WINDOW_CONFIG, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  const out = await tool.execute({ command: 'echo hello' }, exec)
  assert.ok(out.includes('Command finished (exit code 0)'), out)
  assert.ok(out.includes('hello world'))
  assert.equal(ctx.get('jobs').started.length, 0)
  assert.equal(shell.started.length, 1)
})

await test('denied sync output carries denial marker and hint when advertised', async () => {
  const shell = makeShell(() => {
    const proc = makeProc({
      output: '',
      exitCode: 1,
      sandbox: { mode: 'workspace-write', denied: true },
    })
    proc.settle()
    return proc
  })
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, SYNC_WINDOW_CONFIG, confiningSeam())
  const tool = registered.at(-1)
  const { exec } = makeExec()
  const out = await tool.execute({ command: 'touch elsewhere' }, exec)
  assert.ok(out.includes('[sandbox: file access denied under workspace-write mode]'))
  assert.ok(out.includes('[sandbox: escalation available'), out)
})

// --- promotion paths ---------------------------------------------------------

await test('wait-window expiry promotes into ctx.jobs with owner and kind', async () => {
  const shell = makeShell(() => makeProc()) // never settles
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  const out = await tool.execute({ command: 'long-build', description: 'build it' }, exec)
  assert.ok(out.includes('[Command moved to background]'), out)
  assert.ok(out.includes('JobId: command-1'), out)
  const job = ctx.get('jobs').started[0]
  assert.equal(job.spec.kind, 'command')
  assert.equal(job.spec.owner, exec.agent)
  assert.equal(job.spec.label, 'build it')
  // The cancel hook must terminate the underlying process.
  assert.equal(shell.started[0].status, 'running')
  job.hooks.cancel('test')
  assert.equal(shell.started[0].status, 'killed')
})

await test('caller abort inside the window promotes early instead of waiting out', async () => {
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 60_000 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec, controller } = makeExec()
  const startedAt = Date.now()
  setTimeout(() => controller.abort(), 15)
  const out = await tool.execute({ command: 'endless' }, exec)
  assert.ok(Date.now() - startedAt < 30_000, 'abort must cut the window short')
  assert.ok(out.includes('[Command moved to background]'), out)
})

await test('promotion message carries the anti-poll guidance', async () => {
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  const out = await tool.execute({ command: 'long-build' }, exec)
  assert.ok(out.includes('Do not poll job_output meanwhile'), out)
  assert.ok(out.includes('end your turn'), out)
})

await test('promoted job reads carry the pending hint until settlement', async () => {
  const shell = makeShell(() => makeProc({ output: 'step 1\n' }))
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'long-build' }, exec)
  const hooks = ctx.get('jobs').started[0].hooks
  assert.ok(hooks.readOutput().includes('Job still in progress'))
  shell.started[0].settle({ status: 'completed', exitCode: 0 })
  await hooks.done
  assert.ok(!hooks.readOutput().includes('Job still in progress'))
})

// --- modern registry dialect (dsh 0.1.7+ session-scoped) ----------------------

await test('modern registry: session-id owner, toolCall provenance, and pumped output sources', async () => {
  const streamText = 'step 1\n'
  const shell = makeShell(() => makeProc({
    output: streamText,
    observed: {
      stdout: { readFrom: (from) => ({ text: streamText.slice(from), nextOffset: streamText.length, lossy: false }) },
      stderr: { readFrom: (from) => ({ text: ''.slice(from), nextOffset: 0, lossy: false }) },
    },
  }))
  const { ctx, registered } = makeCtx({ shell, jobs: makeJobs({ modern: true }) })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  const out = await tool.execute({ command: 'long-build', description: 'build it' }, exec)
  assert.ok(out.includes('[Command moved to background]'), out)
  const job = ctx.get('jobs').started[0]
  assert.equal(job.spec.kind, 'command')
  assert.equal(job.spec.owner, exec.agent.id, 'modern registries fence ownership by session id')
  assert.deepEqual(job.spec.toolCall, { callId: 'call-1', rootCallId: 'root-1' })
  assert.deepEqual(job.spec.output.map((source) => source.channel), ['stdout', 'stderr'])
  assert.deepEqual(job.spec.output[0].read(0), { text: 'step 1\n', nextOffset: 7, lossy: false })
  // The cancel hook must still terminate the underlying process.
  job.hooks.cancel('test')
  assert.equal(shell.started[0].status, 'killed')
})

await test('modern registry: settlement denial flush lands in the job ring', async () => {
  const shell = makeShell(() => makeProc({
    output: '',
    exitCode: 1,
    sandbox: { mode: 'workspace-write', denied: true },
    observed: {
      stdout: { readFrom: (from) => ({ text: ''.slice(from), nextOffset: 0, lossy: false }) },
      stderr: { readFrom: (from) => ({ text: ''.slice(from), nextOffset: 0, lossy: false }) },
    },
  }))
  const { ctx, registered } = makeCtx({ shell, jobs: makeJobs({ modern: true }) })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, confiningSeam())
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'touch elsewhere' }, exec)
  const jobs = ctx.get('jobs')
  const job = jobs.started[0]
  assert.equal(jobs.appended.length, 0, 'nothing to flush before settlement')
  shell.started[0].settle()
  await job.hooks.done
  const flushed = jobs.appended.join('')
  assert.ok(flushed.includes('[sandbox: file access denied under workspace-write mode]'))
  assert.ok(flushed.includes('[sandbox: escalation available'), `missing escalation hint, got: ${flushed}`)
})

await test('modern registry: non-denied settlement flushes nothing', async () => {
  const shell = makeShell(() => makeProc({ output: 'done\n' }))
  const { ctx, registered } = makeCtx({ shell, jobs: makeJobs({ modern: true }) })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'long-build' }, exec)
  const jobs = ctx.get('jobs')
  const job = jobs.started[0]
  shell.started[0].settle()
  await job.hooks.done
  assert.equal(jobs.appended.length, 0)
})

await test('working-directory service replaces the header-cwd default when composed', async () => {
  const ensured = []
  const workingDirectory = { ensure: async (agent) => { ensured.push(agent.id); return '/current/dir' } }
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell, workingDirectory })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'pwd' }, exec)
  assert.deepEqual(ensured, [exec.agent.id])
  assert.equal(shell.resolvedSpecs.at(-1).workdir, '/current/dir')
})

await test('header cwd still applies when no working-directory service is composed', async () => {
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell, workingDirectory: null })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'pwd' }, exec)
  assert.equal(shell.resolvedSpecs.at(-1).workdir, 'D:\\DEEPSEEK')
})

// --- modern executor dialect (dsh 0.0.1-rc.5+ async execute) ------------------

await test('executor without start() spawns through async execute and disarms the deadline', async () => {
  const shell = makeExecuteShell(() => {
    const proc = makeProc({ output: 'hello world', exitCode: 0 })
    proc.settle()
    return proc
  })
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  const out = await tool.execute({ command: 'echo hello' }, exec)
  assert.ok(out.includes('Command finished (exit code 0)'), out)
  assert.equal(ctx.get('jobs').started.length, 0)
  assert.equal(shell.started.length, 1)
  const spec = shell.resolvedSpecs.at(-1)
  assert.equal(spec.onExpiry, 'none', 'promoted jobs own their lifetime; no executor deadline')
  assert.equal(spec.signal, exec.signal, 'the caller signal rides the request until promotion commits')
})

await test('modern executor promotes long commands through async execute', async () => {
  const shell = makeExecuteShell(() => makeProc({ output: 'step\n', observed: { stdout: { readFrom: (from) => ({ text: 'step\n'.slice(from), nextOffset: 5, lossy: false }) } } }))
  const { ctx, registered } = makeCtx({ shell, jobs: makeJobs({ modern: true }) })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  const out = await tool.execute({ command: 'long-build' }, exec)
  assert.ok(out.includes('[Command moved to background]'), out)
  const job = ctx.get('jobs').started[0]
  assert.equal(job.spec.owner, exec.agent.id)
  assert.deepEqual(job.spec.output.map((source) => source.channel), ['stdout'])
  job.hooks.cancel('test')
  assert.equal(shell.started[0].status, 'killed')
})

await test('modern executor preparation failure fails loud', async () => {
  const shell = makeExecuteShell(() => { throw new Error('spawn rejected') })
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, SYNC_WINDOW_CONFIG, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await assert.rejects(
    tool.execute({ command: 'x' }, exec),
    /command failed to start: spawn rejected/,
  )
})

// --- request stamping --------------------------------------------------------

await test('policy workspace root wins as default workdir and rides the spec', async () => {
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, confiningSeam('workspace-write', 'D:\\DEEPSEEK'))
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'pwd' }, exec)
  const spec = shell.resolvedSpecs.at(-1)
  assert.equal(spec.workdir, 'D:\\DEEPSEEK')
  assert.equal(spec.sandboxPolicy.mode, 'workspace-write')
  assert.equal(spec.sandboxPolicy.workspaceRoot, 'D:\\DEEPSEEK')
})

await test('relative cwd resolves against the policy root; absolute wins', async () => {
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, confiningSeam('workspace-write', tmpdir()))
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'x', cwd: 'sub' }, exec)
  const relative = shell.resolvedSpecs.at(-1).workdir
  assert.ok(isAbsolute(relative))
  assert.ok(relative.startsWith(tmpdir()))
  await tool.execute({ command: 'x', cwd: process.platform === 'win32' ? 'C:\\elsewhere' : '/var/elsewhere' }, exec)
  assert.equal(shell.resolvedSpecs.at(-1).workdir, process.platform === 'win32' ? 'C:\\elsewhere' : '/var/elsewhere')
})

await test('header cwd applies when no policy exists', async () => {
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'x' }, exec)
  // canonicalPath resolves symlinks; a missing path passes through unchanged.
  const workdir = shell.resolvedSpecs.at(-1).workdir
  assert.ok(workdir === 'D:\\DEEPSEEK' || isAbsolute(workdir), `got ${workdir}`)
  assert.equal(shell.resolvedSpecs.at(-1).sandboxPolicy, undefined)
})

await test('managed DSH_* environment is collected per call when composed', async () => {
  const collected = { DSH_SESSION_ID: 'sess-A' }
  const shellEnv = { collect: () => collected }
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell, shellEnv })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute({ command: 'x' }, exec)
  assert.equal(shell.resolvedSpecs.at(-1).dshEnv, collected)
})

// --- escalation flow (real approveEscalation code) ---------------------------

await test('approved escalation stamps the widened mode onto this call', async () => {
  const asks = []
  const approval = { request: async (req) => { asks.push(req); return 'allowed-once' } }
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell, approval })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, confiningSeam('workspace-write', 'D:\\DEEPSEEK'))
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await tool.execute(
    { command: 'x', sandbox_permissions: 'danger-full-access', justification: 'need one write outside workspace' },
    exec,
  )
  assert.equal(asks.length, 1)
  assert.equal(asks[0].toolName, 'run_command')
  assert.equal(asks[0].agent, exec.agent)
  const spec = shell.resolvedSpecs.at(-1)
  assert.equal(spec.sandboxPolicy.mode, 'danger-full-access')
})

await test('rejected escalation throws and nothing executes', async () => {
  const approval = { request: async () => 'rejected' }
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell, approval })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, confiningSeam('workspace-write', 'D:\\DEEPSEEK'))
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await assert.rejects(
    tool.execute(
      { command: 'x', sandbox_permissions: 'danger-full-access', justification: 'why not' },
      exec,
    ),
    /rejected escalating/,
  )
  assert.equal(shell.started.length, 0)
})

await test('non-widening escalation never asks (rejected, or a silent no-op on modern hosts)', async () => {
  const asks = []
  const approval = { request: async (req) => { asks.push(req); return 'allowed-once' } }
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell, approval })
  registerBackgroundTools(ctx, { waitMsBeforeAsync: 25 }, confiningSeam('danger-full-access', 'D:\\DEEPSEEK'))
  const tool = registered.at(-1)
  const { exec } = makeExec()
  // Host dialect: pre-0.1.x hosts reject a non-widening target outright; dsh
  // 0.1.x+ returns the call's effective mode without an approval ask. Either
  // way the human is never asked and the call never widens beyond effective.
  let outcome
  try {
    await tool.execute(
      { command: 'x', sandbox_permissions: 'danger-full-access', justification: 'same mode' },
      exec,
    )
    outcome = 'resolved'
  } catch (err) {
    outcome = err instanceof Error ? err.message : String(err)
  }
  assert.equal(asks.length, 0)
  if (outcome === 'resolved') {
    assert.equal(shell.resolvedSpecs.at(-1).sandboxPolicy.mode, 'danger-full-access', 'effective mode echoed unchanged')
  } else {
    assert.match(outcome, /not strictly wider/)
  }
})

// --- fail-loud branches ------------------------------------------------------

await test('missing ctx.jobs fails loudly with remediation text', async () => {
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell, jobs: null })
  registerBackgroundTools(ctx, SYNC_WINDOW_CONFIG, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec } = makeExec()
  await assert.rejects(
    tool.execute({ command: 'anything' }, exec),
    /ctx\.jobs is not composed/,
  )
})

await test('aborted tool call refuses to start anything', async () => {
  const shell = makeShell(() => makeProc())
  const { ctx, registered } = makeCtx({ shell })
  registerBackgroundTools(ctx, SYNC_WINDOW_CONFIG, NO_POLICY_SEAM)
  const tool = registered.at(-1)
  const { exec, controller } = makeExec()
  controller.abort()
  await assert.rejects(tool.execute({ command: 'x' }, exec), (err) => err.name === 'AbortError')
  assert.equal(shell.started.length, 0)
})

if (failures.length > 0) {
  console.error(`\n${failures.length} failure(s), ${passed} passed`)
  process.exit(1)
}
console.log(`\nall ${passed} cases passed`)
