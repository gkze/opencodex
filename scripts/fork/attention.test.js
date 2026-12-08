import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { compose, stateOf, notesFor, normalizeNote, stallSummary, title } from './attention.mjs';

const base = { owner: 'gkze', repository: 'gkze/opencodex', refresh: 'https://github.com/gkze/opencodex/actions/runs/1' };
const head = 'a'.repeat(40), shipped = 'b'.repeat(40), review = 'c'.repeat(40);
const held = { id: 'deepseek-browser-auth', branch: 'codex/patch/deepseek-browser-auth', head, shipped, review: null, reason: null };

test('a healthy nightly has no issue body', () => {
  assert.equal(compose({ ...base, failure: null, held: [] }), null);
  assert.equal(title, 'Fork nightly needs attention');
});

test('a failed run quotes its specific annotations, not the generic exit line', () => {
  assert.deepEqual(notesFor(['Process completed with exit code 1.', 'Fork stack refresh failed: Integration x: Conflicts: a.ts']), ['Fork stack refresh failed: Integration x: Conflicts: a.ts']);
  assert.deepEqual(notesFor(['Process completed with exit code 1.']), ['Process completed with exit code 1.']);
  const body = compose({ ...base, failure: { workflow: 'Publish fork nightly', url: 'https://example.test/run', jobs: [{ name: 'smoke (ubuntu-24.04)', notes: ['line one\nline two'] }] }, held: [] });
  assert.match(body, /^@gkze, the fork nightly needs a person/);
  assert.match(body, /\[Publish fork nightly\]\(https:\/\/example\.test\/run\) failed/);
  assert.match(body, /- \*\*smoke \(ubuntu-24\.04\)\*\*:\n  > line one\n  > line two/);
});

test('a held sensitive patch with a proposed rework gives the exact accept command', () => {
  const body = compose({ ...base, failure: null, held: [{ ...held, review, reason: 'Shipping its last accepted revision bbbb: sensitive patch needs review' }] });
  assert.match(body, /`codex\/patch\/deepseek-browser-auth` is at a{12}; the stack ships b{12}\. Last refresh: Shipping/);
  assert.ok(body.includes(`git push --force-with-lease=refs/heads/codex/patch/deepseek-browser-auth:${head} origin ${review}:refs/heads/codex/patch/deepseek-browser-auth`));
  assert.match(compose({ ...base, failure: null, held: [held] }), /Rebase it onto upstream `dev`.*\(https:\/\/github\.com\/gkze\/opencodex\/actions\/runs\/1\)/);
});

test('the recorded state changes with what needs attention, not with run links', () => {
  const one = compose({ ...base, failure: null, held: [held] });
  const again = compose({ ...base, refresh: 'https://github.com/gkze/opencodex/actions/runs/2', failure: null, held: [{ ...held, reason: 'other words' }] });
  assert.notEqual(one, again);
  assert.equal(stateOf(one), stateOf(again));
  assert.notEqual(stateOf(one), stateOf(compose({ ...base, failure: null, held: [{ ...held, review }] })));
  assert.equal(stateOf('no marker'), null);
});

test('a dropped patch is reported apart from held ones, and only changes the state when present', () => {
  const dropped = { id: 'launchd-command-consistency', branch: 'codex/launchd-baked-command', head, reason: 'worker did not finish: conflicts; held revision does not replay: Conflicts: structure/ops/service-and-sidecars.md' };
  const body = compose({ ...base, failure: null, held: [], dropped: [dropped] });
  assert.match(body, /## Dropped patches/);
  assert.match(body, /`launchd-command-consistency`: `codex\/launchd-baked-command` is at aaaaaaaaaaaa\. Last refresh: worker did not finish/);
  assert.doesNotMatch(body, /## Held patches/);
  // An issue opened before drops existed keeps its state, so it is not re-announced.
  assert.equal(stateOf(compose({ ...base, failure: null, held: [held] })), stateOf(compose({ ...base, failure: null, held: [held], dropped: [] })));
  assert.notEqual(stateOf(compose({ ...base, failure: null, held: [held] })), stateOf(compose({ ...base, failure: null, held: [held], dropped: [dropped] })));
});

test('failure state distinguishes different failure causes while ignoring volatile worker run IDs', () => {
  const mk = note => compose({
    ...base,
    failure: { workflow: 'Fork stack refresh', url: 'https://example.test/run', jobs: [{ name: 'coordinate', notes: [note] }] },
    held: [],
  });
  const night1 = mk('Fork stack refresh failed: fork-release-channel: worker did not finish: Worker 47807220396 failure; Conflicts: src/update/job.ts');
  const night2SameCause = mk('Fork stack refresh failed: fork-release-channel: worker did not finish: Worker 47999999999 failure; Conflicts: src/update/job.ts');
  const differentCause = mk('Fork stack refresh failed: TypeError: ECONNRESET: The socket connection was closed unexpectedly.');
  assert.equal(stateOf(night1), stateOf(night2SameCause));
  assert.notEqual(stateOf(night1), stateOf(differentCause));
  assert.equal(normalizeNote('run 47806649528-1 at actions/runs/47806649528'), 'run <run> at actions/runs/<run>');
});

test('stallSummary tracks consecutive failures across refresh and publish and escalates at bounded milestones', () => {
  const now = Date.parse('2026-12-07T12:00:00Z');
  const mkRun = (daysAgo, conclusion, status = 'completed') => ({
    status,
    conclusion,
    created_at: new Date(now - daysAgo * 86_400_000).toISOString(),
    html_url: `https://example.test/runs/${daysAgo}`,
  });
  const healthy = stallSummary([mkRun(0, 'success'), mkRun(1, 'failure')], [mkRun(0, 'success')], now);
  assert.equal(healthy.stalled, false);
  assert.equal(healthy.consecutiveFailures, 0);
  assert.equal(healthy.escalationBucket, 0);

  const day1 = stallSummary([mkRun(0, 'failure'), mkRun(1, 'success')], [mkRun(0, 'skipped'), mkRun(1, 'success')], now);
  assert.equal(day1.stalled, false);
  assert.equal(day1.consecutiveFailures, 1);
  assert.equal(day1.escalationBucket, 0);

  const day3 = stallSummary(
    [mkRun(0, 'failure'), mkRun(1, 'failure'), mkRun(2, 'failure'), mkRun(3, 'success')],
    [mkRun(0, 'skipped'), mkRun(3, 'success')],
    now,
  );
  assert.equal(day3.stalled, true);
  assert.equal(day3.stage, 'refresh');
  assert.equal(day3.consecutiveFailures, 3);
  assert.equal(day3.daysSinceGreen, 3);
  assert.equal(day3.escalationBucket, 1);

  const day7 = stallSummary(
    Array.from({ length: 7 }, (_, i) => mkRun(i, 'failure')),
    [mkRun(7, 'success')],
    now,
  );
  assert.equal(day7.escalationBucket, 2);

  const publishStall = stallSummary(
    [mkRun(0, 'success'), mkRun(1, 'success')],
    [mkRun(0, 'failure'), mkRun(1, 'failure'), mkRun(2, 'success')],
    now,
  );
  assert.equal(publishStall.stalled, true);
  assert.equal(publishStall.stage, 'publish');
  assert.equal(publishStall.consecutiveFailures, 2);

  const failure = { workflow: 'Fork stack refresh', url: 'https://example.test/run', jobs: [{ name: 'coordinate', notes: ['fail'] }] };
  const body1 = compose({ ...base, failure, held: [], stall: day1 });
  const body3 = compose({ ...base, failure, held: [], stall: day3 });
  const body7 = compose({ ...base, failure, held: [], stall: day7 });
  assert.doesNotMatch(body1, /## Stall status/);
  assert.match(body3, /## Stall status/);
  assert.match(body3, /Stalled for 3 consecutive failed refreshes.*3 days ago/);
  assert.notEqual(stateOf(body1), stateOf(body3));
  assert.notEqual(stateOf(body3), stateOf(body7));
});

test('watch workflow gates consecutive stalls visibly without extra write permissions', () => {
  const workflow = readFileSync(new URL('../../.github/workflows/fork-nightly-watch.yml', import.meta.url), 'utf8');
  assert.match(workflow, /stall-gate:/);
  assert.match(workflow, /always\(\) && needs\.attention\.result == 'success' && needs\.attention\.outputs\.stalled == 'true'/);
  assert.match(workflow, /::error title=Fork nightly stalled::/);
});
