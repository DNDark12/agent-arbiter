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
  const { chainedCheck } = history;
  for (const [command, kind] of [['cd /repo && npm test', 'test'], ['cd /repo && npm test 2>&1', 'test'], ['npm run lint && npm test > out.log', 'test'],
    ['npm test && claude plugin validate .', 'test'], ['claude plugin test plugins/a && git status', 'test'], ['git status && claude plugin validate .', 'lint'],
    ['A=1 npm test 2>&1\n', 'test']])
    assert.equal(chainedCheck(command), kind, command);
  for (const command of ['npm test | tail -5', 'npm test; echo done', 'npm test || true', 'npm test &', 'npm test & true && true', '! npm test && true', '(npm test) && true',
    'if npm test; then true; fi', 'exit 0 && npm test', 'exec true && npm test', 'command exit 0 && npm test', 'hash -p /bin/true npm && npm test', 'set -n && npm test', '"$X" && npm test', 'eval "exit 0" && npm test', 'npm test --help && true',
    'grep "a && npm test" notes.txt && true', "echo 'x' && echo npm test", 'cat <<EOF && true\nnpm test\nEOF', 'true\nnpm test', 'npm(){ :; } && npm test', '', undefined])
    assert.equal(chainedCheck(command), null, command);
  assert.equal(chainedCheck('cd app && npm test "$TEST_FLAGS"'), null, 'unresolved arguments can change what the test command does');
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
