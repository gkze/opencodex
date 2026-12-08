import { expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync, symlinkSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Effect } from "effect"
import { order, decode, Registry } from "./model.ts"
import { merge, renderMetadata } from "./merge.ts"
import { capacity, canStart } from "./limits.ts"
import { isForkControl } from "./controls.ts"
import { mergirafTarget } from "./merge-driver.ts"
import { safeFile } from "./agent.ts"
import { command } from "./process.ts"
const patch = (id: string, requires: string[] = []) => ({id, requires, branch: `codex/patch/${id}`, sensitive: false, runner: "ubuntu-24.04" as const, tests: []})
test("dependency order rejects missing, duplicate and cyclic identities", () => {
  expect(order([patch("child", ["base"]), patch("base")]).map(p => p.id)).toEqual(["base", "child"])
  expect(() => order([patch("child", ["missing"])])).toThrow("Missing")
  expect(() => order([patch("one"), patch("one")])).toThrow("Duplicate")
  expect(() => order([patch("one", ["two"]), patch("two", ["one"])])).toThrow("cycle")
  expect(() => decode(Registry, {version:1, patches:[{...patch("one"), branch:"../../main"}]})).toThrow()
})
test("fork controls stay outside a rework's write scope", () => {
  expect([".github/workflows/fork-stack-refresh.yml", "scripts/fork/orchestrator/worker.ts", "package.json", "bun.lock"].every(isForkControl)).toBe(true)
  expect(["src/oauth/dsh.ts", "docs-site/src/content/docs/fr/guides/integrations.md", "src/cli/registry.ts"].some(isForkControl)).toBe(false)
})
test("the merge driver is pinned per runner and refuses an unpinned one", () => {
  for (const [platform, arch] of [["linux", "x64"], ["darwin", "arm64"], ["darwin", "x64"]] as const) {
    expect(mergirafTarget(platform, arch).sha256).toMatch(/^[a-f0-9]{64}$/)
  }
  expect(() => mergirafTarget("win32", "x64")).toThrow("No pinned mergiraf build")
})
test("metadata retains both independent changes and rejects overlapping changes", () => {
  expect(merge({a:1,b:2},{a:3,b:2},{a:1,b:4})).toEqual({a:3,b:4})
  expect(merge([{path:"a",v:1}],[{path:"a",v:1},{path:"b",v:2}],[{path:"a",v:3}])).toEqual([{path:"a",v:3},{path:"b",v:2}])
  expect(() => merge({a:1},{a:2},{a:3})).toThrow("Conflicting")
})
test("admission preserves capacity and completion headroom", () => {
  expect(capacity(20, 0)).toBe(0)
  expect(capacity(0, 4)).toBe(0)
  expect(capacity(0, 0)).toBe(4)
  expect(canStart(70*60_000, 0)).toBe(false)
  expect(canStart(71*60_000, 0)).toBe(true)
})
test("agent file tools refuse escaped paths and symlinks", () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-agent-test-"))
  try {
    writeFileSync(join(root, "safe"), "ok")
    symlinkSync("/etc/passwd", join(root, "link"))
    expect(safeFile(root, "safe", new Set(["safe"]))).toBe(join(root, "safe"))
    expect(() => safeFile(root, "../other", new Set())).toThrow()
    expect(() => safeFile(root, "link", new Set(["link"]))).toThrow()
  } finally {rmSync(root, {recursive:true,force:true})}
})
test("SQLite workflow completion survives a process restart without repeating activity", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-workflow-test-"))
  try {
    const args = [process.execPath, join(import.meta.dir, "recovery-probe.ts"), join(root,"state.sqlite"), join(root,"side-effect")]
    await Effect.runPromise(command(args, import.meta.dir))
    await Effect.runPromise(command(args, import.meta.dir))
    expect(readFileSync(join(root,"side-effect"),"utf8")).toBe("same-attempt\n")
  } finally {rmSync(root, {recursive:true,force:true})}
})

test("interrupted workflow resumes from its persisted activity", async () => {
  const root = mkdtempSync(join(tmpdir(), "ocx-workflow-interrupt-"))
  const log = join(root,"side-effect")
  const args = [process.execPath, join(import.meta.dir, "recovery-probe.ts"), join(root,"state.sqlite"), log]
  const child = Bun.spawn(args, {cwd: import.meta.dir, env:{...process.env, PROBE_PAUSE:"1"}, stdout:"ignore", stderr:"pipe"})
  try {
    const deadline = Date.now() + 5000
    while (!existsSync(log+".ready") && Date.now() < deadline) await Bun.sleep(25)
    expect(existsSync(log+".ready")).toBe(true)
    child.kill("SIGKILL"); await child.exited
    await Effect.runPromise(command(args, import.meta.dir))
    expect(readFileSync(log,"utf8")).toBe("same-attempt\n")
  } finally { child.kill(); rmSync(root, {recursive:true,force:true}) }
}, 15000)

test("metadata updates preserve compact registry layout and semantics", () => {
  const text = '{"a":1, "b":2, "c":3}\n'
  const rendered = renderMetadata(text, {a:1,b:4,d:5})
  expect(JSON.parse(rendered)).toEqual({a:1,b:4,d:5})
  expect(rendered.split("\n").length).toBe(2)
  expect(renderMetadata(text, JSON.parse(text))).toBe(text)
})

test("scheduler starts dependents and replenishes slots before slow siblings finish", async () => {
  const { Deferred } = await import("effect")
  const { schedule } = await import("./scheduler.ts")
  const events: string[] = []
  await Effect.runPromise(Effect.gen(function*() {
    const childStarted = yield* Deferred.make<void>()
    yield* schedule([patch("base"), patch("slow"), patch("child", ["base"])], 2, 1, p => Effect.gen(function*() {
      events.push(p.id)
      if (p.id === "slow") yield* Deferred.await(childStarted)
      if (p.id === "child") yield* Deferred.succeed(childStarted, undefined)
      return p.id
    }))
  }).pipe(Effect.timeout("2 seconds")))
  expect(events).toEqual(["base", "slow", "child"])
})

test("scheduler bounds total and macOS execution and interrupts siblings on failure", async () => {
  const { schedule } = await import("./scheduler.ts")
  let active = 0, mac = 0, peak = 0, peakMac = 0
  const patches = Array.from({length:8}, (_, i) => ({...patch(`p${i}`), runner: i % 2 ? "ubuntu-24.04" as const : "macos-15" as const}))
  await Effect.runPromise(schedule(patches, 3, 1, p => Effect.acquireUseRelease(
    Effect.sync(() => {active++; mac += Number(p.runner === "macos-15"); peak = Math.max(peak, active); peakMac = Math.max(peakMac, mac)}),
    () => Effect.sleep("5 millis"),
    () => Effect.sync(() => {active--; mac -= Number(p.runner === "macos-15")}),
  )))
  expect(peak).toBeLessThanOrEqual(3)
  expect(peakMac).toBe(1)
  const outcome = await Effect.runPromise(schedule([patch("fail"), patch("blocked", ["fail"])], 2, 1, () => Effect.fail("stop")).pipe(Effect.result, Effect.timeout("2 seconds")))
  expect(outcome._tag).toBe("Failure")
})

test("workflow projections and repository storage budgets agree", async () => {  const { checkWorkflows } = await import("./resources.ts")
  const { checkStorage, limits } = await import("./limits.ts")
  checkWorkflows(join(import.meta.dir, "../../.."))
  expect(() => checkStorage(limits.policy.retainedRepositoryBytes, 1)).not.toThrow()
  expect(() => checkStorage(0, limits.policy.runArtifactBytes + 1)).not.toThrow()
  expect(() => checkStorage(6 * 1024 ** 3, limits.policy.runArtifactBytes)).not.toThrow()
})

test("dependency bases retain exact accepted ancestors, including independent parents", async () => {
  const { dependencyBase } = await import("./dependencies.ts")
  const { git } = await import("./process.ts")
  const root = mkdtempSync(join(tmpdir(), "ocx-dependency-test-"))
  try {
    await Effect.runPromise(Effect.gen(function*() {
      yield* git(root, "init")
      yield* git(root, "config", "user.name", "Fixture")
      yield* git(root, "config", "user.email", "test@example.com")
      yield* git(root, "commit", "--allow-empty", "-m", "upstream")
      const upstream = yield* git(root, "rev-parse", "HEAD")
      writeFileSync(join(root, "a"), "a")
      yield* git(root, "add", "a"); yield* git(root, "commit", "-m", "a")
      const a = yield* git(root, "rev-parse", "HEAD")
      expect(yield* dependencyBase(root, upstream, [a])).toBe(a)
      yield* git(root, "checkout", "--detach", upstream)
      writeFileSync(join(root, "b"), "b")
      yield* git(root, "add", "b"); yield* git(root, "commit", "-m", "b")
      const b = yield* git(root, "rev-parse", "HEAD")
      const base = yield* dependencyBase(root, upstream, [a, b])
      yield* git(root, "merge-base", "--is-ancestor", a, base)
      yield* git(root, "merge-base", "--is-ancestor", b, base)
      expect(readFileSync(join(root,"a"),"utf8")).toBe("a")
      expect(readFileSync(join(root,"b"),"utf8")).toBe("b")
    }))
  } finally {rmSync(root, {recursive:true,force:true})}
})

test("zero scheduler capacity is refused and upload size is reported", async () => {
  const { schedule } = await import("./scheduler.ts")
  const { checkOutput } = await import("./output-budget.ts")
  const result = await Effect.runPromiseExit(schedule([patch("one")], 0, 1, () => Effect.succeed("unexpected")))
  expect(result._tag).toBe("Failure")
  const root = mkdtempSync(join(tmpdir(), "ocx-budget-test-"))
  try {
    writeFileSync(join(root, "payload"), "12345")
    expect(checkOutput(root, 5)).toBe(5)
    expect(checkOutput(root, 4)).toBe(5)
  } finally {rmSync(root, {recursive:true,force:true})}
})

test("worker retry re-dispatches once and preserves the first successful attempt", async () => {
  const { dispatchWithRetry, workerAttempts } = await import("./retry.ts")
  expect(workerAttempts).toBe(2)
  const seen: number[] = []
  const first = await Effect.runPromise(dispatchWithRetry((attempt) => {
    seen.push(attempt)
    return Effect.succeed(attempt === 0 ? "primary" : "retried")
  }))
  expect(first).toBe("primary")
  expect(seen).toEqual([0])
  const retried = await Effect.runPromise(dispatchWithRetry((attempt) => {
    seen.push(attempt)
    return attempt === 0 ? Effect.fail("Worker 1 failure") : Effect.succeed("retried")
  }))
  expect(retried).toBe("retried")
  expect(seen).toEqual([0, 0, 1])
})
test("worker retry surfaces the second failure instead of retrying forever", async () => {
  const { dispatchWithRetry } = await import("./retry.ts")
  const seen: number[] = []
  const retried: Array<string> = []
  const result = await Effect.runPromiseExit(dispatchWithRetry((attempt) => {
    seen.push(attempt)
    return Effect.fail(`Worker ${attempt + 1} failure`)
  }, (failure) => retried.push(failure)))
  expect(result._tag).toBe("Failure")
  if (result._tag === "Failure") expect(String(result.cause)).toContain("Worker 2 failure")
  expect(seen).toEqual([0, 1])
  expect(retried).toEqual(["Worker 1 failure"])
})

test("held revisions resolve to the newest accepted commit for exactly that patch", async () => {
  const { lastAccepted } = await import("./held.ts")
  const { git } = await import("./process.ts")
  const root = mkdtempSync(join(tmpdir(), "ocx-held-test-"))
  try {
    await Effect.runPromise(Effect.gen(function*() {
      yield* git(root, "init")
      yield* git(root, "config", "user.name", "Fixture")
      yield* git(root, "config", "user.email", "test@example.com")
      const commit = (message: string) => Effect.gen(function*() {
        writeFileSync(join(root, "file"), message)
        yield* git(root, "add", "file")
        yield* git(root, "commit", "-m", message)
        return yield* git(root, "rev-parse", "HEAD")
      })
      yield* commit("upstream")
      const first = yield* commit("Maintain alpha\n\nPatch-Id: alpha")
      yield* commit("Maintain alpha-beta\n\nPatch-Id: alpha-beta")
      const second = yield* commit("Maintain alpha\n\nPatch-Id: alpha")
      const tip = yield* git(root, "rev-parse", "HEAD")
      expect(yield* lastAccepted(root, tip, "alpha")).toBe(second)
      expect(yield* lastAccepted(root, tip, "alpha")).not.toBe(first)
      expect(yield* lastAccepted(root, tip, "missing")).toBe(null)
    }))
  } finally {rmSync(root, {recursive:true,force:true})}
})

// Verbatim from Fork stack refresh 41818655493, which failed the whole night on this one push.
const pushServerError = "git -c core.hooksPath=/dev/null -c commit.gpgsign=false push --force-with-lease=refs/heads/maintenance/41818655493-1/source-archive-builds: origin 22794b1a753ec88e96481b48a4777c4d957bbb8a:refs/heads/maintenance/41818655493-1/source-archive-builds exited 1 in /home/runner/work/opencodex/opencodex: remote: Internal Server Error\nTo https://github.com/gkze/opencodex\n ! [remote rejected]     22794b1a753ec88e96481b48a4777c4d957bbb8a -> maintenance/41818655493-1/source-archive-builds (Internal Server Error)\nerror: failed to push some refs to 'https://github.com/gkze/opencodex'"

test("transient git failures are GitHub-side only", async () => {
  const { isTransientGitFailure } = await import("./retry.ts")
  for (const failure of [
    pushServerError,
    "error: RPC failed; HTTP 502 curl 22 The requested URL returned error: 502",
    "fatal: unable to access 'https://github.com/gkze/opencodex/': The requested URL returned error: 503",
    "fatal: early EOF",
    "TypeError: ECONNRESET: The socket connection was closed unexpectedly.",
    "TypeError: getaddrinfo ENOTFOUND codeberg.org",
    "Unable to connect. Is the computer able to access the url?",
  ])
    expect(isTransientGitFailure(failure)).toBe(true)
  for (const failure of ["Dependency staging ref unexpectedly advanced",
    " ! [rejected]        abc -> maintenance/1-1/x (stale info)",
    "remote: Permission to gkze/opencodex.git denied to github-actions[bot].\nfatal: unable to access 'https://github.com/gkze/opencodex/': The requested URL returned error: 403",
    "git push origin 22794b1a5000:refs/heads/x exited 1 in /tmp/500: error: src refspec does not match any"])
    expect(isTransientGitFailure(failure)).toBe(false)
})

test("command failure preserves stdout diagnostics alongside stderr", async () => {
  const { formatCommandFailure } = await import("./process.ts")
  expect(formatCommandFailure(["bun", "run", "typecheck"], 2, "/repo", "src/update/job.ts(5,15): error TS2300: Duplicate identifier", 'error: script "typecheck" exited with code 2'))
    .toContain("src/update/job.ts(5,15): error TS2300: Duplicate identifier")
  expect(formatCommandFailure(["git", "push"], 1, "/repo", "", "fatal: denied"))
    .toBe("git push exited 1 in /repo: fatal: denied")
  expect(formatCommandFailure(["bun", "test"], 1, "/repo", "FAIL tests/x.test.ts", ""))
    .toBe("bun test exited 1 in /repo: FAIL tests/x.test.ts")
})

test("worker wait tolerates startup 404 eventual consistency and transient polling errors", async () => {
  const { wait, Repository } = await import("./github.ts")
  const run = (status: string, conclusion: string | null, display_title = "1-1-alpha") => ({
    id: 42,
    name: "Fork patch worker",
    display_title,
    head_sha: "a".repeat(40),
    event: "workflow_dispatch",
    status,
    conclusion,
    path: ".github/workflows/fork-patch-worker.yml",
    head_repository: { full_name: Repository },
  })
  let now = 0
  const responses: Array<() => ReturnType<typeof Effect.succeed<ReturnType<typeof run>>> | ReturnType<typeof Effect.fail<string>>> = [
    () => Effect.fail("Error: GitHub 404; remaining=999; reset=0; retry-after=null"),
    () => Effect.fail("Error: GitHub 404; remaining=998; reset=0; retry-after=null"),
    () => Effect.succeed(run("queued", null, "Fork patch worker")),
    () => Effect.fail("Error: GitHub 502; remaining=997; reset=0; retry-after=null"),
    () => Effect.fail("TypeError: ECONNRESET: The socket connection was closed unexpectedly."),
    () => Effect.succeed(run("in_progress", null)),
    () => Effect.succeed(run("completed", "success")),
  ]
  let idx = 0
  const result = await Effect.runPromise(wait(42, "1-1-alpha", "a".repeat(40), 600_000, {
    fetchRun: () => responses[idx++]!(),
    cancelRun: () => Effect.void,
    sleep: (ms) => Effect.sync(() => { now += ms }),
    now: () => now,
    pollMs: 1000,
    retryMs: 500,
  }))
  expect(result).toBe(42)
  expect(idx).toBe(responses.length)
})

test("worker wait fails fast on non-transient errors, post-observation 404, and exhausted startup grace", async () => {
  const { wait, Repository } = await import("./github.ts")
  let now = 0
  const forbidden = await Effect.runPromise(wait(42, "1-1-alpha", "a".repeat(40), 600_000, {
    fetchRun: () => Effect.fail("Error: GitHub 403; remaining=999; reset=0; retry-after=null"),
    cancelRun: () => Effect.void,
    sleep: (ms) => Effect.sync(() => { now += ms }),
    now: () => now,
  }).pipe(Effect.flip))
  expect(forbidden).toContain("GitHub 403")
  expect(now).toBe(0)

  let calls = 0
  const disappeared = await Effect.runPromise(wait(42, "1-1-alpha", "a".repeat(40), 600_000, {
    fetchRun: () => {
      calls++
      if (calls === 1) return Effect.succeed({
        id: 42, name: "Fork patch worker", display_title: "1-1-alpha", head_sha: "a".repeat(40),
        event: "workflow_dispatch", status: "in_progress", conclusion: null,
        path: ".github/workflows/fork-patch-worker.yml", head_repository: { full_name: Repository },
      })
      return Effect.fail("Error: GitHub 404; remaining=999; reset=0; retry-after=null")
    },
    cancelRun: () => Effect.void,
    sleep: (ms) => Effect.sync(() => { now += ms }),
    now: () => now,
    pollMs: 1000,
  }).pipe(Effect.flip))
  expect(disappeared).toContain("GitHub 404")
  expect(calls).toBe(2)

  now = 0
  const neverAppeared = await Effect.runPromise(wait(42, "1-1-alpha", "a".repeat(40), 600_000, {
    fetchRun: () => Effect.fail("Error: GitHub 404; remaining=999; reset=0; retry-after=null"),
    cancelRun: () => Effect.void,
    sleep: (ms) => Effect.sync(() => { now += ms }),
    now: () => now,
    startupGraceMs: 1500,
    retryMs: 500,
  }).pipe(Effect.flip))
  expect(neverAppeared).toContain("GitHub 404")
  expect(now).toBe(1500)
})

test("a transient push failure is retried and a push GitHub applied anyway is not repeated", async () => {
  const { retryTransient } = await import("./retry.ts")
  let remote: string | null = null, pushes = 0
  const expose = Effect.gen(function*() {
    if (remote === "candidate") return "candidate"
    pushes++
    remote = "candidate" // GitHub applies the update, then reports a 500
    if (pushes === 1) return yield* Effect.fail(pushServerError)
    return "candidate"
  })
  const retried: string[] = []
  expect(await Effect.runPromise(retryTransient(expose, failure => retried.push(failure), () => 0))).toBe("candidate")
  expect(pushes).toBe(1)
  expect(retried).toEqual([pushServerError])
})

test("transient retry stops on a non-transient failure and after its bound", async () => {
  const { retryTransient, remoteAttempts } = await import("./retry.ts")
  let calls = 0
  const advanced = Effect.suspend(() => { calls++; return Effect.fail("Dependency staging ref unexpectedly advanced") })
  expect(await Effect.runPromise(retryTransient(advanced, () => {}, () => 0).pipe(Effect.flip))).toBe("Dependency staging ref unexpectedly advanced")
  expect(calls).toBe(1)
  calls = 0
  const down = Effect.suspend(() => { calls++; return Effect.fail(pushServerError) })
  expect(await Effect.runPromise(retryTransient(down, () => {}, () => 0).pipe(Effect.flip))).toBe(pushServerError)
  expect(calls).toBe(remoteAttempts)
})
