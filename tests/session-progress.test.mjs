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
    ['npm test | tail', ok(good + 'Jest: "global" coverage threshold for lines (80%) not met: 40%'), 'npm test unknown printed [[5,0]]'],
    ['cargo test 2>&1 | tail -12', ok('test result: ok. 3 passed; 0 failed; 0 ignored\nerror: test failed, to rerun pass `--test it`'), 'cargo test failed printed [[3,0]]'],
    ['npm test | tail -2', ok('Test Suites: 1 failed, 1 total\nTests:       0 total'), 'npm test failed summary'],
    // The line about the files was cut away, or the output itself was.
    ['npm test | grep pass', ok('ℹ pass 5'), 'npm test unknown printed [[5,null]]'], ['npm test | grep Tests:', ok('Tests:       5 passed, 5 total'), 'npm test unknown printed [[5,0]]'], ['npm test | tail', ok(good), 'npm test passed printed [[5,0]]'],
    ['npm test | cat', ok('[4000 characters truncated]\n' + node(3, 0)), 'npm test unknown printed [[3,0]]'], ['npm test | cat', ok(node(3, 1) + 'x\n'.repeat(120000) + node(4, 0)), 'npm test unknown printed [[4,0]]'],
    // Whose numbers these are, nothing tells.
    ['go test ./...; npm test', ok('FAIL\n' + node(3, 0)), 'go test, npm test unknown printed [[3,0]]'], ['./run-tests.sh; npm test', ok(node(3, 0)), 'npm test unknown printed [[3,0]]'],
    ['npm test; npm test -- b', ok(node(3, 0)), 'npm test unknown printed [[3,0]]'], ['npm test && tsc --noEmit', broke(node(3, 0)), 'npm test unknown printed [[3,0]]', 'tsc unknown compound'],
    // Each check has its own entry.
    ['npm run lint; npm test', broke(node(3, 2)), 'npm test failed printed [[3,2]]', 'npm run lint unknown compound'], ['npm run lint && npm test', ok(node(3, 0)), 'npm test passed chained', 'npm run lint passed chained'],
    ['npm test 2>&1 | tail -5', ok(node(96, 0)), 'npm test passed printed [[96,0]]'], ['cd x; npm test || true', ok(node(3, 0)), 'npm test passed printed [[3,0]]'],
  ]) assert.deepEqual(await read(command, reply), rows, command);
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
  assert.match(show('unknown', [[5, 0]]), /does not confirm/);assert.match(show('unknown', [[5, null]]), /number of failures was cut/);
  const cut = show('unknown', [[null, 0]]);assert.match(cut, /\|0 failed, .*number that passed was cut/);assert.doesNotMatch(cut, /0 passed/);
  assert.match(show('failed', null, { reason: 'summary' }), /its run failed/);assert.match(show('unknown', null, { reason: 'compound', untold: true, attempts: 3 }), /3 runs.*no separate result/);
  setLanguage('vi');
  try { for (const [outcome, runs, more] of [['failed', [[5, 0]]], ['unknown', [[5, 0]]], ['unknown', [[null, 0]]], ['failed', null, { reason: 'summary' }], ['unknown', null, { reason: 'compound', untold: true, attempts: 3 }]]) assert.doesNotMatch(show(outcome, runs, more), /progress\.|[{}]|printed|runs/); }
  finally { setLanguage('en'); }
});
