// Hooks execute in a restricted runtime: keep path operations pure and POSIX.
// Device files a redirect may target without writing a file. /dev/stdout,
// /dev/stderr and /dev/fd/N are left out: they may point at any open file.
const DEVICE_SINKS = /^\/dev\/(?:null|tty)$/;
const basename = path => path.split('/').at(-1);
const isAbsolute = path => path.startsWith('/');
function resolve(base, path) {
  const parts = (isAbsolute(path) ? path : `${base}/${path}`).split('/');
  const result = [];
  for (const part of parts) {
    if (!part || part === '.') continue;
    if (part === '..') result.pop();
    else result.push(part);
  }
  return `/${result.join('/')}`;
}

// A bounded literal recognizer for approval hints, not a shell interpreter or
// security boundary. Unknown syntax is reported for observation, never a risk.
const VARIABLE = /\$(?:([A-Za-z_]\w*)|\{([A-Za-z_]\w*)\})/y;
// Where the $( that opens at start ends. A parenthesis in quotes, a comment or a heredoc's
// text, as in a commit message, does not count. Where one of those does not end, or they
// nest too deep, every parenthesis counts, so as little as possible is left unread.
function substitutionEnd(command, start) {
  const end = quotedEnd(command, start, 0);
  if (end >= 0) return end;
  for (let i = start, depth = 0; i < command.length; i++) {
    if (command[i] === '(') depth++;
    if (command[i] === ')' && --depth === 0) return i;
  }
  return command.length - 1;
}
function quotedEnd(command, start, level) {
  if (level > 32) return -1;
  let depth = 0;
  const heredocs = [];
  for (let i = start; i < command.length; i++) {
    const char = command[i];
    if (char === '\\') i++;
    else if (char === "'") { i = command.indexOf("'", i + 1); if (i < 0) return -1; }
    else if (char === '"') {
      for (i++; command[i] !== '"'; i++) {
        if (i >= command.length) return -1;
        if (command[i] === '\\') i++;
        else if (command.startsWith('$(', i)) { i = quotedEnd(command, i + 1, level + 1); if (i < 0) return -1; }
      }
    } else if (char === '#' && /[\s;&|()]/.test(command[i - 1])) { i = command.indexOf('\n', i) - 1; if (i < 0) return -1; }
    else if (command.startsWith('<<<', i)) i += 2;
    else if (command.startsWith('<<', i)) {
      const mark = /^<<(-?)[^\S\n]*(?:'([^'\n]*)'|"([^"\n]*)"|\\?([\w.-]+))/.exec(command.slice(i, i + 200));
      if (!mark) return -1;
      heredocs.push({ stripTabs: mark[1] === '-', delimiter: mark[2] ?? mark[3] ?? mark[4] }); i += mark[0].length - 1;
    } else if (char === '\n') {
      for (const { stripTabs, delimiter } of heredocs.splice(0)) {
        for (let next = i + 1; ; ) {
          const end = command.indexOf('\n', next);
          if (end < 0) return -1;
          const line = command.slice(next, end);
          if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) { i = end; break; }
          next = end + 1;
        }
      }
    } else if (char === '(') depth++;
    else if (char === ')' && --depth === 0) return i;
  }
  return -1;
}
// What the shell only compares: [[ a > b ]] and (( a > b )) write no file. The length of
// such a test at the start of text, or 0. (( … )) can also open two subshells, so its
// contents must read as arithmetic.
function comparison(text) {
  if (text.startsWith('[[')) {
    const test = /^\[\[\s[^\n;#]*?\s\]\](?=[\s;&|)]|$)/.exec(text)?.[0] ?? '';
    // <( … ) runs a command, also here.
    return /[<>]\(/.test(test) ? 0 : test.length;
  }
  const inner = /^\(\(([^\n'"`\\()]*)\)\)/.exec(text)?.[1];
  return inner !== undefined && !/[\w\])}]\s+[\w$({[]|[<>]\s*[/~.&]/.test(inner) ? inner.length + 4 : 0;
}

function lex(command) {
  const tokens = [];
  let value = '', active = false, literal = true, unknown = false, quote = null;
  // refs: what only the shell can fill in, in order: a plain variable by its name, ~ for
  // the home folder, null for the rest. opaque: at least one is null. glob: an unquoted wildcard.
  let refs = [], glob = false, opaque = false;
  // braces: where an unquoted { , or } stands in the word. compared: how far a test runs.
  let braces = [], compared = 0;
  const heredocs = [];
  const skipHeredocs = position => {
    for (const { delimiter, stripTabs } of heredocs.splice(0)) {
      let found = false;
      while (position < command.length) {
        const end = command.indexOf('\n', position);
        const line = command.slice(position, end < 0 ? command.length : end);
        position = end < 0 ? command.length : end + 1;
        if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) { found = true; break; }
      }
      if (!found) unknown = true;
    }
    return position - 1;
  };
  const flush = () => {
    if (active) {
      if (tokens.at(-1)?.type === 'redirect' && /^\d*<<-?$/.test(tokens.at(-1).value)) {
        heredocs.push({ delimiter: value, stripTabs: tokens.at(-1).value.endsWith('-') });
        unknown = true;
      }
      const word = { type: 'word', value, literal, ...(refs.length ? { refs } : {}), ...(glob ? { glob } : {}), ...(opaque ? { opaque } : {}) };
      // The shell does not split the target of a redirect or an assignment this way.
      tokens.push(...tokens.at(-1)?.type === 'redirect' || assignment(word) ? [word] : alternatives(word, braces));
    }
    value = ''; active = false; literal = true; refs = []; glob = false; opaque = false; braces = [];
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote === "'") {
      if (char === "'") quote = null;
      else value += char;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      const next = command[i + 1];
      if (next === '\n') { i++; continue; }
      if (next != null && (!quote || /["\\$`]/.test(next))) { value += next; active = true; i++; continue; }
      if (next == null) unknown = true;
      value += char; active = true; continue;
    }
    if (char === '"') { active = true; quote = quote === '"' ? null : '"'; continue; }
    if (!quote && char === "'") { active = true; quote = "'"; continue; }
    if (char === '$' || char === '`') {
      VARIABLE.lastIndex = i;
      const variable = VARIABLE.exec(command);
      const start = value.length;
      if (!variable) opaque = true;
      active = true; literal = false; unknown = true; value += char;
      // Keep substitutions opaque so their content never becomes a literal
      // neighboring command. Deliberately do not evaluate/expand substitutions.
      if (char === '`') {
        while (++i < command.length) { value += command[i]; if (command[i] === '`') break; }
      } else if (command[i + 1] === '(') {
        const end = substitutionEnd(command, i + 1);
        value += command.slice(i + 1, end + 1); i = end;
      } else if (command[i + 1] === '{') {
        value += command[++i];
        let depth = 1;
        while (++i < command.length) {
          value += command[i];
          if (command[i] === '{') depth++;
          if (command[i] === '}' && --depth === 0) break;
        }
      }
      refs.push(variable ? { name: variable[1] ?? variable[2], start, end: start + variable[0].length, ...(quote !== '"' && { bare: true }) } : { name: null, start, end: value.length });
      continue;
    }
    if (quote) { value += char; continue; }
    if (/\s/.test(char)) {
      flush();
      if (char === '\n') {
        tokens.push({ type: 'separator', value: '\n' });
        if (heredocs.length) i = skipHeredocs(i + 1);
      }
      continue;
    }
    if (char === '#' && !active) {
      while (i < command.length && command[i] !== '\n') i++;
      if (i < command.length) {
        tokens.push({ type: 'separator', value: '\n' });
        if (heredocs.length) i = skipHeredocs(i + 1);
      }
      continue;
    }
    if (i >= compared && !active && (command.startsWith('[[', i) || command.startsWith('((', i)) && startsCommand(tokens))
      compared = i + comparison(command.slice(i, i + 2000));
    const redirect = i >= compared && command.slice(i).match(/^(?:\d+)?(?:&>>|&>|>>|>\||>&|<>|>|<<<|<<-?|<&|<)/);
    if (redirect && (!active || !/^\d/.test(redirect[0]))) {
      flush(); tokens.push({ type: 'redirect', value: redirect[0] }); i += redirect[0].length - 1; continue;
    }
    if (';&|()'.includes(char)) {
      flush();
      const pair = command.slice(i, i + 2);
      const operator = ['&&', '||', ';;'].includes(pair) ? pair : char;
      if (operator.length === 2) i++;
      if (['(', ')', ';;'].includes(operator)) unknown = true;
      tokens.push({ type: 'separator', value: operator }); continue;
    }
    if ('{,}'.includes(char)) braces.push(value.length);
    active = true; value += char;
    if ('*?['.includes(char)) { literal = false; unknown = true; glob = true; }
    if (char === '~' && (value.length === 1 || /^\w+=~$/.test(value))) {
      const home = /^(?:[/\s;&|)]|$)/.test(command.slice(i + 1));
      refs.push({ name: home ? '~' : null, start: value.length - 1, end: value.length });
      literal = false; unknown = true; if (!home) opaque = true;
    }
  }
  if (quote) unknown = true;
  flush();
  return { tokens, unknown };
}

export function literalCommandWords(command) {
  const { tokens, unknown } = lex(command);
  return !unknown && tokens.length && tokens.every(token => token.type === 'word' && token.literal)
    ? tokens.map(token => token.value) : null;
}

// The commands of a line joined only by &&, each as its words, or null. When such a line
// succeeds every command in it ran and succeeded. One that can end or change the shell
// itself, such as exit, proves nothing about those after it.
const SHELL_CONTROL = new Set(['exit', 'exec', 'return', 'eval', 'source', '.', 'trap', 'alias', 'set', 'shopt', 'enable', 'kill', 'command', 'builtin', 'hash']);
export function andChain(command) {
  const { tokens, unknown } = lex(command.trim());
  if (unknown || tokens.some(token => token.type === 'word' && !token.literal)) return null;
  // The shell reads on past the line breaks that follow &&.
  let open = false;
  const segments = split(tokens.filter(({ type, value }) => {
    if (open && type === 'separator' && value === '\n') return false;
    open = type === 'separator' && value === '&&';
    return true;
  }));
  const certain = segments.every(({ words, end }, index) => {
    const first = words.find(word => !assignment(word));
    return end === (index === segments.length - 1 ? '\n' : '&&') &&
      (first ? !KEYWORDS.has(first.value) && !SHELL_CONTROL.has(basename(first.value)) : words.length > 0);
  });
  return certain ? segments.map(({ words }) => words.map(word => word.value)) : null;
}

const assignment = word => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value);
// Whether the next word begins a command, or the arithmetic of a for loop.
function startsCommand(tokens) {
  let i = tokens.length - 1;
  while (tokens[i]?.type === 'word' && KEYWORDS.has(tokens[i].value) && tokens[i].literal) i--;
  return i < 0 || tokens[i].type === 'separator';
}
// The words the shell makes of a{b,c}d. marks: the unquoted braces and commas of the word.
// Too many of them cannot be followed one by one: the word counts as unread.
function alternatives(word, marks) {
  const budget = { left: MAX_COMMANDS, whole: word.value };
  return spread(word, marks, budget) ?? [{ ...word, literal: false, opaque: true, refs: [{ name: null, start: 0, end: word.value.length }] }];
}
function spread(word, marks, budget) {
  const text = word.value, opened = [];
  let group = null;
  for (const at of marks) {
    if (text[at] === '{') opened.push({ at, commas: [] });
    else if (text[at] === ',') opened.at(-1)?.commas.push(at);
    else {
      const last = opened.pop();
      if (last?.commas.length && !group) group = { ...last, end: at };
      // The outermost pair splits first.
      else if (last?.commas.length && last.at < group.at) group = { ...last, end: at };
    }
  }
  if (!group) {
    if (--budget.left < 0) return null;
    // {~/a,b}: the shell reads a ~ that now begins the word as a home folder.
    if (budget.left === MAX_COMMANDS - 1 && word.value === budget.whole || !text.startsWith('~') || word.refs?.some(ref => ref.start === 0)) return [word];
    const own = /^~(?:\/|$)/.test(text);
    return [{ ...word, literal: false, refs: [{ name: own ? '~' : null, start: 0, end: 1 }, ...word.refs ?? []], ...(!own && { opaque: true }) }];
  }
  if (marks.length > 256) return null;
  const cuts = [group.at, ...group.commas, group.end], found = [];
  const part = (from, to, offset) => ({ refs: (word.refs ?? []).filter(ref => ref.start >= from && ref.end <= to).map(ref => ({ ...ref, start: ref.start + offset, end: ref.end + offset })),
    marks: marks.filter(at => at >= from && at < to).map(at => at + offset) });
  for (let i = 0; i + 1 < cuts.length; i++) {
    const from = cuts[i] + 1, to = cuts[i + 1], before = part(0, group.at, 0), chosen = part(from, to, group.at - from);
    const after = part(group.end + 1, text.length, group.at + to - from - group.end - 1);
    const refs = [...before.refs, ...chosen.refs, ...after.refs], value = text.slice(0, group.at) + text.slice(from, to) + text.slice(group.end + 1);
    const words = spread({ ...word, value, refs: refs.length ? refs : undefined }, [...before.marks, ...chosen.marks, ...after.marks], budget);
    if (!words) return null;
    found.push(...words);
  }
  return found;
}
const ordinary = new Set(['pwd', 'ls', 'cat', 'rg', 'grep', 'find', 'head', 'tail', 'sed', 'awk', 'printf', 'echo',
  'true', 'false', 'test', '[', 'wc', 'sort', 'uniq', 'cut', 'date', 'sleep', 'mkdir', 'rmdir', 'chmod', 'chown',
  'node', 'npx', 'tsx', 'tsc', 'make', 'curl', 'wget', 'docker', 'go', 'cargo', 'pytest']);

// Prefix commands that run the rest of their line as another command.
const PREFIXES = ['env', 'sudo', 'doas', 'command', 'exec', 'nohup', 'time', 'nice', 'timeout', 'stdbuf'];
const ELEVATE = new Set(['sudo', 'doas']);
// Fetch from the network; piped into an interpreter, what they fetch runs as code.
const DOWNLOADERS = new Set(['curl', 'wget', 'fetch', 'http', 'https', 'xh']);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'perl', 'ruby', 'php']);
const CODE_FLAGS = new Set(['-c', '-e', '-m', '-r', '-p', '-E', '--eval', '--print', '--run']);
const any = (words, list) => words.some(word => list.includes(word));
// Tools that publish a package or deploy, by name: given the words that are not options and all words.
const PUBLISH = {
  cargo: w => w[0] === 'publish', gem: w => w[0] === 'push', twine: w => w[0] === 'upload',
  poetry: w => w[0] === 'publish', uv: w => w[0] === 'publish', flit: w => w[0] === 'publish', hatch: w => w[0] === 'publish',
  dotnet: w => w[0] === 'nuget' && w[1] === 'push', gh: w => w[0] === 'release' && any([w[1]], ['create', 'upload', 'edit', 'delete']),
  terraform: w => any([w[0]], ['apply', 'destroy', 'import']), tofu: w => any([w[0]], ['apply', 'destroy', 'import']),
  pulumi: w => any([w[0]], ['up', 'update', 'destroy']), cdk: w => any([w[0]], ['deploy', 'destroy']),
  serverless: w => any([w[0]], ['deploy', 'remove']), sls: w => any([w[0]], ['deploy', 'remove']),
  kubectl: w => any(w, ['apply', 'create', 'delete', 'replace', 'patch', 'scale', 'rollout', 'drain', 'edit']),
  helm: w => any(w, ['install', 'upgrade', 'uninstall', 'rollback']),
  vercel: (w, all) => any(all, ['--prod', '--production']) || w[0] === 'promote',
  netlify: (w, all) => w[0] === 'deploy' && any(all, ['--prod', '--production']),
  fly: w => w[0] === 'deploy', flyctl: w => w[0] === 'deploy', firebase: w => w[0] === 'deploy',
  wrangler: w => any([w[0]], ['deploy', 'publish']), kamal: w => any([w[0]], ['deploy', 'rollback', 'remove']),
  cap: w => w.includes('deploy'), eb: w => w[0] === 'deploy', gcloud: w => w.includes('deploy'),
};
// Tools that add or remove dependencies, by name: the packages named, [] for none, null for no change.
const after = (w, count) => w.slice(count);
const PACKAGES = {
  cargo: w => any([w[0]], ['add', 'remove', 'rm']) ? after(w, 1) : null,
  poetry: w => any([w[0]], ['add', 'remove']) ? after(w, 1) : null,
  uv: w => any([w[0]], ['add', 'remove']) ? after(w, 1) : w[0] === 'pip' && any([w[1]], ['install', 'uninstall']) && w.length > 2 ? after(w, 2) : null,
  pipenv: w => any([w[0]], ['install', 'uninstall']) && w.length > 1 ? after(w, 1) : null,
  bundle: w => any([w[0]], ['add', 'remove']) ? after(w, 1) : null,
  go: w => w[0] === 'get' && w.length > 1 ? after(w, 1) : null,
  dotnet: w => any([w[0]], ['add', 'remove']) && w.includes('package') ? w.slice(w.indexOf('package') + 1) : null,
  deno: w => any([w[0]], ['add', 'remove']) ? after(w, 1) : null,
  conda: w => any([w[0]], ['install', 'remove', 'uninstall']) && w.length > 1 ? after(w, 1) : null,
  mamba: w => any([w[0]], ['install', 'remove', 'uninstall']) && w.length > 1 ? after(w, 1) : null,
};
// Migration and schema tools, by name: 'reset', 'drop', 'migrate' or null.
const sequelize = w => w[0] === 'db:drop' ? 'drop' : w[0] === 'db:migrate:undo:all' ? 'reset' : /^db:(?:migrate|seed)/.test(w[0] ?? '') ? 'migrate' : null;
const DATABASES = {
  flyway: w => w.includes('clean') ? 'reset' : w.includes('migrate') ? 'migrate' : null,
  liquibase: w => w.some(word => /^drop-?all$/i.test(word)) ? 'reset' : w.some(word => /^update/i.test(word)) ? 'migrate' : null,
  alembic: w => w[0] === 'downgrade' && w[1] === 'base' ? 'reset' : any([w[0]], ['upgrade', 'downgrade']) ? 'migrate' : null,
  knex: (w, all) => w[0] === 'migrate:rollback' && all.includes('--all') ? 'reset' :
    any([w[0]], ['migrate:latest', 'migrate:up', 'migrate:down', 'migrate:rollback', 'seed:run']) ? 'migrate' : null,
  sequelize, 'sequelize-cli': sequelize,
  typeorm: w => w[0] === 'schema:drop' ? 'reset' : any([w[0]], ['migration:run', 'migration:revert', 'schema:sync']) ? 'migrate' : null,
  'drizzle-kit': w => any([w[0]], ['push', 'migrate']) ? 'migrate' : null,
  diesel: w => w[0] === 'database' && w[1] === 'reset' ? 'reset' : w[0] === 'migration' && any([w[1]], ['run', 'redo', 'revert']) ? 'migrate' : null,
  migrate: w => w.includes('drop') ? 'reset' : any(w, ['up', 'down', 'goto', 'force']) ? 'migrate' : null,
  mix: w => any([w[0]], ['ecto.drop', 'ecto.reset']) ? 'reset' : any([w[0]], ['ecto.migrate', 'ecto.rollback']) ? 'migrate' : null,
  dotnet: w => w[0] === 'ef' && w[1] === 'database' ? (w[2] === 'drop' ? 'reset' : w[2] === 'update' ? 'migrate' : null) : null,
};

// Whether a command run at the end of a pipe takes what it reads as code.
function runsInput(words) {
  const [first, ...rest] = words;
  if (!first?.literal) return false;
  const name = basename(first.value), values = rest.map(word => word.value);
  if (SHELLS.has(name)) {
    for (const value of values) {
      if (value === '-s' || value === '--') return true;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(value)) return false;
      if (!value.startsWith('-')) return false;
    }
    return true;
  }
  if (!INTERPRETERS.has(name)) return false;
  for (const value of values) {
    if (value === '-') return true;
    if (CODE_FLAGS.has(value)) return false;
    if (!value.startsWith('-')) return false;
  }
  return true;
}
const SHELLS = new Set(['bash', 'sh', 'zsh', 'dash', 'ksh']);
const DOCKER_GLOBAL_VALUE = new Set(['-H', '--host', '-c', '--context', '--config', '-l', '--log-level']);
const COMPOSE_GLOBAL_VALUE = new Set(['-f', '--file', '-p', '--project-name', '--profile', '--env-file',
  '--project-directory', '--ansi', '--progress', '--parallel']);
const CONTAINER_VALUE = new Set(['-e', '--env', '-u', '--user', '-w', '--workdir', '--env-file', '--detach-keys',
  '-v', '--volume', '-p', '--publish', '--name', '--network', '--entrypoint', '-m', '--memory', '--cpus',
  '-l', '--label', '--mount', '--platform', '-h', '--hostname', '--add-host', '--index', '--pull',
  '--cap-add', '--cap-drop']);
const SSH_VALUE = new Set([...'bcDEeFIiJLlmOopQRSWw'].map(letter => `-${letter}`));
const XARGS_VALUE = new Set(['-I', '-n', '-P', '-L', '-d', '-E', '-s', '-a', '--max-args', '--max-procs',
  '--delimiter', '--arg-file', '--max-lines', '--max-chars']);
const SAIL_PASSTHROUGH = new Set(['composer', 'npm', 'npx', 'yarn', 'pnpm', 'bun', 'node', 'php', 'mysql',
  'mariadb', 'psql', 'redis', 'redis-cli', 'bash', 'sh']);
const MAX_DEPTH = 4;
const MAX_COMMANDS = 64;
// The folder of a command told to run elsewhere, in words that do not show where.
const UNREAD = '';
// One operand nothing in the command shows.
const UNREAD_ITEM = { type: 'word', value: '{}', literal: false, refs: [{ name: null, start: 0, end: 2 }], opaque: true };

// The working directory inside a container or on another host: its paths are not this machine's.
const REMOTE = false;
const TEMPORARY = /^\/(?:private\/)?(?:tmp|var\/(?:tmp|folders))\/./;

function unwrap(words, directory) {
  let index = 0, elevated = false;
  // What stands before a command without being one, also as its condition.
  while (words[index]?.literal) {
    const word = words[index].value;
    if (word === 'function' || word === 'coproc' && words[index + 2]?.value === '{') index += 2;
    else if (/^(?:if|while|until|do|then|else|elif|coproc|!|time|\{)$/.test(word)) {
      index++;
      while (word === 'time' && ['-p', '--'].includes(words[index]?.value)) index++;
    } else break;
  }
  while (assignment(words[index] ?? { value: '' })) index++;
  while (words[index]) {
    const name = basename(words[index].value);
    if (!PREFIXES.includes(name)) break;
    // command -v only looks a name up.
    if (name === 'command' && /^-[pvV]*[vV]/.test(words[index + 1]?.value ?? '')) break;
    if (ELEVATE.has(name)) elevated = true;
    index++;
    while (words[index]) {
      const arg = words[index].value;
      if (assignment(words[index])) { index++; continue; }
      if (arg === '--') { index++; break; }
      if (!arg.startsWith('-')) break;
      index++;
      if (['env', 'sudo'].includes(name) && arg.startsWith('--chdir=')) {
        directory = directory === REMOTE ? REMOTE : words[index - 1].literal && directory ? resolve(directory, arg.slice(8)) : UNREAD;
      }
      if ((name === 'env' && ['-C', '--chdir'].includes(arg)) ||
          (name === 'sudo' && ['-D', '--chdir'].includes(arg))) {
        directory = directory === REMOTE ? REMOTE : words[index]?.literal && directory ? resolve(directory, words[index].value) : UNREAD;
      }
      if ((name === 'sudo' && ['-u', '-g', '-h', '-p', '-C', '-D', '-T', '--user', '--group', '--host', '--prompt', '--chdir'].includes(arg)) ||
          (name === 'env' && ['-u', '--unset', '-C', '--chdir'].includes(arg)) ||
          (name === 'doas' && ['-u', '-C'].includes(arg)) ||
          (name === 'nice' && ['-n', '--adjustment'].includes(arg)) ||
          (name === 'timeout' && ['-k', '--kill-after', '-s', '--signal'].includes(arg))) index++;
    }
    // timeout takes its duration before the wrapped command.
    if (name === 'timeout' && words[index]) index++;
  }
  return { words: words.slice(index), directory, elevated };
}

// The name a copied source gets inside a folder. '*' and '?' stay as wildcards;
// a name only the shell knows, or a folder's whole contents, is any name: '*'.
function copiedName(word) {
  const name = word.value.replace(/\/+$/, '').split('/').at(-1);
  return ['', '.', '..'].includes(name) || /[$`{}[\]]/.test(name) || name.length > 255 || name.split('*').length > 5 ? '*' : name;
}

// Waive disposable-container operations only for understood flags and no mounts.
function throwaway(options) {
  return options.some(word => word.value === '--rm') && options.every(word =>
    word.literal && /^(?:--rm|--interactive|--tty|--init|-[it]+|--)$/.test(word.value));
}

function operands(words, takesValue = []) {
  const result = [];
  let options = true;
  for (let i = 0; i < words.length; i++) {
    const word = words[i], arg = word.value;
    if (options && arg === '--') { options = false; continue; }
    if (options && arg.startsWith('-')) {
      if (takesValue.includes(arg)) i++;
      continue;
    }
    result.push(word);
  }
  return result;
}

// The operands of cp, mv or ln, the folder its -t names and its other options, read as getopt does: letters
// can be joined, a value can follow in the same word, and a long name can be shortened.
function copyOperands(args) {
  const paths = [], names = [];
  let folder = null, letters = '';
  for (let i = 0; i < args.length; i++) {
    const word = args[i], arg = word.value;
    if (arg === '--') { paths.push(...args.slice(i + 1)); break; }
    if (!/^-./.test(arg)) { paths.push(word); continue; }
    const long = /^--([a-z-]+)(=?)/.exec(arg);
    const cut = long ? long[0].length : arg.search(/[tS]/) + 1;
    const name = long ? ['target-directory', 'suffix'].find(item => item.startsWith(long[1])) : { t: 'target-directory', S: 'suffix' }[arg[cut - 1]];
    if (long) names.push(long[0]); else letters += arg.slice(1, name ? cut - 1 : arg.length);
    if (!name) continue;
    const value = (long ? long[2] : arg.length > cut) ? afterOption(word, cut) : args[++i];
    if (name === 'target-directory' && value) folder = value;
  }
  // Whether an option is given: by one of its letters, or by a long name, whole or shortened.
  const has = (short, ...longs) => [...short].some(letter => letters.includes(letter)) || names.some(name => longs.some(item => item.startsWith(name)));
  return { paths, folder, has };
}
const afterOption = (word, length) => ({ ...word, value: word.value.slice(length),
  ...(word.refs && { refs: word.refs.map(ref => ({ ...ref, start: ref.start - length, end: ref.end - length })) }) });
// The options of sed: its scripts, the files it reads and whether it changes them in place.
function sedArguments(args) {
  const scripts = [], files = [];
  let inPlace = false, scripted = false;
  for (let i = 0; i < args.length; i++) {
    const word = args[i], arg = word.value;
    if (arg === '--') { files.push(...args.slice(i + 1)); break; }
    if (!/^-./.test(arg)) { files.push(word); continue; }
    const long = /^--([a-z-]+)(=?)/.exec(arg);
    if (long) {
      const name = ['expression', 'file', 'in-place', 'line-length'].find(item => item.startsWith(long[1]));
      if (name === 'in-place') inPlace = true;
      else if (name) {
        const value = long[2] ? afterOption(word, long[0].length) : args[++i];
        if (name === 'expression' && value) scripts.push(value);
        if (name !== 'line-length') scripted = true;
      }
      continue;
    }
    const at = arg.search(/[efiIl]/);
    if (at < 0) continue;
    const joined = arg.length > at + 1, letter = arg[at];
    // BSD sed takes the backup suffix as the next word: -i '' or -i .bak
    if (/[iI]/.test(letter)) { inPlace = true; if (!joined && /^(?:\.\w+)?$/.test(args[i + 1]?.value ?? 'x')) i++; }
    else if (letter === 'l') {
      if (!joined) { if (/^\d+$/.test(args[i + 1]?.value ?? '')) i++; }
      // A line length, or for BSD sed one more plain letter.
      else if (!/^\d+$/.test(arg.slice(at + 1))) args = args.toSpliced(i + 1, 0, { ...afterOption(word, at), value: '-' + arg.slice(at + 1), refs: undefined });
    } else {
      const value = joined ? afterOption(word, at + 1) : args[++i];
      if (letter === 'e' && value) scripts.push(value);
      scripted = true;
    }
  }
  if (!scripted && files.length) scripts.push(files.shift());
  return { scripts, files, inPlace };
}
// The files a sed script writes with its w and W commands or the w flag of s. null when
// the script cannot be followed to its end and could still hold one.
function sedWrites(script) {
  const strict = sedReads(script, true);
  // Another sed may end s/[/]/ inside the brackets. Where that reading breaks off, it refuses
  // the script; where it names a file this one does not, the script cannot be followed.
  return strict && sedReads(script, false).every(path => strict.includes(path)) ? strict : null;
}
// brackets: whether a delimiter inside [...] is an ordinary character. null as above; in the
// other reading what it cannot follow is an error of the script.
function sedReads(script, brackets) {
  const found = [];
  let rest = script;
  const take = pattern => { const match = pattern.exec(rest); if (match) rest = rest.slice(match[0].length); return match; };
  // One part of s, y or an address, up to its delimiter. Tools disagree on a delimiter in brackets.
  const part = delimiter => {
    for (let i = 0, bracket = false; i < rest.length; i++) {
      if (rest[i] === '\\') { i++; continue; }
      if (rest[i] === '[') bracket = true;
      if (rest[i] === ']') bracket = false;
      if (rest[i] !== delimiter) continue;
      if (bracket && brackets && rest.slice(i).includes(']')) continue;
      rest = rest.slice(i + 1);
      return true;
    }
    return false;
  };
  const address = () => {
    if (take(/^(?:[+~]?\d+(?:~\d+)?|\$)/)) return true;
    const start = take(/^(?:\/|\\([^\n]))/);
    return start ? part(start[1] ?? '/') && Boolean(take(/^[IM]*/)) : null;
  };
  const unread = () => brackets && /[wW]/.test(rest) ? null : found;
  for (;;) {
    take(/^[\s;}]+/);
    if (!rest) return found;
    const first = address();
    if (first === false) return unread();
    if (first && take(/^\s*,\s*/) && !address()) return unread();
    take(/^[\s!]+/);
    const verb = take(/^[^]/)?.[0];
    if (verb === undefined) return found;
    if (verb === '{' || '=dDgGhHnNpPxzF'.includes(verb)) continue;
    if (verb === 's' || verb === 'y') {
      const delimiter = take(/^[^\\\n]/)?.[0];
      if (!delimiter || !part(delimiter) || !part(delimiter)) return unread();
      if (verb === 's') {
        take(/^[gpiIeMm\d]*/);
        const file = take(/^w[^\S\n]*([^\n]*)/);
        if (file?.[1]) found.push(file[1]);
      }
      if (!/^\s*(?:[;}#\n]|$)/.test(rest)) return unread();
    } else if (verb === 'w' || verb === 'W') { const file = take(/^[^\S\n]*([^\n]*)/)[1]; if (file) found.push(file); }
    else if ('aic'.includes(verb)) take(/^(?:[^\\\n]|\\[^])*/);
    else if ('rR#'.includes(verb)) take(/^[^\n]*/);
    else if ('btT:'.includes(verb)) take(/^[^\n;}]*/);
    else if ('qQlL'.includes(verb)) take(/^\s*\d*/);
    else return unread();
  }
}

function skipOptions(words, index, valued, grouped = false) {
  while (words[index] && words[index].value.startsWith('-') && words[index].value !== '--') {
    const option = words[index].value;
    if (valued.has(option)) index++;
    else if (grouped && /^-[A-Za-z]{2,}/.test(option)) {
      const letters = [...option.slice(1)];
      if (letters.findIndex(letter => valued.has('-' + letter)) === letters.length - 1) index++;
    }
    index++;
  }
  if (words[index]?.value === '--') index++;
  return index;
}

// A variable's value is used only when the command shows it beyond doubt: one plain
// assignment, never changed by a loop, read or a second assignment.
const PLAIN_VALUE = /^[\w@%+=:,./-]+$/;
const FOLDER_CHANGES = new Set(['cd', 'pushd', 'popd']);
// How deep in loops, conditions and functions the shell is after these words.
function depthAfter(words, depth) {
  for (const word of words) {
    if (!KEYWORDS.has(word.value) || word.literal === false) break;
    depth += OPENERS.has(word.value) ? 1 : CLOSERS.has(word.value) && depth > 0 ? -1 : 0;
  }
  return depth;
}
const runsText = words => ['eval', 'source', '.'].includes(words.find(word => !KEYWORDS.has(word.value))?.value);
// The variables one command gives a value: [name, value] for an assignment, [name, null,
// items] for a loop, [name] alone where the new value cannot be read.
function changes(words) {
  const found = [];
  let i = 0;
  while (KEYWORDS.has(words[i]?.value) && words[i].literal !== false) i++;
  if (['for', 'select'].includes(words[i - 1]?.value) && words[i])
    return [[words[i].value, null, words[i + 1]?.value === 'in' ? words.slice(i + 2) : null]];
  const assigned = word => {
    const cut = word.value.indexOf('=') + 1, name = word.value.slice(0, cut - 1);
    return [name, { ...word, value: word.value.slice(cut), refs: word.refs?.map(ref => ({ ...ref, start: ref.start - cut, end: ref.end - cut })) }];
  };
  const leading = [];
  while (words[i] && assignment(words[i])) leading.push(assigned(words[i++]));
  // NAME=value before a command holds for that command alone, except before a few that keep
  // it, so afterwards the value is not known.
  found.push(...words[i] ? leading.map(([name]) => [name]) : leading);
  const verb = words[i]?.value, rest = words.slice(i + 1);
  if (['export', 'local', 'declare', 'typeset', 'readonly', 'read', 'unset', 'getopts', 'mapfile', 'readarray', 'let'].includes(verb) || verb === 'printf' && rest.some(word => word.value === '-v'))
    for (const word of rest) {
      if (assignment(word) && verb !== 'let') found.push(assigned(word));
      else if (!(verb === 'export' || verb === 'readonly') && /^[A-Za-z_]\w*/.test(word.value)) found.push([/^\w+/.exec(word.value)[0]]);
    }
  for (const word of words) { const added = /^([A-Za-z_]\w*)(?:\+=|\[)/.exec(word.value); if (added) found.push([added[1]]); }
  return found;
}
// A command whose redirection fails does not run. Only output thrown away or joined to
// another stream is sure to work.
function certainRedirects(segment) {
  return segment.every((token, index) => token.type !== 'redirect' || token.value.includes('>') &&
    segment[index + 1]?.literal === true && (token.value.endsWith('>&') ? /^\d$/ : DEVICE_SINKS).test(segment[index + 1].value));
}
// The command cut at its separators: every token, the words alone, the variables they
// change, and what ended it.
function split(tokens) {
  const found = [];
  let segment = [];
  for (const token of [...tokens, { type: 'separator', value: '\n' }]) {
    if (token.type !== 'separator') { segment.push(token); continue; }
    const words = segment.filter((item, index) => item.type === 'word' && segment[index - 1]?.type !== 'redirect');
    found.push({ segment, end: token.value, words, changed: new Set(changes(words).map(([name]) => name)) });
    segment = [];
  }
  return found;
}
function assignedOnce(command, name) {
  const set = command.match(new RegExp(`(?<![\\w$])${name}(?:\\[[^\\]\\n]*\\])?\\+?=(?!"?\\$\\{?${name}\\b)`, 'g'))?.length ?? 0;
  return set === 1 && !new RegExp(`\\b(?:for|select)\\s+${name}\\b|-v\\s+${name}\\b|\\b(?:read|unset|getopts|mapfile|readarray|declare|typeset|local|let)\\b[^;\\n|&]*\\b${name}\\b`).test(command);
}
// A new temporary file or folder. Its place may be unknown too, so NEW_ITEM stands
// for the item itself: a path that leads out of it is not read.
const NEW_ITEM = '/tmp/new-temporary-item';
const inNewItem = path => path === NEW_ITEM || path.startsWith(NEW_ITEM + '/');
function temporaryName(value) {
  const call = /^(?:\$\(([^]*)\)|`([^]*)`)$/.exec(value), text = call && (call[1] ?? call[2]);
  if (!text) return null;
  if (/^mktemp(?:\s+-[dq]+)*(?:\s+-t\s+[\w.-]+)?$/.test(text)) return NEW_ITEM;
  return /^mktemp\s+(?:-[dq]+\s+)*(["']?)((?:\/private)?\/tmp\/[\w./-]+)\1$/.exec(text)?.[2] ?? null;
}
const OPENERS = new Set(['if', 'for', 'while', 'until', 'case', 'select', '{', 'function']);
const CLOSERS = new Set(['fi', 'done', 'esac', '}']);
const KEYWORDS = new Set([...OPENERS, ...CLOSERS, 'then', 'else', 'elif', 'do', '!', 'time']);

// actions: operations a built-in rule asks about. optional: operations only a
// rule the person switched on cares about (commit, push, migrate). commands:
// each recognized command line, outer and unwrapped, for command-pattern rules.
// A write may carry open: the name is known only as the wildcard in its target. rest: what
// follows an unread folder. remote: it happens in a container or on another host.
// folders: where its cd commands go. A cd is certain to succeed only when the caller
// names that folder in present, having seen that it exists.
export function analyzeBash(command, cwd = '/', home = null, present = new Set()) {
  return analyze(command, cwd, 0, typeof home === 'string' && isAbsolute(home) ? home : null, null, present);
}

// nearby: when cwd is not certain, every folder it can be; null when that is not known.
function analyze(command, cwd, depth, home, nearby, present) {
  if (typeof command !== 'string') return { actions: [], unknown: true, optional: [], commands: [], folders: [] };
  const parsed = lex(command);
  const result = { actions: [], unknown: parsed.unknown, optional: [], commands: [], folders: [] };
  let directory = typeof cwd === 'string' && isAbsolute(cwd) ? cwd : cwd === REMOTE ? REMOTE : null;
  let vars = new Map(), remoteScratch = false;
  if (!directory) result.unknown = true;
  // vars holds what is beyond doubt; a removal rests on nothing else. A write may also be
  // judged by every place the command can send it to, when all of those are known:
  // values holds each value a variable is given, null when one of them cannot be read,
  // sure the variables that have been given one by this point, and places the folders
  // the shell can be in while directory is not certain.
  const segments = split(parsed.tokens), values = new Map(), outer = [];
  let sure = new Set(), places = directory ? null : nearby, passed = [], at = 0, arrived = false;
  const functions = /\bfunction\s|\)\s*\{/.test(command), repeats = functions || /\b(?:for|while|until|select)\b/.test(command);
  if (!/\bTMPDIR\b/.test(command.replace(/\$(?:TMPDIR\b|\{TMPDIR\})/g, ''))) { values.set('TMPDIR', ['/tmp']); sure.add('TMPDIR'); }
  let nesting = 0;
  // In a loop or function a line further on may already have run: true when one matches.
  const mayFollow = test => {
    if (!repeats || nesting === 0) return false;
    for (let i = at + 1, open = nesting; i < segments.length && (functions || open > 0); i++) {
      if (test(segments[i])) return true;
      open = depthAfter(segments[i].words, open);
    }
    return false;
  };
  const changesFolder = ({ words }) => words.some(word => FOLDER_CHANGES.has(word.value));
  // A function that changes folder does so wherever it is called.
  let depthSeen = 0;
  const wanders = functions && segments.some(segment => {
    const inside = depthSeen > 0 || OPENERS.has(segment.words[0]?.value);
    depthSeen = depthAfter(segment.words, depthSeen);
    return inside && changesFolder(segment);
  });
  // A cd or exit the command defines anew does something else.
  const shadowed = segments.some(({ words, end }) => {
    const verb = words.findIndex(word => !KEYWORDS.has(word.value));
    return words[verb]?.value === 'alias' || ['cd', 'exit'].includes(words[verb]?.value) &&
      (words[verb - 1]?.value === 'function' || end === '(' && verb === words.length - 1);
  });
  const folderMoves = () => shadowed || wanders || mayFollow(changesFolder);
  const folders = () => folderMoves() ? null : directory ? [directory] : places;
  const givenLater = name => mayFollow(({ words, changed }) => runsText(words) || changed.has(name));
  // The home folder counts only for this shell with the HOME it was given: a command that
  // names HOME other than to read it, or starts from an empty environment, may have another.
  const ownHome = /\bHOME\b/.test(command.replace(/\$(?:HOME\b|\{HOME\})/g, '')) || /\benv\s+(?:-\S+\s+)*(?:-i\b|--ignore-environment\b|-\s)/.test(command);
  if (home && !ownHome && cwd !== REMOTE) { vars.set('HOME', home); vars.set('~', home); }
  // The same goes for PWD, which otherwise is the current folder.
  const ownPwd = /\bPWD\b/.test(command.replace(/\$(?:PWD\b|\{PWD\})/g, ''));
  const known = name => name === 'PWD' ? ownPwd || !directory || folderMoves() ? null : directory : !vars.has(name) || givenLater(name) ? null : vars.get(name);
  // Every value the variable can have here, or null.
  const options = ({ name, bare }) => {
    if (directory === REMOTE || !name) return null;
    if (name === 'PWD') return ownPwd ? null : folders();
    if (known(name) !== null) return [known(name)];
    // A loop or function can run again after a later line gives it another value.
    if (!sure.has(name) || givenLater(name)) return null;
    const found = values.get(name) ?? null;
    return bare && found?.some(value => /\s/.test(value)) ? null : found;
  };
  // The word with its values filled in, once for each combination they can have. first and
  // last bound what stays unread; wild: a value brought a wildcard with it.
  const fill = word => {
    const refs = word.refs ?? [];
    let cases = [new Map()];
    for (const ref of refs) {
      if (cases[0].has(ref.name)) continue;
      const found = options(ref) ?? [null];
      cases = cases.flatMap(chosen => found.map(value => new Map(chosen).set(ref.name, value)));
      if (cases.length > MAX_COMMANDS) { cases = [new Map(refs.map(item => [item.name, null]))]; break; }
    }
    return cases.map(chosen => {
      let value = '', at = 0, first = -1, last = -1, wild = word.glob === true;
      for (const { name, start, end } of refs) {
        const found = chosen.get(name) ?? null;
        value += word.value.slice(at, start);
        if (found === null && first < 0) first = value.length;
        if (found && /[*?[]/.test(found)) wild = true;
        value += found ?? word.value.slice(start, end); at = end;
        if (found === null) last = value.length;
      }
      return { value: value + word.value.slice(at), first, last, wild };
    });
  };
  const expand = word => {
    if (word.type !== 'word' || word.literal || word.opaque || !word.refs) return word;
    let value = '', at = 0;
    for (const { name, start, end } of word.refs) {
      const found = known(name);
      if (!found) return word;
      value += word.value.slice(at, start) + found; at = end;
    }
    return { type: 'word', value: value + word.value.slice(at), raw: word.value, literal: !word.glob, ...(word.glob ? { glob: true } : {}) };
  };
  // A path may end in a wildcard; one earlier in it could lead anywhere.
  const target = (word, path, base) => {
    if (!word?.value || word.opaque || word.refs || !(word.literal || path && word.glob)) return '*';
    if (!path) return word.value;
    if (base === REMOTE || !base && !isAbsolute(word.value)) return '*';
    if (inNewItem(isAbsolute(word.value) ? word.value : base || '/')) {
      const path = resolve(base || '/', word.value);
      return word.literal && inNewItem(path) ? path : '*';
    }
    if (word.literal) return resolve(base || '/', word.value);
    const cut = word.value.lastIndexOf('/') + 1, name = word.value.slice(cut);
    return !name || /[*?[]/.test(word.value.slice(0, cut)) ? '*' : resolve(resolve(base || '/', word.value.slice(0, cut) || '.'), name);
  };
  // Keep parent components for the Gate's filesystem resolution.
  const hint = (word, base) => word.value.split('/').includes('..') ? (isAbsolute(word.value) ? word.value : `${base}/${word.value}`) : null;
  const unique = list => [...new Map(list.map(item => [JSON.stringify(item), item])).values()];
  // Every place a write can land, as far as the command shows it.
  const locate = (word, base) => {
    if (base === REMOTE) return [{ target: '*', remote: true }];
    const from = base === UNREAD ? null : base && base !== directory ? [base] : folders();
    const certain = from || isAbsolute(word?.value ?? '') ? target(word, true, base) : '*';
    if (certain !== '*') { const pathHint = hint(word, base); return [{ target: certain, ...(pathHint && { pathHint }) }]; }
    if (!word?.value) return [{ target: '*' }];
    const found = unique(fill(word).flatMap(filled => (isAbsolute(filled.value) || !from ? [null] : from).map(folder => landing(filled, folder))));
    return found.length > MAX_COMMANDS ? [{ target: '*' }] : found;
  };
  const landing = ({ value, first: unread, last: end, wild }, folder) => {
    // Wildcards name what is there, inside the folder before them. An unread value at the
    // very start could be any path.
    const marks = wild ? [...value.matchAll(/[*?[]/g)].map(match => match.index) : [];
    const first = Math.min(...[unread, ...marks].filter(index => index >= 0)), last = Math.max(end, ...marks.map(index => index + 1));
    const whole = unread === 0 ? null : isAbsolute(value) ? value : folder && `${folder}/${value}`;
    const shift = whole === null ? 0 : whole.length - value.length;
    if (unread < 0 && (!marks.length || !value.slice(first).includes('/'))) {
      if (whole === null || inNewItem(whole) && (marks.length || !inNewItem(resolve('/', whole)))) return { target: '*' };
      return { target: resolve('/', whole), ...(value.split('/').includes('..') && { pathHint: whole }) };
    }
    const tail = value.slice(last), rest = tail.includes('/') ? tail.slice(tail.indexOf('/') + 1).replace(/\/+$/, '') : '';
    if (whole === null) return { target: '*', ...(rest && { rest }) };
    const start = whole.slice(0, first + shift), cut = start.lastIndexOf('/') + 1, prefix = start.slice(0, cut);
    if (inNewItem(whole) && !inNewItem(resolve('/', prefix))) return { target: '*' };
    // The unread part of the name becomes a wildcard: src/$f.txt is src/*.txt
    const name = tail.includes('/') ? '*' : start.slice(cut) + '*' + tail;
    return { target: resolve(resolve('/', prefix), name), open: true, ...(prefix.split('/').includes('..') && { pathHint: prefix + name }), ...(rest && { rest }) };
  };
  const add = (action, word, path = false, base = directory) => {
    if (action === 'file.write') { result.actions.push(...locate(word, base).map(place => ({ action, ...place }))); return; }
    if (path && base && base === directory && base !== REMOTE && folderMoves()) base = null;
    // What find hands to a recursive rm can be any folder below: no single place names it.
    const destination = word?.found ? '*' : target(word, path, base);
    const pathHint = destination !== '*' && action === 'fs.remove' ? hint(word, base) : null;
    result.actions.push({ action, target: destination, ...(pathHint && { pathHint }) });
  };
  const optional = (action, word) => { result.optional.push({ action, target: target(word, false, null) }); };
  const note = text => { if (text && result.commands.length < MAX_COMMANDS && !result.commands.includes(text)) result.commands.push(text); };
  const merge = inner => {
    result.actions.push(...inner.actions); result.optional.push(...inner.optional);
    for (const text of inner.commands) note(text);
    result.folders.push(...inner.folders);
    if (inner.unknown) result.unknown = true;
  };
  const isSink = word => word.literal === true && DEVICE_SINKS.test(word.value);
  const literalWord = value => ({ type: 'word', value, literal: true });
  const remove = (word, base) => add('fs.remove', word, true, base);
  // A copy, move or link. into: the names the sources get inside the destination.
  // tree: a folder may arrive whole. from: what a move takes away. moved: the only
  // copy of something now lies there, so removing that place is no longer routine.
  // links: what the new links point at. A hard link shares the file, so it counts as taken.
  const place = (args, base, { tree = false, moves = false, contents = false, symbolic = false, hard = false } = {}) => {
    const { paths, folder, has } = copyOperands(args);
    const destination = folder ?? paths.at(-1), sources = folder ? paths : paths.slice(0, -1);
    if (!destination) return;
    if (!moves && !hard && !symbolic && isSink(destination)) return;
    const written = result.actions.length;
    add('file.write', destination, true, base);
    const extra = {};
    const whole = has('T', '--no-target-directory');
    if (sources.length) extra.into = sources.map(word => whole || contents && word.value.endsWith('/') ? '*' : copiedName(word));
    if (tree) extra.tree = true;
    if (symbolic && base !== REMOTE) extra.links = [...new Set(sources.flatMap(word => fill(word).map(({ value, first, wild }) => first >= 0 || wild ? null : value)))];
    const finish = () => { for (const item of result.actions.slice(written)) Object.assign(item, extra); };
    if (!moves && !hard || base === REMOTE) return finish();
    const places = sources.flatMap(word => locate(word, base)), from = places.filter(source => source.target !== '*').map(source => source.pathHint ?? source.target);
    if (places.some(source => source.target === '*')) extra.taken = true;
    if (from.length) extra.from = from;
    // Also when an earlier move put them in the temporary folder they now leave.
    const kept = path => result.actions.some(item => item.moved && item.target !== '*' && ((path + '/').startsWith(item.target + '/') || (item.target + '/').startsWith(path + '/')));
    if (!hard && (!sources.length || sources.some(word => !TEMPORARY.test(target(word, true, base)) || kept(target(word, true, base))))) extra.moved = true;
    finish();
  };

  // The folders a cd can lead to. A relative one inside a loop can add up, unless a
  // subshell undoes it each time.
  const moveTo = (args, from) => {
    if (passed) passed = from && [...passed, ...from];
    if (!args.length) return known('HOME') === null ? null : [known('HOME')];
    if (args.length > 1 || args[0].value.startsWith('-') || args[0].value === '') return null;
    if (repeats && nesting > 0 && !outer.length && !isAbsolute(args[0].value) && !args[0].refs?.length) return null;
    const found = locate(args[0], directory);
    return found.some(place => place.target === '*' || place.open || /[*?[]/.test(place.target)) ? null : found.map(place => place.target);
  };

  // Classify one command given as words. base is the directory its relative
  // paths resolve against; null when it runs in a container or another host.
  const run = (input, base, level, top = false) => {
    if (level > MAX_DEPTH) { result.unknown = true; return; }
    const unwrapped = unwrap(input, base);
    const args = [...unwrapped.words];
    let childDirectory = unwrapped.directory;
    note(input.map(word => word.raw ?? word.value).join(' '));
    if (args.length !== input.length) note(args.map(word => word.raw ?? word.value).join(' '));
    if (unwrapped.elevated) add('system.sudo');
    const first = args.shift();
    if (!first) return;
    if (!first.literal) { result.unknown = true; return; }
    const name = basename(first.value);
    const values = args.map(word => word.value);
    // Packages of a project in a temporary folder, or a trial run, change nothing that stays.
    const changePackage = word => {
      const scratch = childDirectory === REMOTE ? remoteScratch : TEMPORARY.test(childDirectory ?? '') && !(TEMPORARY.test(cwd || '') && (childDirectory + '/').startsWith(cwd + '/'));
      const local = ['npm', 'yarn', 'pnpm', 'bun', 'composer', 'cargo', 'go'].includes(name) &&
        !values.some(value => /^(?:-g|--global|global|-C|--location|--(?:prefix|cwd|dir|working-dir|manifest-path)(?:=.*)?)$/.test(value) || /^(?:--location=|-d)/.test(value));
      if (!(values.includes('--dry-run') || scratch && local)) add('package.change', word);
    };
    if (name === 'cd') {
      if (!top) return;
      const to = moveTo(args, folders());
      if (directory === REMOTE) { remoteScratch = args[0]?.literal === true && TEMPORARY.test(resolve('/', args[0].value)) && isAbsolute(args[0].value); return; }
      if (args.length === 1 && args[0].literal && !args[0].value.startsWith('-') && (directory || isAbsolute(args[0].value))) {
        const next = resolve(directory || '/', args[0].value);
        directory = inNewItem(isAbsolute(args[0].value) ? args[0].value : directory) && !inNewItem(next) ? null : next;
      }
      else { directory = null; result.unknown = true; }
      places = to;
      if (!to) directory = null;
      result.folders.push(...to ?? []);
      // Whatever this command itself takes away may be gone by now.
      arrived = Boolean(to) && to.every(folder => (inNewItem(folder) || present.has(folder)) &&
        !result.actions.some(item => ['fs.remove', 'exec.remote'].includes(item.action) || item.from?.some(path => (folder + '/').startsWith(path + '/'))));
      return;
    }
    if (['pushd', 'popd'].includes(name)) { if (directory !== REMOTE) directory = places = passed = null; result.unknown = true; return; }
    if (name === 'git') {
      let i = 0;
      while (args[i]?.value.startsWith('-')) {
        const option = args[i++].value;
        if (option === '-C' && childDirectory !== REMOTE) childDirectory = args[i]?.literal && (childDirectory || isAbsolute(args[i].value)) ? resolve(childDirectory || '/', args[i].value) : UNREAD;
        else if (/^--(?:git-dir|work-tree)/.test(option) && childDirectory !== REMOTE) childDirectory = UNREAD;
        if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(option)) i++;
      }
      const subcommand = args[i++]?.value, rest = args.slice(i);
      const flags = rest.filter(word => word.value.startsWith('-')).map(word => word.value);
      if (subcommand === 'commit') optional('git.commit');
      if (subcommand === 'worktree' && rest[0]?.value === 'add') {
        add('file.write', operands(rest.slice(1), ['-b', '-B', '--reason'])[0], true, childDirectory);
      }
      if (subcommand === 'mv') place(rest, childDirectory, { tree: true, moves: true });
      if (subcommand === 'push') {
        const refs = operands(rest, ['--repo', '--receive-pack', '--exec', '--push-option', '-o']);
        const hasRepo = rest.some(word => /^--repo(?:=|$)/.test(word.value));
        const branches = refs.slice(hasRepo ? 0 : 1);
        const force = rest.some(word => word.value === '--mirror') || rest.some(word => /^(?:--force(?:=|$)|--force-with-lease(?:=|$)|-[^-]*f)/.test(word.value)) ||
          branches.some(word => word.value.startsWith('+'));
        const named = word => ({ ...word, value: word.value.replace(/^\+/, '').split(':').at(-1) });
        if (force) {
          if (!branches.length) add('git.force-push');
          for (const word of branches) add('git.force-push', named(word));
        }
        if (!branches.length) optional('git.push');
        for (const word of branches) optional('git.push', named(word));
      }
      if (subcommand === 'reset' && rest.some(word => word.value === '--hard')) add('git.reset-hard', operands(rest)[0]);
      if (subcommand === 'clean' && flags.some(flag => flag === '--force' || /^-[^-]*f/.test(flag)) &&
          !flags.some(flag => flag === '--dry-run' || /^-[^-]*n/.test(flag))) {
        const paths = operands(rest, ['-e', '--exclude']);
        if (!paths.length) add('git.discard', literalWord('.'), true, childDirectory);
        for (const word of paths) add('git.discard', word, true, childDirectory);
      }
      if (subcommand === 'checkout') {
        const dash = rest.findIndex(word => word.value === '--');
        const after = dash >= 0 ? rest.slice(dash + 1) : [];
        const plain = operands(rest);
        for (const word of after) add('git.discard', word, true, childDirectory);
        if (!after.length && (flags.some(flag => ['-f', '--force'].includes(flag)) ||
            (plain.length === 1 && plain[0].value === '.'))) {
          add('git.discard', plain.find(word => word.value === '.') ?? literalWord('.'), true, childDirectory);
        }
      }
      if (subcommand === 'restore' && (!flags.some(flag => ['--staged', '-S'].includes(flag)) ||
          flags.some(flag => ['--worktree', '-W'].includes(flag)))) {
        const paths = operands(rest, ['-s', '--source']);
        if (!paths.length) add('git.discard');
        for (const word of paths) add('git.discard', word, true, childDirectory);
      }
      if (subcommand === 'branch' && (flags.some(flag => /^-[^-]*D/.test(flag)) ||
          (flags.includes('--delete') && flags.includes('--force')))) {
        const names = operands(rest);
        if (!names.length) add('git.discard');
        for (const word of names) add('git.discard', word);
      }
      if (subcommand === 'stash' && ['drop', 'clear'].includes(rest[0]?.value)) add('git.discard');
      return;
    }
    if (name === 'rm') {
      const options = values.slice(0, values.indexOf('--') < 0 ? values.length : values.indexOf('--'));
      const recursive = options.some(flag => flag === '--recursive' || /^-[^-]*[rR]/.test(flag));
      const paths = operands(args);
      if (recursive && !paths.length) add('fs.remove');
      for (const word of paths) add(recursive?'fs.remove':'file.write',word,true,childDirectory);
      return;
    }
    if (name === 'find') {
      let i = 0;
      while (['-H', '-L', '-P'].includes(args[i]?.value)) i++;
      const roots = [];
      while (args[i] && !/^[-(!]/.test(args[i].value)) roots.push(args[i++]);
      const expression = args.slice(i);
      // Only this simple conjunction proves the emptiness check precedes deletion.
      const emptyOnly = expression.every(word => word.literal) &&
        expression.map(word => word.value).join(' ') === '-type d -empty -delete';
      if (expression.some(word => word.value === '-delete') && !emptyOnly) {
        if (!roots.length) remove(literalWord('.'), childDirectory);
        for (const word of roots) remove(word, childDirectory);
      }
      for (let k = 0; k < expression.length; k++) {
        if (!['-exec', '-execdir', '-ok', '-okdir'].includes(expression[k].value)) continue;
        const inner = [];
        for (k++; expression[k] && ![';', '+'].includes(expression[k].value); k++) {
          inner.push(expression[k]);
        }
        if (!inner.length) continue;
        // {} is something below each folder searched; through a link it can be anywhere.
        const follows = args.slice(0, i).some(word => ['-H', '-L'].includes(word.value)) || expression.some(word => word.value === '-follow');
        const named = expression.filter((_, at) => /^-i?name$/.test(expression[at - 1]?.value));
        const item = named.length === 1 && named[0].literal && !expression.some(word => ['-o', '-or', '!', '-not'].includes(word.value)) ? named[0].value : '*';
        const below = root => ({ ...root, value: root.value.replace(/\/+$/, '') + '/' + item, literal: false, glob: true, found: true });
        for (const root of roots.length ? roots : [literalWord('.')])
          run(inner.map(word => word.value !== '{}' ? word : follows ? UNREAD_ITEM : below(root)), childDirectory, level + 1);
      }
      return;
    }
    if (name === 'xargs') {
      result.unknown = true;
      const start = skipOptions(args, 0, XARGS_VALUE), inner = args.slice(start);
      // With -I each item replaces its placeholder and none is added at the end.
      const placed = args.slice(0, start).some(word => /^(?:-[0rtpx]*[Ii]|--replace(?:=|$))/.test(word.value));
      // The piped operands are unknown: stand in one non-literal operand for them.
      if (inner.length) run(placed ? inner : [...inner, { type: 'word', value: '{}', literal: false }], childDirectory, level + 1);
      return;
    }
    if (SHELLS.has(name)) {
      const flag = args.findIndex(word => /^-[A-Za-z]*c[A-Za-z]*$/.test(word.value));
      const script = flag >= 0 ? args[flag + 1] : null;
      if (script?.literal) merge(analyze(script.value, childDirectory === directory && !folders() ? null : childDirectory, level + 1, unwrapped.elevated || ownHome ? null : home, childDirectory === null || childDirectory === directory ? folders() : null, present));
      else result.unknown = true;
      return;
    }
    if (name === 'ssh') {
      result.unknown = true;
      const remote = args.slice(skipOptions(args, 0, SSH_VALUE) + 1);
      if (remote.length && remote.every(word => word.literal)) {
        merge(analyze(remote.map(word => word.value).join(' '), REMOTE, level + 1, null, null, present));
      }
      return;
    }
    if (['docker', 'docker-compose', 'podman'].includes(name)) {
      let i = 0, compose = name === 'docker-compose';
      if (!compose) {
        i = skipOptions(args, 0, DOCKER_GLOBAL_VALUE);
        if (args[i]?.value === 'compose') { compose = true; i++; }
      }
      if (compose) i = skipOptions(args, i, COMPOSE_GLOBAL_VALUE);
      const subcommand = args[i]?.value;
      if (['exec', 'run'].includes(subcommand)) {
        // After its options comes the container, service or image, then the command.
        const image = skipOptions(args, i + 1, CONTAINER_VALUE, true);
        const inner = args.slice(image + 1);
        const known = result.actions.length;
        if (inner.length) run(inner, REMOTE, level + 1);
        if (!compose && subcommand === 'run' && throwaway(args.slice(i + 1, image))) {
          result.actions.push(...result.actions.splice(known).filter(item => !['fs.remove', 'package.change'].includes(item.action)));
        }
      } else if (compose && subcommand === 'down' && values.some(value => ['-v', '--volumes'].includes(value))) {
        add('db.reset');
      } else if (!compose && (subcommand === 'push' || (subcommand === 'image' && args[i + 1]?.value === 'push'))) {
        add('deploy.publish', operands(args.slice(subcommand === 'push' ? i + 1 : i + 2))[0]);
      }
      return;
    }
    if (name === 'sail') {
      const subcommand = values[0];
      if (['artisan', 'art'].includes(subcommand)) run([literalWord('php'), literalWord('artisan'), ...args.slice(1)], REMOTE, level + 1);
      else if (['exec', 'run'].includes(subcommand)) {
        const inner = args.slice(skipOptions(args, 1, CONTAINER_VALUE, true) + 1);
        if (inner.length) run(inner, REMOTE, level + 1);
      } else if (subcommand === 'down' && values.some(value => ['-v', '--volumes'].includes(value))) add('db.reset');
      else if (SAIL_PASSTHROUGH.has(subcommand)) {
        run([subcommand === 'redis' ? literalWord('redis-cli') : args[0], ...args.slice(1)], REMOTE, level + 1);
      }
      return;
    }
    if (['npx', 'bunx'].includes(name)) {
      // Keep npx itself ordinary: only a recognized inner command adds anything.
      const before = result.unknown;
      const inner = args.slice(skipOptions(args, 0, new Set(['-p', '--package', '-c', '--call'])));
      if (inner.length) run(inner, childDirectory, level + 1);
      result.unknown = before;
      return;
    }
    if (name === 'cp') {
      const { has } = copyOperands(args), recursive = has('aRr', '--recursive', '--archive');
      place(args, childDirectory, { tree: recursive, contents: recursive, symbolic: has('s', '--symbolic-link'), hard: has('l', '--link') });
      return;
    }
    if (name === 'mv') { place(args, childDirectory, { tree: true, moves: true }); return; }
    if (name === 'ln') {
      // One operand: the link gets the same name in the current folder.
      const { paths, folder, has } = copyOperands(args), symbolic = has('s', '--symbolic');
      place(paths.length === 1 && !folder ? [...args, literalWord('.')] : args, childDirectory, { tree: true, symbolic, hard: !symbolic });
      return;
    }
    if (name === 'sed') {
      const { scripts, files, inPlace } = sedArguments(args);
      for (const word of scripts) {
        // What only the shell can fill in stands as a number, which fits an address and a text.
        let script = word.value;
        for (const { start, end } of [...word.refs ?? []].reverse()) script = script.slice(0, start) + '1' + script.slice(end);
        for (const path of sedWrites(script) ?? [''])
          if (!DEVICE_SINKS.test(path) && !/^\/dev\/std(?:out|err)$/.test(path)) add('file.write', literalWord(word.literal ? path : ''), true, childDirectory);
      }
      if (inPlace) for (const word of files) add('file.write', word, true, childDirectory);
      return;
    }
    if (['tee', 'touch'].includes(name)) {
      for (const word of operands(args, name === 'touch' ? ['-r', '--reference', '-d', '--date', '-t', '--time'] : [])) if (!isSink(word)) add('file.write', word, true, childDirectory);
      return;
    }
    if (name === 'truncate') {
      for (const word of operands(args, ['-s', '--size', '-r', '--reference'])) add('file.write', word, true, childDirectory);
      return;
    }
    if (name === 'dd') {
      for (const word of args) {
        if (word.value.startsWith('of=') && !isSink(afterOption(word, 3))) add('file.write', afterOption(word, 3), true, childDirectory);
      }
      return;
    }
    if ((name === 'php' && values[0] && basename(values[0]) === 'artisan') || name === 'artisan') {
      if (values.some(value => ['migrate:fresh', 'db:wipe', 'migrate:refresh', 'migrate:reset'].includes(value))) add('db.reset');
      else if (values.some(value => ['migrate', 'migrate:rollback', 'db:seed'].includes(value))) optional('db.migrate');
      return;
    }
    if (['rails', 'rake'].includes(name)) {
      if (values.some(value => ['db:drop', 'db:reset', 'db:schema:load', 'db:migrate:reset'].includes(value))) add('db.reset');
      else if (values.some(value => ['db:migrate', 'db:rollback', 'db:seed'].includes(value))) optional('db.migrate');
      return;
    }
    if (['python', 'python3'].includes(name) && values[0] && basename(values[0]) === 'manage.py') {
      if (values[1] === 'flush') add('db.reset');
      else if (values[1] === 'migrate') optional('db.migrate');
      return;
    }
    if (name === 'prisma') {
      if ((values[0] === 'migrate' && values[1] === 'reset') || values.includes('--force-reset')) add('db.reset');
      else if (values[0] === 'migrate' || (values[0] === 'db' && values[1] === 'push')) optional('db.migrate');
      return;
    }
    if (name === 'redis-cli') {
      if (values.some(value => /^flush(?:all|db)$/i.test(value))) add('db.reset');
      return;
    }
    if (name === 'dropdb') {
      add('db.drop', operands(args, ['-h', '--host', '-p', '--port', '-U', '--username', '--maintenance-db'])[0]);
      return;
    }
    if (['mysql', 'mariadb', 'psql', 'sqlite3'].includes(name)) {
      const sql = [];
      for (let i = 0; i < args.length; i++) {
        if (['-e', '--execute', '-c', '--command'].includes(args[i].value)) sql.push(args[++i]);
        else if (/^(?:--execute|--command)=/.test(args[i].value)) sql.push({ ...args[i], value: args[i].value.replace(/^[^=]*=/, '') });
      }
      if (name === 'sqlite3' && args.length > 1) sql.push(args.at(-1));
      for (const word of sql.filter(Boolean)) {
        if (!word.literal) { result.unknown = true; continue; }
        const pattern = /\bDROP\s+(?:DATABASE|TABLE|SCHEMA)\s+(?:IF\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([\w.-]+))/gi;
        const statement = word.value.replace(/'(?:''|\\.|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
        for (const match of statement.matchAll(pattern)) add('db.drop', { value: match[1] ?? match[2] ?? match[3] ?? match[4], literal: true });
        // Emptying a table loses its rows as surely as dropping it.
        for (const match of statement.matchAll(/\bTRUNCATE\s+(?:TABLE\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|([\w.-]+))/gi)) add('db.drop', { value: match[1] ?? match[2] ?? match[3] ?? match[4], literal: true });
      }
      return;
    }
    if (PUBLISH[name] || PACKAGES[name] || DATABASES[name]) {
      const words = values.filter(value => !value.startsWith('-'));
      const word = value => args.find(item => item.value === value);
      if (PUBLISH[name]?.(words, values)) add('deploy.publish');
      const packages = PACKAGES[name]?.(words, values);
      if (packages && !packages.length) changePackage();
      for (const value of packages ?? []) changePackage(word(value));
      const database = DATABASES[name]?.(words, values);
      if (database === 'reset') add('db.reset');
      else if (database === 'drop') add('db.drop');
      else if (database === 'migrate') optional('db.migrate');
      return;
    }
    let manager = name, packageArgs = args;
    if (['python', 'python3'].includes(name) && values[0] === '-m' && values[1] === 'pip') {
      manager = 'pip'; packageArgs = args.slice(2);
    }
    if (['npm', 'yarn', 'pnpm', 'bun', 'composer', 'pip', 'pip3'].includes(manager)) {
      const commandArgs = operands(packageArgs, ['--filter', '-F', '--prefix', '--cwd', '-C', '--dir', '--working-dir', '--registry', '--cache', '--userconfig', '--index-url', '--extra-index-url', '-r', '--requirement', '-c', '--constraint', '--target', '--python']);
      const verb = commandArgs.shift()?.value;
      if (manager !== 'composer' && !manager.startsWith('pip') && verb === 'publish') add('deploy.publish');
      const verbs = manager === 'composer' ? ['require', 'remove'] :
        ['add', 'install', 'i', 'uninstall', 'remove', 'rm', 'un', 'r'];
      if (verbs.includes(verb)) {
        const packages = commandArgs;
        // Installing what the project already declares changes no dependency.
        const declaredInstall = ['install', 'i'].includes(verb) && !packages.length;
        if (!declaredInstall) {
          if (!packages.length) changePackage();
          for (const word of packages) changePackage(word);
        }
      }
      return;
    }
    if (!ordinary.has(name)) result.unknown = true;
  };

  // piped: the segment reads what a download printed. Returns whether this
  // segment downloads, for the segment after a pipe.
  const classify = (segment, piped) => {
    const words = [];
    for (let i = 0; i < segment.length; i++) {
      const token = segment[i];
      if (token.type !== 'redirect') { words.push(token); continue; }
      const destination = segment[++i];
      if (!destination || destination.type !== 'word') { result.unknown = true; continue; }
      // Output thrown away or sent to the terminal writes no file.
      const sink = destination.literal && DEVICE_SINKS.test(destination.value);
      if (token.value.includes('>') && !(token.value.endsWith('>&') && destination.literal && /^(?:\d+-?|-)$/.test(destination.value)) && !sink) add('file.write', destination, true);
      if (token.value.includes('<<')) result.unknown = true;
    }
    if (!words.length) return false;
    const inner = unwrap(words, directory).words;
    if (piped && runsInput(inner)) add('exec.remote');
    run(words, directory, depth, true);
    return inner[0]?.literal === true && DOWNLOADERS.has(basename(inner[0].value));
  };
  // Follow variables and the working directory only where their value is certain:
  // not from a loop or condition, a subshell, or a chain that may have stopped.
  let fetched = false, before = ';', chained = [], hoped = [], moved = false, steady = true, escape = null;
  const scopes = [];
  const snapshot = () => ({ directory, places, vars: new Map(vars), sure: new Set(sure), values: new Map(values), moved, passed: passed && [...passed], chained: [...chained], hoped: [...hoped] });
  const restore = state => { ({ directory, places, vars, sure, moved, passed, chained, hoped } = state); values.clear(); for (const [name, found] of state.values) values.set(name, found); };
  // The chain may have stopped before its cd: the shell is in any folder it passed.
  const doubt = () => {
    if (directory === REMOTE) return;
    const now = directory ? [directory] : places;
    places = passed && now && [...new Set([...passed, ...now])];
    directory = null;
  };
  const learn = (words, after) => {
    const leading = [];
    for (const word of words) { if (!KEYWORDS.has(word.value) || word.literal === false) break; leading.push(word.value); }
    const compound = nesting > 0 || leading.length > 0;
    if (runsText(words)) { vars.clear(); values.clear(); sure.clear(); }
    const conditional = before === '||' || before === '|' || compound;
    const runs = before !== '||' && before !== '|' && after !== '|' && after !== '&';
    for (const [name, word, items] of changes(words)) {
      if (!runs || compound) vars.delete(name);
      let found = null;
      if (word || items) {
        found = (items ?? [word]).flatMap(item => fill(item)).map(({ value, first, wild }) => first < 0 && (items || !wild) && /^[^{}$`~\n]+$/.test(value) ? value : null);
        if (word) { const made = temporaryName(word.value); if (made) found = [made]; }
        // A value built from the variable itself can grow with each turn of a loop.
        if (!found.length || found.length > MAX_COMMANDS || found.includes(null) || nesting > 0 && word?.refs?.some(ref => ref.name === name)) found = null;
      }
      const earlier = values.get(name), replaces = runs && steady && !compound && !functions;
      values.set(name, replaces || earlier === undefined ? found : earlier && found && [...new Set([...earlier, ...found])]);
      if (!found) sure.delete(name);
      // The body of a loop runs only with its variable set, whatever came before the loop.
      else if (runs) { if (!steady && !items && !sure.has(name)) hoped.push(name); sure.add(name); }
    }
    if (words.some(word => word.value === 'cd') && (conditional || after === '|' || after === '&')) doubt();
    else if (words[0]?.value === 'cd' && !(steady && arrived)) moved = true;
    const set = words[0]?.value === 'export' ? words.slice(1) : words;
    if (conditional || after === '|' || after === '&' || !set.length || !set.every(assignment)) return;
    for (const word of set) {
      const name = word.value.slice(0, word.value.indexOf('=')), known = expand(word);
      const value = known.literal ? known.value.slice(name.length + 1) : temporaryName(word.value.slice(name.length + 1));
      if (!value || !PLAIN_VALUE.test(value) || !assignedOnce(command, name)) { vars.delete(name); continue; }
      vars.set(name, value);
      if (!steady) chained.push(name);
    }
  };
  // What one branch or loop sets is sure only until that branch or loop ends. An & inside
  // it sends only the chain it ends there to the background: start is where that one began.
  let start = snapshot();
  const scope = words => {
    for (const word of words) {
      if (!KEYWORDS.has(word.value) || word.literal === false) break;
      if (OPENERS.has(word.value)) { nesting++; scopes.push({ sure: new Set(sure), kind: word.value, start }); start = snapshot(); }
      else if (CLOSERS.has(word.value) && nesting > 0) { nesting--; const closed = scopes.pop(); sure = closed.sure; start = closed.start; }
      else if (['else', 'elif'].includes(word.value) && scopes.length) sure = new Set(scopes.at(-1).sure);
    }
  };
  for (const { segment, words, end } of segments) {
    scope(words);
    arrived = false;
    fetched = classify(segment.map(expand), fetched) && end === '|';
    // The way out after || is taken only when what came before it failed. A return outside
    // a function, or an exit in a pipe or the background, leaves the shell running.
    const leaves = !shadowed && certainRedirects(segment) && words[0]?.value === 'exit' && (words.length === 1 || words.length === 2 && /^\d+$/.test(words[1].value)) && [';', '\n', ')'].includes(end);
    if (before === '||' && leaves && escape) {
      restore(escape);
      chained = []; hoped = []; passed = []; moved = false; steady = true;
    }
    escape = null;
    arrived = arrived && certainRedirects(segment);
    learn(words, end);
    // steady: nothing in the chain so far can have failed, so the next part surely runs.
    steady = steady && (words.length === 0 || words[0].value === 'cd' && arrived || segment.length === words.length && words.every(word => assignment(word) && !word.opaque));
    if (end === ';;' && scopes.length) sure = new Set(scopes.at(-1).sure);
    if (end === '(') outer.push({ ...snapshot(), depth: scopes.length, start });
    // The ) after a case pattern closes no subshell.
    const pattern = scopes.at(-1)?.kind === 'case' && scopes.length > (outer.at(-1)?.depth ?? 0);
    if (end === ')' && outer.length && !pattern) { const opened = outer.pop(); restore(opened); start = opened.start; steady = false; }
    else if (end === ')' || end === '(') start = snapshot();
    if (end === '||') {
      escape = snapshot();
      for (const name of chained) vars.delete(name);
      for (const name of hoped) sure.delete(name);
      if (!passed || passed.length) doubt();
    }
    // A chain sent to the background changes nothing in this shell.
    if (end === '&') restore(start);
    if ([';', '\n', '&'].includes(end)) {
      for (const name of chained.splice(0)) vars.delete(name);
      for (const name of hoped.splice(0)) sure.delete(name);
      if (moved) doubt();
      moved = false; steady = true; passed = [];
    }
    if (!['&&', '||', '|', '(', ')'].includes(end)) start = snapshot();
    before = end; at++;
  }
  return result;
}
