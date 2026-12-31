// What happened in a session: the main agent and its descendants, read from evidence the ledger already
// holds (spawn requests and results, tool calls, turn ends, violations and
// judge reviews). Nothing here is written; it is a view.
import { roleOf } from './roles.js';
import { digest } from './ledger.js';
import { redact } from './privacy.js';
import { analyzeBash, andChain, lastChain, listedCommands, literalCommandWords } from './bash-risk.js';
import { RETENTION_DAYS } from './retention.js';

// A run with no recorded end this long after its last sign of life is not
// shown as running: its session most likely ended without saying so.
const STALE_MS = 30 * 60 * 1000;
const byTime = (left, right) => left.occurredAt - right.occurredAt || (left.id < right.id ? -1 : left.id > right.id ? 1 : 0);

const PACKAGE_TASK = /^(?:npm|pnpm|yarn|bun) (?:run )?(test|typecheck|check-types|type-check|lint|build)(?=[:\s]|$)/;
const CHECKS = [
  ['test', /^(?:(?:[\w./-]+\/)?(?:pytest|phpunit|pest)\b|(?:claude plugin test|node --test|php artisan test|go test|cargo test|composer test|make test)\b)/],
  ['typecheck', /^(?:(?:[\w./-]+\/)?tsc\b|(?:npx|pnpm exec|bunx) tsc\b)/],
  ['lint', /^(?:(?:[\w./-]+\/)?(?:eslint|ruff|phpstan)\b|(?:cargo clippy|claude plugin validate)\b)/],
  ['build', /^(?:go|cargo|make|dotnet) build\b/],
];

function describeCheck(text) {
  const task = PACKAGE_TASK.exec(text);
  if (/^npm (?:test:|(?:typecheck|type-check|check-types|build|lint)(?:[:\s]|$))/.test(text)) return null;
  if (task) return { kind: task[1].includes('type') ? 'typecheck' : task[1], label: task[0] };
  for (const [kind, pattern] of CHECKS) {
    const match = pattern.exec(text);
    if (match) return { kind, label: match[0].split(' ').map(word => word.split('/').at(-1)).join(' ') };
  }
  return null;
}

// Runners that start a check inside a container: the check is what follows them.
// An option that takes a separate value (docker exec -u www-data) is not unwrapped.
// Each option can be read only one way (its name starts after the dashes with a
// letter or digit), so an agent's long command cannot make the match backtrack.
const CONTAINER = /^(?:docker(?:-compose| compose) (?:exec|run)|docker exec)(?: --?[A-Za-z0-9][\w-]*(?:=\S*)?)* [\w.-]+ /;
// No check command is this long; longer parts are not read at all.
const MAX_PART = 1024;
const SAIL = /^(?:\.\/)?(?:vendor\/bin\/)?sail /;
const ENV = /^(?:[A-Za-z_]\w*=\S* )+/;

// The kind of check anywhere in a command, wrappers and chains included, for the
// judge's evidence only: which part's exit code the command returned is unknown.
export function checkKind(command) {
  const found = commandCheck(command);
  return found && !(found.words?.join(' ').length > MAX_PART) ? found.check.kind : null;
}

// Told only what it would do: help, a configuration, the names of the tests, a build of them that is not run.
const DESCRIBES = new Set(['--help', '--version', '--showConfig', '--listFilesOnly', '--init', '--listTests', '--list-tests', '--list', '--collect-only', '--co', '--no-run', '--print-config', '--dry-run']);
// The short ones mean this to one program only, which may stand behind a variable or a container.
const DESCRIBES_FOR = [[/^go$/, /^test$/, /^--?(?:c|n|list(?:=.*)?)$/], [/^make$/, /^/, /^(?:-n|--just-print|--recon)$/]];
const onlyDescribes = all => {
  // What follows -args is for the tests that Go runs.
  const words = all.includes('-args') ? all.slice(0, all.indexOf('-args')) : all;
  return words.some(word => DESCRIBES.has(word)) || DESCRIBES_FOR.some(([program, task, option]) => {
    const at = words.findIndex((word, index) => program.test(word) && task.test(words[index + 1] ?? ''));
    return at >= 0 && words.slice(at + 1).some(word => option.test(word));
  });
};
const joined = words => words.map(word => word.replace(/\s/g, '_') || '_').join(' ');

const MAX_COMMAND = 20000;
// The checks of a line such as cd app && npm test 2>&1, once the whole line succeeded, each with
// whether it is certain to have run; empty when that is not certain of any part.
function chainedParts(command, reply, chain = andChain) {
  if (typeof command !== 'string' || command.length > MAX_COMMAND) return [];
  const found = (chain(command) ?? []).filter(words => !onlyDescribes(words)).map(joined).filter(part => part.length <= MAX_PART)
    .map(part => ({ part, check: checkPart(part) })).filter(({ check }) => check);
  if (!found.length) return [];
  // The output is read once for all of them: a line can hold very many.
  const shown = shownBy(reply), several = found.filter(({ check }) => check.kind === 'test').length > 1;
  return found.map(({ part, check }) => ({ ...check, ran: !foundNothing(part, check.kind, shown, { several }) }));
}
// The kinds of check that such a line ran and passed.
export const chainedChecks = (command, reply) => [...new Set(chainedParts(command, reply).filter(check => check.ran).map(check => check.kind))];

// npm and pnpm pass over a script that is not there without a word when asked to: --if-present.
const PACKAGE_SCRIPT = /(?:^| )(?:npm|pnpm) (?:run )?([\w:.-]+)((?: .*)?)$/;
function optionalScript(part) {
  const [, script, rest] = PACKAGE_SCRIPT.exec(part) ?? [];
  const [options] = rest?.split(' -- ') ?? [];
  return script && / --if-present(?:=true)?(?= |$)/.test(options) ? { script, silent: / (?:-s|--silent|--loglevel[= ]silent)(?= |$)/.test(options) } : null;
}
// They name the script they start: > name@1.0.0 test. A package may have no name or version.
const startedScripts = output => new Set(output.split('\n').flatMap(raw => {
  const words = raw.length > MAX_LINE ? [] : plainLine(raw).split(' ');
  return words[0] === '>' ? words.slice(1, 3) : [];
}));
const shownBy = reply => ({ ...readOutput(reply), started: startedScripts(outputOf(reply)), empty: !outputOf(reply).trim() });
// Whether a check that ended without an error leaves open that it ran at all: a script that may be
// missing and did not show, or a test runner that found no test to run.
// alone: nothing else in the command can have printed. Told to be silent, npm does not name the script,
// and prints nothing at all about one that is missing. several: another test command may have run the tests that show.
function foundNothing(part, kind, { idle, ran, started, empty }, { alone = false, several = false } = {}) {
  const optional = optionalScript(part), tests = kind === 'test';
  return tests && idle || Boolean(optional) && !(tests && ran && !several) && !started.has(optional.script) && !(alone && optional.silent && !empty);
}

// What test runners printed about their own runs, as [passed, failed] pairs with null for a
// number not shown. A pipe to tail or grep hides the exit status of a test but leaves this
// line. It is text the command printed, so it is evidence of a result and no proof of one.
const MAX_RUNS = 8, MAX_OUTPUT = 200000, MAX_LINE = 300;
const ITEMS = String.raw`(\d+ [a-z]+(?:, \d+ [a-z]+)*)`;
const PYTEST = new RegExp(`^(?:=+ )?${ITEMS} in \\d[\\d.]*s\\b`);
// A test file that did not load, a snapshot, a crash: no test that was counted failed, yet the run did.
// The first four name a test that failed, in the words of node --test, TAP, Bun and Go. The heading "failing tests:"
// of node --test says nothing: it also stands over tests marked todo, which fail no run.
const RUN_FAILED = /^(?:✖ .+ \(\d[\d.]*m?s\)$|not ok \d+ (?!.*# (?:TODO|SKIP)\b)|\(fail\) .+ \[\d[\d.]*m?s\]$|--- FAIL: |(?:Test Suites:|Test Files|Snapshots:)\s.*\b[1-9]\d* failed\b|Errors\s+[1-9]\d* errors?$|error: (?:test failed|\d+ targets? failed)\b|(?:npm (?:ERR!|error) )?(?:Test failed\b|Lifecycle script `test\S*` failed))/;
const TROUBLE = /^(?:FAIL(?:ED)?\b|--- FAIL|error:|npm (?:ERR!|error)\b|ELIFECYCLE)|threshold.* not met|does not meet|didn't exit successfully|exit(?:ed)?(?: with)? (?:code|status):? [1-9]|Segmentation fault|\btruncated\b.*\]/;
const counted = (text, word) => Number(new RegExp(`\\b(\\d+) ${word}\\b`).exec(text)?.[1] ?? 0);
const labelled = (text, word) => Number(new RegExp(`\\b${word}: (\\d+)`).exec(text)?.[1] ?? 0);
// No test at all, in the words of Jest, Vitest, Pest and PHPUnit, of Go for one package, and of Mocha, unittest,
// RSpec and Deno, whose numbers are not read otherwise. Then the same five when a test did run.
const NO_TESTS = /^(?:INFO\s+)?No tests? (?:files? )?(?:found|executed)\b|\[no test(?:s to run| files)\]$|^(?:0 passing\b|Ran 0 tests in\b|0 examples, 0 failures\b|ok \| 0 passed\b)/;
const TESTS_RAN = /^ok\s+(?!\|)\S+\s.*(?<!\[no tests to run\])$|^(?:[1-9]\d* passing\b|Ran [1-9]\d* tests? in\b|[1-9]\d* examples?, \d+ failures?\b|ok \| [1-9]\d* passed\b)/;
// The same of other runners, so that one that found nothing does not speak for another that ran: Playwright, AVA, dotnet,
// Maven, XCTest and Karma; then ExUnit, minitest and Jasmine; CTest; Cypress.
const OTHERS_RAN = new RegExp([String.raw`(?:^|[^\d.])[1-9]\d* (?:(?:tests?|specs?|scenarios?|checks?) )?(?:passed|passing|pass|succeeded)\b`,
  String.raw`\b(?:passed|tests run|total tests|executed):? +[1-9]\d*\b`, String.raw`(?:^|[^\d.])[1-9]\d* (?:tests?|specs?|runs?), \d+ (?:failures?|assertions)\b`,
  String.raw`\btests passed, \d+ tests failed out of [1-9]`, String.raw`\ball specs passed\b`].join('|'), 'i');
export const testCounts = reply => readOutput(reply).runs;
function outputOf(reply) {
  const result = reply?.result;
  const output = typeof result === 'string' ? result : typeof result?.stdout === 'string' ? `${result.stdout}\n${result.stderr ?? ''}` : reply?.text;
  return typeof output === 'string' ? output : '';
}
const plainLine = raw => raw.replace(/\x1b\[[0-9;]*m/g, '').trim();
// failed: it also printed that the run failed as a whole. doubt: something is wrong or missing in what is shown.
// idle: it printed that no test ran, and nothing that is shown says one did. printers: for each result, also those that
// are added up in runs, in whose words it is and its numbers.
function readOutput(reply) {
  const output = outputOf(reply), runs = [], printers = [];
  const add = (printer, passed, broken) => { const run = [passed, broken]; runs.push(run); printers.push([printer, run]); };
  const one = (printer, kind, number) => {
    const last = runs.at(-1);
    if (kind === 'pass') add(printer, number, null);
    else if (kind === 'cancelled') { if (number && last) last[1] = (last[1] ?? 0) + number; }
    else if (last && last[1] === null) last[1] = number;
    else add(printer, null, number);
  };
  let failed = false, doubt = output.length > MAX_OUTPUT, files = false, none = false, ran = false;
  for (const raw of output.slice(-MAX_OUTPUT).split('\n')) {
    // A failure in the middle of a line, or in one too long to read, is not taken for a result, yet speaks against a pass.
    if (raw.slice(0, Math.max(0, raw.search(/[ℹ#] fail [1-9]/))).trim()) doubt = true;
    if (raw.length > MAX_LINE) continue;
    const line = plainLine(raw);
    let match;
    if (NO_TESTS.test(line)) none = true;
    if (TESTS_RAN.test(line) || OTHERS_RAN.test(line)) ran = true;
    if (RUN_FAILED.test(line)) failed = true;
    if (TROUBLE.test(line)) doubt = true;
    if (/^(?:Test Suites:|Test Files)\s/.test(line)) files = true;
    // node --test and Bun print one number a line, the passed ones first. An agent may have put its lines in one.
    if (/^(?:\d+:)?\s*[ℹ#] (?:.* )?pass \d+\b.*[ℹ#] fail \d/.test(line)) for (const [, kind, number] of line.matchAll(/[ℹ#] (pass|fail|cancelled) (\d+)\b/g)) one('node', kind, Number(number));
    else if ((match = /^(?:[ℹ#] (pass|fail|cancelled) (\d+)|(\d+) (pass|fail))$/.exec(line))) {
      one(match[1] ? 'node' : 'bun', match[1] ?? match[4], Number(match[2] ?? match[3]));
    // Pest, Jest and Vitest; pytest; Cargo.
    } else if ((match = /^Tests:?\s+(\d+ (?:passed|failed|skipped|todo|risky|warnings?|incomplete|deprecated)\b.*)$/.exec(line) ?? PYTEST.exec(line) ??
        /^test result: (?:ok|FAILED)\. (\d+ passed; \d+ failed;)/.exec(line))) {
      // Jest and Vitest name the files that did not load on a line of their own.
      if (/ total$| \(\d+\)$/.test(line)) { if (!files) doubt = true; files = false; }
      if (/^\d+ (?:skipped|todo|deselected)(?:, \d+ (?:skipped|todo|deselected|warnings?))*(?: \(|$)/.test(match[1])) none = true;
      else if (/\d (?:passed|failed|errors?)\b/.test(match[1])) add(line.startsWith('test result:') ? 'cargo' : !/^Tests/.test(line) ? 'pytest' : /\bassertions?\)/.test(line) ? 'pest' : 'jest',
        counted(match[1], 'passed'), counted(match[1], 'failed') + counted(match[1], 'errors?'));
    } else if ((match = /^OK \((\d+) tests?, \d+ assertions?\)/.exec(line))) add('phpunit', Number(match[1]), 0);
    else if ((match = /^Tests: (\d+), Assertions: \d+/.exec(line))) {
      const failed = labelled(line, 'Failures') + labelled(line, 'Errors');
      add('phpunit', Math.max(0, Number(match[1]) - failed - labelled(line, 'Skipped') - labelled(line, 'Incomplete')), failed);
    }
  }
  // Of too many, the first are added up: a failure among them still counts.
  if (runs.length > MAX_RUNS) {
    const first = runs.splice(0, runs.length - MAX_RUNS + 1), sum = at => first.reduce((total, run) => total + (run[at] ?? 0), 0);
    runs.unshift([first.every(run => run[0] === null) ? null : sum(0), sum(1) || (first.some(run => run[1] === null) ? null : 0)]);
  }
  // What was cut off may have been a test that ran.
  const whole = output.length <= MAX_OUTPUT && !reply?.result?.persistedOutputPath && !/\btruncated\b.*\]/.test(output);
  const idle = whole && !ran && (runs.length ? runs.every(([passed, broken]) => passed === 0 && !broken) : none);
  return { runs, printers, failed, doubt, idle, ran: ran || runs.some(([passed, broken]) => passed || broken) };
}

// The pairs in words, or '' when they are not such pairs, as in a damaged record.
export function countsText(runs) {
  const number = value => value === null || Number.isSafeInteger(value) && value >= 0;
  if (!Array.isArray(runs) || !runs.length || runs.length > MAX_RUNS ||
    !runs.every(run => Array.isArray(run) && run.length === 2 && run.every(number) && run.some(value => value !== null))) return '';
  return runs.map(([passed, failed]) => [passed === null ? '' : passed + ' passed', failed === null ? '' : failed + ' failed'].filter(Boolean).join(', ')).join('; ');
}

// Each literal word stays one word: whitespace inside a quoted argument must not
// read as a separate command, as in B="x npm test " true.
function commandCheck(command) {
  const text = typeof command === 'string' ? command.trim() : '';
  const words = text.length <= 4096 ? literalCommandWords(text) : null;
  if (words && onlyDescribes(words)) return null;
  const check = words ? checkPart(joined(words)) : findCheck(text);
  return check && { check, words };
}

function checkPart(part) {
  let text = part.trim().replace(/\s+/g, ' ').replace(ENV, '');
  const sail = SAIL.test(text);
  if (sail) {
    text = text.replace(SAIL, '');
    if (/^(?:php )?(?:artisan )?test\b/.test(text)) return { kind: 'test', label: 'sail test' };
  }
  const container = CONTAINER.test(text);
  if (container) text = text.replace(CONTAINER, '').replace(ENV, '');
  const check = describeCheck(text);
  return check && { ...check, label: (sail ? 'sail ' : container ? 'Docker · ' : '') + check.label };
}

const PARTS = /&&|\|\||[;|\n]/;
// A shell that reads its commands from a heredoc.
const FED = /(?:^|[\s/])(?:ba|z|da|k)?sh\b[^\n|;&]*<<|(?:^|[\s/])(?:ssh|docker|su)\s[^\n|;&]*<<|<<[^\n]*\|\s*(?:ssh\s|(?:(?:sudo|docker|podman|kubectl|env)\s[^\n|]*[\s/]|[\w./]*\/)?(?:ba|z|da|k)?sh(?=\s|$))/;
// A loop or a function in such a text.
const REPEATS = /(?:^|[\s;])(?:for|while|until)\s[^\n]*(?:;|\n)\s*do\s|(?:^|[\s;])(?:function\s+[\w-]+|[\w-]+\s*\(\s*\))\s*\{/;
// The commands of a longer one, each with the check it is, if any, and the files it shows (see shownFiles).
function commandParts(command) {
  if (typeof command !== 'string') return [];
  const text = command.length > MAX_COMMAND || FED.test(command), again = text && REPEATS.test(command), written = new Set();
  // After a cd, dir/x.log can be the x.log that was written there.
  let went = false;
  const own = file => written.has(file) || went && [...written].some(name => /^\0?\w/.test(name) && file.endsWith('/' + name.replace('\0', '')));
  const parts = text ? command.split(PARTS).map(part => ({ text: part.trim(), words: null, repeated: again })) :
    listedCommands(command).map(item => ({ ...item, text: joined(item.words) }));
  return parts.map(part => {
    const all = part.words ?? part.text.split(/\s+/), first = all.findIndex(word => !/^[A-Za-z_]\w*\+?=/.test(word)), words = first < 0 ? [] : all.slice(first);
    const same = words[0] === 'cd' ? [...written].filter(file => /^\w/.test(file)) : [], files = shownFiles(words, part.piped, own);
    if (words[0] === 'cd') {
      went = true;
      // The same name now stands for another file.
      for (const file of same) { written.delete(file); written.add('\0' + file); }
    }
    for (const file of [...part.wrote ?? [], ...(words[0] === 'rm' || words[0] === 'tee' && !words.some(word => /^(?:-[a-z]*a|--append)/.test(word)) ? words.slice(1) : [])]) written.add(file);
    return { ...part, own: words, files, check: part.text.length > MAX_PART || part.words && onlyDescribes(part.words) ? null : checkPart(part.text) };
  });
}
// The files a command prints from that no command of the line wrote, or null when it only passes on what those printed.
// '' stands for one whose name is not known.
const READERS = new Set(['cat', 'tail', 'head', 'less', 'more', 'nl', 'sort', 'uniq', 'cut', 'grep', 'egrep', 'fgrep', 'rg', 'sed', 'awk']);
function shownFiles([name, ...args], piped, own) {
  if (!READERS.has(name)) return null;
  const files = args.filter((word, index) => !/^-/.test(word) && word !== '/dev/null' && !(/^\d+$/.test(word) && /^-/.test(args[index - 1] ?? '')));
  // The first word of these is what they look for or do.
  if (/^(?:[ef]?grep|rg|sed|awk)$/.test(name) && !args.some(word => /^(?:-[A-Za-z]*[ef]|--(?:regexp|expression|file)(?:=.*)?)$/.test(word))) files.shift();
  const foreign = files.length ? files.filter(file => !own(file)) : piped ? [] : [''];
  return foreign.length ? foreign : null;
}
const findCheck = command => commandParts(command).find(part => part.check)?.check ?? null;

export async function verificationCheck(command, scope) {
  const found = commandCheck(command);
  if (!found) return null;
  const { check, words } = found;
  // Keep the existing fingerprints for plain commands. For quoted arguments,
  // hash the decoded words so whitespace within an argument remains significant.
  const plain = words?.every(word => /^[\w./=:@,%+-]+$/.test(word));
  const identity = plain ? words.join(' ') : words;
  return { ...check, key: words ? await digest(JSON.stringify([scope, identity])) : null };
}

// command: as it was called, to tell a check that found nothing to run from one that passed.
export function verificationResult(check, reply, command = '') {
  const result = reply?.result;
  if (result?.interrupted) return { outcome: 'unknown', reason: 'interrupted' };
  if (result?.timedOutAfterMs) return { outcome: 'unknown', reason: 'timedOut' };
  if (result?.backgroundTaskId) return { outcome: 'unknown', reason: 'background' };
  if (!check.key) return { outcome: 'unknown', reason: 'compound' };
  if (!result) return { outcome: 'unknown', reason: 'unreported' };
  const nothing = () => check.kind !== undefined && foundNothing(joined(literalCommandWords(command.trim()) ?? []), check.kind, shownBy(reply), { alone: true });
  if (Number.isInteger(result.exitCode)) {
    if (result.exitCode !== 0) return { outcome: 'failed', exitCode: result.exitCode };
    return reply.isError ? { outcome: 'unknown', reason: 'toolError' } : nothing() ? { outcome: 'unknown', reason: 'notRun' } : { outcome: 'passed', exitCode: 0 };
  }
  if (reply.isError) {
    const message = typeof result === 'string' ? result : reply.text;
    const code = typeof message === 'string' ? /^(?:Error: )?Exit code ([1-9]\d{0,2})\b/i.exec(message.trimStart().slice(0, 80)) : null;
    return code ? { outcome: 'failed', exitCode: Number(code[1]) } : { outcome: 'unknown', reason: 'toolError' };
  }
  return result.interrupted === false && typeof result.stdout === 'string' && typeof result.stderr === 'string'
    ? nothing() ? { outcome: 'unknown', reason: 'notRun' } : { outcome: 'passed' } : { outcome: 'unknown', reason: 'unreported' };
}

// What the history shows of the checks in a longer command, whose exit code belongs to all of it: a line joined by
// && that succeeded ran each of its parts, a check that came last has the exit code of the line, and otherwise what
// the checks printed tells. runs: the numbers of the test runners.
export function combinedResults(check, command, reply) {
  const parts = commandParts(command), found = parts.filter(part => part.check), tests = found.filter(part => part.check.kind === 'test');
  const others = new Map(found.filter(part => part.check.kind !== 'test').map(part => [part.check.label, part.check]));
  // Which of several test commands printed a number cannot be told, so they are one entry.
  const all = [...(tests.length ? [{ kind: 'test', label: [...new Set(tests.map(part => part.check.label))].slice(0, 4).join(', ') }] : []), ...others.values()].slice(0, 6);
  const { outcome: whole, exitCode } = verificationResult({ key: true }, reply), chained = whole === 'passed' ? chainedParts(command, reply) : [];
  const last = chained.length || typeof command !== 'string' || command.length > MAX_COMMAND ? null : lastChain(command);
  const ended = last && whole === 'passed' ? chainedParts(command, reply, () => last) : [];
  const belongs = (kind, label) => part => part.kind === kind && (kind === 'test' || part.label === label);
  // What stands in quotes, such as a title or a script for node -p, names no program.
  const named = part => part.words ? part.words.filter(word => !/[\s(){}"'|]/.test(word)).join(' ') : part.text;
  const ranAlone = !parts.some(part => !part.check && !QUIET.test(part.text) && RUNNER.test(named(part)));
  // foreign: a file from before is shown, which may hold the numbers of an earlier run.
  const foreign = parts.some(part => !part.check && part.files?.some(file => LOGGED.test(file) && !SOURCE.test(file))), alone = ranAlone && !foreign;
  // The shell gave up before the end of the line, so its exit code is not that of the last command.
  const gaveUp = whole === 'failed' && typeof command === 'string' && (/(?:^|[\s;])set\s+-\w*e|\$\{\w+:?\?/.test(command) || /^(?:\(eval\)|zsh|bash)\S*: (?!command )\S+ not found$/m.test(outputOf(reply).slice(0, 2000)));
  // The tests come first. Those that passed did not end on what a tool they started found wrong.
  let passed = false;
  return (all.length ? all : [check]).map(({ kind, label }) => {
    const own = found.filter(part => belongs(kind, label)(part.check)), repeated = own.some(part => part.repeated), others = parts.filter(part => !own.includes(part));
    const told = () => {
      for (const [list, reason] of [[chained, 'chained'], [ended, 'last']]) {
        // Of the parts one entry stands for: every one of them ran, or none did.
        const run = list.filter(belongs(kind, label));
        if (!run.length || run.length < own.length) continue;
        if (kind === 'test') {
          const { runs, printers, failed } = readOutput(reply);
          // Something else in the line may have run tests too, and these failed: whose they are cannot be told.
          if (reason === 'last' && !ranAlone && (failed || runs.some(([, broken]) => broken))) return { outcome: 'unknown', reason: 'doubted', ...(runs.length && { runs }) };
          // One of them ran no test, though another did.
          if (run.length > 1 && run.some(part => part.ran) && run.every(part => printerOf(part.label)) && printers.some(([printer, [passed, broken]]) => printer !== 'cargo' && passed === 0 && !broken)) continue;
        }
        if (run.every(part => part.ran)) return { outcome: 'passed', reason };
        if (!run.some(part => part.ran)) return { outcome: 'unknown', reason: 'notRun' };
      }
      // One of those it stands for came last and failed.
      const lastFailed = whole === 'failed' && !gaveUp && last?.length > 0 && last.every(words => !onlyDescribes(words) && belongs(kind, label)(checkPart(joined(words)) ?? {}));
      const printed = kind === 'test' ? printedResult(command, reply, whole, { alone, foreign, labels: own.map(part => part.check.label), repeated }) : saidResult(label, kind, reply, repeated ? Infinity : own.length, others, passed);
      // The line failed, and not by another check that came last: that may have been a test which printed no number.
      if (kind === 'test' && whole === 'failed' && !lastFailed && printed.outcome === 'unknown' && printed.runs && !((checkPart(joined(last?.at(-1) ?? [])) ?? { kind }).kind !== kind)) return { ...printed, reason: 'doubted' };
      return lastFailed && printed.outcome !== 'failed' ? { outcome: 'failed', reason: printed.runs ? 'printed' : 'last', exitCode, ...(printed.runs && { runs: printed.runs }) } : printed;
    };
    const result = told();
    if (kind === 'test') passed = result.outcome === 'passed';
    return { kind, label, key: null, ...result };
  });
}
// The words in which a tool other than a test runner says how it ended, by the end of its label. One without the
// first says nothing when all is well.
const SAID = [
  ['lint', /plugin validate$/, /^✔ Validation passed\b/, /^[✘✖] Validation failed\b/],
  ['lint', /eslint$/, null, /^✖ \d+ problems? \([1-9]\d* errors?\b/],
  ['lint', /ruff$/, /^All checks passed!$/, /^Found [1-9]\d* errors?\b(?!.*\b0 remaining\b)/],
  ['lint', /phpstan$/, /^\[OK\] No errors$/, /^\[ERROR\] Found [1-9]\d* errors?\b/],
  ['lint', /clippy$/, null, /^error: could not compile\b/],
  ['typecheck', /tsc$/, null, /(?:^|: )error TS\d+:|^Found [1-9]\d* errors?\b/],
  ['build', /cargo build$/, null, /^error: could not compile\b/],
  ['build', /make build$/, null, /^make: \*\*\* /],
];
const PASSED = 2, FAILED = 3;
// The label without the container it ran in.
const bare = label => label.replace(/^(?:Docker · |sail (?!test$))/, '');
// A script such as npm run lint may start any of the tools of its kind, and a build often checks first.
const STARTS = { lint: ['lint', 'typecheck'], typecheck: ['typecheck'], build: ['build', 'lint', 'typecheck'], test: ['lint', 'typecheck', 'build'] };
const isScript = label => PACKAGE_TASK.test(bare(label)) || /^(?:make|composer) /.test(bare(label));
// Commands that print nothing of what a check says, whatever they are given, and those of git that start no hook either.
const SILENT = new Set(['cd', 'pushd', 'popd', 'pwd', 'true', 'false', ':', 'ls', 'wc', 'rm', 'mkdir', 'rmdir', 'cp', 'mv', 'ln', 'touch', 'chmod', 'export', 'set', 'unset', 'local', 'declare', 'read', 'sleep',
  'date', 'exit', 'return', 'break', 'continue', 'test', '[', '[[', 'tr', 'tee', 'kill', 'wait', 'which', 'type']);
const SILENT_GIT = /^git (?:-C \S+ )?(?:status|add|rev-parse|branch|remote|fetch|ls-files|diff (?:\S+ )*--(?:stat|shortstat|name-only|name-status|quiet)\b)/;
// Files that hold a program, not what one printed.
const SOURCE = /\.(?:[cm]?[jt]sx?|vue|py|rb|php|go|rs|java|kt|swift|cs|[ch](?:pp)?|s?css|html|sh)$/;
// Words that only claude plugin validate uses: another command shows them from a file that holds what it printed.
const VALIDATED = /^[✔✘✖] Validation (?:passed|failed)\b/;
// Whether this other command may have printed the line, which says how a check ended.
// reread: a command of the line shows a file that the line wrote.
function maySay({ check, own, files, wrote }, line, at, reread) {
  // What goes to a file is not in the output.
  if (!reread && own.length && own[0] !== 'tee' && wrote?.some(file => !/^(?:\d+|-|\/dev\/.*)$/.test(file))) return false;
  if (VALIDATED.test(line) && (check ? check.kind !== 'lint' : !['echo', 'printf'].includes(own[0]))) return files?.some(file => LOGGED.test(file)) ?? false;
  if (!check) {
    if (!own[0] || SILENT.has(own[0]) || own[0] === 'sed' && own.some(word => /^(?:-[nErsuz]*i|--in-place)/.test(word))) return false;
    if (READERS.has(own[0])) return files?.some(file => !SOURCE.test(file)) ?? false;
    if (/^(?:source|\.) \S*(?:activate|nvm\.sh)$/.test(own.join(' '))) return false;
    return own[0] === 'echo' || own[0] === 'printf' ? own.slice(1).join(' ').includes(line) : !SILENT_GIT.test(own.join(' '));
  }
  if (/^make: /.test(line)) return /^make /.test(bare(check.label));
  if (/^error: could not compile\b/.test(line) && /^cargo /.test(bare(check.label))) return true;
  return SAID.some(tool => (isScript(check.label) ? STARTS[check.kind].includes(tool[0]) : tool[1].test(check.label)) && tool[at]?.test(line));
}
// count: how many commands have this label. others: the other commands. What one of them may have printed says nothing.
// passed: the tests among them did.
function saidResult(label, kind, reply, count, others, passed) {
  const script = isScript(label), tools = SAID.filter(([of, name]) => of === kind && (script || name.test(label)));
  const lines = tools.length ? outputOf(reply).slice(-MAX_OUTPUT).split('\n').filter(line => line.length <= MAX_LINE).map(plainLine) : [];
  const reread = others.some(part => READERS.has(part.own[0]) && !part.piped && part.files === null);
  const said = at => tools.map(tool => tool[at] ? lines.filter(line => tool[at].test(line)) : []), own = at => said(at).map(found => found.filter(line => !others.some(part => !(passed && at === FAILED && part.check?.kind === 'test') && maySay(part, line, at, reread))));
  if (own(FAILED).some(found => found.length)) return { outcome: 'failed', reason: 'said' };
  return !script && !said(FAILED).some(found => found.length) && own(PASSED).some(found => found.length >= count) ? { outcome: 'passed', reason: 'said' } : { outcome: 'unknown', reason: 'compound' };
}
// Another program that may run tests as well, and those that only pass on what others print.
const RUNNER = /(?:^|[\s/:._-])(?:tests?|specs?|e2e|jest|vitest|mocha|ava|jasmine|karma|cypress|playwright|tox|nox|rspec|ctest|coverage|verify)(?=$|[\s:._-])/;
const QUIET = /^(?:cd|echo|printf|export|set|sleep|true|ls|wc|tail|head|e?grep|rg|sed|awk|tee|cat|sort|uniq|cut|tr|rm|mkdir|cp|mv|git|gh|jq|curl)(?:\s|$)/;
// The runners that print one result each, by the end of their label, in whose words it is. Cargo prints one for every part of a
// project, Go none that is read. Any other, such as npm test, may print any number of any kind.
const PRINTERS = [[/node --test$/, 'node'], [/(?:claude plugin|^bun) test$/, 'bun'], [/pytest$/, 'pytest'], [/phpunit$/, 'phpunit'], [/(?:pest|artisan test|sail test)$/, 'pest'], [/cargo test$/, 'cargo'], [/go test$/, 'go']];
const printerOf = label => PRINTERS.find(([name]) => name.test(label))?.[1];
// A file by whose name it may hold what an earlier run printed.
const LOGGED = /\.(?:log|out|txt|tap)\b|(?:^|[/._-])(?:output|results?)(?=$|[/._-])/i;
// Whether each of several test commands is certain to have printed a result of its own, of at least one test.
function eachPrinted(labels, results) {
  const wanted = labels.map(printerOf), printers = results.map(([printer]) => printer), times = (list, printer) => list.filter(item => item === printer).length;
  const some = printer => results[printer === 'cargo' ? 'some' : 'every'](([name, [passed]]) => name === printer ? passed > 0 : printer !== 'cargo');
  return !wanted.includes(undefined) && printers.every(printer => wanted.includes(printer)) && wanted.every(some) &&
    wanted.every(printer => printer === 'cargo' ? times(wanted, printer) === 1 && printers.includes(printer) : times(printers, printer) === times(wanted, printer));
}
// alone: no other program in the command may have printed these numbers. foreign: a file from before may hold them. labels: those of the test commands it holds;
// repeated: one of them in a loop.
function printedResult(command, reply, whole, { alone, foreign, labels, repeated }) {
  const count = labels.length, { runs, printers, failed, doubt } = readOutput(reply), sum = at => runs.reduce((total, run) => total + (run[at] ?? 0), 0);
  if (!runs.length) return failed ? foreign ? { outcome: 'unknown', reason: 'doubted' } : { outcome: 'failed', reason: 'summary' } : { outcome: 'unknown', reason: 'compound' };
  // The exit code is that of the tests when they came last and did run.
  const last = whole === 'failed' && alone && count === 1 && checkPart(joined(andChain(command)?.at(-1) ?? []))?.kind === 'test';
  if (foreign && !last && (sum(1) || failed)) return { outcome: 'unknown', reason: 'doubted', runs };
  if (sum(1) || failed || last) return { outcome: 'failed', reason: 'printed', runs };
  // A number that was not shown may be a failure nobody sees, and a run that printed none may have stopped before
  // it could. One command may print several, as for the packages of a project.
  const every = alone && !repeated && (count === 1 || eachPrinted(labels, printers)) && sum(0) > 0 && runs.every(run => run[1] !== null);
  return { outcome: whole === 'passed' && every && !doubt ? 'passed' : 'unknown', reason: doubt ? 'doubted' : 'printed', runs };
}

export const verificationOutcome = (check, reply) => verificationResult(check, reply).outcome;

export function verificationHistory(events) {
  const checks = new Map();
  for (const event of events) {
    if (event.kind !== 'progress.check' || !event.data) continue;
    const { kind, key, outcome, label, reason, exitCode, runs } = event.data;
    if (!CHECKS.some(([name]) => name === kind) || !['passed', 'failed', 'unknown'].includes(outcome)) continue;
    // Old events recorded only the check kind. Summarize those observations
    // without implying they were retries of the same command.
    const legacy = !key && !label && !reason && outcome === 'unknown';
    const id = key ? JSON.stringify([event.agentId ?? null, key]) :
      legacy ? JSON.stringify(['legacy', event.agentId ?? null, kind]) :
      // Runs that tell nothing are one row with their number, not a page of them.
      outcome === 'unknown' && !countsText(runs) ? JSON.stringify(['untold', event.agentId ?? null, kind, label ?? null, reason ?? null]) : event.id;
    const earlier = checks.get(id), at = event.occurredAt, untold = !key && !legacy && id !== event.id;
    checks.set(id, { id: earlier?.id ?? event.id, kind, key, outcome, label: label ?? earlier?.label,
      reason, exitCode, ...(countsText(runs) && { runs }), at, agentId: event.agentId ?? null, legacy, untold, attempts: (earlier?.attempts ?? 0) + 1,
      previousOutcome: earlier?.outcome ?? null, previousAt: earlier?.at ?? null,
      lastKnownOutcome: earlier?.outcome !== 'unknown' ? earlier?.outcome : earlier.lastKnownOutcome,
      lastKnownAt: earlier?.outcome !== 'unknown' ? earlier?.at : earlier.lastKnownAt,
      resolvedAt: outcome === 'passed' && earlier && earlier.outcome !== 'passed' ? at : null });
  }
  // What tells nothing stands below what has a result.
  return [...checks.values()].sort((left, right) => Number(left.untold) - Number(right.untold) || right.at - left.at);
}

function mergedIntervals(intervals) {
  const merged = [];
  for (const [start, end] of intervals.filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a).sort((a, b) => a[0] - b[0])) {
    const tail = merged.at(-1);
    if (tail && start <= tail[1]) tail[1] = Math.max(tail[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

// What Arbiter or the person settles about a session later is no activity in it.
const later = kind => /^(?:rule|judge|discipline\.released|lessons)(?:\.|$)/.test(kind);
// The events a session is timed by: all of them when it holds nothing else.
function activityOf(events) {
  const own = events.filter(event => !later(event.kind));
  return own.length ? own : events;
}

export function sessionMetrics(events) {
  if (!events.length) return null;
  const turns = events.filter(event => event.kind === 'turn.complete');
  const measured = turns.filter(event => Number.isFinite(event.data.durationMs) && event.data.durationMs >= 0);
  const spans = mergedIntervals(measured.map(({ occurredAt, data }) => [occurredAt - data.durationMs, occurredAt]));
  const waits = mergedIntervals(events.filter(event => event.kind === 'progress.wait').map(({ data }) => [data.startedAt, data.endedAt]));
  const waitMs = waits.reduce((sum, [start, end]) => sum + end - start, 0);
  let workMs = 0, waitIndex = 0;
  for (const [start, end] of spans) {
    workMs += end - start;
    while (waits[waitIndex]?.[1] <= start) waitIndex++;
    for (let index = waitIndex; index < waits.length && waits[index][0] < end; index++) {
      workMs -= Math.min(end, waits[index][1]) - Math.max(start, waits[index][0]);
    }
  }
  function total(keys) {
    const reported = turns.flatMap(({ data }) => keys.map(key => data.usage?.[key]).filter(value => Number.isFinite(value) && value >= 0));
    return reported.length ? reported.reduce((sum, value) => sum + value, 0) : null;
  }
  const active = activityOf(events);
  return { elapsedMs: active.at(-1).occurredAt - active[0].occurredAt, workMs: spans.length ? workMs : null,
    waitMs: waits.length || events[0].data.progress === 1 ? waitMs : null,
    input: total(['input_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens']),
    cached: total(['cache_read_input_tokens']), output: total(['output_tokens']),
    partial: events[0].data.progress !== 1 || measured.length !== turns.length ||
      turns.some(({ data }) => !Number.isFinite(data.usage?.input_tokens) || !Number.isFinite(data.usage?.output_tokens)) };
}

// The programs a call may be named after. Whatever else stands where a program could, such as the value
// of an option or a word to match, may be a secret, so no other name is kept.
const PROGRAMS = new Set(('ack ag ansible ansible-playbook apk apt apt-get artisan awk aws az base64 bash bat bazel biome black brew bun bunx bundle bzip2 cargo cat chgrp chmod chown ' +
  'claude clang clear cmake cmp codex column comm composer copilot corepack cp crontab curl cut cypress dart dash date dd deno df diff dig dirname basename docker docker-compose dotnet du echo ' +
  'egrep env esbuild eslint expect expr fd ffmpeg ffprobe fgrep file find flake8 flutter fold gcc gcloud gem gh git gitleaks glab go golangci-lint gofmt gradle gradlew grep gunzip gzip head helm heroku hexdump ' +
  'hostname htop http iconv id identify ifconfig install java javac jest join jq just kill killall kotlinc ktlint kubectl launchctl less ln ls lsof magick make md5 md5sum mise mkdir mkfifo mktemp mocha more mv mvn mvnw ' +
  'mypy mysql mysqldump nc netstat next nginx nice ninja nl node nohup npm npx nslookup nuxt nvm open openssl osascript oxlint pandoc paste patch pbcopy pbpaste perl pest pg_dump pg_restore pgrep php phpstan phpunit ' +
  'pint ping pip pip3 pipenv pkill plutil playwright pnpm pnpx podman poetry prettier printenv printf prisma ps psql pwd pylint pytest python python3 qlmanage rake readlink realpath redis-cli rev rg rmdir rm rollup rsync ' +
  'rspec rtk rubocop ruby ruff rustc rustfmt rustup scp screen sed seq sh sha256sum shasum shellcheck shfmt sips sleep sort source split sqlite3 ssh ssh-keygen stat strings stylelint sudo supabase svn swift swiftlint ' +
  'swift-format sw_vers sync systemctl tac tail tar tee terraform test time timeout tmux tofu top touch tr tree truncate ts-node tsc tsx turbo uname uniq unlink unzip uptime uv uvx vercel vi vim vite vitest vue-tsc ' +
  'watch watchman wc webpack wget which who whoami wrangler xargs xcodebuild xcrun xxd yamllint yarn yes yq zip zsh zstd').split(' '));
// How many programs of one command are named, and how much of a command is read for them.
const MAX_NAMES = 12, MAX_READ = 4000;
const programOf = command => {
  const name = command.split(/\s/, 1)[0].split('/').at(-1);
  return PROGRAMS.has(name) ? name : null;
};
// What a call of a general tool was for, by name: the programs a shell command runs, the skill, the agent.
export function calledNames(e) {
  if (e.tool === 'Bash' && typeof e.command === 'string') {
    return [...new Set(analyzeBash(e.command.slice(0, MAX_READ)).commands.map(programOf).filter(Boolean))].slice(0, MAX_NAMES);
  }
  const name = e.tool === 'Skill' ? e.skill : e.tool === 'Agent' ? e.subagent_type : null;
  // A file is named by its path, which says more than what was called.
  return typeof name === 'string' && /^\w(?:[\w:./-]{0,99})$/.test(name) && !/\.\.|^[a-z]:[\\/]|\.md$/i.test(name) ? [redact(name)] : [];
}
const NAMED_TOOLS = new Set(['Bash', 'Skill', 'Agent']);
const byCount = (left, right) => right.count - left.count || (left.name < right.name ? -1 : 1);
// background: the call left something running, and nothing says how that ended.
const OUTCOMES = { completed: 'ok', error: 'failed', exception: 'failed', failed: 'failed', denied: 'denied', stopped: 'stopped', background: 'background' };
// Each tool with how its calls ended, the most used first. names: what they were for, where that was
// recorded; unnamed: the calls that do not say.
function toolUse(calls, statuses) {
  const tools = new Map();
  for (const { data } of calls) {
    const tool = typeof data.tool === 'string' ? data.tool : '?', status = data.toolCallId ? statuses.get(data.toolCallId) : null;
    if (!tools.has(tool)) tools.set(tool, { name: tool, count: 0, ok: 0, failed: 0, denied: 0, stopped: 0, background: 0, open: 0, unnamed: 0, names: new Map() });
    const item = tools.get(tool);
    item.count += 1;
    item[OUTCOMES[status] ?? 'open'] += 1;
    if (!NAMED_TOOLS.has(tool)) continue;
    // Records of 1.7.14 and earlier hold only the first program of a command.
    const names = Array.isArray(data.names) ? data.names : [typeof data.command === 'string' ? programOf(data.command) : null].filter(Boolean);
    if (!names.length) item.unnamed += 1;
    for (const name of names) item.names.set(name, (item.names.get(name) ?? 0) + 1);
  }
  return [...tools.values()].sort(byCount).map(({ name: tool, names, ...counts }) =>
    ({ tool, ...counts, names: [...names].map(([name, count]) => ({ name, count })).sort(byCount) }));
}

// One model can be named with a date or a context size after it.
const modelKey = model => model.replace(/\[[^\]]*\]$/, '').replace(/-\d{8}$/, '');
const MAIN_WORK = new Set(['tool.request', 'spawn.request', 'spawn.result', 'turn.complete']);

// The main thread cut where its model changes, oldest first, and the period of each of its
// events. A turn's model is the one its completion names. A turn still open has currentModel
// when the caller knows it, or else the last model recorded.
function mainPeriods(main, currentModel) {
  const models = new Map(main.filter(event => event.kind === 'turn.complete' && event.data.turnId)
    .map(event => [event.data.turnId, event.data.model ?? null]));
  const latest = main.findLast(event => MAIN_WORK.has(event.kind) && event.data.turnId)?.data.turnId;
  if (currentModel && latest && !models.has(latest)) models.set(latest, currentModel);
  // A spawn names no turn: it belongs to the turn of what follows it.
  const turns = new Map();
  let turn = null;
  for (let index = main.length - 1; index >= 0; index--) {
    const { kind, data } = main[index];
    if (kind === 'session.start') turn = null;
    if (!MAIN_WORK.has(kind)) continue;
    if (kind === 'turn.complete') turn = { id: data.turnId ?? null, model: data.model ?? null };
    else if (data.turnId && data.turnId !== turn?.id) turn = { id: data.turnId, model: models.get(data.turnId) ?? null };
    turns.set(main[index], turn);
  }
  const periods = [], periodOf = new Map();
  let known = null, open = null;
  for (const event of main) {
    if (event.kind === 'session.start') { known = event.data.model ?? known; open = null; }
    if (!MAIN_WORK.has(event.kind)) continue;
    const own = turns.get(event) ?? open, model = own?.model ?? known, last = periods.at(-1);
    open = event.kind === 'turn.complete' ? null : own;
    known = model;
    if (!last || (last.model && model && modelKey(last.model) !== modelKey(model))) periods.push({ model, turns: 0, calls: 0 });
    else last.model ??= model;
    const period = periods.at(-1);
    if (event.kind === 'turn.complete') period.turns += 1;
    if (event.kind === 'tool.request') period.calls += 1;
    periodOf.set(event, periods.length - 1);
  }
  return { periods: periods.length ? periods : [{ model: currentModel ?? known, turns: 0, calls: 0 }], periodOf };
}

// discipline: the reduced discipline state (or null); reviews: reduceReviews output.
// currentModel: the main agent's model now, for the session that is open.
export function sessionTimeline(events, projectId, sessionId, { discipline = null, reviews = [], now = Date.now(), includeProgress = true, currentModel = null, runningAgents = new Set() } = {}) {
  const list = (Array.isArray(events) ? events : []).filter(event => event?.projectId === projectId && event.sessionId === sessionId && event.data).sort(byTime);
  if (!list.length) return null;
  const requests = new Map(list.filter(event => event.kind === 'spawn.request').map(event => [event.data.spawnAttemptId, event]));
  const spawns = new Map(), byAgent = new Map();
  for (const event of list) {
    if (!byAgent.has(event.agentId)) byAgent.set(event.agentId, []);
    byAgent.get(event.agentId).push(event);
    const child = event.data.childAgentId;
    if (event.kind === 'spawn.result' && event.data.status === 'started' && typeof child === 'string') {
      spawns.set(child, { first: spawns.get(child)?.first ?? event, latest: event });
    }
  }
  const { periods, periodOf } = mainPeriods(byAgent.get(null) ?? [], currentModel);
  // A process records its start: what it had not seen working was left behind by the one before.
  const restarted = list.findLast(event => event.kind === 'session.start')?.occurredAt ?? 0;
  const working=new Set(runningAgents);
  for(const agentId of working){
    const parent=spawns.get(agentId)?.first.agentId;
    if(parent)working.add(parent);
  }
  // Each launch has its own outcome, even when a resumed agent reuses the same task ID.
  const ended = new Map(list.filter(event => event.kind === 'tool.background').map(event => [event.data.toolCallId, event.data.status]));
  const statuses = new Map(list.filter(event => event.kind === 'tool.result' && event.data.toolCallId)
    .map(({ data }) => {
      if (data.background) return [data.toolCallId, ended.get(data.toolCallId) ?? 'background'];
      const failed = data.tool === 'Bash' && data.status === 'completed' && Number.isInteger(data.exitCode) && data.exitCode !== 0;
      return [data.toolCallId, failed ? 'error' : data.status];
    }));
  const agents = [...spawns].map(([agentId, { first, latest }]) => {
    const own = byAgent.get(agentId) ?? [], request = requests.get(first.data.spawnAttemptId);
    const lastStart = requests.get(latest.data.spawnAttemptId)?.occurredAt ?? latest.occurredAt;
    const last = own.findLast(event => event.kind === 'turn.complete' && event.occurredAt >= lastStart);
    // An agent of a team goes on in another turn when it gets a message: one that works again is not done.
    const end = last && own.some(event => event.kind === 'tool.request' && event.occurredAt > last.occurredAt) ? null : last;
    const calls = own.filter(event => event.kind === 'tool.request');
    const name = first.data.citizen?.name ?? request?.data.agentType ?? 'agent';
    const violations = (discipline?.violations ?? []).filter(record => record.sessionId === sessionId && record.agentId === agentId);
    const agentReviews = reviews.filter(item => item.sessionId === sessionId && item.agentId === agentId);
    const review = agentReviews.findLast(item => !item.plaintiff && (!end?.data.turnId || item.turnId === end.data.turnId))
      ?? agentReviews.findLast(item => !item.plaintiff && (!end?.data.turnId || !item.turnId)) ?? null;
    const startedAt = request?.occurredAt ?? first.occurredAt, lastSeen = Math.max(own.at(-1)?.occurredAt ?? 0, latest.occurredAt);
    const status = end ? (end.data.isAborted || (end.data.reason && end.data.reason !== 'answer') ? 'stopped' : 'done')
      : working.has(agentId) || lastSeen >= restarted && now - lastSeen < STALE_MS ? 'running' : 'unfinished';
    return {
      agentId, parentAgentId: request && request.agentId !== first.agentId ? undefined : first.agentId,
      period: periodOf.get(request ?? first) ?? null,
      // A resume without a description of its own goes on with the first task.
      task: requests.get(latest.data.spawnAttemptId)?.data.task ?? request?.data.task ?? null,
      name, startedAt, endedAt: end?.occurredAt ?? null, status,
      model: end?.data.model ?? latest.data.citizen?.resolvedModel ?? first.data.citizen?.resolvedModel ?? null,
      role: first.data.profile?.runRole ?? roleOf(name), difficulty: first.data.profile?.difficulty ?? null,
      durationMs: Number.isFinite(end?.data.durationMs) ? end.data.durationMs : end ? end.occurredAt - startedAt : null,
      calls: calls.length, tools: toolUse(calls, statuses),
      toolDetailsMayBePruned: now - startedAt > RETENTION_DAYS * 86400_000,
      files: [...new Set(calls.map(event => event.data.file?.path).filter(path => typeof path === 'string'))].length,
      violations: violations.map(record => ({ id: record.id, sanction: record.sanction, status: record.status, ruleIds: record.ruleIds ?? [] })),
      detained: violations.some(record => record.sanction === 'detain' && record.status === 'active'),
      quality: review?.disputed ? null : review?.quality ?? null, withdrawn: Boolean(review?.disputed && review.quality !== null), reviewId: review?.id ?? agentReviews.at(-1)?.id ?? null,
      findings: [...(review ? [review] : []), ...agentReviews.filter(item => item.plaintiff)].flatMap(item =>
        item.findings.filter(finding => ['open', 'confirmed'].includes(finding.state)).map(finding => ({ ref: finding.ref, state: finding.state, severity: finding.severity, claim: finding.claim }))),
    };
  });
  const active = activityOf(list), pruned = list[0].occurredAt < now - RETENTION_DAYS * 86400_000;
  let metrics = includeProgress ? sessionMetrics(list) : null;
  // Times measured over what was kept would pass for those of the whole session.
  if (metrics && pruned) metrics = { ...metrics, elapsedMs: metrics.elapsedMs || null, waitMs: metrics.waitMs || null, partial: true };
  return {
    sessionId, startedAt: active[0].occurredAt, endedAt: active.at(-1).occurredAt,
    periods, agents, pruned,
    ...(includeProgress ? { metrics, checks: verificationHistory(list) } : {}),
  };
}

// Parent rows precede their descendants; the UI can repeat the ancestors when
// a page starts in the middle of a branch. Unlinked records get their own root.
// periods: the main agent's, one tree each, the newest first like the agents in it; among several, one
// without agents keeps a row.
export function agentTreeRows(agents, periods = []) {
  const ordered = [...agents].sort((left, right) => right.startedAt - left.startedAt);
  const ids = new Set(ordered.map(agent => agent.agentId)), children = new Map(), missing = [];
  for (const agent of ordered) {
    const parent = agent.parentAgentId;
    if (parent !== null && (!ids.has(parent) || parent === agent.agentId)) missing.push(agent);
    else {
      if (!children.has(parent)) children.set(parent, []);
      children.get(parent).push(agent);
    }
  }
  const rows = [], visited = new Set();
  const visit = (siblings, ancestors, group, period = null) => {
    siblings.forEach((agent, index) => {
      if (visited.has(agent.agentId)) return;
      visited.add(agent.agentId);
      const row = { agent, ancestors, group, period, nextSibling: index < siblings.length - 1 };
      rows.push(row);
      const descendants = (children.get(agent.agentId) ?? []).filter(child => !visited.has(child.agentId));
      visit(descendants, [...ancestors, row], group, period);
    });
  };
  const roots = children.get(null) ?? [];
  for (let period = Math.max(1, periods.length) - 1; period >= 0; period--) {
    const own = roots.filter(agent => (agent.period ?? 0) === period);
    if (own.length) visit(own, [], 'main', period);
    else if (periods.length > 1) rows.push({ agent: null, ancestors: [], group: 'main', period, nextSibling: false });
  }
  visit(missing, [], 'missing');
  // A malformed cycle has no recorded root. Show it after the known branches.
  visit(ordered.filter(agent => !visited.has(agent.agentId)), [], 'missing');
  return rows;
}

// The project's sessions, newest first, with how many agents each sent.
export function recentSessions(events, projectId, limit = 20, now = Date.now()) {
  const sessions = new Map();
  for (const event of Array.isArray(events) ? events : []) {
    if (event?.projectId !== projectId || typeof event.sessionId !== 'string') continue;
    const entry = sessions.get(event.sessionId) ?? { sessionId: event.sessionId, startedAt: event.occurredAt, endedAt: event.occurredAt, agentIds: new Set(), calls: 0, settled: true };
    if (later(event.kind) && !entry.settled) continue;
    if (!later(event.kind) && entry.settled) Object.assign(entry, { settled: false, startedAt: event.occurredAt, endedAt: event.occurredAt });
    entry.startedAt = Math.min(entry.startedAt, event.occurredAt);
    entry.endedAt = Math.max(entry.endedAt, event.occurredAt);
    if (event.kind === 'spawn.result' && event.data?.status === 'started' && typeof event.data.childAgentId === 'string') entry.agentIds.add(event.data.childAgentId);
    if (event.kind === 'tool.request') entry.calls += 1;
    sessions.set(event.sessionId, entry);
  }
  // pruned: routine records of this age may be gone, so the calls are only those still kept.
  return [...sessions.values()].sort((left, right) => right.endedAt - left.endedAt).slice(0, limit)
    .map(({ agentIds, settled: _, ...session }) => ({ ...session, agents: agentIds.size,
      pruned: session.startedAt < now - RETENTION_DAYS * 86400_000 }));
}

const SESSION_ID = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;
const TITLE_TAIL_BYTES = 64 * 1024;
const TITLE_MAX_BYTES = 4 * TITLE_TAIL_BYTES;

// Read only title records from the host's local transcript directory. Keep
// names in the panel's memory; never copy transcript content into the ledger.
export async function readSessionTitles($, ctx, sessions) {
  const titles = new Map();
  if (!SESSION_ID.test(ctx.sessionId)) return titles;
  let directory;
  try {
    const { transcriptPath } = await $.session.info();
    const suffix = `/${ctx.sessionId}.jsonl`;
    if (!transcriptPath?.endsWith(suffix)) return titles;
    directory = transcriptPath.slice(0, -suffix.length);
    const projectDirectory = directory.slice(ctx.configRoot.length + '/projects/'.length);
    if (!directory.startsWith(ctx.configRoot + '/projects/') || !projectDirectory ||
        projectDirectory === '.' || projectDirectory === '..' || projectDirectory.includes('/')) return titles;
  } catch { return titles; }
  await Promise.all(sessions.map(async ({ sessionId }) => {
    if (!SESSION_ID.test(sessionId)) return;
    try {
      const path = `${directory}/${sessionId}.jsonl`;
      const info = await $.fs.stat(path, { resolve: true });
      if (info.kind !== 'file' || info.isLink || info.realPath !== path || !Number.isSafeInteger(info.size) || info.size <= 0) return;
      let generated;
      // A long tool result can push the latest title outside the usual tail.
      // Read farther back only for the open thread and keep the read bounded.
      const lengths = sessionId === ctx.sessionId && info.size > TITLE_TAIL_BYTES
        ? [TITLE_TAIL_BYTES, TITLE_MAX_BYTES] : [TITLE_TAIL_BYTES];
      for (const length of lengths) {
        const offset = Math.max(0, info.size - length);
        const tail = await $.fs.read(path, { offset, length });
        const lines = tail.split('\n');
        if (offset) lines.shift();
        for (const line of lines.reverse()) {
          if (!line.includes('"custom-title"') && !line.includes('"ai-title"')) continue;
          let row;
          try { row = JSON.parse(line); } catch { continue; }
          if (row?.sessionId !== sessionId) continue;
          const title = row.type === 'custom-title' ? row.customTitle : row.type === 'ai-title' ? row.aiTitle : null;
          if (typeof title !== 'string' || !title.trim()) continue;
          const label = [...redact(title).replace(/[\p{Cc}\p{Cf}]+/gu, ' ').trim()].slice(0, 120).join('');
          if (!label) continue;
          if (row.type === 'custom-title') { titles.set(sessionId, label); return; }
          generated ??= label;
        }
        if (!offset) break;
      }
      if (generated) titles.set(sessionId, generated);
    } catch { /* Use the recorded start time if metadata is unavailable. */ }
  }));
  return titles;
}

export { durationText } from './clock.js';
