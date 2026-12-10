/**
 * Pure adaptation helpers between the model-facing `run_command` contract and
 * the `ctx.shell` / `ctx.jobs` seams. No host services are touched here, so
 * every helper is unit-testable without a live composition.
 * @module dsh-plugin-background-tasks/shell-exec
 */
import type { ShellProcess, ShellProcessRead, ShellSandboxInfo } from '@deepseek-ai/dsh-shell';
import type { JobOutcome } from '@deepseek-ai/dsh-jobs';
/**
 * Resolve the effective workdir exactly like the harness shell tools
 * (`dsh-tool-bash` / `dsh-tool-pwsh`): a resolved sandbox-policy root wins so
 * workdir and confinement share one per-call identity; otherwise the session
 * header cwd applies. A relative model path resolves against that identity;
 * an absolute model path wins unchanged.
 * @param modelCwd - the tool call's `cwd` argument, when given.
 * @param headerCwd - the calling session's header cwd, when composed.
 * @param policyWorkspaceRoot - the standing policy's workspace root, when a
 *   confining executor resolved one.
 * @returns the workdir for the shell request, or `undefined` to leave the
 *   executor's own defaulting in charge (no session identity available).
 */
export declare function resolveWorkdir(modelCwd: string | undefined, headerCwd: string | undefined, policyWorkspaceRoot: string | undefined): string | undefined;
/**
 * Map a settled background process onto the generic job-outcome vocabulary:
 * `killed` stays `killed` (detail: the signal when one is known), everything
 * else is `completed` with the exit code as detail. A nonzero command exit is
 * reported as completed, not failed, matching the harness tools' rendering.
 * @param proc - the settled process handle.
 * @returns the outcome supplied through {@link JobOutcome} to `ctx.jobs`.
 */
export declare function processOutcome(proc: Pick<ShellProcess, 'status' | 'exitCode' | 'signal'>): JobOutcome;
/**
 * One-line nudge appended to a promoted job's still-running reads, below the
 * output delta and above the host's closing `[status: ...]` line. A bare
 * running status gives a model nothing to act on, so owners kept re-reading a
 * settling command — often with back-to-back blocking waits — until each wait
 * cap returned; the completion notification already reaches them without any
 * polling, so ending the turn loses nothing.
 */
export declare const PENDING_READ_HINT = "\nJob still in progress \u2014 re-reading it will not make it finish sooner. Continue independent work or end your turn; the completion notification will wake you.";
/**
 * Render one incremental process read into job-output text. The delta already
 * carries stderr in its marked section; lossy reads gain an explicit
 * truncation notice pointing at the executor's spill files, a policy denial
 * gains the shared harness denial marker — plus, when this composition
 * advertises the escalation surface, the shared same-turn escalation hint at
 * the decision point, verbatim with the native shell tools — and a
 * still-running read ends with the pending-read nudge so the model stops
 * polling and relies on the completion notification instead.
 * @param read - the consuming read returned by {@link ShellProcess.readOutput}.
 * @param sandbox - the process's sandbox facts, stamped by confining executors.
 * @param escalationAvailable - whether this composition advertises
 *   `sandbox_permissions` (a confining executor is mounted).
 * @param stillRunning - whether the underlying process has not settled yet;
 *   settled reads (and the synchronous completion path) stay hint-free.
 * @returns the text handed to `ctx.jobs` as this read's output delta.
 */
export declare function renderProcessRead(read: ShellProcessRead, sandbox: ShellSandboxInfo | undefined, escalationAvailable?: boolean, stillRunning?: boolean): string;
/**
 * Race a live process against the promotion window. The process keeps running
 * on every arm — neither the timeout nor a caller abort kills anything; both
 * merely end the synchronous wait so promotion can grant ownership early.
 * @param proc - the already-started background-capable process handle.
 * @param waitMs - milliseconds to wait before giving up on synchronous completion.
 * @param abort - the tool call's abort signal; firing it ends the wait as a
 *   promotion so an aborted call never leaves the process unowned.
 * @returns `'completed'` when the process closed inside the window, `'promote'`
 *   when the window expired or the signal fired first.
 */
export declare function raceCompletion(proc: Pick<ShellProcess, 'done'>, waitMs: number, abort?: AbortSignal): Promise<'completed' | 'promote'>;
/**
 * Whether the composed job registry is the session-scoped dialect (dsh 0.1.7+):
 * ownership keyed by the session id string, creation provenance in
 * `spec.toolCall`, and output pumped from `spec.output` pull sources. Earlier
 * registries take the live Agent itself as `owner` and collect output through
 * the producer's `readOutput` hook. `readAt` is a modern-only registry member,
 * so its presence splits the two dialects without version parsing.
 * @param jobs - the composed `ctx.jobs` service instance.
 * @returns true for the session-scoped (0.1.7+) registry dialect.
 */
export declare function isSessionScopedJobRegistry(jobs: object): boolean;
/** One offset read in the modern job-ring pull-source vocabulary (`JobSourceRead`). */
export interface JobPullSourceRead {
    text: string;
    nextOffset: number;
    lossy: boolean;
    spillPath?: string;
}
/** One producer pull source the modern registry pumps into the job's output ring. */
export interface JobPullSource {
    /** Stream label; the consumer renders stderr chunks as one marked section. */
    channel?: 'stdout' | 'stderr';
    read(fromByte: number): JobPullSourceRead;
}
/**
 * Build the modern job-ring pull sources over the process's non-consuming
 * offset readers, so the registry pumps output without stealing bytes from the
 * consuming `readOutput()` cursor the synchronous path uses. Executors that
 * predate `ShellProcess.observed` yield no sources (the legacy `readOutput`
 * hook stays the only output path there).
 * @param running - the promoted background process handle.
 * @returns one labeled source per captured stream; empty on legacy executors.
 */
export declare function shellJobOutputSources(running: ShellProcess): JobPullSource[];
/**
 * Render the sandbox-denial flush appended to a promoted job's ring at
 * settlement: the shared harness denial marker — plus, when this composition
 * advertises the escalation surface, the shared same-turn escalation hint —
 * so a promoted command's completion notice carries the same decision-point
 * vocabulary as the synchronous path. `undefined` when the process was not
 * denied.
 * @param sandbox - the process's sandbox facts, stamped by confining executors at settlement.
 * @param escalationAvailable - whether this composition advertises `sandbox_permissions`.
 * @returns the flush chunk text, or `undefined` for a non-denied process.
 */
export declare function denialFlushText(sandbox: ShellSandboxInfo | undefined, escalationAvailable: boolean): string | undefined;
//# sourceMappingURL=shell-exec.d.ts.map