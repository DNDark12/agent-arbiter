import test from 'node:test';
import assert from 'node:assert/strict';
import * as live from '../plugins/agent-arbiter/hooks/notes.js';
import * as history from '../plugins/agent-arbiter/hooks/history.js';
import { prunable } from '../plugins/agent-arbiter/hooks/retention.js';
import * as tasks from '../plugins/agent-arbiter/hooks/checklist.js';
import { world } from './fixtures.mjs';
import { observationContext } from '../plugins/agent-arbiter/hooks/context.js';
import { readProject } from '../plugins/agent-arbiter/hooks/events.js';
import { register } from '../plugins/agent-arbiter/hooks/register.js';
import { saveProjectSettings } from '../plugins/agent-arbiter/hooks/project-rules.js';

const context = { projectId: 'p', sessionId: 's', archiveRoot: '/fixture' };
const $ = { ui: { invalidate() {} } };

test('live calls are isolated by session and actor and fall back after overlapping calls', () => {
  const older = live.beginActivity($, context, 'agent', 'one', 'tool', 'Read', 100);
  const newer = live.beginActivity($, context, 'agent', 'two', 'tool', 'Bash', 110);
  assert.equal(live.currentActivity(context, 'agent').label, 'Bash');
  assert.equal(live.currentActivity({ ...context, sessionId: 'other' }, 'agent'), null);
  newer(120);
  assert.equal(live.currentActivity(context, 'agent').label, 'Read');
  live.endActorActivity($, context, 'agent', 130);
  assert.equal(live.currentActivity(context, 'agent'), null);
  assert.equal(older(140), null);
});

test('overlapping prompt intervals yield one wait duration and partial history is visible', () => {
  const events = [
    { kind: 'session.start', occurredAt: 0, data: {} },
    { kind: 'progress.wait', occurredAt: 80, data: { startedAt: 30, endedAt: 80 } },
    { kind: 'progress.wait', occurredAt: 100, data: { startedAt: 70, endedAt: 100 } },
    { kind: 'turn.complete', occurredAt: 120, data: { durationMs: 120, usage: { input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 5 } } },
  ];
  assert.deepEqual(history.sessionMetrics(events), { elapsedMs: 120, workMs: 50, waitMs: 70, input: 30, cached: 20, output: 5, partial: true });
  events[0].data.progress = 1;
  assert.equal(history.sessionMetrics(events).partial, false);
});

test('the judge recognises a check inside a compound or container command', () => {
  const { checkKind } = history;
  assert.equal(checkKind('cd /repo && npm test 2>&1 | tail -5'), 'test');
  assert.equal(checkKind('docker exec mycontainer CI=true npm test'), 'test', 'env after a container prefix');
  // A long run of options that never finds its service must fail fast, not backtrack.
  for (const option of [' --a=x', ' --a', ' -a-b']) {
    const started = performance.now();
    assert.equal(checkKind('docker exec' + option.repeat(160) + ' !'), null);
    assert.ok(performance.now() - started < 200, `options ${option} fail in linear time`);
  }
  assert.equal(checkKind('npm test ' + 'x'.repeat(2000)), null, 'an overlong part is not read');
  assert.equal(checkKind('docker compose exec -T app php artisan test --filter Quote'), 'test');
  assert.equal(checkKind('./vendor/bin/sail test'), 'test');
  assert.equal(checkKind('sail artisan test'), 'test');
  assert.equal(checkKind('sail npm run build'), 'build');
  assert.equal(checkKind('FOO=1 npx tsc --noEmit; echo done'), 'typecheck');
  assert.equal(checkKind('git status && ./vendor/bin/phpstan analyse'), 'lint');
  assert.equal(checkKind('grep test file.txt'), null);
  assert.equal(checkKind('echo npm test'), null);
  assert.equal(checkKind(undefined), null);
});

test('a check in a line joined by && passed when the whole line succeeded', () => {
  const { chainedChecks } = history;
  for (const [command, ...kinds] of [['cd /repo && npm test', 'test'], ['cd /repo && npm test 2>&1', 'test'], ['npm run lint && npm test > out.log', 'lint', 'test'],
    ['npm test && claude plugin validate .', 'test', 'lint'], ['npm test && claude plugin test plugins/a', 'test'], ['npm test && npm run lint -- --help', 'test'],
    ['claude plugin test plugins/a && git status', 'test'], ['git status && claude plugin validate .', 'lint'], ['A=1 npm test 2>&1\n', 'test'],
    ['npm test &&\nnpm run lint', 'test', 'lint'], ['npm test && # then\n\n  npm run lint', 'test', 'lint']])
    assert.deepEqual(chainedChecks(command), kinds, command);
  for (const command of ['npm test | tail -5', 'npm test; echo done', 'npm test || true', 'npm test &', 'npm test & true && true', '! npm test && true', '(npm test) && true',
    'if npm test; then true; fi', 'exit 0 && npm test', 'exec true && npm test', 'command exit 0 && npm test', 'hash -p /bin/true npm && npm test', 'set -n && npm test', '"$X" && npm test', 'eval "exit 0" && npm test', 'npm test --help && true',
    'grep "a && npm test" notes.txt && true', "echo 'x' && echo npm test", 'cat <<EOF && true\nnpm test\nEOF', 'true\nnpm test', 'npm(){ :; } && npm test', '', undefined])
    assert.deepEqual(chainedChecks(command), [], command);
  assert.deepEqual(chainedChecks('cd app && npm test "$TEST_FLAGS"'), [], 'unresolved arguments can change what the test command does');
});

test('the counts a test runner printed are read from what is left of its output', () => {
  const read = (stdout, more = {}) => history.testCounts({ result: { stdout, stderr: '', interrupted: false, ...more } });
  for (const [output, ...runs] of [
    ['ℹ tests 516\nℹ pass 516\nℹ fail 0\nℹ cancelled 0', [516, 0]], ['# pass 5\n# fail 1\n# cancelled 2', [5, 3]], [' 54 pass\n 0 fail\nRan 54 tests across 10 files.', [54, 0]],
    ['  Tests:    2 failed, 1 skipped, 7 passed (181 assertions)', [7, 2]], ['\x1b[90mTests:\x1b[39m    \x1b[32;1m12 passed\x1b[39m (133 assertions)\r', [12, 0]],
    [' Test Files  1 failed | 1 passed (2)\n      Tests  1 failed | 6 passed (7)', [6, 1]], ['Tests:       1 failed, 5 passed, 6 total', [5, 1]],
    ['===== 1 failed, 5 passed, 2 warnings in 0.12s =====', [5, 1]], ['5 passed in 65.32s (0:01:05)', [5, 0]], ['3 errors in 0.10s', [0, 3]],
    ['test result: FAILED. 5 passed; 2 failed; 0 ignored; 0 measured', [5, 2]], ['OK (5 tests, 10 assertions)', [5, 0]],
    ['Tests: 9, Assertions: 10, Errors: 1, Failures: 2, Skipped: 1.', [5, 3]], ['ℹ pass 3\nℹ fail 0\nTests:  4 passed (9 assertions)', [3, 0], [4, 0]],
    // Only what is shown: a filter can leave one number, or put them out of order.
    ['ℹ fail 0', [null, 0]], ['ℹ pass 7', [7, null]], ['ℹ fail 2\nℹ pass 512', [null, 2], [512, null]],
  ]) assert.deepEqual(read(output), runs, output);
  for (const output of ['', 'ok', 'Tests: none', 'Tests: 3 skipped', 'all 5 tests passed', '- pass 5 arguments', 'Run 5 passed in review', 'x'.repeat(400) + '\n']) assert.deepEqual(read(output), [], output);
  assert.deepEqual(history.testCounts({ isError: true, result: 'Exit code 1\nTests:  1 failed, 2 passed (3)' }), [[2, 1]]);
  assert.deepEqual(history.testCounts({ isError: true, text: 'Exit code 1\n# pass 2\n# fail 1' }), [[2, 1]]);
  assert.deepEqual(history.testCounts({ deny: 'no' }), []);
  assert.equal(read('# pass 1\n# fail 0\n'.repeat(50)).length, 8);
  assert.equal(history.countsText([[516, 0], [null, 2], [3, null]]), '516 passed, 0 failed; 2 failed; 3 passed');
  for (const damaged of [undefined, [], [[null, null]], [['5', 0]], [[-1, 0]], [[1]], 'text']) assert.equal(history.countsText(damaged), '');
});

test('a failed check is only resolved by a reported pass of the same check', async () => {
  const { verificationCheck, verificationHistory } = history;
  const first = await verificationCheck('npm test -- tests/a.test.mjs', 'checkout');
  const other = await verificationCheck('npm test -- tests/b.test.mjs', 'checkout');
  const compound = await verificationCheck('npm test || true', 'checkout');
  assert.equal(first.kind, 'test');
  assert.match(first.key, /^[a-f0-9]{64}$/);
  assert.notEqual(first.key, other.key);
  assert.equal(compound.key, null);
  assert.equal(history.verificationOutcome(first, { isError:true, result:'Exit code 1' }), 'failed');
  assert.equal(history.verificationOutcome(first, { result:{ stdout:'ok', stderr:'', interrupted:false } }), 'passed');
  assert.equal(history.verificationOutcome(first, { result:{ stdout:'', stderr:'', interrupted:false, backgroundTaskId:'pending' } }), 'unknown');
  assert.equal(history.verificationOutcome(compound, { result:{ exitCode:0 } }), 'unknown');
  assert.equal(await verificationCheck('grep hello world', 'checkout'), null);
  const events = [first, other, first, first].map((check, i) => ({ kind: 'progress.check', id: String(i), occurredAt: i,
    data: { ...check, outcome: ['failed', 'passed', 'unknown', 'passed'][i] } }));
  const unresolved=verificationHistory(events.slice(0,3)).find(row=>row.key===first.key);
  assert.equal(unresolved.resolvedAt,null);
  assert.equal(unresolved.previousOutcome,'failed');
  const repeatedUnknown={...events[2],id:'unknown-again',occurredAt:2.5};
  const afterUnknown=verificationHistory([...events.slice(0,3),repeatedUnknown]).find(row=>row.key===first.key);
  assert.equal(afterUnknown.lastKnownOutcome,'failed');
  assert.equal(afterUnknown.lastKnownAt,0);
  assert.equal(verificationHistory(events).find(row => row.key === first.key).resolvedAt, 3);
  assert.equal(prunable(events.map(event => ({ ...event, agentId: null })), 40 * 86400_000).length, 4);
});

test('a check that found nothing to run did not pass, whatever its exit code', async () => {
  const { verificationCheck, verificationResult, chainedChecks, combinedResults } = history;
  const ok = stdout => ({ result: { stdout, stderr: '', interrupted: false } }), single = async (command, stdout) => verificationResult(await verificationCheck(command, 'c'), ok(stdout), command);
  for (const [command, stdout] of [['npm run test --if-present', ''], ['npm test --if-present', ''], ['pnpm run lint --if-present', ''], ['npm run build --if-present', 'npm warn config old\n'],
    ['npm run test --if-present', '\n> x@1.0.0 lint\n> eslint\n'], ['npm run lint --if-present --silent', ''], ['npm run lint --if-present -- --silent', 'npm warn config old\n'], ['node --test', 'ℹ tests 0\nℹ pass 0\nℹ fail 0\n'], ['npm test', '> x@1.0.0 test\n> node --test\n\nℹ pass 0\nℹ fail 0\n'], ['npm test', 'No tests found, exiting with code 0\n'],
    ['npm test', 'No test files found, exiting with code 0\n'], ['go test ./...', '?   \tx\t[no test files]\n'], ['go test ./...', 'ok  \tx\t0.1s [no tests to run]\n?   \ty\t[no test files]\n'], ['phpunit', 'No tests executed!\n'],
    ['cargo test', 'test result: ok. 0 passed; 0 failed; 0 ignored\n'], ['npm test', '\n  0 passing (1ms)\n  3 pending\n'], ['npm test', 'Ran 0 tests in 0.000s\n\nOK\n'], ['npm test', '0 examples, 0 failures\n'],
    ['npm test', 'ok | 0 passed | 0 failed (0ms)\n'], ['npm test', 'Tests:  3 skipped (0 assertions)\n'], ['node --test', ' 0 pass\n 3 skip\n 0 fail\nRan 3 tests across 1 file.\n']])
    assert.deepEqual(await single(command, stdout), { outcome: 'unknown', reason: 'notRun' }, command + ' ' + stdout);
  for (const [command, stdout] of [['npm run test --if-present', '\n> x@1.0.0 test\n> node a.js\n\n'], ['npm run lint --if-present', '\n> x@1.0.0 lint\n> true\n'], ['npm run test:unit --if-present', '\x1b[1m> x@1.0.0 test:unit\x1b[0m\n> a\n'],
    ['npm test --if-present --silent', 'ℹ pass 3\nℹ fail 0\n'], ['npm run lint --if-present --silent', 'all good\n'], ['npm run lint -s --if-present', 'all good\n'], ['npm test --if-present --loglevel=silent', 'ok\n'], ['bun run test --if-present', '$ node a.js\n'], ['npm test', ''], ['npm run lint', ''], ['go test ./...', '?   \tx\t[no test files]\nok  \ty\t0.1s\n'],
    ['cargo test', 'test result: ok. 4 passed; 0 failed; 0 ignored\ntest result: ok. 0 passed; 0 failed; 0 ignored\n'], ['npm run build', 'No tests found\n'], ['make test', ''],
    ['npm test --if-present --silent', '  5 passing (10ms)\n'], ['npm test', 'No tests found, exiting with code 0\n  5 passing (10ms)\n'], ['npm test', 'No tests found\nRan 5 tests in 0.1s\n'], ['npm test', 'No tests found\n5 examples, 0 failures\n'],
    ['npm test', 'No tests found\nok | 5 passed | 0 failed (1ms)\n']])
    assert.equal((await single(command, stdout)).outcome, 'passed', command + ' ' + stdout);
  assert.equal(verificationResult(await verificationCheck('npm run test --if-present', 'c'), { result: { exitCode: 0 } }, 'npm run test --if-present').outcome, 'unknown');
  assert.equal(verificationResult(await verificationCheck('npm run test --if-present', 'c'), { result: { exitCode: 2 } }, 'npm run test --if-present').outcome, 'failed');
  // In a line joined by && as well: for the history and for the judge.
  assert.deepEqual(chainedChecks('npm run lint --if-present && npm run test --if-present', ok('')), []);
  assert.deepEqual(chainedChecks('npm run lint && npm run test --if-present'), ['lint'], 'without its output nothing shows that it ran');
  assert.deepEqual(chainedChecks('npm run lint --if-present && npm run test --if-present', ok('> x@1.0.0 lint\n> eslint\n')), ['lint']);
  assert.deepEqual(chainedChecks('cd app && node --test', ok('ℹ pass 0\nℹ fail 0\n')), []);
  const rows = async (command, stdout) => combinedResults(await verificationCheck(command, 'c'), command, ok(stdout)).map(row => row.label + ' ' + row.outcome);
  assert.deepEqual(await rows('npm run lint && npm run test --if-present', ''), ['npm run test unknown', 'npm run lint passed']);
  for (const command of ['pytest --collect-only', 'phpunit --list-tests', 'cargo test --no-run', 'go test -list . ./...', 'go test -list=. ./...', 'npm test -- --listTests', 'CGO_ENABLED=0 go test -c ./x',
    'docker exec app go test -list . ./...', 'make test -n', 'make build --dry-run'])
    { assert.equal(await verificationCheck(command, 'c'), null, command); assert.deepEqual(chainedChecks('cd a && ' + command), [], command); }
});

test('check history identifies literal checks and keeps the reason for ambiguous results', async () => {
  const quoted = await history.verificationCheck('npx tsc --project "Config With Spaces.json" --noEmit', 'checkout');
  const chain = await history.verificationCheck('cd /repo && npx tsc --noEmit | tail -5', 'checkout');
  assert.match(quoted.key,/^[a-f0-9]{64}$/);
  assert.equal(quoted.label,'npx tsc');
  assert.doesNotMatch(JSON.stringify(quoted),/Config With Spaces/);
  assert.equal((await history.verificationCheck('npx tsc -p "tsconfig.json"', 'checkout')).key,
    (await history.verificationCheck('npx tsc -p tsconfig.json', 'checkout')).key);
  assert.equal(history.verificationResult(chain,{result:{exitCode:0}}).reason,'compound');
  assert.equal(history.verificationResult(quoted,{result:{backgroundTaskId:'abc'}}).reason,'background');
  assert.equal(history.verificationResult(quoted,{result:'Exit code 2\nprivate output',isError:true}).exitCode,2);
  assert.equal(await history.verificationCheck('npx tsc --showConfig', 'checkout'),null);
  assert.equal(await history.verificationCheck('"npm test"', 'checkout'),null);
  for(const forged of ['A=1 B="x npm test " true','A="npm test" true','A=1 "pytest x"','docker exec app B="x npm test " true']){
    assert.equal(await history.verificationCheck(forged, 'checkout'),null,forged);
    assert.equal(history.checkKind(forged),null,forged);
  }
  assert.equal((await history.verificationCheck('A="two words" npm test', 'checkout')).kind,'test');
  assert.equal(await history.verificationCheck('npm test:typo', 'checkout'),null);
  const attempt=(check,outcome,at,agentId)=>({kind:'progress.check',id:String(at),occurredAt:at,agentId,data:{...check,outcome}});
  const rows=history.verificationHistory([attempt(quoted,'unknown',1,'a'),attempt(quoted,'passed',2,'b'),attempt(quoted,'passed',3,'a')]);
  assert.deepEqual(rows.map(row=>[row.agentId,row.outcome,row.attempts,row.resolvedAt]),[['a','passed',2,3],['b','passed',1,null]]);
});

test('task updates survive a fresh replay by stable ID, including reorder, retry and clear', async t => {
  const { $ } = await world(t);
  const ctx = await observationContext($);
  const save = (key, input) => tasks.saveChecklist($, ctx, key, tasks.reportedOperation(input));
  await save('create', { tasks: [{ id: 'a', label: 'Read', status: 'in_progress' }, { id: 'b', label: 'Verify' }] });
  await save('done', { task: { id: 'b', status: 'completed' } });
  await Promise.all([
    save('revise', { tasks: [{ id: 'b', label: 'Verify' }, { id: 'a', label: 'Read' }] }),
    save('retry', { task: { id: 'b', status: 'in_progress' } }),
  ]);
  const { events } = await readProject($, ctx);
  assert.deepEqual(tasks.checklistOf(events, ctx.sessionId).tasks.map(task => [task.id, task.status]), [['report:b', 'in_progress'], ['report:a', 'in_progress']]);
  assert.equal(tasks.checklistOf(events, 'another').tasks.length, 0);
  const corrupt = { kind: 'progress.tasks', sessionId: ctx.sessionId, agentId: null, occurredAt: Date.now(),
    id: 'invalid-operation', data: { revision: 900, operation: { type: 'replace', source: 'report' } } };
  assert.equal(tasks.checklistOf([...events, corrupt], ctx.sessionId).tasks.length, 2);
  assert.throws(() => tasks.reportedOperation({ tasks: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }), /duplicate/i);
  await assert.rejects(save('missing', { task: { id: 'missing', status: 'completed' } }), /unknown/i);
  assert.equal((await save('clear', { clear: true })).tasks.length, 0);
});

test('a list that is still used keeps its tasks past the days records are kept, on show and in the ledger', async t => {
  const day = 86400_000, now = Date.now(), { $ } = await world(t), ctx = await observationContext($), real = Date.now;
  t.after(() => { Date.now = real; });
  const at = async (days, work) => { Date.now = () => now - days * day; try { return await work(); } finally { Date.now = real; } };
  const native = (tool, input, result) => tasks.nativeOperation({ tool, ...input }, { result });
  const create = (id, subject) => native('TaskCreate', {}, { task: { id, subject } }), update = (id, status) => native('TaskUpdate', { status }, { success: true, taskId: id, updatedFields: ['status'] });
  const save = async (key, operation) => tasks.saveChecklist($, ctx, key, await operation);
  const list = events => tasks.checklistOf(events, ctx.sessionId, now).tasks.map(task => task.label + ' ' + task.status);
  await at(31, () => save('one', create('1', 'Write it'))); await at(31, () => save('two', create('2', 'Check it')));
  await at(1, () => save('done', update('1', 'completed')));
  const events = (await readProject($, ctx)).events;
  assert.deepEqual(list(events), ['Write it completed', 'Check it pending']);
  const gone = new Set(prunable(events, now).map(event => event.id));
  assert.deepEqual(list(events.filter(event => !gone.has(event.id))), ['Write it completed', 'Check it pending'], 'pruning takes nothing the list needs');
  assert.deepEqual(tasks.checklistOf(events, ctx.sessionId, now).tasks[0].endedAt > now - 2 * day, true);
  // Nobody touched it for longer: it is over, on show and in the ledger.
  const later = now + 31 * day;
  assert.deepEqual(tasks.checklistOf(events, ctx.sessionId, later).tasks, []);
  assert.equal(prunable(events, later).filter(event => event.kind === 'progress.tasks').length, 3);
  // Another session's list does not keep this one.
  const other = { ...events[0], id: 'other', kind: 'progress.tasks', sessionId: 'other', occurredAt: later };
  assert.equal(prunable([...events, other], later).filter(event => event.kind === 'progress.tasks').length, 3);
  // Taken up again before the records went, it goes on where it was.
  Date.now = () => later;
  const again = await save('again', update('2', 'completed'));
  assert.deepEqual(again.tasks.map(task => task.label + ' ' + task.status), ['Write it completed', 'Check it completed']);
  assert.deepEqual(tasks.checklistOf((await readProject($, ctx)).events, ctx.sessionId, later).tasks.map(task => task.status), ['completed', 'completed']);
});

test('an old list that is given again word for word is shown again', async t => {
  const { $ } = await world(t), ctx = await observationContext($), real = Date.now, list = { tasks: [{ id: 'a', label: 'Read', status: 'pending' }] };
  t.after(() => { Date.now = real; });
  await tasks.saveChecklist($, ctx, 'first', tasks.reportedOperation(list));
  Date.now = () => real() + 31 * 86400_000;
  const shown = async () => tasks.checklistOf((await readProject($, ctx)).events, ctx.sessionId).tasks.length;
  await tasks.saveChecklist($, ctx, 'stray', { type: 'patch', source: 'native', task: { id: 'native:9', status: 'completed' } });
  assert.equal(await shown(), 0, 'a change to a task nobody knows shows nothing');
  await tasks.saveChecklist($, ctx, 'second', tasks.reportedOperation(list));
  assert.equal(await shown(), 1);
});

test('a finished list of a session that is taken up again after a month stays away until it moves on', async t => {
  const { $ } = await world(t), ctx = await observationContext($), real = Date.now;
  t.after(() => { Date.now = real; });
  const app = (key, tool, input) => tasks.saveChecklist($, ctx, key, state => tasks.nativeOperation({ tool: 'mcp__ccd_turn__' + tool, ...input }, { text: 'shown' }, state));
  const shown = async () => tasks.checklistOf((await readProject($, ctx)).events, ctx.sessionId).tasks.map(task => task.label + ' ' + task.status);
  await app('plan', 'update_plan', { items: [{ content: 'A', status: 'in_progress' }] }); await app('end', 'wrap_up', { recap: 'x' });
  assert.deepEqual(await shown(), ['A completed']);
  Date.now = () => real() + 31 * 86400_000;
  await app('later', 'wrap_up', { recap: 'y' });
  assert.deepEqual(await shown(), []);
  await app('same', 'update_plan', { items: [{ content: 'A', status: 'completed' }] });
  assert.deepEqual(await shown(), ['A completed'], 'given again it is shown again');
});

test('the end of a turn does not finish a list that is no longer shown', async t => {
  const { $ } = await world(t), ctx = await observationContext($), real = Date.now;
  t.after(() => { Date.now = real; });
  const app = (key, tool, input) => tasks.saveChecklist($, ctx, key, (state, live) => tasks.nativeOperation({ tool: 'mcp__ccd_turn__' + tool, ...input }, { text: 'shown' }, state, live));
  const shown = async () => tasks.checklistOf((await readProject($, ctx)).events, ctx.sessionId).tasks.map(task => task.label + ' ' + task.status);
  await app('plan', 'update_plan', { items: [{ content: 'A', status: 'in_progress' }, { content: 'B', status: 'pending' }] });
  Date.now = () => real() + 31 * 86400_000;
  assert.deepEqual(await shown(), []);
  assert.equal((await app('later', 'wrap_up', { recap: 'y' })).chime, undefined);
  assert.deepEqual(await shown(), []);
  await app('on', 'update_plan', { done: [1] });
  assert.deepEqual(await shown(), ['A completed', 'B pending'], 'a step of its own takes it up again');
});

test('pruning at any time leaves every list that is shown as it was, over random histories', () => {
  const day = 86400_000;
  let seed = 7;
  const random = count => { seed = seed * 48271 % 2147483647; return seed % count; };
  for (let history = 0; history < 400; history += 1) {
    const all = [], revisions = { s1: 0, s2: 0 };
    let kept = [], now = 100 * day, count = 0;
    for (let step = 0; step < 30; step += 1) {
      now += random(5) === 0 ? random(35) * day : random(3) * day + 1;
      const sessionId = random(4) ? 's1' : 's2', source = (history % 2 ? random(9) : !random(9)) ? 'native' : 'report';
      const task = id => ({ id: source + ':' + id, label: 'T' + id, ...(source === 'native' || random(2) ? { status: ['pending', 'in_progress', 'completed'][random(3)] } : {}), ...(source === 'report' && random(2) ? { stage: 'S' + random(3) } : {}) });
      const operation = [() => ({ type: 'patch', source, task: task(random(5)) }), () => ({ type: 'patch', source, task: { id: source + ':' + random(5), status: random(4) ? 'completed' : source === 'native' ? 'deleted' : 'failed' } }),
        () => ({ type: 'patch', source, task: task(random(5)) }), () => random(3) ? { type: 'replace', source, tasks: [0, 1, 2].slice(random(3)).map(task) } : { type: 'clear', source }][random(4)]();
      const event = { id: String(count++).padStart(4, '0'), kind: 'progress.tasks', sessionId, agentId: null, occurredAt: now, data: { revision: ++revisions[sessionId], operation } };
      // A list whose records went while nobody used it starts anew: the two are no longer the same list.
      if (!kept.some(entry => entry.sessionId === sessionId)) for (let at = all.length - 1; at >= 0; at -= 1) if (all[at].sessionId === sessionId) all.splice(at, 1);
      all.push(event); kept.push(event);
      const gone = new Set(prunable(kept, now).map(entry => entry.id));
      kept = kept.filter(entry => !gone.has(entry.id));
      const rows = (events, session) => tasks.checklistOf(events, session, now).tasks.map(({ id, label, status, stage }) => [id, label, status, stage]);
      for (const session of ['s1', 's2']) assert.deepEqual(rows(kept, session), rows(all, session), `history ${history}, step ${step}, ${session}`);
    }
  }
});

test('reported checklist access stays opt-in and scoped to the main engine thread', async t => {
  const { $ } = await world(t), ctx = await observationContext($);
  $.plugin.name = 'agent-arbiter';
  const hooks = new Map();
  register((event, config, handler) => {
    if (typeof config === 'function') hooks.set(event, config);
    return { catch() {} };
  });
  const call = hooks.get('tool.call'), event = { tool: tasks.CHECKLIST_TOOL, tool_use_id: 'report-fixture',
    tasks: [{ id: 'check', label: 'Verify test' }] };
  const next = Object.assign(async () => { throw new Error('report must stay local'); }, { origin: { plugin: 'engine' } });
  assert.match((await call($, event, next)).deny, /no main-thread/);
  await saveProjectSettings($, ctx, { mode: 'observe', checklist: true });
  assert.match((await call($, { ...event, agentId: 'agent' }, next)).deny, /no main-thread/);
  assert.equal((await call($, event, next)).result, '0/1');
  assert.deepEqual(tasks.checklistOf((await readProject($, ctx)).events, ctx.sessionId).tasks.map(task => task.label), ['Verify test']);
});

test('native checklist reads structured tool results and keeps stable todo IDs across reordering', async () => {
  const todo = (content, status = 'pending') => ({ content, status });
  const make = async (newTodos) => tasks.nativeOperation({ tool: 'TodoWrite' }, { result: { newTodos } });
  const first = await make([todo('Verify'), todo('Review')]);
  const later = await make([todo('Review', 'completed'), todo('Verify')]);
  assert.equal(first.tasks[0].id, later.tasks[1].id);
  assert.equal(later.tasks[0].status, 'completed');
  assert.equal(await tasks.nativeOperation({ tool: 'TaskUpdate', status: 'completed' }, { result: { success: false } }), null);
});

test('a truncated native task list cannot complete or chime while an omitted task is pending',async t=>{
  const { $ }=await world(t),ctx=await observationContext($);
  const list=tasks=>({result:{tasks}});
  const rows=Array.from({length:41},(_,index)=>({id:String(index+1),subject:'Task '+index,status:index===40?'pending':'completed'}));
  const op=await tasks.nativeOperation({tool:'TaskList'},list(rows));
  const state=await tasks.saveChecklist($,ctx,'large-native',op);
  assert.equal(state.tasks.length,40);
  assert.equal(tasks.checklistSummary(state).endedAt,null);
  assert.equal(state.chime,null);
  assert.equal(tasks.checklistSummary(tasks.checklistOf((await readProject($,ctx)).events,ctx.sessionId)).endedAt,null);
});

test('a fresh output sample replaces its expiry timer and expiry redraws the footer',t=>{
  const ctx={...context,sessionId:'speed-expiry'};
  const timers=[];let redraws=0;
  const $={ui:{invalidate:()=>{redraws++;}},clock:{every(ms,run){
    const timer={ms,run,cancelled:false,cancel(){this.cancelled=true;}};
    timers.push(timer);return timer;
  }}};
  t.after(()=>live.forgetActivity(ctx));
  live.recordOutputRate($,ctx,20,1000);
  live.recordOutputRate($,ctx,40,1000);
  assert.equal(timers[0].cancelled,true);
  timers[0].run();
  assert.equal(live.outputRate(ctx),40);
  assert.equal(timers[1].ms,60000);
  timers[1].run();
  assert.equal(timers[1].cancelled,true);
  assert.equal(live.outputRate(ctx),null);
  assert.equal(redraws,3);
});

test('a check in a longer command passes only when nothing it printed or returned says otherwise', async () => {
  const { verificationCheck, combinedResults } = history;
  const ok = stdout => ({ result: { stdout, stderr: '', interrupted: false } }), broke = out => ({ isError: true, result: `Error: Exit code 1\n${out}`, text: `Exit code 1\n${out}` });
  const read = async (command, reply) => combinedResults(await verificationCheck(command, 'c'), command, reply).map(row => [row.label, row.outcome, row.reason, ...(row.runs ? [JSON.stringify(row.runs)] : [])].join(' '));
  const jest = 'Test Suites: 1 failed, 1 passed, 2 total\nTests:       5 passed, 5 total\n', good = 'Test Suites: 2 passed, 2 total\nTests:       5 passed, 5 total\n';
  const node = (pass, fail) => `ℹ pass ${pass}\nℹ fail ${fail}\nℹ cancelled 0\n`;
  for (const [command, reply, ...rows] of [
    // A file that did not load, a snapshot, an error outside the tests, coverage, a crash.
    ['cd app && npm test', broke(jest), 'npm test failed printed [[5,0]]'], ['npm test 2>&1 | tail -4', ok(jest), 'npm test failed printed [[5,0]]'],
    ['npm test | tail', ok(good + 'Snapshots:   1 failed, 3 passed, 4 total'), 'npm test failed printed [[5,0]]'],
    ['npm test | tail', ok(' Test Files  1 passed (1)\n      Tests  5 passed (5)\n     Errors  1 error\n'), 'npm test failed printed [[5,0]]'],
    ['cd app && npm test', broke(good + 'Jest: "global" coverage threshold for lines (80%) not met: 40%'), 'npm test failed printed [[5,0]]'],
    ['npm test | tail', ok(good + 'Jest: "global" coverage threshold for lines (80%) not met: 40%'), 'npm test unknown doubted [[5,0]]'],
    ['cargo test 2>&1 | tail -12', ok('test result: ok. 3 passed; 0 failed; 0 ignored\nerror: test failed, to rerun pass `--test it`'), 'cargo test failed printed [[3,0]]'],
    ['npm test | tail -2', ok('Test Suites: 1 failed, 1 total\nTests:       0 total'), 'npm test failed summary'],
    // The line about the files was cut away, or the output itself was.
    ['npm test | grep pass', ok('ℹ pass 5'), 'npm test unknown printed [[5,null]]'], ['npm test | grep Tests:', ok('Tests:       5 passed, 5 total'), 'npm test unknown doubted [[5,0]]'], ['npm test | tail', ok(good), 'npm test passed printed [[5,0]]'],
    ['npm test | cat', ok('[4000 characters truncated]\n' + node(3, 0)), 'npm test unknown doubted [[3,0]]'], ['npm test | cat', ok(node(3, 1) + 'x\n'.repeat(120000) + node(4, 0)), 'npm test unknown doubted [[4,0]]'],
    // Whose numbers these are, nothing tells.
    ['go test ./...; npm test', ok('FAIL\n' + node(3, 0)), 'go test, npm test unknown doubted [[3,0]]'], ['npm test | tail; ./run-tests.sh', ok(node(3, 0)), 'npm test unknown printed [[3,0]]'],
    ['npm test; npm test -- b', ok(node(3, 0)), 'npm test unknown printed [[3,0]]'], ['npm test && tsc --noEmit', broke(node(3, 0)), 'npm test unknown printed [[3,0]]', 'tsc unknown compound'],
    // Each check has its own entry.
    ['npm run lint; npm test', broke(node(3, 2)), 'npm test failed printed [[3,2]]', 'npm run lint unknown compound'], ['npm run lint && npm test', ok(node(3, 0)), 'npm test passed chained', 'npm run lint passed chained'],
    ['npm test 2>&1 | tail -5', ok(node(96, 0)), 'npm test passed printed [[96,0]]'], ['cd x; npm test || true', ok(node(3, 0)), 'npm test passed printed [[3,0]]'],
  ]) assert.deepEqual(await read(command, reply), rows, command);
});

test('a result that another command may have printed is not taken for that of a check', async () => {
  const { verificationCheck, combinedResults, checkKind } = history;
  const ok = stdout => ({ result: { stdout, stderr: '', interrupted: false } });
  const read = async (command, stdout) => { const check = await verificationCheck(command, 'c');
    return check && combinedResults(check, command, ok(stdout)).map(row => [row.label, row.outcome, row.reason, ...(row.runs ? [JSON.stringify(row.runs)] : [])].join(' ')); };
  const node = (pass, fail) => `ℹ pass ${pass}\nℹ fail ${fail}\n`, bun = (pass, fail) => ` ${pass} pass\n ${fail} fail\n`, cargo = pass => `test result: ok. ${pass} passed; 0 failed; 0 ignored\n`;
  for (const [command, stdout, ...rows] of [
    // As many results as commands, and still one of them may have printed none.
    ['cargo test | tail -20; npm test | tail', cargo(3) + cargo(1) + 'Error: Cannot find module x\n', 'cargo test, npm test unknown printed [[3,0],[1,0]]'],
    ['npm test -- a | tail; npm test -- b | tail', node(3, 0) + node(1, 0), 'npm test unknown printed [[3,0],[1,0]]'],
    ['node --test a | tail; pytest | tail', node(3, 0) + node(1, 0), 'node --test, pytest unknown printed [[3,0],[1,0]]'],
    ['cargo test | tail; cargo test -p b | tail', cargo(3) + cargo(1), 'cargo test unknown printed [[3,0],[1,0]]'],
    ['go test ./... | tail; node --test a | tail', node(3, 0) + node(1, 0), 'go test, node --test unknown printed [[3,0],[1,0]]'],
    // Told apart by the words of each runner.
    ['cargo test | tail -20; node --test a | tail', cargo(3) + cargo(1) + node(2, 0), 'cargo test, node --test passed printed [[3,0],[1,0],[2,0]]'],
    // A script may have started both runners, and the other command none.
    ['cargo test | tail -20; npm test | tail', cargo(3) + cargo(1) + node(2, 0), 'cargo test, npm test unknown printed [[3,0],[1,0],[2,0]]'],
    ['npm test | tail; claude plugin test p | tail', node(3, 0) + bun(1, 0), 'npm test, claude plugin test unknown printed [[3,0],[1,0]]'],
    ['node --test a | tail; node --test b | tail', node(3, 0) + node(1, 0), 'node --test passed printed [[3,0],[1,0]]'],
    ['php artisan test | tail; phpunit | tail', '  Tests:    3 passed (9 assertions)\nOK (5 tests, 10 assertions)\n', 'php artisan test, phpunit passed printed [[3,0],[5,0]]'],
    // The same for a linter, a type check and a build.
    ['npm run lint | tail; ruff check . | tail', 'Found 3 errors.\n', 'npm run lint unknown compound', 'ruff unknown compound'],
    ['npm run lint | tail; ruff check . | tail', 'All checks passed!\n', 'npm run lint unknown compound', 'ruff unknown compound'],
    ['npm run lint | tail; npx eslint src | tail', '✖ 3 problems (1 error, 2 warnings)\n', 'npm run lint unknown compound'],
    ['go build ./... | tail; make test | tail', 'make: *** [test] Error 1\n', 'make test unknown compound', 'go build unknown compound'],
    ['make build | tail; make deploy | tail', 'make: *** [deploy] Error 1\n', 'make build unknown compound'], ['make build | tail; ls', 'make: *** [build] Error 1\n', 'make build failed said'],
    ['cargo build | tail; cargo test | tail', 'error: could not compile `a`\n', 'cargo test unknown compound', 'cargo build unknown compound'], ['cargo build | tail; ls', 'error: could not compile `a`\n', 'cargo build failed said'],
    ['ruff check . | tail; npx tsc --noEmit | tail', 'Found 3 errors.\n', 'ruff unknown compound', 'npx tsc unknown compound'],
    ['ruff check . | tail; npx tsc --noEmit | tail', "a.ts(3,1): error TS2322: Type 'a'\n", 'ruff unknown compound', 'npx tsc failed said'],
    ['ruff check . | tail; node scripts/lint.js | tail', 'Found 3 errors.\n', 'ruff unknown compound'], ['ruff check . | tail; git status --short; ls | tail -1', 'Found 3 errors.\n', 'ruff failed said'],
    ['npm test | tail; npx tsc --noEmit | tail', node(3, 0) + "a.ts(3,1): error TS2322: Type 'a'\n", 'npm test passed printed [[3,0]]', 'npx tsc failed said'],
    ['docker exec app npm run lint | tail; ls', '✖ 3 problems (1 error, 2 warnings)\n', 'Docker · npm run lint failed said'],
    // A summary put in one line has the same numbers as the lines, and may hold several runs.
    ["npm test | tr '\\n' ' '", 'ℹ tests 11 ℹ suites 0 ℹ pass 9 ℹ fail 0 ℹ cancelled 2 ℹ skipped 0', 'npm test failed printed [[9,2]]'],
    ["npm test | tr '\\n' ' '", 'ℹ pass 9 ℹ fail 0 ℹ cancelled 0 ℹ pass 3 ℹ fail 2 ℹ cancelled 0', 'npm test failed printed [[9,0],[3,2]]'],
    ["npm test | tr '\\n' ' '", 'ℹ pass 9 ℹ fail 0 ℹ cancelled 0 ℹ skipped 0', 'npm test passed printed [[9,0]]'],
    // Numbers behind other words are not read, but a failure among them is no pass.
    ["npm run build | tail; npm test | tr '\\n' ' '", 'built ℹ pass 9 ℹ fail 3 ℹ cancelled 0\n  Tests:    4 passed (9 assertions)\n', 'npm test unknown doubted [[4,0]]', 'npm run build unknown compound'],
    // What another shell runs is part of the line as well, quoted or not.
    ['docker exec app bash -c "cd /app && php artisan test --filter X" 2>&1 | tail', node(3, 1), 'php artisan test failed printed [[3,1]]'],
    ['docker compose exec -T app sh -lc "npm test" | tail', node(3, 0), 'npm test passed printed [[3,0]]'], ['sudo -u www bash -ec "cd a; pytest" | tail', '3 passed in 0.10s\n', 'pytest passed printed [[3,0]]'],
    ['ssh -p 22 host "cd /app && npm test 2>&1" | tail', node(3, 1), 'npm test failed printed [[3,1]]'], ['ssh host npm test | tail', node(3, 0), 'npm test passed printed [[3,0]]'],
    ['kubectl exec pod -- sh -c "npm test" | tail', node(3, 0), 'npm test passed printed [[3,0]]'], ['eval "cd a && npm test" | tail', node(3, 0), 'npm test passed printed [[3,0]]'],
    ['out=$(cd app && npm test 2>&1); echo "$out" | tail', node(3, 1), 'npm test failed printed [[3,1]]'], ['out=`npm test`; echo "$out"', node(3, 0), 'npm test passed printed [[3,0]]'],
    ['echo "$(npm test 2>&1 | tail -3)"; ls', node(3, 0), 'npm test passed printed [[3,0]]'], ['bash -c "echo $(npm test)" | tail', node(3, 0), 'npm test passed printed [[3,0]]'],
    ['for d in a b; do bash -c "cd $d && node --test"; done | tail', node(3, 0), 'node --test unknown printed [[3,0]]'], ['bash -c "npm test; npm test" | tail', node(3, 0), 'npm test unknown printed [[3,0]]'],
    // Words that are only printed, searched for or explained are none.
    ['echo "cd a && npm test" | tail', '', null], ['grep -rn "bash -c \'npm test\'" . | tail', '', null], ['git commit -m "run: npm test; done" | tail', '', null], ['bash -c "npm test --help" | tail', '', null], ['docker exec app cat "a && npm test" | tail', '', null],
  ]) {
    assert.deepEqual(await read(command, stdout), rows[0] === null ? null : rows, command + '\n' + stdout);
  }
  assert.equal(checkKind('docker exec app bash -c "cd /app && php artisan test" 2>&1 | tail'), 'test');
  // Neither a very long output nor a deeply nested command holds up the call it belongs to.
  const started = performance.now();
  for (const stdout of ['x'.repeat(100000) + ' # '.repeat(33000), '# pass 1 '.repeat(22000), ('# ' + 'pass 1 '.repeat(42) + '\n').repeat(660), '1 tests '.repeat(25000), ('9 '.repeat(149) + '\n').repeat(660)]) await read('npm test | tail', stdout);
  for (const command of ['echo ' + '$('.repeat(6000) + 'npm test' + ')'.repeat(6000), 'bash -c "'.repeat(2000) + 'npm test', 'echo ' + '$(npm test) '.repeat(1600), 'eval '.repeat(3900) + 'npm test', 'docker exec a sh -c "npm test"; '.repeat(600)]) await read(command + ' | tail', '');
  assert.ok(performance.now() - started < 5000, `${performance.now() - started} ms`);
});

test('a check is told apart from what else a line runs, shows or only defines',async()=>{
 const N='ℹ pass 3\nℹ fail 0',Z='ℹ pass 0\nℹ fail 0',NF='✖ a (1ms)\nℹ pass 2\nℹ fail 1',T='a.ts(3,1): error TS2322: x',E='✖ 3 problems (1 error, 2 warnings)',cargo=n=>`test result: ok. ${n} passed; 0 failed; 0 ignored`;
 const long=Array.from({length:120},(_,n)=>'tests/file'+n+'.mjs').join(' '),wrong=[];
 const {verificationCheck,combinedResults,chainedChecks}=history;
 const told=async(command,stdout)=>{const reply={result:{stdout,stderr:'',interrupted:false}},check=await verificationCheck(command,'scope');return check && combinedResults(check,command,reply).map(row=>row.outcome).join();};
 for(const [command,stdout,expected] of [
  // An earlier run that is not known for a test failed: the last one is not said to have passed.
  ['timeout 60 node --test a | tail; node --test b',NF+'\n'+N,'unknown'],['timeout 60 node --test a | tail; node --test b',N+'\n'+N,'passed'],[`node --test ${long} | tail; node --test b`,NF+'\n'+N,'unknown'],
  ["cat <<'E' | bash\nnpm test\nE\nnpm test",NF+'\n'+N,'failed'],["su x -c 'cd a && npm test 2>&1' | tail; npm test",NF+'\n'+N,'failed'],['cat old.log; node --test b',NF+'\n'+N,'passed'],
  // One of them ran no test at all.
  ['node --test a | tail; node --test b | tail',N+'\n'+Z,'unknown'],['node --test a | tail; node --test b | tail',N+'\n'+N,'passed'],['node --test a && node --test b',N+'\n'+Z,'unknown'],['node --test a && node --test b',N+'\n'+N,'passed'],
  ['cargo test | tail; node --test b | tail',cargo(0)+'\n'+N,'unknown'],['cargo test | tail; node --test b | tail',cargo(0)+'\n'+cargo(4)+'\n'+N,'passed'],
  ['npm run test:unit && npm run test:e2e --if-present','> a@1 test:unit\n'+N,'unknown'],['npm run test:unit && npm run test:e2e --if-present','> a@1 test:unit\n'+N+'\n> a@1 test:e2e\n'+N,'passed'],
  // Another command may have printed what stands there: a file from before, a script, a hook of Git.
  ['npx tsc --noEmit > new.log; tail old.log',T,'unknown'],['npx tsc --noEmit > new.log; tail -n 20 new.log',T,'failed'],['npx tsc --noEmit | tail; cat < old.log',T,'unknown'],['npx tsc --noEmit > x.log; cd web; cat x.log',T,'unknown'],
  ['npx tsc --noEmit | tail; npm test | tail',T,'unknown,unknown'],['npm run lint | tail; npm test | tail',E,'unknown,unknown'],['npx tsc --noEmit | tail; npm run compile | tail',T,'unknown'],['npx tsc --noEmit | tail; npm install',T,'unknown'],
  ['npm run lint | tail; git push 2>&1 | tail',E,'unknown'],['npm run lint | tail; git status --short',E,'failed'],['npx tsc --noEmit | grep -n error | head -5; echo done',T,'failed'],['x=$(npx tsc --noEmit); echo "$x"',T,'failed'],
  ['npx tsc --noEmit | tee x.log | tail; wc -l x.log',T,'failed'],['(npx tsc --noEmit) > x.log 2>&1; cat x.log',T,'failed'],['eslint src | tail; echo "✖ 3 problems (1 error, 2 warnings)"',E,'unknown'],
  ['claude plugin validate p > new.log 2>&1; cat old.log','✔ Validation passed','unknown'],['npm test > new.log 2>&1; cat old.log',N,'unknown'],['npm test > new.log 2>&1; tail -5 new.log',N,'passed'],['npm test | tail -5; cat package.json',N,'passed'],
  // Ruff put all of it right.
  ['ruff check --fix . | tail','Found 3 errors (3 fixed, 0 remaining).','unknown'],['ruff check --fix . | tail','Found 3 errors (1 fixed, 2 remaining).','failed'],
  // How often it runs is not known from one result.
  ['t(){ node --test $1 | tail; }; t a; t b',N,'unknown'],['run() {\n node --test $1 | tail\n}\nrun a; run b',N,'unknown'],['function t { node --test $1 | tail; }; t a; t b',N,'unknown'],['t(){ node --test $1 | tail; }; for d in a b; do t $d; done',N,'unknown'],
  ['t(){ node --test $1 | tail; }; t a',N,'passed'],["bash <<'EOF'\nfor d in a b; do\ncd $d\nnode --test\ndone\nEOF",N,'unknown'],["bash <<'EOF'\ncd a\nnode --test\nEOF",N,'passed'],["ls | xargs -I{} sh -c 'cd {} && npm test'",N,'unknown'],
  // Scripts that are handed on in other ways.
  ["cat <<'EOF' | bash\ncd a\nnpm test\nEOF",N,'passed'],["cat <<'EOF' | ssh host bash\ncd a\nnpm test\nEOF",N,'passed'],["sudo su - x <<'EOF'\ncd a\nnpm test\nEOF",N,'passed'],['su x -c "cd x && npm test 2>&1" | tail',N,'passed'],
  ['vagrant ssh -c "cd a && npm test" | tail',N,'passed'],['gcloud compute ssh h --command "cd a && npm test" | tail',N,'passed'],['nix develop -c bash -c "cd a && npm test" | tail',N,'passed'],['npx concurrently "a && npm test -- x" | tail',N,'passed'],
  ['go test ./x -args -n 3 | tail',N,'passed'],['go test ./x -n | tail',N,null],['git commit -m "a; npm test" | tail',N,null],['echo bash -c "npm test" | tail',N,null],["cat > x.sh <<'EOF'\nnpm test\nEOF\nls",N,null],
 ]){const found=await told(command,stdout);if(found!==expected)wrong.push([command.slice(0,90),found,expected]);}
 assert.deepEqual(wrong,[]);
 // How a line ended that failed as a whole, and commands beside a test that only name one.
 for(const [command,stdout,expected,code] of [
  ['npm test | tail -5; npm run test:e2e',N+'\nError: Cannot find module x','failed/printed',1],['npm test; npm test',N,'failed/printed',1],['npm test | tail -5; npm run lint',N,'unknown/printed,failed/last',1],
  ['npm test > /tmp/a.log 2>&1; S=$?; tail -5 /tmp/a.log; exit $S',N,'unknown/doubted',1],['echo "=== lint ==="; npm run lint','=== lint ===\nboom','failed/last',1],
  // The shell gave up before it came to the check.
  ['echo === lint ===; npm run lint','(eval):1: == not found','unknown/compound',1],['cd "${DIR:?}"; npm run lint','(eval):1: DIR: parameter null or not set','unknown/compound',1],['set -e; cd x; npm run lint','no such folder','unknown/compound',1],
  ...['gh pr create --title "test: add cases"','jq ".scripts.test" package.json',`node -p "require('./package.json').scripts.test"`,'curl -s "http://localhost/test"','sed -n 1,5p src/output.js','echo done'].map(other=>['npm test 2>&1 | tail -5; '+other,N,'passed/printed']),
  ['npm test 2>&1 | tail -5; ./run-tests.sh',N,'unknown/printed'],
  // A log from before may hold the failure; one that was written in another folder is the same file.
  ['tail -5 /tmp/before.log; npm test 2>&1 | tail -5','ℹ pass 4\nℹ fail 1\n'+N,'unknown/doubted'],['cat /tmp/before.log | grep fail; cargo test 2>&1 | tail -5','error: test failed\n'+cargo(5),'unknown/doubted'],
  ['(cd a && npm test > out.log 2>&1); tail -3 a/out.log',N,'passed/printed'],['cd /r; npm test > out.log 2>&1; cd ..; tail -3 r/out.log',N,'passed/printed'],
  ['source .venv/bin/activate && ruff check .','Found 1 error.','failed/said',1],['source .venv/bin/activate && ruff check .','All checks passed!','passed/chained'],['source .venv/bin/activate; ruff check . | tail','Found 1 error.','failed/said'],
  ['set -euo pipefail; npm run lint','','passed/last'],['source ./env.sh && npm run lint','','unknown/compound'],
 ]){
  const reply=code?{isError:true,result:`Error: Exit code ${code}\n${stdout}`,text:`Exit code ${code}\n${stdout}`}:{result:{stdout,stderr:'',interrupted:false}},found=combinedResults(await verificationCheck(command,'scope'),command,reply).map(row=>row.outcome+'/'+row.reason).join();
  if(found!==expected)wrong.push([command,found,expected]);
 }
 assert.deepEqual(wrong,[]);
 // Read before every command, so a very long word or many assignments must not hold it up.
 for(const long of ["echo '"+'{"a": 1} '.repeat(22000)+"'",'A=1 '.repeat(12000)]){const from=performance.now();history.checkKind(long);assert.ok(performance.now()-from<1000,long.slice(0,20));}
 // The output is read once, however many checks the line holds.
 const command=Array(1500).fill('npm test').join(' && '),reply={result:{stdout:'a\n'.repeat(100000),stderr:'',interrupted:false}},from=performance.now();
 combinedResults(await verificationCheck(command,'scope'),command,reply);chainedChecks(command,reply);assert.ok(performance.now()-from<3000);
});

test('a runner that found no test does not hide another one that ran some', async () => {
  const { verificationCheck, verificationResult, chainedChecks } = history;
  const none = 'No test files found, exiting with code 0\n', check = await verificationCheck('npm test', 'c');
  const outcome = stdout => verificationResult(check, { result: { stdout, stderr: '', interrupted: false, exitCode: 0 } }, 'npm test').outcome;
  for (const line of ['  12 passed (10.5s)', '  ✔ 12 tests passed', 'Passed!  - Failed:     0, Passed:    12, Skipped:     0, Total:    12', 'Total tests: 5', 'Tests run: 5, Failures: 0, Errors: 0, Skipped: 0',
    '100% tests passed, 0 tests failed out of 5', '5 tests, 0 failures', '5 runs, 9 assertions, 0 failures, 0 errors, 0 skips', 'Executed 5 tests, with 0 failures (0 unexpected) in 0.1 seconds', 'Executed 5 of 5 SUCCESS (0.1 secs)', '5 specs, 0 failures', '✔  All specs passed!', '5 scenarios (5 passed)']) {
    assert.equal(outcome(none + line + '\n'), 'passed', line);
    assert.deepEqual(chainedChecks('cd a && npm test', { result: { stdout: none + line, stderr: '', interrupted: false } }), ['test'], line);
  }
  for (const line of ['', '  0 passed (1ms)', 'Passed!  - Failed:     0, Passed:     0, Skipped:     3, Total:     3', 'Tests run: 0, Failures: 0', 'No tests were found!!!', '0 tests, 0 failures', 'Executed 0 tests, with 0 failures', '3 skipped', 'Ran 3 tests across 1 file.'])
    assert.equal(outcome(none + line + '\n'), 'unknown', line);
});

test('several checks in one command are told apart by what each of them printed', async () => {
  const { verificationCheck, combinedResults } = history;
  const ok = stdout => ({ result: { stdout, stderr: '', interrupted: false } }), broke = (out, code = 1) => ({ isError: true, result: `Error: Exit code ${code}\n${out}`, text: `Exit code ${code}\n${out}` });
  const read = async (command, reply) => { const check = await verificationCheck(command, 'c');
    return check && combinedResults(check, command, reply).map(row => [row.label, row.outcome, row.reason, ...(row.runs ? [JSON.stringify(row.runs)] : []), ...(row.exitCode ? [row.exitCode] : [])].join(' ')); };
  const node = (pass, fail) => `ℹ pass ${pass}\nℹ fail ${fail}\n`, bun = (pass, fail) => ` ${pass} pass\n ${fail} fail\n`, valid = '✔ Validation passed\n';
  const suite = 'node --test tests/*.mjs | tail -8; claude plugin test p | tail -4';
  for (const [command, reply, ...rows] of [
    // Two test commands and two results: both passed. One of them silent, cut short, broken or in a loop: not known.
    [suite, ok(node(9, 0) + bun(4, 0)), 'node --test, claude plugin test passed printed [[9,0],[4,0]]'],
    [suite, ok(node(9, 0)), 'node --test, claude plugin test unknown printed [[9,0]]'],
    [suite, ok(node(9, 0) + node(2, 0) + bun(4, 0)), 'node --test, claude plugin test unknown printed [[9,0],[2,0],[4,0]]'],
    [suite, ok(node(9, 0) + ' 4 pass\n'), 'node --test, claude plugin test unknown printed [[9,0],[4,null]]'],
    [suite, ok(node(9, 0) + bun(3, 1)), 'node --test, claude plugin test failed printed [[9,0],[3,1]]'],
    [suite, broke(node(9, 0) + bun(4, 0)), 'node --test, claude plugin test unknown doubted [[9,0],[4,0]]'],
    ['for f in a b; do node --test $f; done', ok(node(9, 0)), 'node --test unknown printed [[9,0]]'],
    ['while node --test a; do sleep 1; done | tail; node --test b | tail', ok(node(9, 0) + node(1, 0)), 'node --test unknown printed [[9,0],[1,0]]'],
    ['for f in a; do echo $f; done; node --test b | tail', ok(node(9, 0)), 'node --test passed printed [[9,0]]'],
    // A test that failed by name, its number not shown; one that was expected to fail is none.
    ['node --test a | grep "^✖"', ok('✖ keeps the order (3.5ms)\n'), 'node --test failed summary'], ['node --test a | tail -30', ok('✖ failing tests:\n\n✖ keeps the order (3.5ms)\n'), 'node --test failed summary'],
    // Node prints that heading also above tests that are only marked todo, and ends without an error.
    ['node --test a | tail -30', ok(node(1, 0) + 'ℹ todo 1\n\n✖ failing tests:\n\ntest at a.mjs:2:19\n⚠ later (0.2ms) # TODO\n'), 'node --test passed printed [[1,0]]'],
    ['claude plugin test p | grep fail', ok('(fail) keeps the order [12.20ms]\n'), 'claude plugin test failed summary'], ['go test ./... | grep -- ---', ok('--- FAIL: TestOrder (0.00s)\n'), 'go test failed summary'],
    ['node --test a | grep "^not ok"', ok('not ok 3 - keeps the order\n'), 'node --test failed summary'], ['node --test a | grep "^not ok"', ok('not ok 3 - keeps the order # TODO later\n'), 'node --test unknown compound'],
    // Lines an agent put in one, or numbered.
    ["node --test a | grep '^ℹ' | tr '\\n' ' '", ok('ℹ tests 9 ℹ pass 9 ℹ fail 0 '), 'node --test passed printed [[9,0]]'], ['node --test a | grep -n fail', ok('641:ℹ pass 8 ℹ fail 1'), 'node --test failed printed [[8,1]]'],
    // The tool says itself how it ended.
    ['claude plugin validate a | tail -1; claude plugin validate . | tail -1; git status', ok(valid + valid), 'claude plugin validate passed said'],
    ['claude plugin validate a | tail -1; claude plugin validate . | tail -1; git status', ok(valid), 'claude plugin validate unknown compound'],
    ['claude plugin validate a; claude plugin validate .; git status', ok(valid + '✘ Validation failed\n'), 'claude plugin validate failed said'],
    ['for p in a b; do claude plugin validate $p; done', ok(valid), 'claude plugin validate unknown compound'],
    [suite + '; claude plugin validate p | tail -1', broke(node(9, 1) + bun(4, 0) + valid), 'node --test, claude plugin test failed printed [[9,1],[4,0]]', 'claude plugin validate passed said'],
    // Its words are its own: what else the line runs, writes or shows did not print them, unless it shows an earlier result.
    ["python3 - <<'E'\nprint(1)\nE\nsed -i '' s/a/b/ x.js; cat > y.mjs <<'E'\nE\ngit diff --check; claude plugin validate p | tail -1; uptime", ok(valid), 'claude plugin validate passed said'],
    ['npm test | tail -3; claude plugin validate p | tail -1; git commit -m x | tail -1', ok(node(9, 0) + valid), 'npm test passed printed [[9,0]]', 'claude plugin validate passed said'],
    ['cat a.js; claude plugin validate p | tail -1; python3 x.py', ok('✘ Validation failed\n'), 'claude plugin validate failed said'],
    ['cat old.log; claude plugin validate p | tail -1; ls', ok(valid), 'claude plugin validate unknown compound'], ['echo "✔ Validation passed"; claude plugin validate p | tail -1; ls', ok(valid), 'claude plugin validate unknown compound'],
    ['npm run lint | tail -1; claude plugin validate p | tail -1', ok(valid), 'npm run lint unknown compound', 'claude plugin validate unknown compound'],
    // What a command puts in a file, a change in place and a program that is shown say nothing of another tool.
    ["npx tsc --noEmit | head; npm ci > ci.log; sed -i '' s/a/b/ x.txt; sed -n 1,9p a.ts", ok("a.ts(3,1): error TS2322: x\n"), 'npx tsc failed said'],
    ['npx tsc --noEmit | head; npm ci >&2', ok("a.ts(3,1): error TS2322: x\n"), 'npx tsc unknown compound'], ['npx tsc --noEmit | head; cat notes', ok("a.ts(3,1): error TS2322: x\n"), 'npx tsc unknown compound'],
    ['npx tsc --noEmit | head; npm ci > ci.log; cat ci.log', ok("a.ts(3,1): error TS2322: x\n"), 'npx tsc unknown compound'],
    ['npx tsc --noEmit | head; ls', ok("src/a.ts(3,1): error TS2322: Type 'a'\n"), 'npx tsc failed said'], ['npx tsc --noEmit | head; ls', ok('a.ts\n'), 'npx tsc unknown compound'],
    ['npm run lint | tail; ls', ok('✖ 3 problems (1 error, 2 warnings)\n'), 'npm run lint failed said'], ['npm run lint | tail; ls', ok('✖ 2 problems (0 errors, 2 warnings)\n'), 'npm run lint unknown compound'],
    ['npm run lint | tail; ls', ok('All checks passed!\n'), 'npm run lint unknown compound'], ['ruff check . | tail; ls', ok('All checks passed!\n'), 'ruff passed said'],
    // The exit code of the line is that of its last command, and of no other.
    ['cd app; npm run lint', ok(''), 'npm run lint passed last'], ['cd app\nnpm run lint # all\n', broke('', 2), 'npm run lint failed last 2'], ['cd app; npm test', broke(node(3, 0)), 'npm test failed printed [[3,0]] 1'],
    ['cd app; npm run lint; echo done', ok('done'), 'npm run lint unknown compound'], ['cd app; ls && npm run lint', broke('', 2), 'npm run lint unknown compound'], ['cd app; ls && npm run lint', ok(''), 'npm run lint passed last'],
    ['cd app; npm run lint | tail', ok(''), 'npm run lint unknown compound'], ['cd app; npm run lint || true', ok(''), 'npm run lint unknown compound'], ['cd app; npm run lint &', ok(''), 'npm run lint unknown compound'],
    ['set -e; ls x; npm run lint', broke('', 2), 'npm run lint unknown compound'], ['cd app || exit; npm run lint', ok(''), 'npm run lint unknown compound'], ['npm run lint; ls; npm run lint', ok(''), 'npm run lint unknown compound'],
    ['if true; then npm run lint; fi', ok(''), 'npm run lint unknown compound'], ['ls; ! npm run lint', ok(''), 'npm run lint unknown compound'], ['ls; npm run lint -- --help', ok(''), undefined],
    ['cd app; npm test', ok('No tests found\n'), 'npm test unknown notRun'],
    // A command that is only written about.
    ["cat > notes.md <<'E'\nrun it:\nnpm test\nE\ngit status", ok(''), undefined], ["python3 - <<'E'\nprint('x; npm test')\nE\nnode --test a | tail", ok(node(2, 0)), 'node --test passed printed [[2,0]]'],
    ["grep -n 'a|npm test|b' README.md", ok(''), undefined], ["bash <<'E'\nnpm test\nE", ok(node(2, 0)), 'npm test passed printed [[2,0]]'],
  ]) assert.deepEqual(await read(command, reply), rows[0] === undefined ? null : rows, command);
});

test('a failure among very many printed results is not lost', () => {
  const line = (passed, failed) => `test result: ${failed ? 'FAILED' : 'ok'}. ${passed} passed; ${failed} failed; 0 ignored`;
  const { testCounts, countsText } = history, runs = testCounts({ result: { stdout: [line(3, 2), ...Array(12).fill(line(4, 0))].join('\n'), stderr: '' } });
  assert.equal(runs.length, 8);assert.deepEqual([0, 1].map(at => runs.reduce((sum, run) => sum + run[at], 0)), [51, 2]);assert.ok(countsText(runs));
  // A number that was cut away stays unknown.
  assert.deepEqual(testCounts({ result: { stdout: ['ℹ pass 1', ...Array(9).fill('ℹ pass 2\nℹ fail 0')].join('\n'), stderr: '' } })[0], [5, null]);
});

test('the words beside a result say no more than what was printed', async () => {
  const { historyCheckRows } = await import('../plugins/agent-arbiter/hooks/history-view.js'), { setLanguage } = await import('../plugins/agent-arbiter/hooks/i18n.js');
  const h = new Proxy({}, { get: (_, type) => props => ({ type, props }) }), words = node => Array.isArray(node) ? node.flatMap(words) : typeof node === 'string' ? [node] : words(node?.props?.children ?? []);
  const show = (outcome, runs, more = {}) => words(historyCheckRows(h, [{ id: 'c', kind: 'test', label: 'npm test', outcome, reason: 'printed', ...(runs && { runs }), at: 0, attempts: 1, resolvedAt: null, ...more }], [])).join('|');
  assert.match(show('passed', [[5, 0]]), /Passed\|.*5 passed, 0 failed, as printed by/);assert.match(show('failed', [[5, 0]]), /but the test run itself failed/);
  assert.match(show('unknown', [[5, 0]]), /npm test · No failure shown\|.*does not confirm/);assert.match(show('unknown', [[5, 0]], { reason: 'doubted' }), /unconfirmed\|.*does not confirm/);
  assert.match(show('unknown', [[5, 0], [3, null]]), /unconfirmed/);assert.match(show('passed', null, { reason: 'last' }), /came last/);assert.match(show('failed', null, { reason: 'said' }), /printed this result itself/);
assert.match(show('unknown', [[5, null]]), /number of failures was cut/);
  const cut = show('unknown', [[null, 0]]);assert.match(cut, /\|0 failed, .*number that passed was cut/);assert.doesNotMatch(cut, /0 passed/);
  assert.match(show('failed', null, { reason: 'summary' }), /its run failed/);assert.match(show('unknown', null, { reason: 'compound', untold: true, attempts: 3 }), /3 runs.*no separate result/);
  setLanguage('vi');
  try { for (const [outcome, runs, more] of [['passed', null, { reason: 'last' }], ['passed', null, { reason: 'said' }], ['failed', [[5, 0]]], ['unknown', [[5, 0]]], ['unknown', [[null, 0]]], ['failed', null, { reason: 'summary' }], ['unknown', null, { reason: 'compound', untold: true, attempts: 3 }]]) assert.doesNotMatch(show(outcome, runs, more), /progress\.|[{}]|printed|runs/); }
  finally { setLanguage('en'); }
});

test('every reason a check can have is told in words, also one this version does not know',async()=>{
 const {readFile}=await import('node:fs/promises'),source=await readFile(new URL('../plugins/agent-arbiter/hooks/history.js',import.meta.url),'utf8');
 const reasons=new Set([...source.matchAll(/reason: '(\w+)'/g)].map(([,name])=>name));assert.ok(reasons.has('doubted') && reasons.has('said'));
 const {setLanguage,t:text}=await import('../plugins/agent-arbiter/hooks/i18n.js'),{historyCheckRows}=await import('../plugins/agent-arbiter/hooks/history-view.js');
 const h=Object.fromEntries(['Box','Text','Button'].map(type=>[type,props=>({type,props})]));
 try{for(const language of ['en','vi']){setLanguage(language);
  for(const reason of [...reasons,'chained','last','fromLater']){
   if(reason==='printed')continue;
   const drawn=JSON.stringify(historyCheckRows(h,[{id:'1',kind:'test',label:'npm test',outcome:'unknown',reason,at:1,attempts:1,resolvedAt:null}],[],'terminal'));
   assert.doesNotMatch(drawn,/checkReason/,language+' '+reason);
   if(reason==='fromLater')assert.ok(drawn.includes(text('progress.checkReason.legacy')));
  }
 }}finally{setLanguage('en');}
});
