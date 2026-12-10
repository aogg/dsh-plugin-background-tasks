/**
 * Model-facing Consumer wiring of the background-tasks plugin: one tool,
 * `run_command`, executed through the harness `ctx.shell` executor seam.
 * Commands that finish inside the wait window return synchronously; the rest
 * are promoted into the generic `ctx.jobs` runtime (owner-fenced, collected
 * with `job_output`, stopped with `job_kill`, completion-notified by the jobs
 * consumer). Sandbox confinement follows the calling session's resolved
 * policy, and same-turn widening goes through the shared approval escalation.
 * @module dsh-plugin-background-tasks/tools
 */

import type { Context } from '@deepseek-ai/cordis'
import { defineTool, TOOL_ABORTED } from '@deepseek-ai/dsh-tools'
import type { ToolExecution } from '@deepseek-ai/dsh-tools'
import { HarnessError } from '@deepseek-ai/dsh-llm'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type {} from '@deepseek-ai/dsh-jobs'
import type {} from '@deepseek-ai/dsh-shell-env'
import type {} from '@deepseek-ai/dsh-user-approval'
import type { SandboxExecutionPolicy, SandboxMode } from '@deepseek-ai/dsh-sandbox'
import { ESCALATION_TARGETS, approveEscalation, validateEscalationArgs } from '@deepseek-ai/dsh-sandbox'
import type { ShellExecRequest, ShellExecSpec, ShellProcess } from '@deepseek-ai/dsh-shell'
import { codeFence } from './format.js'
import { denialFlushText, isSessionScopedJobRegistry, processOutcome, raceCompletion, renderProcessRead, resolveWorkdir, shellJobOutputSources } from './shell-exec.js'
import type { ResolvedBackgroundTasksConfig, RunCommandOutcome } from './types.js'

declare module '@deepseek-ai/dsh-jobs' {
  interface JobKindMap {
    /** Background commands promoted by this plugin (ids issued by ctx.jobs). */
    command: 'command'
  }
}

/** Parsed tool args; execute validates value constraints absent from the parameter schema. */
interface RunCommandArgs {
  command: string
  cwd?: string
  description?: string
  sandbox_permissions?: string
  justification?: string
}

/** Sandbox ingredients resolved once at plugin load, applied per call. */
export interface SandboxSeam {
  /** Closed escalation-target vocabulary; empty when no confining executor is mounted. */
  escalationModes: readonly SandboxMode[]
  /** Resolve the complete standing policy for one call; `undefined` without a confining executor. */
  resolveSandboxPolicy(exec: ToolExecution): SandboxExecutionPolicy | undefined
}

function abortedError(): HarnessError {
  const error = new HarnessError('tool call aborted', TOOL_ABORTED)
  error.name = 'AbortError'
  return error
}

/**
 * The session identity commands default into: the session's CURRENT execution
 * directory through the working-directory service (dsh 0.1.7+, exactly what
 * the native shell tools resolve), falling back to the session header cwd
 * (original project identity) on compositions predating that service.
 * @param ctx - the plugin composition context.
 * @param exec - the tool call execution.
 * @returns the session cwd, or `undefined` without a session identity.
 */
async function resolveSessionCwd(ctx: Context, exec: ToolExecution): Promise<string | undefined> {
  const agent = exec.agent as Agent | undefined
  if (agent === undefined) return undefined
  const workingDirectory = ctx.get('workingDirectory') as
    | { ensure(agent: Agent, signal?: AbortSignal): Promise<string> }
    | undefined
  if (workingDirectory !== undefined) return workingDirectory.ensure(agent, exec.signal)
  return agent.session.header.cwd
}

function validateArgs(args: RunCommandArgs): void {
  if (args.command.trim().length === 0) {
    throw new Error('invalid command: expected a non-empty string')
  }
  validateEscalationArgs(args.sandbox_permissions, args.justification)
}

function renderSync(proc: ShellProcess, escalationAvailable: boolean): string {
  const body = renderProcessRead(proc.readOutput(), proc.sandbox, escalationAvailable).trim() || '(No output)'
  const header = proc.status === 'killed'
    ? `Command was terminated before completion (status: killed${proc.signal !== null ? `, signal: ${proc.signal}` : ''}):`
    : `Command finished (exit code ${proc.exitCode ?? 'N/A'}):`
  return `${header}\n${codeFence(body)}`
}

function renderBackground(outcome: Extract<RunCommandOutcome, { mode: 'background' }>): string {
  return [
    '[Command moved to background]',
    `JobId: ${outcome.jobId}`,
    'The result arrives via completion notification; manage with job_output / job_kill.',
    'Do not poll job_output meanwhile — continue independent work or end your turn, and the completion notification will wake you.',
  ].join('\n')
}

/**
 * Register the `run_command` tool against the harness seams present on `ctx`.
 * @param ctx - the plugin composition context; `shell` is injected, `jobs`,
 *   `shellEnv`, and `approval` are optional reads.
 * @param config - the resolved standing configuration.
 * @param seam - the sandbox ingredients resolved at load time.
 * @returns the disposer removing the tool registration.
 */
export function registerBackgroundTools(
  ctx: Context,
  config: ResolvedBackgroundTasksConfig,
  seam: SandboxSeam,
): () => void {
  const shell = ctx.shell

  const approveCommandEscalation = (
    mode: string,
    justification: string,
    exec: ToolExecution,
    standingPolicy: SandboxExecutionPolicy | undefined,
  ): Promise<SandboxMode> => {
    if (seam.escalationModes.length === 0 || standingPolicy === undefined) {
      throw new Error('sandbox_permissions is not available in this composition (no sandboxing executor to escalate)')
    }
    return approveEscalation(
      { requestedMode: mode, justification, effectiveMode: standingPolicy.mode, subject: 'command' },
      { approver: ctx.get('approval'), agent: exec.agent, callId: exec.callId, toolName: 'run_command', signal: exec.signal },
    )
  }

  const disposer = ctx.tools.register(
    defineTool({
      name: 'run_command',
      description:
        'Default runner for any shell command — builds, installs, downloads, tests, training, batch scripts. ' +
        'Commands finishing within the wait window return output synchronously; longer ones continue in the background and deliver results via a completion notification — never poll, never pad commands with Start-Sleep: run the real command directly. ' +
        'Runs inside the session sandbox and approval pipeline like pwsh/bash; blocked file operations return `[sandbox: file access denied under <mode> mode]`. PowerShell on Windows, Bash on Linux/macOS. ' +
        'SSH: wrap the remote argument in SINGLE quotes; bash-style \\" escapes mangle arguments. ' +
        'Multi-line Python — Linux/macOS:\n' +
        "python3 - << 'EOF'\n# code\nEOF\n" +
        "Windows:\n@'\n# code\n'@ | python -",
      parameters: {
        command: { type: 'string', required: true, description: 'The exact command line string to execute.' },
        cwd: { type: 'string', description: 'Working directory for the command. Defaults to the session workspace; a relative path is resolved against it.' },
        description: { type: 'string', description: 'Optional short summary of what this command does.' },
        ...(seam.escalationModes.length > 0 ? {
          sandbox_permissions: {
            type: 'string' as const,
            enum: [...seam.escalationModes],
            description: 'The wider sandbox mode this command needs. Only valid as a one-shot retry of a command the sandbox just denied; requires justification and user approval.',
          },
          justification: {
            type: 'string' as const,
            description: 'Required with sandbox_permissions: one sentence for the user explaining why this exact command needs the wider access.',
          },
        } : {}),
      },
      output: {
        schema: { type: 'string' },
        render: (_args, text: string) => [{ type: 'text', text }],
      },
      async execute(args: RunCommandArgs, exec): Promise<string> {
        validateArgs(args)
        // The caller owns cancellation until a promoted job commits ownership.
        if (exec.signal.aborted) throw abortedError()

        const standingPolicy = seam.resolveSandboxPolicy(exec)
        const approvedMode = args.sandbox_permissions !== undefined && args.justification !== undefined
          ? await approveCommandEscalation(args.sandbox_permissions, args.justification, exec, standingPolicy)
          : undefined
        const policy = approvedMode === undefined
          ? standingPolicy
          : { ...(standingPolicy as SandboxExecutionPolicy), mode: approvedMode }

        const workdir = resolveWorkdir(
          args.cwd,
          await resolveSessionCwd(ctx, exec),
          standingPolicy?.workspaceRoot,
        )
        const shellEnv = ctx.get('shellEnv')
        const request: ShellExecRequest = {
          command: args.command,
          ...workdir !== undefined ? { workdir } : {},
          ...shellEnv !== undefined ? { dshEnv: shellEnv.collect(exec) } : {},
          ...policy !== undefined ? { sandboxPolicy: policy } : {},
        }
        // Deadline policy and the caller's signal are modern request fields:
        // promoted jobs own their lifetime (arm no executor deadline — the
        // native shell tools' promotion shape), and the caller's signal stops
        // the call until a promoted job commits ownership. Requests predating
        // the fields ignore them, so the widened literal passes unannotated.
        const spawnedRequest = { ...request, onExpiry: 'none' as const, signal: exec.signal }

        // The window belongs to the deployment, not the model: one config
        // value governs every call (see Known Limitations in README).
        const waitMs = config.waitMsBeforeAsync
        const jobs = ctx.get('jobs')
        if (jobs === undefined) {
          throw new Error('background-tasks: ctx.jobs is not composed; every run_command call must remain collectable, so load @deepseek-ai/dsh-jobs-local and @deepseek-ai/dsh-tool-jobs')
        }

        // Two job-registry dialects share this producer. dsh 0.1.7+ fences
        // ownership by the session id string, records creation provenance in
        // `toolCall`, and pumps `output` pull sources into the job ring;
        // earlier registries take the live Agent itself as `owner` and collect
        // output through the producer's `readOutput` hook. Every dialect field
        // below is ignored by whichever registry era predates it.
        const sessionScopedJobs = isSessionScopedJobRegistry(jobs)

        /**
         * Hand an already-running process to the registry. Promotion starts
         * the process before preflight (inherent to racing a live process);
         * a rejected registration therefore kills the partial start.
         */
        const registerJob = (running: ShellProcess): string => {
          // Flips when `done` settles the outcome: reads before that moment are
          // still-running and carry the pending-read nudge, reads after it (the
          // terminal collection) stay hint-free.
          let settled = false
          const readJobOutput = (): string =>
            renderProcessRead(running.readOutput(), running.sandbox, seam.escalationModes.length > 0, !settled)
          // The modern producer face (`run`'s argument), carrying the ring
          // `append` used for the settlement denial flush below.
          let producerFace: { append?(text: string): void } | undefined
          // The legacy output path; modern registries pump `output` instead.
          const hooks = {
            cancel: () => void running.kill(),
            done: running.done.then(() => {
              settled = true
              // Confined processes stamp sandbox facts exactly at settlement;
              // flushing the shared denial vocabulary here (the reaction is
              // registered before the registry awaits `done`, so the ring is
              // still open) keeps promoted completion notices as informative
              // as the synchronous path.
              const denial = denialFlushText(running.sandbox, seam.escalationModes.length > 0)
              if (denial !== undefined) producerFace?.append?.(denial)
              return processOutcome(running)
            }),
            readOutput: readJobOutput,
          }
          try {
            const spec = {
              kind: 'command',
              label: args.description ?? args.command,
              ...(sessionScopedJobs ? { owner: exec.agent?.id } : { owner: exec.agent }),
              ...(sessionScopedJobs ? { toolCall: { callId: exec.callId, rootCallId: exec.rootCallId } } : {}),
              ...(sessionScopedJobs ? { output: shellJobOutputSources(running) } : {}),
              run: (...producerArgs: unknown[]) => {
                producerFace = producerArgs[0] as { append?(text: string): void } | undefined
                return hooks
              },
            }
            // The shared literal straddles both registry dialects (each
            // rejects the other's fields), so the seam is cast explicitly.
            return jobs.start(spec as Parameters<typeof jobs.start>[0])
          } catch (err) {
            running.kill()
            throw err
          }
        }

        // Execution seam dialects: executors from dsh 0.0.1-rc.x and earlier
        // spawn through sync `start(spec)`; dsh 0.1.x+ executors spawn through
        // async `execute(spec)` (which may throw on preparation failure). The
        // seam is probed at runtime so one build serves both.
        const spec = shell.resolve(spawnedRequest)
        const spawn = typeof (shell as { start?: unknown }).start === 'function'
          ? (resolved: ShellExecSpec): ShellProcess =>
            (shell as unknown as { start(spec: ShellExecSpec): ShellProcess }).start(resolved)
          : async (resolved: ShellExecSpec): Promise<ShellProcess> =>
            (shell as unknown as { execute(spec: ShellExecSpec): Promise<ShellProcess> }).execute(resolved)
        let proc: ShellProcess
        try {
          proc = await spawn(spec)
        } catch (err) {
          if (exec.signal.aborted) throw abortedError()
          throw new Error(`run_command: command failed to start: ${err instanceof Error ? err.message : String(err)}`)
        }
        const winner = await raceCompletion(proc, waitMs, exec.signal)
        if (winner === 'promote') {
          const jobId = registerJob(proc)
          return renderBackground({ mode: 'background', jobId, waitedMs: waitMs })
        }
        return renderSync(proc, seam.escalationModes.length > 0)
      },
    }),
  )

  return disposer
}
