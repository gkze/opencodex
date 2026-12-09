import { appendFileSync } from "node:fs"
import { join } from "node:path"
import { Effect, Schema } from "effect"
import { limits } from "./limits.ts"
import { decode } from "./model.ts"
import { isTransientGitFailure } from "./retry.ts"
export const Repository = "gkze/opencodex"
export const Run = Schema.Struct({ id: Schema.Number, name: Schema.String, display_title: Schema.String, head_sha: Schema.String, event: Schema.String, status: Schema.String, conclusion: Schema.NullOr(Schema.String), path: Schema.String, head_repository: Schema.Struct({ full_name: Schema.String }) })
export const Runs = Schema.Struct({ workflow_runs: Schema.Array(Run) })
export const isNotFoundApiFailure = (failure: string) => /\bGitHub 404\b/.test(failure)
export const isTransientApiFailure = (failure: string) => /\bGitHub 5\d\d\b/.test(failure) || isTransientGitFailure(failure)
let remaining = Number.POSITIVE_INFINITY
let resetAt = 0
export const request = (path: string, body?: unknown) => Effect.tryPromise({
  try: async signal => {
    const token = process.env.GH_TOKEN
    if (!token) throw new Error("GH_TOKEN is required")
    if (remaining < 20 && Date.now() < resetAt) throw new Error(`API reserve reached; resume after ${new Date(resetAt).toISOString()}`)
    const response = await fetch(`https://api.github.com/repos/${Repository}/${path}`, { signal, method: body === undefined ? "GET" : "POST", headers: { Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2026-03-10", "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body) })
    const observedRemaining = response.headers.get("x-ratelimit-remaining")
    const observedReset = response.headers.get("x-ratelimit-reset")
    if (observedRemaining !== null) remaining = Number(observedRemaining)
    if (observedReset !== null) resetAt = Number(observedReset) * 1000
    if (!response.ok) throw new Error(`GitHub ${response.status}; remaining=${response.headers.get("x-ratelimit-remaining")}; reset=${response.headers.get("x-ratelimit-reset")}; retry-after=${response.headers.get("retry-after")}`)
    return response.status === 204 ? null : await response.json() as unknown
  }, catch: String,
})
export const dispatchWindow = () => {
  const started = Number(process.env.FORK_RUN_STARTED_AT) * 1000
  if (!Number.isFinite(started) || started <= 0) throw new Error("Missing dispatch window")
  return encodeURIComponent(`>=${new Date(started - 300_000).toISOString()}`)
}
export const dispatch = (attempt: string, control: string, payload: string, runner: string) => Effect.gen(function*() {
  const matches: Array<typeof Run.Type> = []
  for (let page = 1; ; page++) {
    const runs = decode(Runs, yield* request(`actions/workflows/fork-patch-worker.yml/runs?event=workflow_dispatch&created=${dispatchWindow()}&per_page=100&page=${page}`))
    matches.push(...runs.workflow_runs.filter(r => r.display_title === attempt && r.head_sha === control))
    if (runs.workflow_runs.length < 100) break
    if (page >= 10) return yield* Effect.fail("Dispatch history exceeds reconciliation window; refusing ambiguous dispatch")
  }
  if (matches.length > 1) return yield* Effect.fail("Ambiguous duplicate dispatch; hold run")
  if (matches.length === 1) return matches[0].id
  const ref = process.env.GITHUB_REF_NAME
  if (!ref) return yield* Effect.fail("Missing trusted dispatch ref")
  const response = yield* request("actions/workflows/fork-patch-worker.yml/dispatches", { ref, inputs: { attempt, control, payload, runner } })
  const id = decode(Schema.Struct({workflow_run_id: Schema.Number}), response).workflow_run_id
  appendFileSync(join(process.env.RUN_STATE!, "children.jsonl"), JSON.stringify({id, attempt, control}) + "\n")
  return id
})
export interface WaitOptions {
  readonly fetchRun?: (runId: number) => Effect.Effect<typeof Run.Type, string>
  readonly cancelRun?: (runId: number) => Effect.Effect<unknown, string>
  readonly sleep?: (ms: number) => Effect.Effect<void>
  readonly now?: () => number
  readonly startupGraceMs?: number
  readonly identityGraceMs?: number
  readonly pollMs?: number
  readonly retryMs?: number
  readonly maxTransientErrors?: number
}

const defaultFetchRun = (runId: number) =>
  request(`actions/runs/${runId}`).pipe(Effect.flatMap(raw => Effect.try({ try: () => decode(Run, raw), catch: String })))

export const wait = (runId: number, attempt: string, control: string, deadline: number, options: WaitOptions = {}) => Effect.gen(function*() {
  const now = options.now ?? Date.now
  const sleep = options.sleep ?? ((ms: number) => Effect.sleep(ms))
  const fetchRun = options.fetchRun ?? defaultFetchRun
  const cancelRun = options.cancelRun ?? ((id: number) => request(`actions/runs/${id}/cancel`, {}))
  const startupDeadline = Math.min(deadline, now() + (options.startupGraceMs ?? 120_000))
  const identityDeadline = Math.min(deadline, now() + (options.identityGraceMs ?? 120_000))
  const pollMs = options.pollMs ?? limits.policy.pollSeconds * 1000
  const retryMs = options.retryMs ?? 5_000
  const maxTransientErrors = options.maxTransientErrors ?? 5
  let seen = false
  let transientErrors = 0
  while (now() < deadline) {
    const fetched = yield* fetchRun(runId).pipe(Effect.result)
    if (fetched._tag === "Failure") {
      // Newly dispatched runs can return 404 briefly before GitHub's run endpoint materializes them.
      if (!seen && isNotFoundApiFailure(fetched.failure) && now() < startupDeadline) {
        yield* sleep(retryMs)
        continue
      }
      if (isTransientApiFailure(fetched.failure) && transientErrors < maxTransientErrors) {
        transientErrors++
        yield* sleep(retryMs)
        continue
      }
      return yield* Effect.fail(fetched.failure)
    }
    seen = true
    transientErrors = 0
    const run = fetched.success
    if (run.head_sha !== control || run.display_title !== attempt || run.head_repository.full_name !== Repository || run.path !== ".github/workflows/fork-patch-worker.yml" || run.event !== "workflow_dispatch") {
      if (now() < identityDeadline && run.status !== "completed") {
        yield* sleep(retryMs)
        continue
      }
      return yield* Effect.fail(`Worker identity mismatch: ${JSON.stringify({id:run.id,head:run.head_sha,title:run.display_title,repo:run.head_repository.full_name,path:run.path,event:run.event})}`)
    }
    if (run.status === "completed") {
      if (run.conclusion !== "success") return yield* Effect.fail(`Worker ${runId} ${run.conclusion}`)
      return runId
    }
    yield* sleep(pollMs)
  }
  yield* cancelRun(runId)
  return yield* Effect.fail("Worker deadline exceeded")
})
