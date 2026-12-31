// Hooks execute in a restricted runtime: keep path operations pure and POSIX.
// Device files a redirect may target without writing a file, and without ever failing.
const DEVICE_SINKS = /^\/dev\/(?:null|tty)$/;
// The command's own output. It can lead to a file only through a redirect, which is judged
// where it stands. The other /dev/fd/N are left out: they may point at any open file.
const OWN_STREAMS = /^\/dev\/(?:std(?:out|err)|fd\/[12])$/;
const basename = path => path.split('/').at(-1);
// The name a tool is known by here: python3.12 is python3, pip3.12 is pip3 and php8.3 is php.
const program = path => basename(path).replace(/^(python|pip|php|ruby|perl|node)(\d+)(?:\.\d+)*$/, (_, tool) => ['python', 'pip'].includes(tool) ? tool + '3' : tool);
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
const VARIABLE = /\$(?:([A-Za-z_]\w*|\d)|\{([A-Za-z_]\w*|\d+)\})/y;
// The end of the $'…' at start, or -1. Unlike in '…', a backslash keeps the quote after it.
function ansiEnd(command, start) {
  for (let i = start + 2; i < command.length; i++) {
    if (command[i] === '\\') i++;
    else if (command[i] === "'") return i;
  }
  return -1;
}
const ANSI = { n: '\n', t: '\t', r: '\r', a: '\x07', b: '\b', e: '\x1b', E: '\x1b', f: '\f', v: '\v' };
// The text of $'…', or null when shells do not agree on it: a null character, a part of a longer one, a control character.
function ansiText(text) {
  let sure = true;
  const found = text.replace(/\\(?:x([\da-fA-F]{1,2})|u([\da-fA-F]{1,4})|U([\da-fA-F]{1,8})|([0-7]{1,3})|([^]))/g, (_, hex, short, long, octal, letter) => {
    if (letter && /[cCMxuU]/.test(letter)) sure = false;
    if (letter) return ANSI[letter] ?? (/[\\'"?]/.test(letter) ? letter : '\\' + letter);
    const code = octal ? parseInt(octal, 8) : parseInt(hex ?? short ?? long, 16);
    if (!code || code > ((short ?? long) ? 0x10ffff : 127)) { sure = false; return ''; }
    return String.fromCodePoint(code);
  });
  return sure ? found : null;
}
// Where the $( that opens at start ends. A parenthesis in quotes, a comment or a heredoc's
// text, as in a commit message, does not count. Where one of those does not end, or they
// nest too deep, every parenthesis counts, so as little as possible is left unread.
// failed: how often that happened in this text. Looking again each time would take too long.
function substitutionEnd(command, start, failed) {
  const end = failed.count > 16 ? -1 : quotedEnd(command, start, 0);
  if (end >= 0) return end;
  failed.count++;
  for (let i = start, depth = 0; i < command.length; i++) {
    if (command[i] === '(') depth++;
    if (command[i] === ')' && --depth === 0) return i;
  }
  return command.length - 1;
}
// case and esac where a command begins, seen with the text before them.
const CASE_WORD = /(?:[;&|({)\n]|(?<![\w-])(?:then|do|else|!))[^\S\n]*case\s$/, ESAC_WORD = /[;&)\n]\s*esac(?:[^\w-])?$/;
const wordAt = (command, i, word, pattern) => command.startsWith(word, i) && pattern.test(command.slice(Math.max(0, i - 200), i + 5));
function quotedEnd(command, start, level) {
  if (level > 32) return -1;
  let depth = 0;
  const heredocs = [], cases = [];
  for (let i = start; i < command.length; i++) {
    const char = command[i];
    if (char === '\\') i++;
    else if (char === '$' && command[i + 1] === "'") { i = ansiEnd(command, i); if (i < 0) return -1; }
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
    // The ) after a case pattern closes nothing.
    else if (char === ')' && cases.at(-1) !== depth) { if (--depth === 0) return i; }
    else if (wordAt(command, i, 'case', CASE_WORD)) cases.push(depth);
    else if (cases.at(-1) === depth && wordAt(command, i, 'esac', ESAC_WORD)) cases.pop();
  }
  return -1;
}
// What the $ or ` at i stands for: a plain variable by its name, or the scripts it runs.
// end: its last character. prints: the one script whose output takes its place.
function expansion(command, i, failed, level = 0) {
  VARIABLE.lastIndex = i;
  const variable = VARIABLE.exec(command);
  if (variable) return { end: i + variable[0].length - 1, name: variable[1] ?? variable[2] };
  let end = i;
  if (command[i] === '`') {
    while (++end < command.length && command[end] !== '`') if (command[end] === '\\') end++;
    return { end: Math.min(end, command.length - 1), name: null, prints: true, runs: [command.slice(i + 1, end).replace(/\\([$`\\])/g, '$1')] };
  }
  if (command[i + 1] === '(') {
    end = substitutionEnd(command, i + 1, failed);
    // $(( … )) counts, unless its two parentheses close apart: $((a); (b))
    if (command[i + 2] !== '(' || command[end - 1] !== ')' || substitutionEnd(command, i + 2, failed) !== end - 1)
      return { end, name: null, prints: true, runs: [command.slice(i + 2, command[end] === ')' ? end : end + 1)] };
  } else if (command[i + 1] === '{') {
    end++;
    for (let depth = 1; depth && ++end < command.length;) depth += command[end] === '{' ? 1 : command[end] === '}' ? -1 : 0;
    end = Math.min(end, command.length - 1);
  }
  const inside = command.slice(i + 2, end), cut = command[i + 1] === '{' && command[end] === '}' && /^([A-Za-z_]\w*)(%%?|##?)([\w.*\/-]+)$/.exec(inside);
  if (cut) return { end, name: null, cut: { of: cut[1], how: cut[2], text: cut[3] } };
  return { end, name: null, runs: level < 4 && /`|\$\(/.test(inside) ? template(inside, failed, level + 1).refs.flatMap(ref => ref.runs ?? []) : [] };
}
// What is left of a value after ${name%.ts}, ${name##*/} and the like, or null where that cannot be told. A wildcard in the
// value stands for a part of a name.
function trimmed(value, { how, text }) {
  if (/[?[]/.test(value)) return null;
  const front = how[0] === '#', plain = !text.includes('*'), wild = value.includes('*');
  if (plain) {
    if (front) return wild && value.indexOf('*') < text.length ? null : value.startsWith(text) ? value.slice(text.length) : value;
    // src/* without .ts is still in src/*.
    const tail = value.slice(value.lastIndexOf('*') + 1);
    return value.endsWith(text) ? value.slice(0, value.length - text.length) : wild && tail && text.endsWith(tail) ? null : value;
  }
  if (front) return text !== '*/' ? null : how === '##' ? value.slice(value.lastIndexOf('/') + 1) : value.includes('**') ? null : value.slice(value.indexOf('/') + 1);
  if (text === '/*') { const at = how === '%' ? value.lastIndexOf('/') : value.indexOf('/'); return value.includes('**') ? null : at < 0 ? value : value.slice(0, at); }
  if (text !== '.*') return null;
  const at = how === '%' ? value.lastIndexOf('.') : value.indexOf('.'), star = value.lastIndexOf('*');
  // The name a wildcard stands for may have a dot of its own.
  return at < 0 || star > at ? value.includes('/') && at >= 0 && at < value.lastIndexOf('/') && star < 0 ? value.slice(0, at) : value : value.slice(0, at);
}
// Text the shell only fills in, as in a heredoc: one word with its references.
function template(text, failed = { count: 0 }, level = 0) {
  const refs = [];
  let value = '', at = 0;
  for (const mark = /[\\$`]/g; mark.exec(text);) {
    const i = mark.lastIndex - 1;
    value += text.slice(at, i);
    if (text[i] === '\\') {
      const next = text[i + 1] ?? '';
      value += /[$`\\]/.test(next) ? next : next === '\n' ? '' : '\\' + next;
      at = mark.lastIndex = i + 2;
      continue;
    }
    const { end, ...found } = expansion(text, i, failed, level);
    refs.push({ ...found, start: value.length, end: value.length + end + 1 - i });
    value += text.slice(i, end + 1);
    at = mark.lastIndex = end + 1;
  }
  return { type: 'word', value: value + text.slice(at), literal: !refs.length, refs, opaque: refs.length > 0 };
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

function lex(command, arrays = true) {
  const tokens = [];
  let value = '', active = false, literal = true, unknown = false, quote = null;
  // refs: what only the shell can fill in, in order: a plain variable by its name, ~ for
  // the home folder, null for the rest. opaque: at least one is null. glob: an unquoted wildcard.
  let refs = [], glob = false, opaque = false;
  // braces: where an unquoted { , or } stands in the word. compared: how far a test runs.
  let braces = [], compared = 0;
  // quoted: some of the word stood in quotes, which keeps a heredoc's text as it is.
  let quoted = false;
  // array: the values of NAME=(…), as tokens.
  let array = null;
  const heredocs = [], failed = { count: 0 };
  // hidden: where comments and the text of heredocs stand, which are no commands.
  const hidden = [];
  const skipHeredocs = position => {
    for (const { delimiter, stripTabs, token, plain } of heredocs.splice(0)) {
      let found = false;
      const from = position;
      while (position < command.length) {
        const end = command.indexOf('\n', position);
        const line = command.slice(position, end < 0 ? command.length : end), start = position;
        position = end < 0 ? command.length : end + 1;
        if ((stripTabs ? line.replace(/^\t+/, '') : line) === delimiter) { found = true; token.text = command.slice(from, start); break; }
      }
      if (!found) { unknown = true; token.text = command.slice(from); }
      if (stripTabs) token.text = token.text.replace(/^\t+/gm, '');
      token.text = plain ? { type: 'word', value: token.text, literal: true } : template(token.text);
      hidden.push([from, position]);
    }
    return position - 1;
  };
  const flush = () => {
    if (active) {
      if (tokens.at(-1)?.type === 'redirect' && /^\d*<<-?$/.test(tokens.at(-1).value)) {
        heredocs.push({ delimiter: value, stripTabs: tokens.at(-1).value.endsWith('-'), token: tokens.at(-1), plain: quoted });
        unknown = true;
      }
      const word = { type: 'word', value, literal, ...(refs.length ? { refs } : {}), ...(glob ? { glob } : {}), ...(opaque ? { opaque } : {}), ...(array ? { array } : {}) };
      // The shell does not split the target of a redirect or an assignment this way.
      tokens.push(...tokens.at(-1)?.type === 'redirect' || assignment(word) ? [word] : alternatives(word, braces));
    }
    value = ''; active = false; literal = true; refs = []; glob = false; opaque = false; braces = []; quoted = false; array = null;
  };
  for (let i = 0; i < command.length; i++) {
    const char = command[i];
    if (quote === "'") {
      if (char === "'") quote = null;
      else value += char;
      continue;
    }
    if (char === '\\' && quote !== "'") {
      quoted = true;
      const next = command[i + 1];
      if (next === '\n') { i++; continue; }
      if (next != null && (!quote || /["\\$`]/.test(next))) { value += next; active = true; i++; continue; }
      if (next == null) unknown = true;
      value += char; active = true; continue;
    }
    if (char === '"') { active = true; quoted = true; quote = quote === '"' ? null : '"'; continue; }
    if (!quote && char === "'") { active = true; quoted = true; quote = "'"; continue; }
    if (char === '$' && !quote && command[i + 1] === "'") {
      const end = ansiEnd(command, i);
      const stop = end < 0 ? command.length : end, text = ansiText(command.slice(i + 2, stop)), start = value.length;
      if (end < 0) unknown = true;
      value += text ?? command.slice(i, stop + 1);
      if (text === null) { literal = false; unknown = true; opaque = true; refs.push({ name: null, start, end: value.length }); }
      active = true; quoted = true; i = end < 0 ? command.length : end;
      continue;
    }
    if (char === '$' || char === '`') {
      const { end, ...found } = expansion(command, i, failed), start = value.length;
      if (found.name === null) opaque = true;
      active = true; literal = false; unknown = true;
      // A substitution stays opaque here: its text never becomes part of this command.
      value += command.slice(i, end + 1); i = end;
      refs.push({ ...found, start, end: value.length, ...(found.name !== null && quote !== '"' && { bare: true }), ...(quote !== '"' && { splits: true }) });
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
      const from = i;
      while (i < command.length && command[i] !== '\n') i++;
      hidden.push([from, i]);
      if (i < command.length) {
        tokens.push({ type: 'separator', value: '\n' });
        if (heredocs.length) i = skipHeredocs(i + 1);
      }
      continue;
    }
    if (i >= compared && !active && (command.startsWith('[[', i) || command.startsWith('((', i)) && startsCommand(tokens))
      compared = i + comparison(command.slice(i, i + 2000));
    // <( … ) and >( … ) run a script and stand for a name to read or write it by.
    if (i >= compared && '<>'.includes(char) && command[i + 1] === '(') {
      const end = substitutionEnd(command, i + 1, failed), start = value.length;
      value += command.slice(i, end + 1); active = true; literal = false; unknown = true; opaque = true;
      refs.push({ name: null, start, end: value.length, process: char, runs: [command.slice(i + 2, command[end] === ')' ? end : end + 1)] }); i = end;
      continue;
    }
    const redirect = i >= compared && command.slice(i).match(/^(?:\d+)?(?:&>>|&>|>>|>\||>&|<>|>|<<<|<<-?|<&|<)/);
    if (redirect && (!active || !/^\d/.test(redirect[0]))) {
      flush(); tokens.push({ type: 'redirect', value: redirect[0] }); i += redirect[0].length - 1; continue;
    }
    if (char === '(' && arrays && !quoted && failed.count <= 16 && /^[A-Za-z_]\w*\+?=$/.test(value)) {
      const end = quotedEnd(command, i, 0), start = value.length, found = end < 0 ? null : lex(command.slice(i + 1, end), false).tokens;
      // Anything but words in it is no list of values: read on as before.
      if (!found?.every(token => token.type === 'word' || token.value === '\n')) failed.count++;
      else {
        array = found; value += command.slice(i, end + 1); literal = false; unknown = true; opaque = true;
        refs.push({ name: null, start, end: value.length, runs: array.flatMap(token => token.refs ?? []).flatMap(ref => ref.runs ?? []) }); i = end;
        continue;
      }
    }
    if (';&|()'.includes(char)) {
      flush();
      const pair = command.slice(i, i + 2);
      const operator = ['&&', '||', ';;'].includes(pair) ? pair : char;
      if (operator.length === 2 || pair === '|&') i++;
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
  return { tokens, unknown, hidden, open: Boolean(quote) };
}

export function literalCommandWords(command) {
  const { tokens, unknown } = lex(command);
  return !unknown && tokens.length && tokens.every(token => token.type === 'word' && token.literal)
    ? tokens.map(token => token.value) : null;
}

// The commands of a line joined only by &&, each as its words, or null. When such a line
// succeeds every command in it ran and succeeded. One that can end or change the shell
// itself, such as exit, proves nothing about those after it.
// What only prepares the shell for the commands after it: a virtual environment, and options.
const prepares = words => ['source', '.'].includes(words[0]?.value) && words.length === 2 && /(?:^|\/)(?:activate|nvm\.sh)$/.test(words[1].value) ||
  words[0]?.value === 'set' && words.length > 1 && words.slice(1).every(word => /^(?:-[eux]*o?|pipefail)$/.test(word.value)) || words[0]?.value === 'command' && words[1]?.value === '-v';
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
    const first = words.find(word => !leads(word));
    return end === (index === segments.length - 1 ? '\n' : '&&') &&
      (first ? !KEYWORDS.has(first.value) && (!SHELL_CONTROL.has(basename(first.value)) || prepares(words)) : words.length > 0);
  });
  return certain ? segments.map(({ words }) => words.map(word => word.value)) : null;
}

// The commands of a longer line in order, each as its words. What stands in quotes or in the text of a
// heredoc is none of them, except a script another shell is given: that one's commands stand in its place, and
// those of $( … ) before the command they are part of. repeated: it stands in a loop or in a function, so how often it
// runs is not known. piped: it reads what the one before it prints. wrote: the files its output goes to, without what was
// in them; one without words is the end of a group. A call of a function is not listed, as the commands in it are.
export function listedCommands(command, level = 0) {
  let loops = 0, before = null;
  const segments = split(lex(command).tokens), defined = new Set();
  const found = segments.flatMap(({ segment, words, end }, index) => {
    const piped = before === '|' || before === '|&', wrote = segment.filter((item, at) => item.type === 'word' && /^(?:1?>\|?|&>|>&)$/.test(segment[at - 1]?.type === 'redirect' ? segment[at - 1].value : '')).map(item => item.value);
    before = end;
    if (words[0]?.value === 'function' && words[1]) { defined.add(words[1].value); words = words.slice(2); }
    else if (words.length === 1 && end === '(' && segments[index + 1]?.end === ')' && !segments[index + 1].segment.length) { defined.add(words[0].value); return []; }
    const first = words.findIndex(word => !KEYWORDS.has(word.value));
    const keywords = words.slice(0, first < 0 ? words.length : first).map(word => word.value);
    loops = Math.max(0, loops + keywords.filter(word => LOOPS.has(word)).length - keywords.filter(word => word === 'done').length);
    const repeated = loops > 0, within = text => level < MAX_DEPTH ? listedCommands(text, level + 1).map(item => ({ ...item, repeated: repeated || item.repeated })) : [];
    const inside = segment.flatMap(token => token.refs ?? []).flatMap(ref => ref.runs ?? []).flatMap(within);
    // The words of a loop or a case are no command.
    if (first < 0 || ['for', 'select', 'case'].includes(keywords.at(-1))) return [...inside, ...(wrote.length ? [{ words: [], repeated, piped, wrote }] : [])];
    const own = words.slice(first).map(withoutRuns), script = level >= MAX_DEPTH ? null : handedScript(own);
    if (script === null) return [...inside, { words: own.map(word => word.value), repeated, piped, wrote }];
    const many = own.some(word => ['find', 'xargs', 'parallel'].includes(basename(word.value)));
    return [...inside, ...within(script).map(item => ({ ...item, repeated: item.repeated || many })), ...(wrote.length ? [{ words: [], repeated, piped, wrote }] : [])];
  });
  if (!defined.size) return found;
  const calls = found.filter(({ words }) => defined.has(words[0])), once = [...defined].every(name => {
    const own = calls.filter(({ words }) => words[0] === name);
    return own.length === 1 && !own[0].repeated;
  });
  return found.filter(item => !calls.includes(item)).map(item => once ? item : { ...item, repeated: true });
}
// A word without the text of what $( … ) in it runs.
function withoutRuns(word) {
  if (!word.refs?.some(ref => ref.runs?.length)) return word;
  let value = '', at = 0;
  for (const { start, end, runs } of word.refs) if (runs?.length) { value += word.value.slice(at, start) + '$()'; at = end; }
  return { ...word, value: value + word.value.slice(at) };
}
// The script a command hands to another shell, here, in a container or on another host. null: it hands on none.
function handedScript(words) {
  const { words: own, script } = unwrap(words, null), [first, ...args] = own, text = list => list.map(word => word.value).join(' ');
  if (script) return text([script, ...(first ? [first] : []), ...args]);
  if (!first) return null;
  const name = basename(first.value);
  if (SHELLS.has(name)) return args[shellCode(name, args).code]?.value ?? null;
  if (name === 'eval') return text(args);
  if (name === 'ssh') return text(args.slice(skipOptions(args, skipOptions(args, 0, SSH_VALUE) + 1, SSH_VALUE))) || null;
  if (['echo', 'printf', 'grep', 'rg', 'man'].includes(name)) return null;
  // su, vagrant ssh and gcloud compute ssh take the script as an option.
  if (['su', 'runuser', 'fish', 'vagrant', 'lando', 'gcloud'].includes(name)) {
    const at = args.findIndex(word => /^(?:-c|--command(?:=.*)?)$/s.test(word.value));
    if (at >= 0) return args[at].value.startsWith('--command=') ? args[at].value.slice(10) : args[at + 1]?.value ?? null;
  }
  const several = own.findIndex(word => basename(word.value) === 'concurrently');
  if (several >= 0) return own.slice(several + 1).map(word => word.value).filter(value => !value.startsWith('-')).join('\n');
  // docker exec, xargs, find -exec and others that start what follows them.
  const shell = args.findIndex(word => SHELLS.has(basename(word.value)));
  return shell < 0 ? null : handedScript(args.slice(shell));
}
const LOOPS = new Set(['for', 'while', 'until', 'select']);
// The last commands of a longer line, joined by && alone: the exit code of the whole line is theirs.
// null when the line may have ended before them, or when that code is of something else.
export function lastChain(command) {
  const { tokens, open } = lex(command.trim());
  if (open || tokens.some(({ type, value }) => type === 'separator' && '();;'.includes(value) && value !== ';')) return null;
  let joined = false;
  const segments = split(tokens.filter(({ type, value }) => {
    if (joined && type === 'separator' && value === '\n') return false;
    joined = type === 'separator' && value === '&&';
    return true;
  })).filter(({ words }) => words.length);
  if (!segments.length || segments.some(({ words }) => {
    const first = words.find(word => !leads(word));
    return first && (KEYWORDS.has(first.value) || SHELL_CONTROL.has(basename(first.value)) && !prepares(words));
  })) return null;
  let from = segments.length - 1;
  while (from > 0 && segments[from - 1].end === '&&') from--;
  return ['|', '||'].includes(segments[from - 1]?.end) || !['\n', ';'].includes(segments.at(-1).end) ? null : segments.slice(from).map(({ words }) => words.map(word => word.value));
}

const assignment = word => /^[A-Za-z_][A-Za-z0-9_]*=/.test(word.value);
// Also F+=x and F[1]=x: what may stand before a command.
const leads = word => /^[A-Za-z_]\w*(?:\[[^\]]*\])?\+?=/.test(word.value);
// A name of which a part is only known to the shell: TMP$X, with = and a value behind it, as env and export
// take it, or on its own (alone), as read does. A URL such as $BASE/a?b=c is none.
function unreadName(word, alone = false) {
  if (!word.refs?.length) return false;
  let shown = '', at = 0;
  for (const { start, end } of word.refs) { shown += word.value.slice(at, start) + '\0'; at = end; }
  shown += word.value.slice(at);
  return (alone ? /^\w*\0[\w\0]*$/ : /^(?=[\w\0]*\+?=)\w*\0/).test(shown);
}
// A word the shell makes any number of words of: $VARS, $(cat .env), "$@" or "${ARGS[@]}".
const manyWords = word => word.refs?.length === 1 && word.refs[0].start === 0 && !word.refs[0].process &&
  (/^\$(?:[@*]|\{(?:@|\w+\[@\])\})$/.test(word.value) || word.refs[0].splits && word.refs[0].end === word.value.length);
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
  return spread(word, marks, budget) ?? [{ ...word, literal: false, opaque: true, refs: [{ name: null, start: 0, end: word.value.length, runs: word.refs?.flatMap(ref => ref.runs ?? []) }] }];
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
  'true', 'false', 'test', '[', 'wc', 'sort', 'uniq', 'cut', 'date', 'sleep', 'mkdir', 'rmdir', 'chmod', 'chown', 'chgrp',
  'node', 'npx', 'tsx', 'tsc', 'make', 'curl', 'wget', 'docker', 'go', 'cargo', 'pytest']);

// Commands that put nothing in a folder and take nothing from one, but for what is read here as
// written or removed. After any other command the disk may no longer be as it looks now.
const KEEPS = new Set(['cd', 'pushd', 'popd', 'echo', 'printf', 'pwd', 'ls', 'cat', 'head', 'tail', 'wc', 'grep', 'egrep', 'fgrep', 'rg', 'test', '[', '[[', 'true', 'false', ':',
  'stat', 'file', 'du', 'df', 'which', 'type', 'command', 'basename', 'dirname', 'realpath', 'readlink', 'date', 'sleep', 'export', 'set', 'unset', 'local', 'declare', 'typeset',
  'readonly', 'read', 'shift', 'exit', 'return', 'wait', 'diff', 'cmp', 'md5', 'shasum', 'sha1sum', 'sha256sum', 'md5sum', 'cksum', 'id', 'whoami', 'uname', 'env', 'printenv',
  'sort', 'uniq', 'cut', 'tr', 'jq', 'seq', 'rm', 'unlink', 'rmdir', 'mkdir', 'mv', 'cp', 'ln', 'touch', 'tee', 'truncate', 'sed', 'find', 'xargs', 'chmod', 'chown', 'chgrp', 'trap',
  'for', 'done', 'fi', 'case', 'esac', 'in', 'select', '}', 'function']);
const GIT_KEEPS = new Set(['status', 'log', 'diff', 'show', 'add', 'commit', 'rev-parse', 'ls-files', 'fetch', 'push', 'rm', 'mv', 'clean', 'restore', 'blame', 'describe', 'remote', 'tag', 'branch', 'config', 'grep', 'shortlog', 'cat-file', 'merge-base']);

// Git commands that leave the list of tracked files as it is.
const GIT_WITHIN = new Set(['checkout', 'switch', 'stash', 'pull', 'merge', 'rebase', 'reset', 'cherry-pick', 'revert', 'am', 'apply']);
const GIT_READS = new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'ls-files', 'fetch', 'push', 'blame', 'describe', 'remote', 'tag', 'branch', 'config', 'grep', 'shortlog', 'cat-file', 'merge-base']);

// Commands that print the names of files.
// $(git diff --name-only), also behind a grep: files of this repository.
const QUIET_WORDS = `(?:[^;&|\`$()<>'"\\\n]|'[^'\n]*'|"(?:[^"\`$\n]|\\$(?![\\w({]))*")*`;
const REPOSITORY_FILES = new RegExp(`^\\s*git\\s+(?:(?:diff|show|log)\\s(?=[^|]*--name-only)|ls-files\\b)(?!.*--(?:no-index|output))${QUIET_WORDS}(?:\\|\\s*(?:[ef]?grep|head|tail|sort|uniq)\\b${QUIET_WORDS})*$`);
// Git's own patch of what this repository holds, and not the text of a file in it. One that is asked for
// Claude's folder, for a pattern that may fit it, for files elsewhere, or with an option that may name the
// files in another way (--relative, --no-prefix) or that is not known here, is no everyday patch.
// git show prints a file or the text of a tag as it stands, so it must name a commit: HEAD, or x~1 and x^,
// which are nothing else. git format-patch does so with the message of a commit, which may hold a patch too.
const PATCH_OPTIONS = /^(?:-[puwbWk]|-[UMCB]\d*%?|-\d+|-n\d+|-(?:U|n)|--(?:cached|staged|patch|no-color|color=never|binary|full-index|minimal|patience|histogram|diff-algorithm=[a-z]+|function-context|unified=\d+|find-renames(?:=\d+%?)?|no-renames|ignore-(?:all-space|space-change|space-at-eol|blank-lines|cr-at-eol)|diff-filter=[A-Za-z]+|no-ext-diff|no-textconv|merge-base|first-parent|reverse|stdout|keep-subject|no-stat|))$/;
const COMMIT = /^(?:HEAD|@)$|.[~^]\d*$/;
const makesPatch = all => {
  const args = /^(?:--no-pager|-P)$/.test(all[0]?.value) ? all.slice(1) : all, words = args.map(word => word.value), rest = words.slice(words[0] === 'stash' ? 2 : 1);
  return args.every(word => word.literal && !word.glob && !word.refs) && (['diff', 'show', 'log'].includes(words[0]) || words[0] === 'stash' && words[1] === 'show') &&
    (words[0] !== 'show' || rest.slice(0, rest.includes('--') ? rest.indexOf('--') : rest.length).every(value => value.startsWith('-') || COMMIT.test(value))) &&
    rest.every(value => value.startsWith('-') ? PATCH_OPTIONS.test(value) : !/[:*?[]|^[/~]|(?:^|\/)\.claude(?:\/|$)/i.test(value) && !value.split('/').includes('..'));
};
// Whether one of these actions may have given the file at this path other contents.
function rewrites(actions, path) {
  const last = name => name.slice(name.lastIndexOf('/') + 1).toLowerCase();
  return actions.some(item => item.target === '*' || !isAbsolute(item.target) || /[*?[{]/.test(item.target) || item.spread || item.open || item.links?.length || item.archiveMembers ||
    item.into?.some(name => name.includes('*') || last(name) === last(path)) || last(item.target) === last(path) || (path + '/').startsWith(item.target + '/'));
}
const LISTS_FILES = /^\s*(?:git\s+(?:(?:diff|show|log)\b.*--name-only|ls-files\b|grep\b.*\s-(?:[a-zA-Z]*l|-files-with))|find\s|fd(?:find)?\s|ls\b|rg\b.*\s-(?:[a-zA-Z]*l|-files)|grep\b.*\s-(?:[a-zA-Z]*l|-files-with))/;

// Commands after which a push still sends the branch that was checked out before, by the configuration on
// the disk. After any other one, even npm test, that is not certain.
const STILL = new Set(['cd', 'pwd', 'echo', 'printf', 'true', ':', 'test', '[', '[[', 'ls', 'cat', 'head', 'tail', 'grep', 'rg', 'wc', 'sort', 'uniq', 'cut', 'tr', 'jq', 'date', 'sleep', 'set', 'export', 'exit']);
const GIT_STILL = new Set(['add', 'commit', 'status', 'diff', 'log', 'show', 'fetch', 'pull', 'merge', 'push', 'rm', 'mv', 'tag', 'stash', 'reset', 'restore', 'rev-parse', 'ls-files', 'blame', 'describe', 'grep', 'shortlog', 'cat-file', 'merge-base']);

// Those that change which branch is checked out, but not where a branch that is named is pushed to.
const GIT_BRANCHES = new Set(['checkout', 'switch', 'branch', 'rebase', 'cherry-pick', 'revert', 'am', 'apply', 'clean', 'restore']);

// Whether the command may give CDPATH a value: cd web then looks for web in other folders first. Many builtins can,
// under a name in quotes too, so any mention counts but one that empties it, takes it away or reads it.
const EMPTY_CD_PATH = /(?<![\w"'\\])CDPATH=(?:""|'')?(?=[\s;&|)]|$)|\bunset\s+(?:-v\s+)?CDPATH\b|\$(?:CDPATH\b(?!=)|\{CDPATH\})/g;
const setsCdPath = command => /cdpath/i.test(command) || /["'\\]/.test(command) && /cdpath/i.test(command.replace(/["'\\\n]/g, ''))
  ? /cdpath/i.test(command.replace(EMPTY_CD_PATH, ' ; ').replace(/\\\n|["'\\]/g, '')) : false;

// Whether a command may put a folder on the disk that was not there when the gate looked, or lets one that runs in
// the background get that far. What mkdir makes under a plain name is known (budget.made).
const mayMakeFolders = words => {
  const first = words.find(word => !KEYWORDS.has(word.value) && !assignment(word)), name = first && basename(first.value);
  return words.some(word => word.opaque || word.refs?.some(ref => ref.runs?.length)) ||
    Boolean(first) && !(first.literal && (STILL.has(name) && name !== 'sleep' || ENTERS.has(name) || name === 'mkdir' && words.every(word => word.literal)));
};

// Prefix commands that run the rest of their line as another command.
const PREFIXES = ['env', 'sudo', 'doas', 'command', 'exec', 'nohup', 'time', 'nice', 'timeout', 'stdbuf',
  'setsid', 'flock', 'ionice', 'chrt', 'taskset', 'caffeinate', 'cross-env', 'unbuffer', 'xvfb-run', 'busybox', 'watch'];
const ELEVATE = new Set(['sudo', 'doas']);
// Fetch from the network; piped into an interpreter, what they fetch runs as code.
const DOWNLOADERS = new Set(['curl', 'wget', 'fetch', 'http', 'https', 'xh']);
const INTERPRETERS = new Set(['python', 'python3', 'node', 'perl', 'ruby', 'php']);
// The option of each that gives the code itself, alone or joined to other letters or to the code: -c, -Ic, -mjson.tool,
// -ne'…'. A letter that takes a value of its own, as -W or -I, ends the search.
const PYTHON_CODE = /^-[bBdEhiIOPqsSuvVx]*[cm]/;
const JOINED_CODE = { python: PYTHON_CODE, python3: PYTHON_CODE, node: /^(?:-pe|-[ep]|--(?:eval|print)(?==|$))/, perl: /^-[acflnpsStTuUwWX\d]*[eE]/, ruby: /^-[aclnpsSvwWy\d]*e/, php: /^(?:-[nqCH]*[rBRE]|--run(?==|$))/ };
// The options whose value is the next word.
const PYTHON_VALUE = /^-[bBdEhiIOPqsSuvVx]*[WX]$/;
const OPTION_VALUE = { python: PYTHON_VALUE, python3: PYTHON_VALUE, node: /^(?:-[rC]|--(?:require|import|loader|experimental-loader|conditions|input-type|title))$/, perl: /^-I$/, ruby: /^-[ICEr]$/, php: /^-[cdz]$/ };
// The options that load a file as code.
const LOADS = { node: /^(?:-r|--(?:require|import|loader|experimental-loader))(?==|$)/, ruby: /^-r$/ };
// How much of an interpreter's option comes before the code it gives, or 0.
const codeOption = (name, value) => JOINED_CODE[name].exec(value)?.[0].length ?? 0;
const any = (words, list) => words.some(word => list.includes(word));
const names = text => new Set(text.split(' '));
// Long options of grep, git grep and rg that take no value.
const SEARCH_FLAGS = names('recursive dereference-recursive files-with-matches files-without-match name-only files ignore-case no-ignore-case smart-case case-sensitive word-regexp line-regexp fixed-strings extended-regexp basic-regexp perl-regexp pcre2 multiline invert-match no-messages null text hidden no-hidden no-ignore no-ignore-vcs unrestricted follow quiet silent line-number no-line-number with-filename no-filename no-heading heading color colour cached untracked no-index recurse-submodules exclude-standard all-match and or not');
// The first command word of a tool that knows it, and the words after it. valued: options whose value is no command.
function verbs(all, valued, known) {
  for (let i = 0; i < all.length && all[i] !== '--'; i++) {
    if (valued.has(all[i])) i++;
    else if (known.has(all[i])) return all.slice(i);
  }
  return [];
}
// Git and the GNU tools take a long option cut short: --exclud --check leaves out the path "--check". Each such
// option in full, where only one fits. The tool itself refuses one that several fit.
function spelled(words, options) {
  const end = words.findIndex(word => word.value === '--');
  return words.map((word, at) => {
    const cut = (end < 0 || at < end) && /^--(\w[\w-]*)/.exec(word.value)?.[1];
    if (!cut || options.includes(cut)) return word;
    const fits = options.filter(option => option.startsWith(cut)), more = fits[0]?.length - cut.length;
    return fits.length !== 1 ? word : { ...word, value: '--' + fits[0] + word.value.slice(cut.length + 2),
      ...(word.refs && { refs: word.refs.map(ref => ({ ...ref, start: ref.start + more, end: ref.end + more })) }) };
  });
}
const APPLY = 'exclude include no-add stat numstat summary check index intent-to-add cached unsafe-paths apply 3way build-fake-ancestor whitespace ignore-space-change ignore-whitespace reverse unidiff-zero reject allow-overlap verbose quiet inaccurate-eof recount directory allow-empty binary allow-binary-replacement'.split(' ');
// The options that decide what these write, by the tools that take them cut short. The patch of macOS has no
// --reject-format, so there --rejec is --reject-file.
const CUT_SHORT = Object.fromEntries(Object.entries({
  patch: 'dry-run check output directory input strip fuzz prefix suffix reject-file get define ifdef version-control quoting-style basename-prefix read-only reverse',
  install: 'mode owner group suffix target-directory no-target-directory directory', sort: 'output key field-separator buffer-size temporary-directory compress-program batch-size parallel files0-from random-source',
  rm: 'recursive force', chmod: 'recursive reference', chown: 'recursive reference from', chgrp: 'recursive reference', truncate: 'size reference',
  tar: 'create extract get list append update diff compare delete concatenate file directory exclude exclude-from files-from strip-components transform to-stdout to-command remove-files one-top-level use-compress-program',
  wget: 'output-document output-file directory-prefix recursive mirror input-file',
}).map(([name, options]) => [name, options.split(' ')]));
// Whether git apply changes files. It does unless every option is known and one of them says otherwise.
function applies(words) {
  const given = spelled(words, APPLY);
  let shows = false, forced = false, cached = false;
  for (let i = 0; i < given.length; i++) {
    const { value } = given[i];
    if (value === '--') break;
    if (/^--(?:directory|include|exclude|whitespace|build-fake-ancestor)$/.test(value) || /^-[^-]*[pC]$/.test(value)) i++;
    else if (/^--(?:check|stat|numstat|summary)$/.test(value)) shows = true;
    else if (value === '--cached') cached = true;
    else if (value === '--apply') forced = true;
    else if (value.startsWith('--') && !APPLY.includes(value.slice(2).split('=')[0])) return true;
  }
  return !cached && (forced || !shows);
}
// Whether Git only shows what it would do. The last word on it counts, and the value of another option
// is none: in clean -enode_modules and push -o -n the n belongs to -e and -o. takes: the options with a value.
function gitTrial(words, takes = []) {
  let found = false;
  for (let i = 0; i < words.length; i++) {
    const { value } = words[i];
    if (value === '--') break;
    if (value === '--dry-run') found = true;
    // Git takes a long option cut short as well.
    else if (/^--no-d/.test(value)) found = false;
    else if (/^-[^-]/.test(value)) {
      const at = [...value].findIndex((letter, index) => index > 0 && takes.includes('-' + letter));
      if (value.slice(1, at < 0 ? undefined : at).includes('n')) found = true;
      if (at === value.length - 1) i++;
    } else if (takes.includes(value) || /^--\w/.test(value) && takes.some(name => name.startsWith(value))) i++;
  }
  return found;
}
// Tools with a trial run that publishes nothing. For the others, as yarn, the word means nothing.
const TRIAL = names('npm pnpm bun cargo poetry uv helm kubectl wrangler firebase firebase-tools cap');
// After one of these the word is its value: npm publish --tag --dry-run publishes.
const TRIAL_VALUE = names('--tag --access --otp --registry --filter -w --workspace --token --index --package -p --features --target --target-dir --manifest-path -r --repository -u --username --password --description --version --values -f --filename --set --set-string --set-file --timeout --image -k --kustomize -l --selector --env --name --only --project -m --message');
function trial(all, letter = false) {
  let found = false;
  for (const [i, value] of all.entries()) {
    if (value === '--') break;
    if (i && [TRIAL_VALUE, KUBECTL_VALUE, HELM_VALUE].some(options => options.has(all[i - 1])) && all[i - 1] !== '-v' && all[i - 1] !== '--v') continue;
    const flag = /^--(no-)?dry-run(?:=(.*))?$/.exec(value);
    // A value nothing shows may be none.
    if (flag) found = !flag[1] && ['true', 'client', 'server'].includes(flag[2] ?? (all[i + 1] === 'false' ? 'false' : 'true'));
    else if (letter && value === '-n') found = true;
  }
  return found;
}
const KUBECTL_VALUE = names('-n --namespace --context --cluster --user --kubeconfig -s --server --token --as --as-group --as-uid --cache-dir --certificate-authority --client-certificate --client-key --log-flush-frequency --password --profile --profile-output --request-timeout --tls-server-name --username -v --v --vmodule');
const KUBECTL = names('apply create delete replace patch scale rollout drain edit get describe logs exec cp port-forward proxy attach run expose set label annotate autoscale cordon uncordon taint top explain api-resources api-versions config auth diff wait version cluster-info plugin debug events kustomize certificate completion');
const HELM_VALUE = names('-n --namespace --kube-context --kubeconfig --kube-apiserver --kube-as-user --kube-as-group --kube-ca-file --kube-token --registry-config --repository-cache --repository-config --burst-limit --qps');
const HELM = names('install upgrade uninstall rollback get status list ls history template lint show diff search repo dependency plugin pull push package test create env version verify registry');
// Tools that publish a package or deploy, by name: given the words that are not options and all words.
const PUBLISH = {
  __proto__: null,
  cargo: w => w[0] === 'publish', gem: w => w[0] === 'push', twine: w => w[0] === 'upload',
  poetry: w => w[0] === 'publish', uv: w => w[0] === 'publish', flit: w => w[0] === 'publish', hatch: w => w[0] === 'publish',
  dotnet: w => w[0] === 'nuget' && w[1] === 'push', gh: w => w[0] === 'release' && any([w[1]], ['create', 'upload', 'edit', 'delete']),
  terraform: w => any([w[0]], ['apply', 'destroy', 'import']), tofu: w => any([w[0]], ['apply', 'destroy', 'import']),
  pulumi: w => any([w[0]], ['up', 'update', 'destroy']), cdk: w => any([w[0]], ['deploy', 'destroy']),
  serverless: w => any([w[0]], ['deploy', 'remove']), sls: w => any([w[0]], ['deploy', 'remove']),
  kubectl: (_, all) => {
    const [verb, ...rest] = verbs(all, KUBECTL_VALUE, KUBECTL);
    return verb === 'rollout' ? any(verbs(rest, KUBECTL_VALUE, names('status history restart undo pause resume')).slice(0, 1), ['restart', 'undo']) :
      any([verb], ['apply', 'create', 'delete', 'replace', 'patch', 'scale', 'drain', 'edit']);
  },
  helm: (_, all) => any(verbs(all, HELM_VALUE, HELM).slice(0, 1), ['install', 'upgrade', 'uninstall', 'rollback']),
  vercel: (w, all) => any(all, ['--prod', '--production', '--target=production']) || all[all.indexOf('--target') + 1 || all.length] === 'production' || w[0] === 'promote',
  netlify: (w, all) => w[0] === 'deploy' && any(all, ['--prod', '--production', '-p', '--prod=true']),
  changeset: w => w[0] === 'publish', changesets: w => w[0] === 'publish', lerna: w => w[0] === 'publish',
  'semantic-release': (_, all) => !any(all, ['--dry-run', '-d', '--dry-run=true', '--help', '-h', '--version', '-v']), np: (_, all) => !any(all, ['--preview', '--help', '--version']),
  mvn: w => any(w, ['deploy', 'release:perform', 'deploy:deploy']), mvnw: w => any(w, ['deploy', 'release:perform', 'deploy:deploy']),
  gradle: (w, all) => w.some(task => /(?:^|:)publish(?!\w*ToMavenLocal$)\w*$/.test(task)) && !any(all, ['--dry-run', '-m']), gradlew: (w, all) => w.some(task => /(?:^|:)publish(?!\w*ToMavenLocal$)\w*$/.test(task)) && !any(all, ['--dry-run', '-m']),
  fly: w => w[0] === 'deploy', flyctl: w => w[0] === 'deploy', firebase: w => w[0] === 'deploy', 'firebase-tools': w => w[0] === 'deploy',
  wrangler: w => any([w[0]], ['deploy', 'publish']) || w[0] === 'pages' && w[1] === 'deploy', kamal: w => any([w[0]], ['deploy', 'rollback', 'remove']),
  cap: w => w.includes('deploy'), eb: w => w[0] === 'deploy', gcloud: w => w.includes('deploy'),
};
// Tools that add or remove dependencies, by name: the packages named, [] for none, null for no change.
const after = (w, count) => w.slice(count);
// uv lock --upgrade takes every package, --upgrade-package and -P one each.
function upgraded(all) {
  if (any(all, ['--upgrade', '-U'])) return [];
  const found = all.flatMap((value, at) => ['-P', '--upgrade-package'].includes(value) ? all[at + 1] ?? [] : /^(?:-P|--upgrade-package=)(.+)$/s.exec(value)?.[1] ?? []);
  return found.length ? found : null;
}
const PACKAGES = {
  __proto__: null,
  cargo: w => any([w[0]], ['add', 'remove', 'rm', 'update']) ? after(w, 1) : null,
  poetry: w => any([w[0]], ['add', 'remove', 'update']) ? after(w, 1) : null,
  uv: (w, all) => any([w[0]], ['add', 'remove']) ? after(w, 1) : any([w[0]], ['lock', 'sync']) ? upgraded(all) : null,
  pipenv: w => any([w[0]], ['install', 'uninstall']) && w.length > 1 || any([w[0]], ['update', 'upgrade']) ? after(w, 1) : null,
  bundle: w => any([w[0]], ['add', 'remove', 'update']) ? after(w, 1) : null,
  go: w => w[0] === 'get' && w.length > 1 ? after(w, 1) : null,
  dotnet: w => any([w[0]], ['add', 'remove']) && w.includes('package') ? w.slice(w.indexOf('package') + 1) : null,
  deno: w => any([w[0]], ['add', 'remove']) ? after(w, 1) : null,
  conda: w => any([w[0]], ['install', 'remove', 'uninstall']) && w.length > 1 || any([w[0]], ['update', 'upgrade']) ? after(w, 1) : null,
  mamba: w => any([w[0]], ['install', 'remove', 'uninstall']) && w.length > 1 || any([w[0]], ['update', 'upgrade']) ? after(w, 1) : null,
};
// Migration and schema tools, by name: 'reset', 'drop', 'migrate' or null.
const sequelize = w => w[0] === 'db:drop' ? 'drop' : w[0] === 'db:migrate:undo:all' ? 'reset' : /^db:(?:migrate|seed)/.test(w[0] ?? '') ? 'migrate' : null;
const DATABASES = {
  __proto__: null,
  supabase: w => w[0] === 'db' && w[1] === 'reset' ? 'reset' : null,
  heroku: w => w[0] === 'pg:reset' ? 'reset' : null,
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
// Options these tools take before their verb, or among its words, whose value is no word of theirs.
const VALUED = {
  __proto__: null,
  alembic: '-c --config -n --name -x', knex: '--knexfile --cwd --env --client --connection --migrations-directory', sequelize: '--config --env --url --options-path --migrations-path --seeders-path --models-path',
  'sequelize-cli': '--config --env --url --options-path --migrations-path --seeders-path --models-path', typeorm: '-d --dataSource -f --config -c --connection', diesel: '--database-url --config-file --migration-dir --locked-schema',
  'drizzle-kit': '--config', poetry: '-C --directory -P --project', uv: '--directory --project --config-file --cache-dir --color -P --upgrade-package --python -p --group --extra --index --default-index --index-url -i', cargo: '--manifest-path --config --color -Z -C --target-dir',
  gh: '-R --repo', twine: '-r --repository --repository-url -u --username -p --password -c --comment --config-file --cert', pulumi: '-s --stack -C --cwd --color', bundle: '--gemfile --jobs -j --retry', conda: '-n --name -p --prefix -c --channel', mamba: '-n --name -p --prefix -c --channel',
  fly: '-a --app -c --config', flyctl: '-a --app -c --config', wrangler: '-c --config -e --env --name', firebase: '-P --project --only --config', 'firebase-tools': '-P --project --only --config', mvn: '-f --file -s --settings -pl --projects -P -T', mvnw: '-f --file -s --settings -pl --projects -P -T', kamal: '-c --config-file -d --destination', eb: '--profile --region -r',
};
// Tools that run the command given after one of these words, or with direct after their own
// name, as npx does. value: their options that take one. folder: the ones that enter a folder.
// script: options whose value is a command line. tools: any word that is no command of
// their own names a tool to run.
const RUNNERS = {
  npx: { direct: true, value: '-p --package -w --workspace', script: '-c --call' },
  bunx: { direct: true, value: '-p --package' },
  uvx: { direct: true, value: '--from --with --with-requirements --with-editable -p --python --index --index-url --env-file' },
  npm: { verbs: 'exec x', value: '-w --workspace -p --package --prefix -C --registry --cache --userconfig --loglevel --tag --access --omit --include --install-strategy --before --depth --otp --auth-type --audit-level --lockfile-version --cpu --os --libc', script: '-c --call' },
  pnpm: { verbs: 'exec dlx', tools: true, value: '--filter -F --filter-prod --package --registry --reporter --loglevel --workspace-concurrency --resume-from --tag --access -C --dir', folder: '-C --dir' },
  yarn: { verbs: 'exec dlx run', tools: true, value: '--cwd -p --package --registry --cache-folder --tag --access --modules-folder --network-timeout --network-concurrency --mutex --use-yarnrc', folder: '--cwd' },
  bun: { verbs: 'x run', tools: true, value: '--cwd --filter -F -p --package -r --preload --env-file --registry --config --tag --access', folder: '--cwd' },
  uv: { verbs: 'run', value: '--with --with-requirements --with-editable -p --python --group --no-group --only-group --extra --no-extra --package --env-file --directory --project --index --default-index --index-url -i --extra-index-url --find-links -f --cache-dir --config-file --from --color', folder: '--directory' },
  poetry: { verbs: 'run', value: '-C --directory -P --project', folder: '-C --directory' },
  pipenv: { verbs: 'run', value: '--python' },
  pipx: { verbs: 'run', value: '--spec --python --pip-args --index-url -i' },
  bundle: { verbs: 'exec', value: '--gemfile' },
  corepack: { direct: true, value: '' },
  // These set the environment and run what follows, most of them behind a --.
  dotenv: { direct: true, verbs: 'run', value: '-e -v -p -f --file' },
  'dotenv-cli': { direct: true, value: '-e -v -p' },
  dotenvx: { verbs: 'run', value: '-f --env-file -e --env -fk --env-keys-file -fv --env-vault-file --convention' },
  'env-cmd': { direct: true, value: '-f --file -e --environments -r --rc-file' },
  doppler: { verbs: 'run', value: '-p --project -c --config -t --token --scope --name-transformer --mount --mount-format --mount-template', script: '--command' },
  op: { verbs: 'run', value: '--env-file --account --config --session' },
  infisical: { verbs: 'run', value: '--env --path --projectId --token --domain --tags', script: '-c --command' },
};
const BUILT_IN = names('access add audit bin c cache config create dedupe deploy dlx doctor env exec global help i import info init install link list ln login logout ls node outdated owner pack patch patch-commit plugin pm policies prune publish r rebuild remove rm root run search set setup store test un uninstall unlink up update upgrade upgrade-interactive version why workspace workspaces x');

// How many of the next words belong to this option of a shell: -o pipefail, -eo pipefail, --rcfile x.
// zsh and ksh take the rest of the word as the name, as in -oerrexit.
function shellValues(name, option) {
  if (/^--(?:rcfile|init-file|emulate)$/.test(option)) return 1;
  if (!/^[-+][A-Za-z]+$/.test(option)) return 0;
  return ['zsh', 'ksh'].includes(name) ? Number(option.search(/[oO]/) === option.length - 1) : option.match(/[oO]/g)?.length ?? 0;
}
// Whether a command takes what it reads as code.
function runsInput(words) {
  const [first, ...rest] = words;
  if (!first?.literal) return false;
  const name = program(first.value), values = rest.map(word => word.value);
  if (SHELLS.has(name)) {
    for (let i = 0; i < values.length; i++) {
      if (['-s', '--', '/dev/stdin'].includes(values[i])) return true;
      if (/^-[A-Za-z]*c[A-Za-z]*$/.test(values[i]) || !/^[-+]/.test(values[i])) return false;
      i += shellValues(name, values[i]);
    }
    return true;
  }
  if (!INTERPRETERS.has(name)) return false;
  for (let i = 0; i < values.length; i++) {
    if (values[i] === '-' || values[i] === '/dev/stdin') return true;
    if (codeOption(name, values[i]) || !values[i].startsWith('-')) return false;
    if (OPTION_VALUE[name].test(values[i])) i++;
  }
  return true;
}
// What a shell is given to run: the place of the text of its -c, or of its script. What follows a script belongs to that script.
// Whether a find only takes folders that are empty, which every one of these spellings says; below:
// from -mindepth. null for any other search.
function emptySearch(expression) {
  let folders = false, empty = false, below = 0;
  for (let i = 0; i < expression.length; i++) {
    const { value, literal } = expression[i], next = expression[i + 1];
    if (!literal) return null;
    if (value === '-type' && next?.value === 'd') { folders = true; i++; }
    else if (value === '-empty') empty = true;
    else if (value === '-mindepth' && next?.literal && /^\d+$/.test(next.value)) { below = Number(next.value); i++; }
    else if (value === '-delete') return folders && empty && expression.slice(i + 1).every(word => /^-print0?$/.test(word.value)) ? { below } : null;
    else if (!/^-(?:depth|d|print0?)$/.test(value)) return null;
  }
  return null;
}
// Which files below the folders find -delete takes: those of this name, only files (-type f), only
// what lies that many levels down (below, from -mindepth), or, where unread is set, not all of them
// for a reason its words do not settle. more: all the files, and perhaps something besides. null when
// it takes everything. Only what stands before -delete limits it, except -mindepth, which holds for
// the whole search wherever it stands.
// Whether a name fits practically every file: *, *.*, ?*, [a-z]*.
const fitsAll = pattern => /^[*?]*\*[*?]*(?:\.[*?]*\*[*?]*)?$/.test(pattern.replace(/^\[[^\]]+\]/, '?').replace(/\[[^\]]+\]/g, 'a'));
// The same of a path, where a wildcard takes slashes too: only what follows the last one says which files.
const namesFiles = pattern => /[*?]/.test(pattern) && /[^*?.\/]/.test(pattern.slice(pattern.lastIndexOf('*') + 1));
// Whether every file these conditions of find pass on has a name they give. Of the branches between -o
// only those that print or run something count, where one does.
function findsByName(expression) {
  // Nested deeper than anyone writes, it says nothing.
  if (expression.filter(({ value }) => ['(', '!', '-not'].includes(value)).length > 200) return false;
  let at = 0;
  const either = () => {
    const branches = [];
    do branches.push(all()); while (/^(?:-o|-or|,)$/.test(expression[at]?.value ?? '') && ++at);
    const acting = branches.filter(branch => branch.acts);
    return { named: (acting.length ? acting : branches).every(branch => branch.named), acts: acting.length > 0 };
  };
  const all = () => {
    const found = { named: false, acts: false };
    while (at < expression.length && !/^(?:-o|-or|,|\))$/.test(expression[at].value)) {
      const one = single();
      found.named ||= one.named; found.acts ||= one.acts;
    }
    return found;
  };
  const single = () => {
    const { value } = expression[at++], next = expression[at];
    if (value === '!' || value === '-not') return at < expression.length ? { ...single(), named: false } : { named: false, acts: false };
    if (value === '(') { const inside = either(); at++; return inside; }
    if (/^-print0?$/.test(value)) return { named: false, acts: true };
    if (!/^-(?:i?name|i?path|i?wholename)$/.test(value) || !next) return { named: false, acts: false };
    at++;
    return { named: next.literal && (/name$/.test(value) && !/whole/.test(value) ? !fitsAll(next.value) : namesFiles(next.value)), acts: false };
  };
  return either().named;
}
function findFilter(expression) {
  let name = null, names = null, files = false;
  // The last -mindepth counts. What -exec or -fprintf is given may only look like one.
  const depth = expression.some(word => /^-(?:exec|execdir|ok|okdir|fprintf)$/.test(word.value)) ? null : expression.findLast((_, at) => expression[at - 1]?.value === '-mindepth');
  const known = !depth || depth.literal && /^\d+$/.test(depth.value), below = known && depth ? Number(depth.value) : 0;
  let unread = !known;
  const unsettled = () => ({ unread: true, ...(below && { below }) });
  for (let i = 0; i < expression.length; i++) {
    const { value, literal, glob } = expression[i], next = expression[i + 1];
    if (value === '-delete') {
      // Another branch behind it may delete by other conditions.
      const rest = expression.slice(i + 1), unknown = word => !word.literal || word.glob;
      if ((name || names || unread) && rest.some(word => unknown(word) || /^(?:-delete|-o|-or|,)$/.test(word.value))) return unsettled();
      if (files && rest.some(word => unknown(word) || word.value === '-delete')) return { files, more: true, ...(below && { below }) };
      break;
    }
    if (/^-(?:print0?|ls|depth|d|a|and|follow|x?dev|mount|noleaf)$/.test(value)) continue;
    if (value === '-prune') { unread = true; continue; }
    const byName = word => /^-i?name$/.test(word?.value ?? '');
    const nameOf = (test, pattern) => byName(test) && pattern?.literal && !/[[\\{]/.test(pattern.value) ? { pattern: pattern.value, fold: test.value === '-iname' } : null;
    if (value === '-mindepth') i++;
    else if (value === '-type' && next?.value === 'f') { files = true; i++; }
    else if (nameOf(expression[i], next)) { name ??= nameOf(expression[i], next); i++; }
    else if (/^(?:!|-not)$/.test(value) && /^-i?(?:path|wholename)$/.test(next?.value ?? '') && expression[i + 2]?.literal) { unread = true; i += 2; }
    else if (value === '(' && !names) {
      // A group of positive name tests joined by OR narrows the outer conjunction.
      const group = [];
      let end = i + 1;
      for (;;) {
        const alternative = nameOf(expression[end], expression[end + 1]);
        if (!alternative) return unsettled();
        group.push(alternative);
        end += 2;
        if (!/^-o(?:r)?$/.test(expression[end]?.value ?? '')) break;
        end++;
      }
      if (expression[end]?.value !== ')') return unsettled();
      names = group;
      i = end;
    }
    else if (/^-(?:i?name|o|or|not|prune|exec|execdir|ok|okdir)$|^[!(),]$/.test(value) || !literal || glob) return unsettled();
    else { unread = true; if (/^-(?:maxdepth|type|size|user|group|perm|newer\w*|[acm](?:time|min)|i?path|i?wholename|i?regex)$/.test(value)) i++; }
  }
  return name || names || unread || files || below ? { ...(name && { name }), ...(names && { names }), ...(files && { files }), ...(below && { below }), ...(unread && { unread }) } : null;
}
function shellCode(name, args) {
  // "$RUN" is one word whatever it holds, so it is the script, unless an option with code comes after it.
  let quoted = -1;
  for (let i = 0; i < args.length; i++) {
    const { value, literal, refs } = args[i];
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(value)) {
      let at = i + 1 + shellValues(name, value);
      while (/^[-+]./.test(args[at]?.value ?? '') && args[at].value !== '--') at += 1 + shellValues(name, args[at].value);
      return { code: ['--', '-'].includes(args[at]?.value) ? at + 1 : at, script: -1 };
    }
    if (value === '--' || value === '-') return { code: -1, script: quoted >= 0 ? quoted : i + 1 };
    // A name of which a part stands here, such as "$DIR/run.sh", is the script as well.
    const known = literal || refs?.[0]?.process || value.length > (refs ?? []).reduce((sum, ref) => sum + ref.end - ref.start, 0);
    if (!/^[-+]./.test(value) && known) return { code: -1, script: quoted >= 0 ? quoted : i };
    if (quoted < 0 && refs?.[0]?.name && !refs[0].bare) quoted = i;
    i += shellValues(name, value);
  }
  return { code: -1, script: quoted };
}
// Whether claude plugin takes Arbiter away: by its name, with every other plugin, or with its marketplace.
function turnsOffArbiter(args) {
  const at = args.findIndex(word => /^plugins?$/.test(word.value));
  if (at < 0 || !args.slice(0, at).every((word, index) => word.value.startsWith('-') || args[index - 1]?.value.startsWith('-'))) return false;
  const { paths, has } = getopt(args.slice(at + 1), 's', 'scope'), [verb, ...rest] = paths.map(word => word.value);
  const named = words => words.some(word => /^agent-arbiter(?:@.+)?$/.test(word));
  if (verb === 'marketplace') return ['remove', 'rm'].includes(rest[0]) && named(rest.slice(1));
  return verb === 'disable' && has('a', 'all') || ['disable', 'uninstall', 'remove'].includes(verb) && named(rest);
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
const XARGS_VALUE = new Set(['-I', '-J', '-R', '-S', '-n', '-P', '-L', '-d', '-E', '-s', '-a', '--max-args', '--max-procs',
  '--delimiter', '--arg-file', '--max-lines', '--max-chars']);
const SAIL_PASSTHROUGH = new Set(['composer', 'npm', 'npx', 'yarn', 'pnpm', 'bun', 'node', 'php', 'mysql',
  'mariadb', 'psql', 'redis', 'redis-cli', 'bash', 'sh']);
const MAX_DEPTH = 4;
const MAX_COMMANDS = 64;
// The folder of a command told to run elsewhere, in words that do not show where.
const UNREAD = '';
// One operand nothing in the command shows.
// The substitutions that print the branch checked out.
const CURRENT_BRANCH = /^(?:\$\(|`)\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+(?:--short\s+(?:-q\s+)?|-q\s+--short\s+)HEAD)\s*(?:\)|`)$/;
const UNREAD_ITEM = { type: 'word', value: '{}', literal: false, refs: [{ name: null, start: 0, end: 2 }], opaque: true };

// The working directory inside a container or on another host: its paths are not this machine's.
const REMOTE = false;
const TEMPORARY = /^\/(?:private\/)?(?:tmp|var\/(?:tmp|folders))\/./;

// The files these write besides their output, by an option or as an operand.
const OUTPUTS = {
  __proto__: null,
  sort: args => getopt(args, 'ktSTo', 'output key field-separator buffer-size temporary-directory compress-program batch-size parallel files0-from random-source').value('o output'),
  uniq: args => getopt(args, 'fsw', 'skip-fields skip-chars check-chars').paths.slice(1, 2),
  shred: args => getopt(args, 'ns', 'iterations size random-source').paths,
  sponge: args => getopt(args, '').paths,
  openssl: args => args.filter((_, at) => /^--?(?:out|keyout|CAkeyout|writerand)$/.test(args[at - 1]?.value ?? '')),
  split: args => getopt(args, 'abCnltp', 'suffix-length bytes line-bytes number lines separator filter additional-suffix').paths.slice(1, 2).map(word => ({ ...word, value: word.value + 'aa' })),
  yq: args => { const { paths, has } = getopt(args.filter((word, at) => at || !/^(?:e|ea|eval|eval-all)$/.test(word.value)), 'opI', 'output-format input-format indent expression from-file split-exp'); return has('i', 'inplace') ? args.some(word => /^(?:ea|eval-all)$/.test(word.value)) ? paths.slice(1, 2) : paths.slice(1) : []; },
};
// The files a formatter rewrites where it is given a folder: it passes over kinds it does not know. Named by the
// command, or by the command and its verb. short and long: the options that take a value. writes: whether these
// options make it rewrite files and not only look, as most do by themselves. all: without a path it goes over the
// folder it runs in; always: whatever path it is given. ignores: it passes over what .gitignore names in a folder.
const CODE_FILES = 'js jsx cjs mjs ts tsx cts mts vue svelte astro', PYTHON = 'py pyi ipynb';
const PRETTY = CODE_FILES + ' es6 json jsonc json5 css scss less pcss postcss html htm hbs handlebars md markdown mdx yaml yml graphql gql graphqls php twig xml toml sql prisma java rb sh';
// The folders these leave out unless told otherwise, as their documentation says: /name only where they start, name anywhere. dots: also those whose name begins with a dot.
const PYTHON_SKIPS = { folders: ['.venv', 'venv', '.tox', '.nox', '.eggs', '__pypackages__', '_build', 'buck-out', 'dist'] }, GO_SKIPS = { folders: ['vendor', 'testdata'], dots: true };
const checks = has => !has('', 'check', 'diff'), fixes = has => has('', 'fix');
const FORMATS = {
  __proto__: null,
  eslint: { kinds: CODE_FILES, short: 'cof', long: 'config ignore-path plugin parser format rulesdir rule cache-location resolve-plugins-relative-to output-file ext', writes: has => has('', 'fix') && !has('', 'fix-dry-run'), all: true },
  prettier: { kinds: PRETTY, long: 'config ignore-path plugin parser format cache-location', writes: has => has('w', 'write'), ignores: true },
  oxlint: { kinds: CODE_FILES, short: 'cADW', long: 'config tsconfig ignore-path ignore-pattern format', writes: has => has('', 'fix', 'fix-suggestions', 'fix-dangerously'), all: true },
  oxfmt: { kinds: PRETTY, short: 'c', long: 'config ignore-path', writes: has => !has('', 'check', 'list-different'), all: true },
  ...Object.fromEntries(['check', 'format', 'lint'].map(verb => ['biome ' + verb, { kinds: CODE_FILES + ' json jsonc css graphql gql html', long: 'config-path max-diagnostics reporter only skip stdin-file-path', writes: has => has('', 'write', 'fix', 'apply', 'apply-unsafe'), all: true }])),
  ...Object.fromEntries(['xo', 'standard', 'semistandard', 'ts-standard'].map(name => [name, { kinds: CODE_FILES, writes: fixes, all: true, ...(/^(?:ts-)?standard$/.test(name) && { skips: { folders: ['node_modules', '/coverage', '/vendor'], dots: true } }) }])),
  'deno fmt': { kinds: CODE_FILES + ' json jsonc md css scss less html yaml yml sql', short: 'c', long: 'config ignore ext', writes: checks, all: true },
  'deno lint': { kinds: CODE_FILES, short: 'c', long: 'config ignore ext', writes: fixes, all: true },
  'dprint fmt': { kinds: PRETTY + ' rs', short: 'c', long: 'config plugins excludes', writes: has => !has('', 'diff', 'stdin'), all: true },
  stylelint: { kinds: 'css scss sass less pcss vue svelte html', short: 'cof', long: 'config formatter ignore-path output-file custom-syntax', writes: fixes },
  markdownlint: { kinds: 'md markdown', short: 'cipor', long: 'config ignore ignore-path output rules', writes: has => has('f', 'fix') },
  'markdownlint-cli2': { kinds: 'md markdown', long: 'config', writes: fixes },
  black: { kinds: PYTHON, short: 'ltWc', long: 'line-length target-version config include exclude extend-exclude force-exclude workers code required-version stdin-filename line-ranges', writes: has => !has('c', 'check', 'diff', 'code'), ignores: true, skips: { folders: [...PYTHON_SKIPS.folders, 'build'] } },
  isort: { kinds: PYTHON, short: 'lsmtopbfwj', long: 'profile settings-path settings-file sp line-length skip skip-glob extend-skip extend-skip-glob filename src jobs', writes: has => !has('cd', 'check', 'check-only', 'diff', 'stdout'), skips: { folders: ['.venv', 'venv', '.tox', '.nox', '.eggs', '_build', 'buck-out', 'build', 'dist', 'node_modules'] } },
  'ruff format': { kinds: PYTHON, long: 'config line-length target-version exclude extension stdin-filename range cache-dir', writes: checks, all: true, ignores: true, skips: { folders: [...PYTHON_SKIPS.folders, 'node_modules'] } },
  'ruff check': { kinds: PYTHON, short: 'o', long: 'config select ignore extend-select extend-ignore fixable unfixable per-file-ignores output-format output-file target-version exclude line-length cache-dir', writes: has => has('', 'fix', 'fix-only') && !has('', 'diff'), all: true, ignores: true, skips: { folders: [...PYTHON_SKIPS.folders, 'node_modules'] } },
  autopep8: { kinds: PYTHON, short: 'pj', long: 'max-line-length ignore select exclude indent-size global-config jobs', writes: has => has('i', 'in-place') && !has('d', 'diff') },
  yapf: { kinds: PYTHON, short: 'el', long: 'style exclude lines', writes: has => has('i', 'in-place') && !has('d', 'diff') },
  autoflake: { kinds: PYTHON, long: 'imports exclude', writes: has => has('i', 'in-place') && !has('c', 'check') },
  docformatter: { kinds: PYTHON, short: 'e', long: 'exclude config', writes: has => has('i', 'in-place') },
  ...Object.fromEntries(['gofmt', 'goimports', 'gofumpt'].map(name => [name, { kinds: 'go', short: 'r', writes: has => has('w') }])),
  'go fmt': { kinds: 'go', all: true, skips: GO_SKIPS }, 'go fix': { kinds: 'go', all: true, skips: GO_SKIPS },
  'golangci-lint run': { kinds: 'go', short: 'cED', long: 'config enable disable timeout', writes: fixes, all: true },
  'golangci-lint fmt': { kinds: 'go', short: 'cE', long: 'config enable', writes: has => !has('d', 'diff'), all: true },
  'cargo fmt': { kinds: 'rs', writes: (has, args) => !args.some(word => word.value === '--check'), always: true, skips: { folders: ['/target'] } },
  'cargo fix': { kinds: 'rs', always: true, skips: { folders: ['/target'] } }, 'cargo clippy': { kinds: 'rs', writes: fixes, always: true, skips: { folders: ['/target'] } },
  rustfmt: { kinds: 'rs', long: 'config config-path edition emit print-config', writes: (has, args) => !has('', 'check') && !args.some(word => /^(?:--emit=)?(?:stdout|json|checkstyle)$/.test(word.value)) },
  ...Object.fromEntries(['terraform fmt', 'tofu fmt'].map(name => [name, { kinds: 'tf tfvars hcl', writes: (has, args) => !args.some(word => /^--?(?:check|write=false)$/.test(word.value)), all: true }])),
  'dart format': { kinds: 'dart', short: 'ol', long: 'output line-length show', writes: (has, args) => !args.some(word => /^(?:--output=|-o)?(?:none|show|json)$/.test(word.value)) },
  'dart fix': { kinds: 'dart', writes: has => has('', 'apply'), all: true },
  swiftformat: { kinds: 'swift', long: 'config rules disable enable exclude swiftversion', writes: has => !has('', 'lint', 'dryrun') },
  'swift-format format': { kinds: 'swift', long: 'configuration', writes: has => has('i', 'in-place') },
  'clang-format': { kinds: 'c h cc cpp cxx hpp hh hxx m mm java js ts proto cs', long: 'style', writes: has => has('i') && !has('n', 'dry-run') },
  shfmt: { kinds: 'sh bash zsh mksh bats', short: 'i', long: 'indent language-dialect filename', writes: has => has('w', 'write') },
  stylua: { kinds: 'lua luau', short: 'fg', long: 'config-path glob', writes: has => !has('', 'check') },
  'php-cs-fixer fix': { kinds: 'php', long: 'config rules format cache-file path-mode', writes: has => !has('', 'dry-run'), all: true },
  pint: { kinds: 'php', long: 'config preset', writes: has => !has('', 'test'), all: true, skips: { folders: ['vendor'] } },
  phpcbf: { kinds: 'php inc', long: 'standard extensions ignore', all: true },
  ...Object.fromEntries(['rubocop', 'standardrb'].map(name => [name, { kinds: 'rb rake gemspec ru', short: 'cfo', long: 'config format out only except', writes: has => has('aAx', 'fix', 'autocorrect', 'autocorrect-all', 'auto-correct', 'auto-correct-all', 'fix-layout'), all: true, ...(name === 'rubocop' && { skips: { folders: ['/vendor', '/node_modules', '/tmp'], dots: true } }) }])),
  ...Object.fromEntries(['taplo fmt', 'taplo format'].map(name => [name, { kinds: 'toml', short: 'co', long: 'config option', writes: checks, all: true }])),
  'buf format': { kinds: 'proto', short: 'o', long: 'output config path exclude-path', writes: has => has('w', 'write'), all: true },
  'mix format': { kinds: 'ex exs heex', long: 'dot-formatter', writes: has => !has('', 'check-formatted', 'dry-run'), all: true },
  ktlint: { kinds: 'kt kts', short: 'R', long: 'reporter ruleset editorconfig', writes: has => has('F', 'format'), all: true },
  'google-java-format': { kinds: 'java', writes: has => has('ir', 'replace') },
  ...Object.fromEntries(['sqlfluff fix', 'sqlfluff format'].map(name => [name, { kinds: 'sql', short: 'd', long: 'dialect config rules', all: true }])),
  'zig fmt': { kinds: 'zig zon', long: 'exclude', writes: has => !has('', 'check') },
  'dotnet format': { kinds: 'cs vb fs', long: 'severity diagnostics include exclude verbosity report', writes: has => !has('', 'verify-no-changes'), always: true },
  djlint: { kinds: 'html htm hbs jinja j2 twig', long: 'extension profile indent', writes: has => has('', 'reformat') },
};
const FORMAT_VERBS = new Set(Object.keys(FORMATS).filter(name => name.includes(' ')).map(name => name.split(' ')[0]));
// What a formatter is given to go over: its entry, the words, and its options. null where it writes nothing.
function formatting(name, args) {
  let verb = -1;
  if (FORMAT_VERBS.has(name)) verb = args.findIndex(word => !/^[-+]/.test(word.value));
  const entry = FORMATS[name] ?? (verb < 0 ? null : FORMATS[name + ' ' + args[verb].value]);
  if (!entry) return null;
  const rest = args.slice(verb + 1), { paths, has, value } = getopt(rest, entry.short ?? '', entry.long ?? '');
  if (entry.writes && !entry.writes(has, rest)) return null;
  const given = entry.always ? [] : paths.map(word => /^go /.test(name + ' ') && word.value.endsWith('/...') ? { ...word, value: word.value.slice(0, -4) || '.' } : word);
  return { entry, names: kinds(entry.kinds), paths: given, whole: entry.always || !given.length && Boolean(entry.all), has, value };
}
// The folders and names a pattern in quotes stands for, which the formatter reads itself: "src/**/*.{ts,tsx}" is every
// *.ts and *.tsx in src. null: more ways to read it than are looked at.
function quotedPattern(text) {
  let ways = [text];
  for (let at = 0; at < ways.length && ways.length <= 32;) {
    const found = /\{([^{}]*,[^{}]*)\}/.exec(ways[at]);
    if (!found) { at++; continue; }
    if (found[1].split(',').length > 32) return null;
    ways.splice(at, 1, ...found[1].split(',').map(part => ways[at].slice(0, found.index) + part + ways[at].slice(found.index + found[0].length)));
  }
  if (ways.length > 32) return null;
  return ways.map(way => {
    const parts = way.split('/'), first = parts.findIndex(part => /[*?[{(]/.test(part)), last = parts.at(-1);
    return first < 0 ? { path: way } : { folder: parts.slice(0, first).join('/') || (way.startsWith('/') ? '/' : '.'), name: /^\*+$|[{()]/.test(last) ? null : last,
      // Without ** it goes no deeper than it is long.
      ...(!way.includes('**') && { above: parts.length - first }) };
  });
}
function kinds(endings) { return endings.split(' ').map(ending => ({ pattern: '*.' + ending, fold: true })); }
const PACKERS = /^(?:p?g(?:un)?zip|gunzip|(?:lb|pb|b)(?:un)?zip2|(?:un)?(?:xz|lzma|zstd|lz4))$/;
// The options of these prefixes that take the next word, and those that take one word before the command: a duration,
// a lock file, a priority or a set of processors.
const PREFIX_VALUES = {
  __proto__: null,
  sudo: names('-u -g -h -p -C -D -T --user --group --host --prompt --chdir'), env: names('-u --unset -C --chdir'), doas: names('-u -C'),
  nice: names('-n --adjustment'), timeout: names('-k --kill-after -s --signal'), flock: names('-w --wait --timeout -E --conflict-exit-code'),
  ionice: names('-c --class -n --classdata -p --pid -P --pgid -u --uid'), chrt: names('-T --sched-runtime -P --sched-period -D --sched-deadline'), caffeinate: names('-t -w'),
  watch: names('-n --interval'), 'xvfb-run': names('-e --error-file -f --auth-file -n --server-num -p --xauth-protocol -s --server-args -w --wait'),
};
const PREFIX_OPERAND = names('timeout flock chrt taskset');
function unwrap(words, directory) {
  let index = 0, elevated = false, unread = false;
  // What stands before a command without being one, also as its condition.
  while (words[index]?.literal) {
    const word = words[index].value;
    if (word === 'function' || word === 'coproc' && words[index + 2]?.value === '{') index += 2;
    else if (/^(?:if|while|until|do|then|else|elif|coproc|!|time|\{)$/.test(word)) {
      index++;
      while (word === 'time' && ['-p', '--'].includes(words[index]?.value)) index++;
    } else break;
  }
  while (leads(words[index] ?? { value: '' })) index++;
  // What env and sudo take for variables. env $(cat .env) npm start: most likely some, and the command comes after them.
  const variable = name => {
    if (leads(words[index]) || ['env', 'sudo'].includes(name) && unreadName(words[index])) return true;
    // env "$X" npm start: the same in quotes.
    if (name !== 'env' || !words[index + 1] || !manyWords(words[index]) && !unreadName(words[index], true)) return false;
    return unread = true;
  };
  while (words[index]) {
    const name = basename(words[index].value);
    if (!PREFIXES.includes(name)) break;
    // command -v only looks a name up.
    if (name === 'command' && /^-[pvV]*[vV]/.test(words[index + 1]?.value ?? '')) break;
    if (ELEVATE.has(name)) elevated = true;
    index++;
    while (words[index]) {
      const arg = words[index].value;
      if (variable(name)) { index++; continue; }
      if (arg === '--') {
        index++;
        while (['env', 'sudo'].includes(name) && words[index] && variable(name)) index++;
        break;
      }
      if (!arg.startsWith('-')) break;
      index++;
      if (['env', 'sudo'].includes(name) && arg.startsWith('--chdir=')) {
        directory = directory === REMOTE ? REMOTE : words[index - 1].literal && directory ? resolve(directory, arg.slice(8)) : UNREAD;
      }
      if ((name === 'env' && ['-C', '--chdir'].includes(arg)) ||
          (name === 'sudo' && ['-D', '--chdir'].includes(arg))) {
        directory = directory === REMOTE ? REMOTE : words[index]?.literal && directory ? resolve(directory, words[index].value) : UNREAD;
      }
      // env -S splits one word into the command and its words.
      const split = name === 'env' && /^(?:-[iv0]*S|--split-string(?:=|$))/.exec(arg);
      if (split) {
        const whole = arg.length === split[0].length, script = whole ? words[index] : afterOption(words[index - 1], split[0].length);
        return { words: words.slice(whole ? index + 1 : index), script, directory, elevated, unread };
      }
      if (PREFIX_VALUES[name]?.has(arg)) index++;
    }
    if (PREFIX_OPERAND.has(name) && words[index]) index++;
    // watch gives its words to a shell, unless it is told to run them itself.
    if (name === 'watch' && words[index] && !words.slice(0, index).some(word => /^(?:-[a-wyzA-Z]*x|--exec$)/.test(word.value))) return { words: words.slice(index + 1), script: words[index], directory, elevated, unread };
    // flock runs one word as a script behind the lock file.
    if (name === 'flock' && ['-c', '--command'].includes(words[index]?.value)) return { words: words.slice(index + 2), script: words[index + 1], directory, elevated, unread };
  }
  return { words: words.slice(index), directory, elevated, unread };
}

// Whether these words before a command give it a TMPDIR of its own, or none: env by its options, sudo always.
function ownTemporary(words) {
  const env = words.some(word => basename(word.value) === 'env');
  return words.some(word => /^TMPDIR\+?=/.test(word.value) || unreadName(word) || env && manyWords(word) || ['sudo', 'doas'].includes(basename(word.value)) ||
    env && /^-(?:$|[a-zA-Z0-9]*[iu]|-[iu])/.test(word.value));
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
// Options read as getopt does. letters and longs take a value, in the same word or the next;
// joined take one in the same word only.
function getopt(args, letters, longs = '', joined = '', legacyLongs = null) {
  const paths = [], values = [], long = names(longs);
  let flags = '';
  const flagged = new Set();
  for (let i = 0; i < args.length; i++) {
    const word = args[i], arg = word.value;
    if (arg === '--') { paths.push(...args.slice(i + 1)); break; }
    if (!/^-./.test(arg)) { paths.push(word); continue; }
    if (arg.startsWith('--')) {
      const [spelling] = arg.slice(2).split('=');
      const assigned = arg.includes('=');
      const name = assigned ? spelling : legacyLongs?.get(spelling.toLowerCase()) ?? spelling;
      flagged.add(name);
      if (assigned) values.push([name, afterOption(word, name.length + 3)]);
      else if (long.has(name)) values.push([name, args[++i]]);
      continue;
    }
    const at = [...arg].findIndex((letter, index) => index > 0 && (letters + joined).includes(letter));
    flags += arg.slice(1, at < 0 ? undefined : at + 1);
    if (at > 0 && letters.includes(arg[at])) values.push([arg[at], arg.length > at + 1 ? afterOption(word, at + 1) : args[++i]]);
  }
  return { paths, has: (short, ...wanted) => [...short].some(letter => flags.includes(letter)) || wanted.some(name => flagged.has(name)),
    value: wanted => { const list = names(wanted); return values.filter(([name, word]) => word && list.has(name)).map(([, word]) => word); } };
}
const CURL_LONG = 'output output-dir dump-header cookie-jar trace trace-ascii stderr etag-save etag-compare header data data-raw data-binary data-urlencode json form user user-agent request url proxy max-time connect-timeout retry retry-delay retry-max-time cacert cert key cookie referer range write-out upload-file config resolve connect-to interface limit-rate max-redirs netrc-file oauth2-bearer';
// Before --output-dir (curl 7.73), these prefixes could name --output. Those releases took a separate value.
const CURL_LEGACY_LONG = new Map(['out', 'outp', 'outpu'].map(name => [name, 'output']));
const RSYNC_LONG = 'exclude include exclude-from include-from files-from filter rsh rsync-path log-file log-file-format backup-dir suffix temp-dir compare-dest copy-dest link-dest bwlimit timeout contimeout port password-file max-size min-size max-delete chmod chown usermap groupmap out-format info debug partial-dir block-size modify-window address sockopts skip-compress compress-level compress-choice';
// One path below another, as words. A name nothing shows stays inside its folder.
function below(folder, name) {
  if (!name?.value || name.refs?.some(ref => ref.start === 0)) return folder;
  const shift = folder.value.length + 1;
  return { type: 'word', value: folder.value + '/' + name.value, literal: folder.literal && name.literal, glob: folder.glob || name.glob, opaque: folder.opaque || name.opaque,
    ...((folder.refs || name.refs) && { refs: [...folder.refs ?? [], ...(name.refs ?? []).map(ref => ({ ...ref, start: ref.start + shift, end: ref.end + shift }))] }) };
}
// The name a download gets: the last part of its address.
function remoteName(word) {
  const path = word.value.split(/[?#]/)[0], cut = path.lastIndexOf('/') + 1;
  if (cut < 2 || /^[a-z]+:\/\/[^/]*$/i.test(path)) return null;
  const name = afterOption(word, cut), length = path.length - cut;
  return { ...name, value: name.value.slice(0, length), ...(name.refs && { refs: name.refs.filter(ref => ref.end > 0 && ref.start < length).map(ref => ({ ...ref, start: Math.max(ref.start, 0) })) }) };
}
// host:path and rsync://host are on another machine. The : of ${X:-default} is no part of the path.
const elsewhere = word => {
  let { value } = word;
  for (const { start, end } of word.refs ?? []) value = value.slice(0, start) + '_'.repeat(end - start) + value.slice(end);
  return /^(?:[^/]*:|[a-z]+:\/\/)/.test(value);
};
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
    else if (grouped && /^-[A-Za-z0-9]{2,}/.test(option)) {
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
const ENTERS = new Set(['cd', 'pushd']);
// How deep in loops, conditions and functions the shell is after these words.
function depthAfter(words, depth) {
  for (const word of words) {
    if (!KEYWORDS.has(word.value) || word.literal === false) break;
    depth += OPENERS.has(word.value) ? 1 : CLOSERS.has(word.value) && depth > 0 ? -1 : 0;
  }
  return depth;
}
// command and builtin run what follows them, and their options, in this same shell.
function pastHere(words, i) {
  while (['command', 'builtin'].includes(words[i]?.value)) for (i++; ['-p', '--'].includes(words[i]?.value);) i++;
  return i;
}
// Where the name of the command stands: after if, { and the like, and after A=1.
function verbAt(words) {
  let i = 0;
  while (KEYWORDS.has(words[i]?.value) && words[i].literal !== false) i++;
  while (words[i] && leads(words[i])) i++;
  return pastHere(words, i);
}
const runsText = words => ['eval', 'source', '.'].includes(words[verbAt(words)]?.value);
// $(cat .env) and the like bring what is in a file, which the command does not show.
const fromFile = ref => /^\s*(?:(?:cat|[ef]?grep|sed|xargs)\b|<\s*[^<(\s])/.test(ref.runs?.[0] ?? '') && !/<<|\b(?:echo|printf)\b/.test(ref.runs[0]);
// The names a loop over the lines of a file gives a value: while read -r k v; do …; done < .env. A file the command
// itself names elsewhere, and so may have written, counts for nothing.
function lineNames(segments) {
  const found = new Set(), loops = segments.filter(({ words }) => words[0]?.value === 'done');
  const files = loops.length === 1 ? loops[0].segment.flatMap((token, index, all) => token.type === 'redirect' && token.value.includes('<') ? [[token.value, all[index + 1]]] : []) : [];
  const [[kind, file] = []] = files, named = segments.flatMap(({ segment }) => segment).filter(token => token.type === 'word' && token !== file).map(token => token.value);
  if (files.length !== 1 || kind !== '<' || !file || !(file.literal ? !named.includes(file.value) : file.refs?.length === 1 && file.refs[0].process && fromFile(file.refs[0]))) return found;
  for (const { words } of segments) {
    const at = verbAt(words);
    if (words[at]?.value === 'read') for (const word of words.slice(at + 1)) if (word.literal && /^[A-Za-z_]\w*$/.test(word.value)) found.add(word.value);
  }
  found.source = file.literal ? { path: file.value } : { text: file.refs[0].runs[0] };
  return found;
}
// The files such a value comes from; null for one the command does not show.
function sourceFiles({ path, text }, base) {
  const words = path === undefined ? lex(text).tokens.filter(token => token.type === 'word') : [{ literal: true, value: path }];
  return words.filter(word => !word.literal || !word.value.startsWith('-')).map(word => !word.literal || word.refs?.length || typeof base !== 'string' || !isAbsolute(base) && !isAbsolute(word.value) ? null : resolve(base, word.value));
}
// declare -n R=X: what R is given from then on goes to X.
function namesOther(words) {
  const at = verbAt(words);
  return ['declare', 'typeset', 'local'].includes(words[at]?.value) && words.slice(at + 1).some(word => /^-\w*n/.test(word.value));
}
// Whether a command may give any variable a value, as part of the name is only known to the shell: export TMP$X=1,
// or export "$X", where X may hold the name and the value.
// lines: the names that hold what a file has in its lines. wary: what a file holds may be any name too.
function changesAny(words, lines = null, wary = false) {
  const taken = ref => !wary && fromFile(ref), shown = ref => taken(ref) || lines?.has(ref.name);
  const at = verbAt(words), verb = words[at]?.value, rest = words.slice(at + 1);
  if (namesOther(words)) return true;
  if (['export', 'readonly', 'local', 'declare', 'typeset'].includes(verb))
    // -p, -f and -F only print.
    return rest.some(word => unreadName(word) && !(lines?.size && word.refs.every(shown))) || !rest.some(word => /^-\w*[pfF]/.test(word.value)) &&
      rest.some(word => (unreadName(word, true) || manyWords(word)) && !(word.refs.some(taken) || lines?.size && word.refs.every(shown)));
  if (verb === 'printf') return rest.some((word, index) => rest[index - 1]?.value === '-v' && unreadName(word, true));
  return ['read', 'unset', 'getopts', 'mapfile', 'readarray'].includes(verb) &&
    rest.some((word, index) => unreadName(word, true) && !(verb === 'read' && /^-[a-zA-Z]*[dinNptu]$/.test(rest[index - 1]?.value ?? '')));
}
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
  // F+=x and F[1]=x are found below.
  for (; words[i] && leads(words[i]); i++) if (assignment(words[i])) leading.push(assigned(words[i]));
  // NAME=value before a command holds for that command alone, except before a few that keep
  // it, so afterwards the value is not known.
  found.push(...words[i] ? leading.map(([name]) => [name]) : leading);
  i = pastHere(words, i);
  const verb = words[i]?.value, rest = words.slice(i + 1);
  if (['export', 'local', 'declare', 'typeset', 'readonly', 'read', 'unset', 'getopts', 'mapfile', 'readarray', 'let'].includes(verb) || verb === 'printf' && rest.some(word => word.value === '-v'))
    for (const word of rest) {
      if (assignment(word) && verb !== 'let') found.push(assigned(word));
      else if (!(verb === 'export' || verb === 'readonly') && /^[A-Za-z_]\w*/.test(word.value)) found.push([/^\w+/.exec(word.value)[0]]);
    }
  for (const word of words) { const added = /^([A-Za-z_]\w*)(?:\+=|\[)/.exec(word.value); if (added) found.push([added[1]]); }
  return found;
}
// cleanup() { rm -rf "$tmp"; }; trap cleanup EXIT, where nothing else names cleanup: the trap runs what is in it, with
// the names as they are by then.
function trapsWithBody(command) {
  if (!/\btrap\s/.test(command)) return command;
  const found = /(^|[;\n][ \t]*)(?:function\s+)?([A-Za-z_]\w*)\s*\(\)\s*\{((?:[^{}'\\]|\$\{\w+(?::?-)?\})*)\}/.exec(command);
  if (!found || !/[;\n]/.test(found[3].slice(found[3].trimEnd().length - 1)) || /<<|#|\b(?:return|local)\b/.test(found[3])) return command;
  const [all, start, name, body] = found, rest = command.slice(0, found.index) + start + ':' + command.slice(found.index + all.length), uses = [...rest.matchAll(new RegExp('(?<![\\w.-])' + name + '(?![\\w-])', 'g'))];
  const trap = new RegExp('(^|[;\\n&][ \\t]*)trap\\s+(["\']?)' + name + '\\2(?=\\s+[A-Z0-9])');
  return uses.length === 1 && trap.test(rest) ? rest.replace(trap, (_, before) => before + "trap '" + body.trim().replace(/;$/, '') + "'") : command;
}
// A command whose redirection fails does not run. Only output thrown away or joined to
// another stream is sure to work.
function certainRedirects(segment) {
  return segment.every((token, index) => token.type !== 'redirect' || token.value.includes('>') &&
    segment[index + 1]?.literal === true && (token.value.endsWith('>&') ? /^\d$/ : DEVICE_SINKS).test(segment[index + 1].value));
}
// Commands that only read, print or name what they are given.
const RUNS_TEXT = names('eval source . xargs ssh parallel');
const TAKES_DATA = names('for select case echo printf [[ [ test ls cat grep rg wc sort head tail cp mv rm mkdir touch chmod git diff jq which type');
// The values of cmd=(rm -rf x) are read as a command, unless the script only hands them to such commands.
function withArrays(tokens) {
  if (!tokens.some(token => token.array)) return tokens;
  const used = new Set(), copies = [], segments = split(tokens);
  const use = (text, into = used) => { for (const [name] of text.matchAll(/[A-Za-z_]\w*/g)) into.add(name); };
  // Where something runs text, what a command prints can come to run too.
  const runs = segments.some(({ words }) => words.some(word => SHELLS.has(basename(word.value)) || RUNS_TEXT.has(word.value)));
  for (const { segment, words, end } of segments) {
    const verb = words.find(word => !KEYWORDS.has(word.value) || TAKES_DATA.has(word.value));
    const data = !runs && end !== '|' && verb?.literal && (TAKES_DATA.has(verb.value) || verb.value === 'command' && /^-[vV]$/.test(words[words.indexOf(verb) + 1]?.value));
    // for x in "${cmd[@]}" and printf -v x copy the values: they are used where x is.
    const at = data ? words.indexOf(verb) : -1, copy = ['for', 'select'].includes(verb?.value) ? words[at + 1] : words.find((_, i) => verb?.value === 'printf' && words[i - 1]?.value === '-v');
    if (data && copy) { const from = new Set(); for (const word of words) use(word.value, from); copies.push([copy.value, from]); }
    for (const token of segment) {
      if (!data) use(token.text?.value ?? (token.array ? token.value.slice(token.value.indexOf('=')) : token.value));
      else for (const ref of (token.text ?? token).refs ?? []) for (const text of ref.runs ?? []) use(text);
    }
  }
  for (let grown = true; grown;) {
    grown = false;
    for (const [name, from] of copies) if (used.has(name)) for (const item of from) if (!used.has(item)) { used.add(item); grown = true; }
  }
  return tokens.flatMap(token => {
    const name = token.array && /^\w+/.exec(token.value)[0];
    return name && used.has(name) ? [{ type: 'word', value: token.value.slice(0, token.value.indexOf('=') + 1), literal: true }, { type: 'separator', value: '(' }, ...token.array, { type: 'separator', value: ')' }] : [token];
  });
}
// Whether a command's own output surely goes to a file or to the errors. Streams that change places may bring it back,
// and before a pipe zsh sends it both ways.
function sentElsewhere(segment) {
  const own = segment.flatMap((token, index) => token.type === 'redirect' && /^(?:1?>[>|&]?|&>>?)$/.test(token.value) ? [[token.value, segment[index + 1]]] : []);
  const swaps = segment.filter(token => token.type === 'redirect' && token.value.endsWith('>&')).length > 1;
  return own.length > 0 && own.every(([value, to]) => to?.literal && !/^(?:1|-|\/dev\/(?:stdout|fd\/1))$/.test(to.value) && !(swaps && value.endsWith('>&')));
}
// The command cut at its separators: every token, the words alone, the variables they
// change, and what ended it.
function split(tokens) {
  const found = [];
  let segment = [];
  for (const token of [...tokens, { type: 'separator', value: '\n' }]) {
    if (token.type !== 'separator') {
      // for f do …: over the words the script is given, with nothing between the name and the do.
      if (token.value === 'do' && token.type === 'word' && token.literal && ['for', 'select'].includes(segment.at(-2)?.value) && segment.slice(0, -2).every(item => KEYWORDS.has(item.value))) {
        found.push({ segment, end: ';', words: segment, changed: new Set([segment.at(-1).value]) });
        segment = [];
      }
      segment.push(token);
      continue;
    }
    const words = segment.filter((item, index) => item.type === 'word' && segment[index - 1]?.type !== 'redirect');
    found.push({ segment, end: token.value, words, changed: new Set(changes(words).map(([name]) => name)) });
    segment = [];
  }
  return found;
}
// What printf prints: the format again and again until every argument is used.
function formatted([format = '', ...values], enough) {
  let text = '', next = 0;
  do {
    const from = next;
    text += format.replace(/%(?:%|[-+ #0]*\d*(?:\.\d+)?[a-zA-Z])/g, mark => mark === '%%' ? '%' : values[next++] ?? '');
    if (next === from) break;
  } while (next < values.length && text.length < enough);
  // Too long to print as it would be: what is left still gets read.
  return next < values.length ? [text, ...values.slice(next)].join('\n') : text;
}
// tmp="" on its own. Where no function can run it later, it leaves nothing that a value set after it could be mistaken for.
const EMPTIED = /(?<![\w$])[A-Za-z_]\w*=(?:""|'')?(?=[^\S\n]*(?:[;\n]|&&|$))/g;
// The variables a command gives a value once, and never by a loop, read or the like.
function assignedOnce(command) {
  const found = new Set(), again = new Set();
  for (const [, name] of command.matchAll(/(?<![\w$])([A-Za-z_]\w*)(?=(?:\[[^\]\n]{0,1000}\])?\+?=(?!"?\$\{?\1\b))/g)) (found.has(name) ? again : found).add(name);
  for (const [, name] of command.matchAll(/(?:\b(?:for|select)|-v)\s+(\w+)/g)) again.add(name);
  for (const [text] of command.matchAll(/\b(?:read|unset|getopts|mapfile|readarray|let)\b[^;\n|&]*/g)) for (const [name] of text.matchAll(/\w+/g)) again.add(name);
  // declare NAME=value gives it a value once. With an option, as -n, the name may be more than that.
  for (const [text] of command.matchAll(/\b(?:declare|typeset|local)\b[^;\n|&]*/g)) for (const [name] of text.matchAll(/^\w+\s+-/.test(text) ? /\w+/g : /(?<!\w)\w+(?![\w=])/g)) again.add(name);
  for (const name of again) found.delete(name);
  return found;
}
// A new temporary file or folder. Its place may be unknown too, so NEW_ITEM stands
// for the item itself: a path that leads out of it is not read.
const NEW_ITEM = '/tmp/new-temporary-item';
const inNewItem = path => path === NEW_ITEM || path.startsWith(NEW_ITEM + '/');
function temporaryName(value) {
  // $$ is the number of this shell.
  const numbered = /^((?:\/private)?\/tmp\/[\w.-]*)\$\$([\w.-]*)$/.exec(value);
  if (numbered) return numbered[1] + 'PID' + numbered[2];
  const call = /^(?:\$\(([^]*)\)|`([^]*)`)$/.exec(value), text = call && (call[1] ?? call[2]);
  if (!text) return null;
  if (/^mktemp(?:\s+(?:-[dq]+|--directory|--quiet|--suffix[= ][\w.-]+))*(?:\s+-t\s+[\w.-]+|\s+("?)(?:\$TMPDIR|\$\{TMPDIR(?::?-\/tmp\/?)?\})\/(?!\S*\.\.)[\w./-]+\1)?$/.test(text)) return NEW_ITEM;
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
// names that folder in present, having seen that it exists, or in absent.
// roads: the folders of a CDPATH the shell starts with, where cd looks for a plain name; null when they are not known.
// code: the command without its comments and the text of its heredocs.
// loads: the files that give variables names and values, as in export $(cat .env); null for one that is not known,
// or that the command may write itself. wary: they may name any variable.
export function analyzeBash(command, cwd = '/', home = null, present = new Set(), wary = false, absent = new Set(), roads = []) {
  let code = '', from = 0;
  const parsed = typeof command === 'string' ? lex(command) : null;
  if (parsed) {
    for (const [start, end] of parsed.hidden) {
      code += command.slice(from, start);
      from = end;
    }
    code = (code + command.slice(from)).trim();
  }
  const loads = [], ownHome = typeof home === 'string' && isAbsolute(home) ? home : null, whole = parsed && trapsWithBody(command) === command ? parsed : null;
  const readBy = shell => analyze(command, cwd, 0, ownHome, null, present, { parsed: whole, loads, wary, shell });
  // zsh and the other shells differ about what an & leaves behind, and which one reads this is not known.
  const shell = { zsh: false, differs: false, absent, roads }, result = readBy(shell);
  if (shell.differs) eitherWay(result, readBy({ zsh: true, differs: false, absent, roads }));
  const writes = loads.length ? result.actions.filter(item => item.action === 'file.write') : [];
  return { code, ...result, loads: loads.map(path => path !== null && rewrites(writes, path) ? null : path) };
}

// Adds what the command does in another shell, in the order it runs. either: it happens in one of the two only.
function eitherWay(result, other) {
  const textOf = ({ either: _, ...item }) => JSON.stringify(item);
  for (const key of ['actions', 'optional']) {
    const own = result[key], texts = own.map(textOf), others = other[key].map(textOf);
    const here = new Set(texts), sure = new Set(others.filter((_, index) => !other[key][index].either)), merged = [];
    let at = 0;
    const upTo = end => { for (; at < end; at++) merged.push(sure.has(texts[at]) ? own[at] : { ...own[at], either: true }); };
    for (const [index, item] of other[key].entries()) {
      if (here.has(others[index])) upTo(texts.indexOf(others[index], at) + 1);
      else merged.push({ ...item, either: true });
    }
    upTo(own.length);
    result[key] = merged;
  }
  result.commands = [...new Set([...result.commands, ...other.commands])];
  result.folders.push(...other.folders);
  result.unknown ||= other.unknown;
}

// What a command reads: its text where the command line shows it, and whether a download
// printed it. partial: the download is not in the text. whole: false when the text leaves something out.
const NOTHING = { text: null, fetched: false };
// nearby: when cwd is not certain, every folder it can be; null when that is not known.
// lent: for a substitution, what the shell around it knows. reads: what this script finds on
// its standard input. budget: how many scripts inside scripts, how much of their text, and how many commands
// inside commands are still followed. zsh: whether that is what reads it; null where nothing says so, and
// shell then tells which one to take, and learns whether it makes a difference.
function analyze(command, cwd, depth, home, nearby, present, { lent = null, reads = NOTHING, budget = null, parsed = null, loads = [], wary = false, zsh = null, shell = { zsh: false, differs: false } } = {}) {
  if (typeof command !== 'string') return { actions: [], unknown: true, optional: [], commands: [], folders: [] };
  // How much text a pipe is followed with.
  const enough = command.length + 5000;
  // stirred: a command read so far may have put something anywhere, or taken it. made: folders made.
  // around: what the scripts around the one being read have done so far.
  budget ??= { left: 256, runs: 4096, text: 4 * command.length + 50000, stirred: false, made: [], around: [], loads, wary, shell, elsewhere: shell.roads === null || setsCdPath(command) };
  const sofar = () => ({ ...(budget.stirred && { stirred: true }), ...(budget.made.length && { made: [...budget.made] }) });
  parsed ??= lex(command = trapsWithBody(command));
  const result = { actions: [], unknown: parsed.unknown, optional: [], commands: [], folders: [], prints: NOTHING };
  const noted = new Set();
  let directory = typeof cwd === 'string' && isAbsolute(cwd) ? cwd : cwd === REMOTE ? REMOTE : null;
  let vars = new Map(), remoteScratch = false, once = null;
  if (!directory) result.unknown = true;
  // vars holds what is beyond doubt; a removal rests on nothing else. A write may also be
  // judged by every place the command can send it to, when all of those are known:
  // values holds each value a variable is given, null when one of them cannot be read,
  // sure the variables that have been given one by this point, and places the folders
  // the shell can be in while directory is not certain.
  const segments = split(withArrays(parsed.tokens)), values = new Map(), outer = [];
  // mixed holds the variables that have one of their values here, and not each in turn as in a loop over a list.
  let sure = new Set(), mixed = new Set(lent?.mixed), places = directory ? null : nearby, passed = [], at = 0, arrived = false;
  const functions = /\bfunction\s|\)\s*\{/.test(command), repeats = functions || /\b(?:for|while|until|select)\b/.test(command);
  // Whether the command names a variable other than to read it. Quotes can split the name, as in TMP"DIR", so
  // the words are looked at as well as the text.
  const mentions = name => {
    const read = new RegExp(`\\$(?:${name}\\b|\\{${name}\\})`, 'g'), named = new RegExp(`\\b${name}\\b`);
    return [command, ...parsed.tokens.map(token => token.value ?? '')].some(text => named.test(text.replace(read, '')));
  };
  if (!lent && !mentions('TMPDIR')) { values.set('TMPDIR', ['/tmp']); sure.add('TMPDIR'); }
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
  // Where in the command each name, and the folder, changes for the last time.
  let lastly = null;
  const lastChanges = () => {
    if (lastly) return lastly;
    lastly = { names: new Map(), folder: -1 };
    for (const [index, segment] of segments.entries()) {
      for (const name of segment.changed ?? []) lastly.names.set(name, index);
      if (changesFolder(segment)) lastly.folder = index;
    }
    return lastly;
  };
  // A function that changes folder does so wherever it is called.
  let depthSeen = 0;
  const wanders = functions && segments.some(segment => {
    const inside = depthSeen > 0 || OPENERS.has(segment.words[0]?.value);
    depthSeen = depthAfter(segment.words, depthSeen);
    return inside && changesFolder(segment);
  });
  // A cd, pushd or exit the command defines anew does something else.
  const shadowed = segments.some(({ words, end }) => {
    const verb = words.findIndex(word => !KEYWORDS.has(word.value));
    return words[verb]?.value === 'alias' || [...ENTERS, 'exit'].includes(words[verb]?.value) &&
      (words[verb - 1]?.value === 'function' || end === '(' && verb === words.length - 1);
  });
  const folderMoves = () => shadowed || wanders || mayFollow(changesFolder);
  const folders = () => folderMoves() ? null : directory ? [directory] : places;
  // aliased: a variable stands for another one. anyGiven: a variable nothing names was given a value.
  let aliased = false, anyGiven = false;
  // What each command says is looked at once: every variable of a long script asks about all of them.
  const lines = budget.wary ? new Set() : lineNames(segments), any = new Map(segments.map(({ words }) => [words, changesAny(words, lines, budget.wary)])), text = new Map(segments.map(({ words }) => [words, runsText(words)]));
  const givenLater = name => aliased || mayFollow(({ words, changed }) => text.get(words) || any.get(words) || changed.has(name));
  // The home folder counts only for this shell with the HOME it was given: a command that
  // names HOME other than to read it, or starts from an empty environment, may have another.
  const ownHome = mentions('HOME') || /\benv\s+(?:-\S+\s+)*(?:-i\b|--ignore-environment\b|-\s)/.test(command);
  if (home && !ownHome && cwd !== REMOTE) { vars.set('HOME', home); vars.set('~', home); }
  // The same goes for PWD, which otherwise is the current folder.
  const ownPwd = lent?.ownPwd || mentions('PWD');
  const pwdGiven = () => ownPwd || anyGiven || mayFollow(({ words }) => any.get(words));
  for (const [name, value] of lent?.vars ?? []) vars.set(name, value);
  for (const [name, found] of lent?.values ?? []) { values.set(name, found); sure.add(name); }
  const known = name => name === 'PWD' ? pwdGiven() || !directory || folderMoves() ? null : directory : !vars.has(name) || givenLater(name) ? null : vars.get(name);
  // Every value the variable can have here, or null.
  const possible = ({ name, bare, cut }) => {
    if (cut) {
      const whole = possible({ name: cut.of })?.map(value => trimmed(value, cut));
      return !whole || whole.includes(null) || bare && whole.some(value => /\s/.test(value)) ? null : [...new Set(whole)];
    }
    if (directory === REMOTE || !name) return null;
    if (name === 'PWD') return pwdGiven() ? null : folders();
    if (known(name) !== null) return [known(name)];
    // A loop or function can run again after a later line gives it another value.
    if (!sure.has(name) || givenLater(name)) return null;
    const found = values.get(name) ?? null;
    return bare && found?.some(value => /\s/.test(value)) ? null : found;
  };
  const keyOf = ({ name, cut }) => cut ? '{' + cut.of + cut.how + cut.text : name;
  // The word with its values filled in, once for each combination they can have. first and
  // last bound what stays unread; wild: a value brought a wildcard with it.
  const fill = word => {
    const refs = word.refs ?? [];
    let cases = [new Map()];
    for (const ref of refs) {
      const key = keyOf(ref);
      if (cases[0].has(key)) continue;
      const found = possible(ref) ?? [null];
      cases = cases.flatMap(chosen => found.map(value => new Map(chosen).set(key, value)));
      if (cases.length > MAX_COMMANDS) { cases = [new Map(refs.map(item => [keyOf(item), null]))]; break; }
    }
    return cases.map(chosen => {
      let value = '', at = 0, first = -1, last = -1, wild = word.glob === true;
      for (const ref of refs) {
        const { start, end } = ref, found = chosen.get(keyOf(ref)) ?? null;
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
  // link/ means what the link leads to, link the link itself. A folder named . or .. is entered already.
  const enters = word => Boolean(word) && fill(word).some(({ value }) => /[^/]\/(?:\.?\/)*\.?$|(?:^|\/)\.\.?\/*$/.test(value));
  // Every place a write can land, as far as the command shows it.
  const locate = (word, base) => {
    if (base === REMOTE) return [{ target: '*', remote: true }];
    const from = base === UNREAD ? null : base && base !== directory ? [base] : folders();
    const certain = from || isAbsolute(word?.value ?? '') ? target(word, true, base) : '*';
    if (certain !== '*') { const pathHint = hint(word, base); return [{ target: certain, ...(pathHint && { pathHint }) }]; }
    if (!word?.value) return [{ target: '*' }];
    const [ref] = word.refs ?? [], before = ref ? word.value.slice(0, ref.start) : '', after = ref ? word.value.slice(ref.end) : '';
    const renamed = ref && word.refs.length === 1 && (before || after) && !after.includes('/') && !word.glob;
    const found = unique(fill(word).flatMap(filled => (isAbsolute(filled.value) || !from ? [null] : from).map(folder => {
      const place = landing(filled, folder);
      if (!renamed || !folder || !filled.wild || filled.first >= 0) return place;
      const source = filled.value.slice(before.length, filled.value.length - after.length);
      return /[*?[]/.test(source) && !source.includes('/') ? { ...place, renamed: { source: resolve(folder, source), before: basename(before), after } } : place;
    })));
    return found.length > MAX_COMMANDS ? [{ target: '*' }] : found;
  };
  const isMixed = word => Boolean(word.refs?.some(({ name, cut }) => mixed.has(cut ? cut.of : name) || name === 'PWD' && folders()?.length > 1));
  // Whether a word that locate finds several places for stands for only one of them.
  const oneOf = (word, base) => word ? isMixed(word) || (!base || base === directory) && folders()?.length > 1 && fill(word).some(({ value }) => !isAbsolute(value)) : false;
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
    // A wildcard in a folder part, with nothing unread: the gate can list what it stands for.
    const spread = unread < 0 && whole !== null && { spread: [whole] };
    if (whole === null) return { target: '*', ...(rest && { rest }) };
    const start = whole.slice(0, first + shift), cut = start.lastIndexOf('/') + 1, prefix = start.slice(0, cut);
    if (inNewItem(whole) && !inNewItem(resolve('/', prefix))) return { target: '*' };
    // The unread part of the name becomes a wildcard: src/$f.txt is src/*.txt
    const name = tail.includes('/') ? '*' : start.slice(cut) + '*' + tail;
    return { target: resolve(resolve('/', prefix), name), open: true, ...(prefix.split('/').includes('..') && { pathHint: prefix + name }), ...(rest && { rest }), ...spread };
  };
  const add = (action, word, path = false, base = directory) => {
    // found: what find hands on. The gate searches for it, so its name is not listed as spread.
    // either: it lands in one of several places.
    if (action === 'file.write') { result.actions.push(...locate(word, base).map(({ spread, ...place }, _, all) => ({ action, ...place, ...(all.length > 1 && oneOf(word, base) && { either: true }), ...(word?.found ? { found: true } : spread && { spread }) }))); return; }
    if (path && base && base === directory && base !== REMOTE && folderMoves()) base = null;
    // What find hands to a recursive rm can be any folder below: no single place names it.
    const destination = word?.found ? '*' : target(word, path, base);
    const pathHint = destination !== '*' && action === 'fs.remove' ? hint(word, base) : null;
    const spread = destination === '*' && path && action === 'fs.remove' && word && !word.found ? locate(word, base).flatMap(place => place.spread ?? []) : [];
    result.actions.push({ action, target: destination, ...(action === 'fs.remove' && base === REMOTE && { remote: true }), ...(pathHint && { pathHint }), ...(spread.length && { spread }), ...((destination !== '*' || spread.length) && ['fs.remove', 'git.discard'].includes(action) && enters(word) && { entered: true }) });
  };
  // What is removed without what is below it. A link goes by itself, but link/ is not taken that way.
  const unlink = (word, base) => {
    const written = result.actions.length;
    add('file.write', word, true, base);
    if (!enters(word)) for (const item of result.actions.slice(written)) if (item.target !== '*') {
      item.unlinks = true;
      if (word?.literal && /[*?[]/.test(word.value)) item.literalName = true;
    }
  };
  // Git takes .. in a path by its text, whatever a link before it leads to. It counts from the real folder.
  const asText = word => {
    if (!word.value?.includes('/..') || !word.literal && !word.glob) return word;
    const out = [];
    for (const part of word.value.split('/')) if (part === '..' && out.length && out.at(-1) !== '..') out.pop(); else if (part && part !== '.') out.push(part);
    return { ...word, value: (isAbsolute(word.value) ? '/' : '') + out.join('/') || '.' };
  };
  // Git reads a wildcard in a path itself, and there * goes into folders too. One the shell may have
  // replaced by names already is not certain.
  const reaches = (word, base) => {
    const magic = /^:(?:\([^)]*\)|[!^/]*)/.exec(word.value)?.[0] ?? '', path = word.value.slice(magic.length), cut = path.search(/[*?[]/);
    if (cut < 0 && !magic) return;
    // Counted from the top of the repository, or everything but a path.
    const top = /[/!^]|top|exclude/.test(magic), other = /[!^]|exclude/.test(magic);
    const from = cut < 0 ? path : path.slice(0, path.lastIndexOf('/', cut) + 1), tail = path.slice(from.length);
    const named = !magic && /^\*[^*?[/]*$/.test(tail);
    // The gate knows where the repository starts.
    if (top) {
      const sure = !other && cut < 0;
      loses(locate(literalWord('.'), base), true, { top: other ? '' : from.replace(/\/+$/, ''), only: { files: true, ...(!sure && { unread: true }) } });
      return;
    }
    loses(locate(literalWord(from.replace(/\/+$/, '') || (from ? '/' : '.')), base), true, { only: { files: true, ...(named && { name: { pattern: tail, fold: false } }), ...((!named || word.glob) && { unread: true }) } });
  };
  const optional = (action, word) => { result.optional.push({ action, target: target(word, false, null) }); };
  const note = text => { if (text && !noted.has(text)) { noted.add(text); result.commands.push(text); } };
  const merge = inner => {
    result.actions.push(...inner.actions); result.optional.push(...inner.optional);
    for (const text of inner.commands) note(text);
    result.folders.push(...inner.folders);
    if (inner.unknown) result.unknown = true;
  };
  const isSink = word => word.literal === true && (DEVICE_SINKS.test(word.value) || OWN_STREAMS.test(word.value)) || Boolean(word.refs?.[0]?.process && !word.refs[0].start);
  const literalWord = value => ({ type: 'word', value, literal: true });
  // A file or folder a command writes by an option. - is its output, and a new temporary folder is nobody's.
  // fills: a whole folder, so that .claude can get any file.
  const save = (word, base, fills = false) => {
    if (!word || isSink(word) || word.value === '-' || temporaryName(word.value)) return;
    const written = result.actions.length;
    add('file.write', word, true, base);
    if (fills) for (const item of result.actions.slice(written)) if (/\/\.claude$/i.test(item.target)) Object.assign(item, { into: ['*'], tree: true });
  };
  // What goes through a folder it is given writes the files below it. only: which of them, and unread where
  // it may leave some out. A pattern the tool itself reads is judged as it is written; formatters add what it stands for.
  const saveBelow = (word, base, only = {}) => {
    // What Git lists of this repository lies in it, wherever that is.
    const [ref] = word.refs ?? [];
    if (only.names && word.refs?.length === 1 && ref.prints && ref.start === 0 && ref.end === word.value.length && REPOSITORY_FILES.test(ref.runs?.[0] ?? '')) {
      loses(locate(literalWord('.'), base), true, { top: '', only: { files: true, ...only, unread: true }, formats: true });
      return;
    }
    const start = result.actions.length;
    save(word, base);
    for (const item of result.actions.slice(start)) {
      item.recursiveWrite = true;
      if (only.formatter) item.formatter = only.formatter;
      if (only.names) item.formats = true;
    }
    if (word.found || word.value.includes('**') || !word.glob && /[*?[{]/.test(word.value)) return;
    loses(locate(word, base).filter(place => place.target !== '*'), true, { only: { files: true, ...only }, ...(only.names && { formats: true }) });
  };
  // What git apply or patch says about the files it changes. sources: the patches, or null where nothing shows
  // them. own: the folder in which Git itself makes the patch. null: an option says something else.
  // mail: git am, which reads the patch out of a mail.
  const inspectPatch = (args, base, git, stirred, mail = false) => {
    if (typeof base !== 'string' || !isAbsolute(base) || folderMoves()) return null;
    const options = getopt(args, git ? 'pC' : 'pi', git ? 'directory include exclude whitespace patch-format empty quoted-cr resolvemsg' : 'strip input directory');
    const literal = word => word.literal && !word.glob && !word.refs;
    const valued = git ? /^(?:-[pC]|--(?:directory|include|exclude|whitespace|empty|quoted-cr|resolvemsg))$/ : /^(?:-[pid]|--(?:strip|input|directory))$/;
    const joined = git ? /^(?:-[pC]\d+|-S.+|--(?:directory|include|exclude|whitespace|empty|quoted-cr|resolvemsg|gpg-sign)=.+|--patch-format=mbox(?:rd)?)$/ : /^(?:-[RNsftuE]*p\d+|-i.+|--(?:strip|input|directory)=.+)$/;
    const plain = git ? /^(?:-[R3vq]|--(?:reverse|3way|apply|index|verbose|quiet|reject|ignore-whitespace|ignore-space-change|allow-empty|allow-overlap|unidiff-zero|intent-to-add|check|stat|numstat|summary)|(?!-[pC])-[skbmunciNS]+|--(?:no-3way|gpg-sign|no-gpg-sign|rerere-autoupdate|no-rerere-autoupdate|interactive|signoff|keep|keep-non-patch|keep-cr|no-keep-cr|message-id|no-message-id|utf8|no-verify|scissors|no-scissors|committer-date-is-author-date|ignore-date))$/ :
      /^(?:-[RNsftuE]+|--(?:reverse|forward|silent|quiet|force|batch|unified|remove-empty-files|verbose))$/;
    for (let at = 0; at < args.length; at++) {
      const word = args[at];
      if (!literal(word)) return null;
      if (word.value === '--') { if (!args.slice(at + 1).every(literal)) return null; break; }
      if (valued.test(word.value)) { if (!args[++at] || !literal(args[at])) return null; continue; }
      if (/^-./.test(word.value) && !joined.test(word.value) && !plain.test(word.value)) return null;
    }
    const strip = Number(options.value('p strip').at(-1)?.value ?? (git ? 1 : NaN));
    const directory = git ? options.value('directory').at(-1)?.value.replace(/\/$/, '') ?? '' : '';
    // In the order given: the first that fits a file decides.
    const filters = !git ? [] : args.flatMap((word, at) => {
      const [, kind, joinedValue] = /^--(include|exclude)(?:=(.*))?$/.exec(word.value) ?? [];
      return kind ? [{ take: kind === 'include', pattern: joinedValue ?? args[at + 1]?.value ?? '' }] : [];
    });
    const inputs = git ? options.paths : options.value('i input'), piped = inputs.every(word => word.value === '-');
    // The gate follows the links of the folder a .. at the start counts from.
    const source = (word, from = base) => word.value === '-' ? fromInput() : typeof from !== 'string' || !isAbsolute(from) || /(?:^|\/)\.\.(?:\/|$)/.test(word.value.replace(/^(?:\.\.\/)+/, '')) ? null : { path: word.value, base: from };
    // The shell, or the cat before the pipe, opened it from its own folder: git -C and patch -d go elsewhere after.
    const fromInput = () => reading.file ? source(reading.file, reading.file.base ?? null) : reading.literal && !reading.partial ? { text: reading.text } : null;
    // What the command wrote before this may be the patch, and a program it ran may have made it anew.
    // So may Git, where it puts files back: git checkout other -- fix.patch.
    const writes = result.actions.filter(item => ['file.write', 'fs.remove'].includes(item.action)), remade = path => rewrites([...writes, ...result.actions.filter(item => item.action === 'git.discard')], path);
    const sources = inputs.length ? inputs.map(word => source(word)) : [fromInput()];
    const known = !sources.some(item => item?.path && (stirred && stirred !== 'git' || remade(resolve(item.base, item.path)))) && Number.isInteger(strip) && sources.length <= 8 && sources.every(Boolean) &&
      (git || !options.has('d', 'directory') || inputs.every(word => word.value !== '-' && isAbsolute(word.value)));
    const claude = writes.some(item => item.target === '*' || /[*?[{]/.test(item.target) || /(?:^|\/)\.claude(?:\/|$)/i.test(item.target));
    // own: only as Git wrote it. With another -p its names mean other files, and so they do in the folder of patch -d.
    // patch also takes an indented patch, as in the message git show and git log print before theirs.
    return { git, ...(mail && { mail: true }), strip, directory, filters, ...(git && args.some(word => ['-R', '--reverse'].includes(word.value)) && { reverse: true }), sources: known ? sources : null, ...(known && stirred === 'git' && { checkedOut: [...budget.gitAt] }), ...(piped && reading.own && strip === 1 && !directory && (git || !options.has('d', 'directory') && !reading.own.message) && !claude && { own: { from: reading.own.base, to: base } }) };
  };
  const saveDownload = (word, base) => {
    const start = result.actions.length;
    save(word, base);
    remember(result.actions.slice(start));
  };
  const remember = items => { for (const item of items) if (item.target !== '*' && !item.open && !item.spread) (budget.downloads ??= new Set()).add(item.target); };
  const fromDownload = (word, base) => Boolean(budget.downloads?.size && word) && locate(word, base).some(({ target }) => budget.downloads.has(target));
  // What an archive brings into the places written since: the files it is asked for by name, or anything.
  const members = (start, names) => {
    const files = names.length && names.every(word => word.literal && /[^/]\.\w+$/.test(word.value)) ? names.map(word => word.value) : null;
    for (const item of result.actions.slice(start)) if (!item.into) item.archiveMembers = files ?? ['*'];
  };
  // The current folder, where a command writes without saying so. null when it is not known.
  const here = base => base === REMOTE || base === UNREAD || base === directory && !folders() ? null : literalWord('.');
  const enter = (base, word) => base === REMOTE ? REMOTE : word?.literal && (base || isAbsolute(word.value)) ? resolve(base || '/', word.value) : UNREAD;
  // What each substitution read so far prints.
  const printed = new Map();
  const fetches = (word, ref = word?.refs?.[0]) => Boolean(ref && ref.start === 0 && (ref.prints || ref.process === '<') && printed.get(ref.runs[0])?.fetched);
  // The variables that are given names of files: F=$(git diff --name-only), for f in $(find …), … | while read f.
  let givenFiles = null;
  const fileNames = () => {
    if (givenFiles) return givenFiles;
    givenFiles = new Set();
    for (const [index, { words }] of segments.entries()) {
      const piped = segments[index - 1]?.end === '|' && words.some(word => word.value === 'read') && LISTS_FILES.test(segments[index - 1].words.map(word => word.value).join(' '));
      for (const [name, value, items] of changes(words))
        if (piped || (value ? [value] : items ?? []).some(word => word.refs?.some(ref => ref.prints && LISTS_FILES.test(ref.runs?.[0] ?? '')))) givenFiles.add(name);
    }
    return givenFiles;
  };
  // The script a word holds, as the shell hands it on. $() stands for what nothing shows.
  const scriptOf = (word, changed = null) => {
    let text = '', at = 0;
    for (const ref of word.refs ?? []) {
      const print = ref.prints ? printed.get(ref.runs[0]) : null;
      text += word.value.slice(at, ref.start) + (ref.name ? (changed?.has(ref.name) ? null : known(ref.name)) ?? '$()' : print?.fetched ? word.value.slice(ref.start, ref.end) : print?.text?.replace(/\n+$/, '') ?? '$()');
      at = ref.end;
    }
    return text + word.value.slice(at);
  };
  // Another script the command runs, in this folder unless base says otherwise.
  const follow = (text, base, level, otherHome, more) => {
    if (!text.trim()) return null;
    if (level >= MAX_DEPTH || --budget.left < 0 || (budget.text -= text.length) < 0) { result.unknown = true; return null; }
    const lost = base !== REMOTE && base === directory && !folders();
    budget.around.push(result.actions);
    const inner = analyze(text, lost ? null : base, level + 1, otherHome ? null : home, base === null || base === directory ? folders() : null, present, { zsh, ...more, budget });
    budget.around.pop();
    merge(inner);
    return inner;
  };
  // What a script of this same shell starts with. changed: what the command around it sets by itself.
  const lend = (text, changed) => {
    const found = { vars: new Map(), values: new Map(), mixed, ownPwd };
    for (const [, name] of text.matchAll(/\$\{?([A-Za-z_]\w*)/g)) {
      if (['PWD', 'HOME'].includes(name) || changed.has(name) || found.values.has(name)) continue;
      const value = known(name), all = possible({ name });
      if (value !== null) found.vars.set(name, value);
      if (all) found.values.set(name, all);
    }
    return found;
  };
  const remove = (word, base) => add('fs.remove', word, true, base);
  // rmdir, and find -empty -delete, take a folder only once it is empty. For the person's own rules the
  // gate notes where, and looks whether it is. tree: also the empty folders below it. some: which one
  // is not said. A name that is partly unread stands for some folder in the one before it.
  const sweep = (word, base, how = {}) => {
    for (const { target: place, pathHint, open, spread } of locate(word, base)) if (place !== '*')
      result.optional.push({ action: 'dir.sweep', ...(spread ? { target: place, spread, ...how } : open ? { target: place.replace(/\/[^/]*$/, '') || '/', ...how, some: true, tree: true } : { target: place, ...(pathHint && { pathHint }), ...how }), ...sofar() });
  };
  // Where files go that no removal of a folder shows. For the person's own rules this may leave a
  // folder empty. deep: at any depth below. Of a place that is not fully read, what find hands on (only) is not certain.
  const loses = (items, deep, how = {}) => {
    for (const { target: place, pathHint, open, spread, unlinks, removes } of items) result.optional.push({ action: 'dir.loses', target: place, ...(pathHint && { pathHint }),
      ...((deep || open && !spread) && { deep: true }), ...(spread && { spread }), ...((unlinks || removes) && { unlinks: true }), ...how,
      ...(how.only && open && !spread && { only: { ...how.only, unread: true } }) });
  };
  // Whether what was read since these two counts took anything away.
  const took = (actions, noted) => result.actions.slice(actions).some(item => item.action === 'fs.remove' || item.from || item.taken) ||
    result.optional.slice(noted).some(item => item.action === 'dir.loses');
  // A copy, move or link. into: the names the sources get inside the destination.
  // tree: a folder may arrive whole. from: what a move takes away. moved: the only
  // copy of something now lies there, so removing that place is no longer routine.
  // links: what the new links point at. A hard link shares the file, so it counts as taken.
  // brings, for each name in into: the path that arrives, false where it is no folder, null where nothing says.
  const place = (args, base, { tree = false, moves = false, contents = false, symbolic = false, hard = false, single = false } = {}) => {
    const { paths, folder, has } = copyOperands(args);
    const destination = folder ?? paths.at(-1), sources = folder ? paths : paths.slice(0, -1);
    if (!destination) return;
    if (!moves && !hard && !symbolic && isSink(destination)) return;
    const written = result.actions.length;
    add('file.write', destination, true, base);
    // A wildcard destination is one of the folders it names, not each of them.
    for (const item of result.actions.slice(written)) delete item.spread;
    const extra = { ...(budget.made.length && { made: [...budget.made] }) };
    const whole = has('T', '--no-target-directory');
    if (sources.length) extra.into = sources.map(word => whole || contents && word.value.endsWith('/') ? '*' : copiedName(word));
    if (tree) extra.tree = true;
    // The names a wildcard stands for, which the gate can read in the folder before it.
    const listing = !budget.stirred && base !== REMOTE && !whole ? sources.map(word => {
      const cut = word.value.lastIndexOf('/');
      if (!word.glob || word.found || word.refs?.length || elsewhere(word) || word.value.endsWith('/')) return null;
      const spots = locate(word, base);
      return spots.length === 1 && !spots[0].open && !/[*?[{]/.test(word.value.slice(0, cut + 1)) && spots[0].target !== '*' ? spots[0].pathHint ?? spots[0].target : null;
    }) : [];
    if (listing.some(Boolean)) extra.listing = listing;
    // What a folder holds that a program may have changed by then, the disk does not show.
    if (tree && budget.stirred && base !== REMOTE) extra.stirred = true;
    if (tree && sources.length) extra.brings = sources.map(word => {
      if (single || symbolic || hard) return false;
      const spots = word.literal && base !== REMOTE && !elsewhere(word) ? locate(word, base) : [];
      return spots.length === 1 && spots[0].target !== '*' ? spots[0].pathHint ?? spots[0].target : null;
    });
    if (symbolic && base !== REMOTE) extra.links = [...new Set(sources.flatMap(word => fill(word).map(({ value, first, wild }) => first >= 0 || wild ? null : value)))];
    const finish = () => { for (const item of result.actions.slice(written)) Object.assign(item, extra); };
    if (!moves && !hard || base === REMOTE) return finish();
    const places = sources.flatMap(word => locate(word, base).map((source, _, all) => ({ ...source, entered: enters(word), either: all.length > 1 && oneOf(word, base) }))), from = places.filter(source => source.target !== '*').map(source => source.pathHint ?? source.target);
    if (places.some(source => source.target === '*')) extra.taken = true;
    if (from.length) extra.from = from;
    if (places.some(source => source.either)) extra.either = true;
    // By source, the patterns with a wildcard in a folder part.
    for (const source of places) if (source.spread) ((extra.spreadFrom ??= {})[source.pathHint ?? source.target] ??= []).push(...source.spread);
    const entered = places.filter(source => source.entered && source.target !== '*').map(source => source.pathHint ?? source.target);
    if (entered.length) extra.entered = entered;
    if (hard) extra.hard = true;
    // Also when an earlier move put them in the temporary folder they now leave.
    const kept = path => result.actions.some(item => item.moved && item.target !== '*' && ((path + '/').startsWith(item.target + '/') || (item.target + '/').startsWith(path + '/')));
    if (!hard && (!sources.length || sources.some(word => !TEMPORARY.test(target(word, true, base)) || kept(target(word, true, base))))) extra.moved = true;
    finish();
  };

  // An archive that takes the files away it is made of: the only copy then lies in it.
  const pack = (archive, sources, base) => place([literalWord('-T'), literalWord('--'), ...sources, archive], base, { moves: true });

  // Whether a CDPATH may lead cd to a folder of that name elsewhere: one that is there, that could not be looked up or that this
  // command makes. One that names the current folder first finds it here, unless this command takes that away.
  const covers = (path, folder) => typeof path === 'string' && (path === '*' || (folder + '/').startsWith(path.replace(/[*?[].*$/, '').replace(/\/$/, '') + '/') || path.startsWith(folder + '/'));
  const done = () => [...budget.around, result.actions].flat();
  const makes = folder => budget.stirred === true || budget.made.some(path => covers(resolve('/', path), folder)) || done().some(item => item.action === 'file.write' && covers(item.target, folder));
  const takes = folder => done().some(item => ['fs.remove', 'exec.remote'].includes(item.action) || item.from?.some(path => covers(path, folder)));
  const ledAway = word => {
    const found = base => locate(word, base).map(place => place.target).filter(folder => isAbsolute(folder) && !/[*?[]/.test(folder));
    const here = directory ? found(directory) : [];
    for (const road of budget.shell.roads) {
      if (!directory && !isAbsolute(road)) continue;
      const there = found(resolve(directory || '/', road));
      result.folders.push(...there);
      if (there.some(folder => !here.includes(folder) && (!budget.shell.absent?.has(folder) || inNewItem(folder) || makes(folder)))) return true;
      if (there.length && there.every(folder => present.has(folder) && !takes(folder))) return false;
    }
    return false;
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

  // reading: what the command being classified finds on its standard input.
  // A command find -exec or xargs runs on what it is handed. holder: what stands for an item in it; null
  // where items go at its end. source: the folders the items lie below, or the items; null: they can be anything.
  const handOn = (inner, holder, source, base, level) => {
    const put = (word, item) => {
      if (word.value === holder) return item;
      // Around a placeholder, in a path or in the text of a script.
      const scripted = /\s/.test(word.value), value = scripted ? word.value.replaceAll(`'${holder}'`, holder) : word.value;
      const known = item !== UNREAD_ITEM && (scripted ? /^[\w@%+=:,.\/*-]+$/ : /^(?!.*(?:^|\/)\.\.(?:\/|$))/).test(item.value) && !item.refs && !word.refs;
      if (known) return { ...word, value: value.replaceAll(holder, (_, at) => at > 0 && !scripted ? item.value.replace(/^(?:\.?\/)+/, '') : item.value),
        ...(!scripted && item.glob && { literal: false, glob: true, ...(item.found && { found: true }) }) };
      const refs = scripted ? [] : [...word.refs ?? []];
      for (let at = value.indexOf(holder); at >= 0; at = value.indexOf(holder, at + holder.length)) refs.push({ name: null, start: at, end: at + holder.length });
      return { ...word, value, literal: false, opaque: true, refs: refs.sort((a, b) => a.start - b.start) };
    };
    // A path whose variables are all known is read as that path.
    inner = inner.map(word => {
      const filled = holder !== null && word.refs?.length && word.value.includes(holder) && !/\s/.test(word.value) ? fill(word) : [];
      return filled.length === 1 && filled[0].first < 0 && !filled[0].wild ? literalWord(filled[0].value) : word;
    });
    // The folder an item stands beside. What is removed there from below a known folder has that folder's path.
    const besides = (word, root) => {
      const at = word.value.indexOf(holder), cut = word.value.lastIndexOf('/', at);
      if (/\s/.test(word.value) || word.refs || at < 0 || cut < 0) return null;
      const folder = word.value.slice(0, cut) || '/', inside = (root?.value ?? '').replace(/^(?:\.?\/)+|^\.$|\/+$/g, '');
      return cut + 1 !== at || !inside || root.refs || /(?:^|\/)\.\.(?:\/|$)/.test(inside) ? literalWord(folder) : { ...root, value: folder.replace(/\/$/, '') + '/' + inside };
    };
    const hand = items => run(holder === null ? [...inner, ...items] : inner.map(word => word.value.includes(holder) ? put(word, items[0]) : word), base, level);
    const shell = program(inner[0].value), scriptAt = SHELLS.has(shell) ? shellCode(shell, inner.slice(1)).code + 1 : 0;
    const positions = new Set(scriptAt > 0 ? inner.slice(scriptAt + 1).flatMap((word, index) => word.value === holder ? [String(index)] : []) : []);
    const renameWords = () => inner.flatMap(({ value }, index) => {
      if (!value.includes(holder) && !(positions.size && scriptAt === index)) return [];
      if (scriptAt !== index && !/\s/.test(value)) return [value];
      return lex(value).tokens.filter(token => token.type === 'word').map(token => {
        let next = token.value;
        for (const ref of [...token.refs ?? []].reverse()) if (positions.has(ref.name)) next = next.slice(0, ref.start) + holder + next.slice(ref.end);
        return next;
      });
    });
    // Beside a folder it is somewhere in that folder, whatever it stands for: the word as written says which.
    const beside = holder !== null && inner.some(({ value }) => value.includes('/') && value.indexOf('/') < value.lastIndexOf(holder));
    if (beside && !source?.items) run(inner, base, level);
    if (source?.items) { for (const items of holder === null ? [source.items] : source.items.map(item => [item])) hand(items); return; }
    for (const root of source && !source.follows ? source.roots : [null]) {
      const actions = result.actions.length, noted = result.optional.length;
      const item = root ? { ...root, value: root.value.replace(/\/+$/, '') + '/' + source.item, literal: false, glob: true, found: true } : UNREAD_ITEM;
      hand([item]);
      const fresh = result.actions.slice(actions), formats = fresh.length > 0 && fresh.every(item => item.formats) && { formats: true };
      const spots = root ? locate(item, base).map(spot => spot.target).filter(spot => spot !== '*') : [];
      const removes = fresh.some(item => item.action === 'fs.remove');
      const unlinks = fresh.some(item => item.unlinks);
      // rm takes one file at a time, but what a search finds at every level is as much as -delete takes. Files
      // it is given a name for are no more than rm *.orig.
      const clears = source?.deep && !source.named && program(inner[0].value) !== 'git' && fresh.some(item => item.unlinks);
      // A script it is handed to names the item in its text.
      const handed = root && fresh.some(item => item.found || item.action === 'file.write' && spots.includes(item.target));
      // What a new name has around the old one: {}.md, copy-{}, also in the text of a script.
      const renames = root && holder !== null ? renameWords().filter(name => name.includes(holder))
        .map(name => { const at = name.indexOf(holder); return [name.slice(name.lastIndexOf('/', at) + 1, at), name.slice(at + holder.length)]; }) : [];
      const renamed = new Set();
      // Each destination can have its own name, including several outputs from tee.
      for (const name of !renames.length ? [] : new Set(fresh.filter(item => item.action === 'file.write').map(({ target }) => basename(target)))) {
        const around = name !== source.item && renames.find(parts => parts[0] + source.item + parts[1] === name);
        if (around) {
          renamed.add(name);
          loses(locate(root, base), true, { only: { ...source.filter, files: true, ...(!source.filter?.files && { links: true }), ...(source.above !== null && { above: source.above }) }, ...(enters(root) && { entered: true }), written: name, around });
        }
      }
      if (!handed && !took(actions, noted)) continue;
      // What a pipe names, or what is found through a link, can lie anywhere.
      if (!source) { loses([{ target: '*' }], true); continue; }
      // Put beside a folder each time, what is found is written there and not where it was found.
      const places = !root || holder === null ? [] : inner.filter(({ value }) => value.includes(holder)).map(word => word.value === holder ? root : besides(word, fresh.some(item => item.action === 'fs.remove' || item.unlinks) ? root : null));
      // cp {} {}.bak only reads what is found: what it writes has another name.
      const called = [...new Set(fresh.filter(item => item.action === 'file.write' && item.found && item.target !== '*').map(({ target }) => basename(target)))].filter(name => !renamed.has(name));
      const itself = removes || fresh.some(item => item.from?.length || item.unlinks || spots.includes(item.target)), written = !itself && root && called.length === 1 && called[0] !== source.item && { written: called[0] };
      if (!itself && renamed.size && !called.length) continue;
      const there = places.some(place => place !== root) && !places.includes(null) ? [...new Map(places.map(place => [place.value, place])).values()]
        .filter(place => (itself || place !== root) && locate(place, base).some(({ target }) => target !== '*' && fresh.some(item => item.target.startsWith(target.replace(/\/$/, '') + '/')))) : [];
      for (const from of there.length ? there : root ? [root] : source.roots) {
        const { filter, above } = source, entered = enters(from) && { entered: true };
        // A move is judged by where it takes from, which shows no condition.
        if (filter?.unread || filter?.below > 1 || above === 0) for (const item of fresh) if (item.from) item.perhaps = true;
        if (clears) {
          remove(from, base);
          const below = /(?:^|\/)\.\.?\/*$/.test(from.value) && { below: filter?.below || 1 };
          Object.assign(result.actions.at(-1), { only: { ...filter, files: true, ...below }, swept: true });
        }
        // What is found can lie at any depth. Where it is written or removed by name, the gate
        // searches for it: files, as rm and the like take no folder. rm -r takes folders as well.
        // rm -r of what is found names no place of its own: it lies below this folder.
        if (root && removes) for (const item of fresh) if (item.action === 'fs.remove' && item.target === '*') item.among = locate(from, base).map(place => place.pathHint ?? place.target);
        if (root && (removes || fresh.some(item => item.from?.length))) loses(locate(from, base), true, { only: { ...filter, ...(above !== null && filter?.files && { above }) }, recursiveFind: !filter?.files, ...(removes && { removal: true }), ...entered });
        else loses(locate(from, base), true, handed ? { only: { ...filter, files: true, ...(there.length && { unread: true, name: undefined, names: undefined }), ...(!filter?.files && { links: true }), ...(above !== null && { above }) }, ...entered, ...written, ...formats, ...(unlinks && { removal: true, singleRemoval: true }) } : {});
      }
    }
  };
  // The words xargs makes of a text the command shows.
  const itemsOf = ({ text, partial, whole }) => {
    if (typeof text !== 'string' || partial || whole === false || !/^[\w@%+=:,.\/*?\s-]*$/.test(text)) return null;
    const items = text.split(/\s+/).filter(Boolean);
    return items.length && items.length <= MAX_COMMANDS ? { items: items.map(value => /[*?]/.test(value) ? { type: 'word', value, literal: false, glob: true } : literalWord(value)) } : null;
  };
  // Whether fd is given an extension or a pattern with letters of its own.
  const fdWords = args => getopt(args, 'dteESjco', 'max-depth min-depth exact-depth type extension exclude size threads color owner changed-within changed-before newer older ignore-file max-results path-separator');
  const fdNames = args => {
    const { has, paths } = fdWords(args);
    return has('e', 'extension') || /\w/.test((paths[0]?.value ?? '').replace(/\\[a-zA-Z]|\[[^\]]*\]/g, ''));
  };
  // What a command that lists files names, for the xargs behind it: always something below these folders.
  const listed = (name, args) => {
    // A listing that names no folder outside the working directory shows only what is below that.
    const near = words => words.every(({ value, literal, glob }) => (literal || glob) && !/^[\/~]|(?:^|[\/=])\.\.(?:\/|$)/.test(value));
    // named: the patterns its files must fit one of. One that starts with ! leaves files out.
    // lists: what else the gate can look up about a file before it takes it for one of these.
    const found = (roots, named = [], lists = null) => {
      const kept = named.filter(value => !/^(?:!|:!|:\^|:\(exclude\))/.test(value)), name = kept[0]?.slice(kept[0].lastIndexOf('/') + 1);
      const alike = kept.length > 0 && kept.every(value => value.slice(value.lastIndexOf('/') + 1) === name) && namesFiles(name) && !/[[{\\:]/.test(name);
      return { roots: roots.length ? roots : [literalWord('.')], item: '*', filter: { files: true, unread: true, ...(alike && { name: { pattern: name, fold: false } }), ...(lists && { lists }) },
        above: null, deep: true, named: kept.length > 0 && kept.every(namesFiles) };
    };
    // The folders before the first wildcard, or before the file, of paths Git, grep or ls is given; none where one has no folder.
    const before = values => {
      const folders = values.map(value => {
        const wild = value.search(/[*?[{:\\]/), cut = value.lastIndexOf('/', wild < 0 ? value.length : wild);
        return wild < 0 && !/\.\w+$/.test(value.slice(cut + 1)) ? value : value.slice(0, Math.max(cut, 0));
      });
      return folders.every(Boolean) ? folders.map(literalWord) : [];
    };
    // ls names files as it is given them, and what is in a folder without the folder.
    const lsNames = (values, filter) => {
      const files = values.length && values.every(value => /[*?]|\.\w+$/.test(value)), of = files ? found(before(values), values) : found([]);
      return { ...of, filter: { ...of.filter, files: undefined, ...filter }, deep: false };
    };
    // What each file of a grep -l holds, as a text that is looked for whatever its case; null when it is no plain text.
    const quiet = !budget.stirred && !result.actions.length;
    // Whether every long option is one that takes no value, or one whose value is known to follow. After any
    // other, even one cut short, the next word may be its value or the text that is looked for.
    const clear = longs => { const known = names(longs); return args.every(({ value }) => !/^--[^=]+$/.test(value) || known.has(value.slice(2)) || SEARCH_FLAGS.has(value.slice(2))); };
    const holding = (word, inverted) => quiet && !inverted && word?.literal && /^(?:[\w \-/:,'"@#=<>%&~;!.]|\\?\|)+$/.test(word.value) ? { holds: word.value } : null;
    const texts = words => words.map(word => word.value);
    if (name === 'find') return args.some(word => /^-(?:exec|execdir|ok|okdir|f?printf|fprint0?|f?ls)$/.test(word.value)) ? null : findSource(args);
    if (name === 'grep' || name === 'rg') {
      const longs = name === 'grep' ? 'regexp file after-context before-context context max-count directories devices include exclude exclude-dir exclude-from binary-files label group-separator'
        : 'regexp file type type-not glob iglob after-context before-context context max-count threads max-columns encoding replace max-depth max-filesize sort sortr colors ignore-file';
      const { has, paths, value } = getopt(args, name === 'grep' ? 'eAfBmCdD' : 'eftTgABCmjMErd', longs), sure = clear(longs);
      const all = name === 'rg' && has('', 'files'), named = name === 'rg' ? value('g glob iglob') : value('include');
      if (!all && !has('lL', 'files-with-matches', 'files-without-match')) return null;
      const shown = paths.slice(all || value('e regexp f file').length ? 0 : 1), within = sure || !shown.length ? shown : [...shown, literalWord('.')];
      const given = value('e regexp'), asked = !sure || value('f file').length || given.length > 1 ? null : given[0] ?? paths[0], inverted = has('vL', 'invert-match', 'files-without-match');
      // Without -r grep reads the files it is given, not a folder.
      if (name === 'grep' && !has('rR', 'recursive', 'dereference-recursive')) return within.length && near(within) ? { ...found(before(texts(within)), texts(within), holding(asked, inverted)), deep: false } : null;
      // A type is a set of names.
      const lists = { ...(!all && holding(asked, inverted)),
        ...(name === 'rg' && !has('.u', 'hidden', 'unrestricted') && { visible: true }) };
      return { ...found(within, texts(named), Object.keys(lists).length ? lists : null), ...(name === 'rg' && !named.length && has('t', 'type') && { named: true }) };
    }
    if (name === 'ls') {
      if (!near(args) || args.some(word => /^-[a-zA-Z]*[lgnos]/.test(word.value))) return null;
      const paths = operands(args).map(word => word.value);
      const directory = args.some(word => /^(?:-[a-zA-Z]*d|--directory$)/.test(word.value));
      const pattern = directory && paths.length === 1 && /[*?]/.test(paths[0]) && !/[/[\]\\]/.test(paths[0]) ? paths[0] : null;
      return lsNames(paths, { unread: true, ...(pattern && { name: { pattern, fold: false } }),
        ...(!args.some(word => /^(?:-[a-zA-Z]*[aAf]|--(?:almost-)?all$)|(?:^|\/)\./.test(word.value)) && { lists: { visible: true } }) });
    }
    if (name === 'fd' || name === 'fdfind') return near(args) && !args.some(word => /^(?:-[a-zA-Z]*[xXlL]|--(?:exec|list-details|follow|format|base-directory|search-path))/.test(word.value)) ? { ...found(fdWords(args).paths.slice(1), [], args.some(word => /^(?:-[a-zA-Z]*[Hu]|--(?:hidden|unrestricted))/.test(word.value)) ? null : { visible: true }), named: fdNames(args) } : null;
    if (name === 'git' && near(args)) {
      const [first, ...rest] = args.map(word => word.value), some = pattern => rest.some(value => pattern.test(value));
      // show and log print a head above the names, unless it is given as empty.
      const lists = first === 'ls-files' ? !some(/^(?:-[a-z]*[suv]|--(?:stage|unmerged|debug|format))/) : first === 'diff' ? some(/^--name-only$/) :
        ['show', 'log'].includes(first) ? some(/^--name-only$/) && some(/^--(?:format|pretty)=(?:format:)?$/) :
        first === 'grep' && some(/^(?:-[a-zA-Z]*[lL][a-zA-Z]*|--files-with(?:out)?-match(?:es)?|--name-only)$/);
      // Behind -- only paths stand; before it a word may be a revision or what grep looks for.
      const split = rest.indexOf('--'), paths = split >= 0 ? rest.slice(split + 1) : first === 'ls-files' ? texts(getopt(args.slice(1), 'xX', 'exclude exclude-from exclude-per-directory with-tree').paths) : [];
      if (!lists) return null;
      const grep = first === 'grep' && getopt(args.slice(1), 'eABCfmO', 'file max-depth threads open-files-in-pager');
      // git grep -l foo src: what it finds in a revision of that name has another path, which is no file here.
      if (grep && split < 0 && clear('max-depth threads') && !grep.value('f file').length) paths.push(...texts(grep.paths.slice(grep.value('e').length ? 0 : 1)));
      const more = { ...(grep && clear('max-depth threads') && !grep.value('f file').length && holding(grep.value('e').length ? grep.value('e').length === 1 ? grep.value('e')[0] : null : grep.paths[0], grep.has('vL', 'invert-match', 'files-without-match', 'not', 'and'))),
        ...(quiet && !budget.staged && ['ls-files', 'diff', 'grep'].includes(first) && !some(/^(?:-[a-z]*o|--(?:others|untracked|no-index|recurse-submodules|with-tree))/) &&
          // Compared with a commit it names what was there at that time.
          !(first === 'diff' && (split < 0 ? rest : rest.slice(0, split)).some(value => !value.startsWith('-'))) && { tracked: true }) };
      // Git's ordinary * can consume /. Only a suffix such as *.md constrains the basename.
      const listed = found(before(paths), paths, Object.keys(more).length ? more : null);
      if (paths.some(path => /[*?[]/.test(path) && !/(?:^|\/)\*\.[^*?[/\\:]+$/.test(path))) delete listed.filter.name;
      return listed;
    }
    return null;
  };
  // A filter that passes some of the lines it reads on as they are.
  const passes = (name, args) => {
    if (name === 'grep') {
      const { has, paths, value } = getopt(args, 'eAfBmCdD', 'regexp file after-context before-context context max-count');
      return !has('ocnbHrR', 'only-matching', 'count', 'line-number', 'byte-offset', 'with-filename', 'recursive') && paths.length <= (value('e regexp f file').length ? 0 : 1);
    }
    if (name === 'sort') return !getopt(args, 'ktSTo').paths.length;
    if (name === 'uniq') { const { has, paths } = getopt(args, 'fsw'); return !has('c', 'count') && !paths.length; }
    if (name === 'head' || name === 'tail') { const { has, paths } = getopt(args, 'n', 'lines'); return !has('c', 'bytes') && !paths.length; }
    return name === 'tr' && args.length === 2 && args[0].value === '\\n' && /^\\0+$/.test(args[1].value);
  };
  // Where find looks, and which of the files there it names. before: only the conditions up to an -exec.
  const findSource = (args, before = null) => {
    let i = 0;
    // Those of BSD and of GNU find before the folders.
    while (/^-(?:[HLPEXdsx]+|O\d*|D|f)$/.test(args[i]?.value ?? '')) i += args[i].value === '-D' ? 2 : 1;
    const start = i;
    while (args[i] && !/^[-(!]/.test(args[i].value)) i++;
    // What -exec is given belongs to that command, whatever it looks like.
    const own = words => { let inside = false; return words.filter(({ value }) => { const kept = !inside; if (/^-(?:exec|execdir|ok|okdir)$/.test(value)) inside = true; else if ([';', '+'].includes(value)) inside = false; return kept; }); };
    const roots = args.slice(start, i), all = own(args.slice(i));
    let conditions = before ?? all;
    // The left branch prunes without emitting anything. Only the branch with a
    // print (or the exec being classified) hands a path to the next command.
    if (/^-i?(?:path|wholename)$/.test(conditions[0]?.value ?? '') && conditions[1]?.literal &&
        conditions[2]?.value === '-prune' && /^-o(?:r)?$/.test(conditions[3]?.value ?? '') &&
        (before || /^-print0?$/.test(conditions.at(-1)?.value ?? ''))) conditions = conditions.slice(4);
    const named = all.filter((_, at) => /^-i?name$/.test(all[at - 1]?.value));
    // -maxdepth holds for the whole search.
    const depth = all.findLast((_, at) => all[at - 1]?.value === '-maxdepth'), above = depth?.literal && /^\d+$/.test(depth.value) ? Number(depth.value) : null;
    return { roots: roots.length ? roots : [literalWord('.')], above, deep: above === null || above > 1,
      named: findsByName(before ? [...before, literalWord('-print')] : all),
      // Through a link what is found can be anywhere.
      follows: args.slice(0, start).some(word => /^-[A-Za-z]*[HL]/.test(word.value)) || all.some(word => word.value === '-follow'),
      item: named.length === 1 && named[0].literal && !all.some(word => ['-o', '-or', '!', '-not'].includes(word.value)) ? named[0].value : '*',
      // What these conditions take, as -delete would in their place.
      filter: findFilter([...above === null ? conditions : conditions.filter((word, at) => word.value !== '-maxdepth' && conditions[at - 1]?.value !== '-maxdepth'), literalWord('-delete')]) };
  };
  let reading = NOTHING;
  // Whether this command takes what a download printed as its code.
  const fromNetwork = (first, args) => {
    if (!first.literal) return fetches(first);
    const name = program(first.value);
    if (['source', '.'].includes(name)) return fetches(args[0]) || args[0]?.value === '/dev/stdin' && reading.fetched;
    if (!SHELLS.has(name) && !INTERPRETERS.has(name)) return false;
    // A word nothing shows may be the script: bash $(curl …), node -r <(curl …).
    if (SHELLS.has(name)) {
      const { code, script } = shellCode(name, args);
      if (args.slice(0, code >= 0 ? code : script >= 0 ? script + 1 : args.length).some(word => fetches(word))) return true;
    }
    // Only before the script: what follows it belongs to it. at: the first option with code, or the script.
    let at = -1, i = 0;
    if (INTERPRETERS.has(name)) while (/^-./.test(args[i]?.value ?? '') && args[i].value !== '--') {
      const word = args[i], code = codeOption(name, word.value), cut = LOADS[name]?.exec(word.value)?.[0].length;
      const loaded = cut && (word.value[cut] === '=' ? afterOption(word, cut + 1) : args[i + 1]);
      if (loaded && (fetches(loaded) || reading.fetched && /^\/dev\/(?:stdin|fd\/0)$/.test(loaded.value))) return true;
      if (code && at < 0) at = i;
      i += code ? word.value.length > code || name === 'node' && /^(?:-p|--print)$/.test(word.value) && /^-/.test(args[i + 1]?.value ?? '') ? 1 : 2 : OPTION_VALUE[name].test(word.value) ? 2 : 1;
    }
    if (at < 0) at = args[i]?.value === '--' ? i + 1 : i;
    // The text of a shell's own script is read on its own.
    if (runsInput([first, ...args])) return reading.fetched && !(SHELLS.has(name) && reading.text !== null && !reading.partial);
    if (SHELLS.has(name)) return false;
    const word = args[at], length = /^-/.test(word?.value ?? '') ? codeOption(name, word.value) : 0;
    if (length) return word.value !== '-m' && fetches(word.value.length > length ? afterOption(word, length + (word.value[length] === '=' ? 1 : 0)) : args[at + 1]);
    return fetches(args[at]);
  };
  const runsDownload = (first, args, base) => {
    if (!budget.downloads?.size || !first.literal) return false;
    const name = program(first.value);
    let file;
    if (SHELLS.has(name)) {
      const { script } = shellCode(name, args);
      if (script >= 0) file = args[script];
    } else if (['source', '.'].includes(name) || INTERPRETERS.has(name) && !args[0]?.value.startsWith('-')) file = args[0];
    else if (first.value.includes('/')) file = first;
    return fromDownload(file, base);
  };

  // pip install . or -e './api[dev]': the project's own folder brings what the project declares.
  const ownProject = (word, base) => {
    const path = word.value.replace(/\[[^\]]*\]$/, '');
    if (word.refs || !/^\.{1,2}$|^[\w./-]*\/[\w./-]*$/.test(path) || /\.(?:whl|zip|tar\.\w+|tgz)$/.test(path)) return false;
    if (base === REMOTE) return !isAbsolute(path) && !path.split('/').includes('..');
    return typeof cwd === 'string' && locate(literalWord(path), base).every(({ target }) => target !== '*' && (target + '/').startsWith(cwd.replace(/\/$/, '') + '/'));
  };

  // Classify one command given as words. base is the directory its relative
  // paths resolve against; null when it runs in a container or another host.
  const run = (input, base, level, top = false) => {
    if (level > MAX_DEPTH || !top && --budget.runs < 0) { result.unknown = true; return; }
    const unwrapped = unwrap(input, base);
    const args = [...unwrapped.words];
    let childDirectory = unwrapped.directory;
    note(input.map(word => word.raw ?? word.value).join(' '));
    if (args.length !== input.length) note(args.map(word => word.raw ?? word.value).join(' '));
    // /bin/rm x is rm x for a rule about the command.
    if (args[0]?.literal && args[0].value.includes('/')) note([program(args[0].value), ...args.slice(1).map(word => word.raw ?? word.value)].join(' '));
    if (unwrapped.elevated) add('system.sudo');
    if (unwrapped.unread) result.unknown = budget.stirred = true;
    const stirredBefore = budget.stirred;
    // What a shell started here knows of this one: its temporary folder, unless what stands before it changes that.
    const prefix = input.slice(0, input.length - args.length), lentToShell = () => {
      const temporary = possible({ name: 'TMPDIR' });
      return { values: new Map(temporary && !ownTemporary(prefix) ? [['TMPDIR', temporary]] : []) };
    };
    if (unwrapped.script) {
      follow([unwrapped.script, ...args].map(word => scriptOf(word)).join(' '), childDirectory, level, unwrapped.elevated || ownHome, { lent: lend(unwrapped.script.value, new Set(ownTemporary(prefix) ? ['TMPDIR'] : [])), reads: reading });
      return;
    }
    const first = args.shift();
    if (!first) return;
    if (fromNetwork(first, args) || runsDownload(first, args, childDirectory)) add('exec.remote');
    // [ reads as a wildcard, and only looks.
    if (!first.literal) { result.unknown = true; if (!['[', '[['].includes(first.value)) budget.stirred = budget.moved = budget.rewired = true; return; }
    const name = program(first.value);
    // cargo +nightly add: the toolchain is no word of cargo's.
    if (name === 'cargo' && args[0]?.value.startsWith('+')) args.shift();
    if (Object.hasOwn(CUT_SHORT, name)) args.splice(0, args.length, ...spelled(args, CUT_SHORT[name]));
    const values = args.map(word => word.value);
    if (name === 'claude' && turnsOffArbiter(args)) add('file.arbiter', literalWord('agent-arbiter'));
    // git and the shells are told apart further down; sort -o and find -fprint write.
    if (name !== 'git' && !SHELLS.has(name) && !KEEPS.has(name) || name === 'sort' && values.some(value => /^(?:--output|-[^-]*o)/.test(value)) ||
        name === 'find' && values.some(value => /^-f(?:print|ls)/.test(value))) budget.stirred = true;
    if (name !== 'git' && !STILL.has(name)) budget.moved = true;
    // Packages of a project in a temporary folder, or a trial run, change nothing that stays.
    const changePackage = word => {
      const scratch = childDirectory === REMOTE ? remoteScratch : TEMPORARY.test(childDirectory ?? '') && !(TEMPORARY.test(cwd || '') && (childDirectory + '/').startsWith(cwd + '/'));
      const local = ['npm', 'yarn', 'pnpm', 'bun', 'composer', 'cargo', 'go'].includes(name) &&
        !values.some(value => /^(?:-g|--global|global|-C|--location|--(?:prefix|cwd|dir|working-dir|manifest-path)(?:=.*)?)$/.test(value) || /^(?:--location=|-d)/.test(value));
      if (!(name !== 'yarn' && trial(values) || scratch && local)) add('package.change', word);
    };
    // pushd on its own or with +1 goes back to a folder it kept, as popd does.
    if (name === 'cd' || name === 'pushd' && args.length && !args[0].value.startsWith('+')) {
      if (!top) return;
      const goal = args.find(word => !word.value.startsWith('-')), plain = directory !== REMOTE && !/^(?:[/~]|\.\.?(?:\/|$))/.test(goal?.value ?? '/');
      if (plain && (budget.elsewhere || budget.shell.roads?.length && ledAway(goal))) {
        directory = places = null; result.unknown = true;
        return;
      }
      const to = moveTo(args, folders());
      // zsh is still in the folder of a chain that went to the background. What is not there was meant from the one before: this cd fails,
      // unless something that ran before it may have put it there.
      missed = kept && !budget.acted && !repeats && Boolean(to?.length) && to.every(folder => budget.shell.absent?.has(folder) && !inNewItem(folder) && !budget.made.some(path => (folder + '/').startsWith(resolve('/', path) + '/')));
      if (missed) return;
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
        !done().some(item => ['fs.remove', 'exec.remote'].includes(item.action) || item.from?.some(path => (folder + '/').startsWith(path + '/'))));
      return;
    }
    if (name === 'eval') {
      const text = args.map(word => scriptOf(word)).join(' ');
      result.unknown = true;
      follow(text, childDirectory, level, ownHome, { lent: lend(text, new Set()), reads: reading });
      // It runs in this very shell, so a cd in it lasts.
      if (top && directory !== REMOTE && /\b(?:cd|pushd|popd)\b/.test(text)) directory = places = passed = null;
      return;
    }
    // What a trap runs, it runs at the end, or earlier: after an error, a signal or an exit. So it is read
    // with the names and in the folder the shell has at the end, and with those of each step on the way.
    if (name === 'trap') {
      const script = args[values[0] === '--' ? 1 : 0];
      if (!script || values[0] !== '--' && values[0].startsWith('-') || args.length < (values[0] === '--' ? 3 : 2)) return;
      if (!outer.length && nesting === 0 && !(directory === REMOTE)) {
        // ${tmp:-} is $tmp, or nothing.
        const text = scriptOf(script).replace(/\$\{(\w+):?-\}/g, '${$1}');
        if (traps.length < MAX_COMMANDS) traps.push({ text, names: new Set([...text.matchAll(/\$\{?([A-Za-z_]\w*)/g)].map(found => found[1])), level, ownHome, seen: new Map() });
        else result.unknown = true;
        atEnd.push(() => follow(text, directory, level, ownHome, { lent: lend(text, new Set()), reads: NOTHING }));
        return;
      }
      const { names, folder } = lastChanges(), from = at, changed = { has: name => names.get(name) > from };
      follow(scriptOf(script, changed), childDirectory !== REMOTE && folder > from ? UNREAD : childDirectory, level, ownHome, { lent: lend(script.value, changed), reads: NOTHING });
      return;
    }
    if (['pushd', 'popd'].includes(name)) { if (directory !== REMOTE) directory = places = passed = null; remoteScratch = false; result.unknown = true; return; }
    // It checks out a branch only the server knows.
    if (name === 'gh' && values[0] === 'pr' && values[1] === 'checkout') budget.branch = null;
    if (name === 'git') {
      // Files that Git's configuration is not read from: below the folder it runs in, and in no .git.
      const plainWrite = ({ target: path, open, spread, tree, links, archiveMembers }) => !open && !spread && !tree && !links?.length && !archiveMembers && typeof childDirectory === 'string' &&
        (path.startsWith(childDirectory + '/') || TEMPORARY.test(path)) && !/[*?[{]|\/\.git|\/\.config(?:\/|$)/i.test(path);
      let i = 0, sendsTags = false, told = ownHome || repeats || /\bGIT_(?!SSH|AUTHOR|COMMITTER|TRACE|TERMINAL|ASKPASS|EDITOR)\w+|\bXDG_CONFIG_HOME\b/.test(command) || result.actions.some(item => item.action === 'file.write' && !plainWrite(item));
      while (args[i]?.value.startsWith('-')) {
        const option = args[i++].value;
        if (/^-c|^--config-env/.test(option)) told = true;
        if (/^(?:-c)?push\.followtags(?:$|=(?!(?:false|no|off|0)$))/i.test(option === '-c' ? args[i]?.value : option)) sendsTags = true;
        if (option === '-C' && childDirectory !== REMOTE) childDirectory = args[i]?.literal && (childDirectory || isAbsolute(args[i].value)) ? resolve(childDirectory || '/', args[i].value) : UNREAD;
        else if (/^--(?:git-dir|work-tree)/.test(option) && childDirectory !== REMOTE) childDirectory = UNREAD;
        if (['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env'].includes(option)) i++;
      }
      const subcommand = args[i++]?.value, rest = args.slice(i);
      if (subcommand && (i > 1 || first.value !== 'git')) note(['git',subcommand,...rest.map(word=>word.raw ?? word.value)].join(' '));
      // checkout -- paths only puts those paths back, which the gate sees.
      const looks = subcommand === 'apply' && !applies(rest) ||
        // A new branch from where it stands leaves every file as it is.
        rest.length === 2 && rest[1].literal && (subcommand === 'checkout' && rest[0].value === '-b' || subcommand === 'switch' && /^(?:-c|--create)$/.test(rest[0].value));
      if (!GIT_KEEPS.has(subcommand) && !looks && !(subcommand === 'checkout' && rest.findIndex(word => word.value === '--') >= 0 && rest.at(-1).value !== '--')) {
        // These change files of their own repository, and no others.
        if (GIT_WITHIN.has(subcommand) && typeof childDirectory === 'string' && isAbsolute(childDirectory)) { (budget.gitAt ??= new Set()).add(childDirectory); budget.stirred ||= 'git'; }
        else budget.stirred = true;
      }
      if (!GIT_READS.has(subcommand)) budget.staged = true;
      // git fetch . HEAD:refs/tags/v1 makes a tag.
      if (subcommand === 'fetch' && operands(rest).slice(1).some(word => !word.literal || word.value.includes(':'))) budget.moved = true;
      if (!GIT_STILL.has(subcommand)) budget.moved = true;
      if (!GIT_STILL.has(subcommand) && !GIT_BRANCHES.has(subcommand)) budget.rewired = true;
      // A tag this command makes is not on the disk yet when a push of it is judged.
      if (subcommand === 'tag' && !rest.some(word => /^(?:-[dvl]|--(?:delete|verify|list))/.test(word.value))) {
        const name = getopt(rest, 'mFu', 'message file local-user cleanup').paths[0];
        if (name?.literal) (budget.tagged ??= new Set()).add(name.value);
        else if (name) budget.moved = true;
      }
      const flags = rest.filter(word => word.value.startsWith('-')).map(word => word.value);
      // The branch checked out for a push after this one. null: not known. failed: it runs where the one before fails.
      const checksOut = name => {
        const last = budget.branch, given = name?.literal && name.value !== '-' ? name.value : null, failed = before === '||';
        budget.branch = given === null || failed && last?.name !== given ? null : { name: given, folder: childDirectory || null };
      };
      if (['checkout', 'switch'].includes(subcommand) && !rest.some(word => word.value === '--')) {
        const at = rest.findIndex(word => /^(?:-[bBcC]|--(?:force-)?create|--orphan)$/.test(word.value)), names = operands(rest);
        const tracking = flags.some(flag => /^(?:-t|--track(?:=|$))/.test(flag));
        checksOut(at >= 0 ? rest[at + 1] : tracking ? null : names[0]);
        // One word alone can be a path as well, and several are.
        if (at < 0 && budget.branch) budget.branch.perhaps = true;
        if (at < 0 && !names.length && !rest.some(word => ['-', '--detach', '-d'].includes(word.value))) budget.branch = undefined;
      } else if (subcommand === 'stash' && rest[0]?.value === 'branch') { checksOut(rest[1]); budget.moved = true; }
      else if (subcommand === 'rebase') { const names = operands(rest, ['--onto', '-x', '--exec', '-s', '--strategy', '-X', '-C']); if (names[1]) checksOut(names[1]); }
      else if (['bisect', 'symbolic-ref'].includes(subcommand) && rest.length > (subcommand === 'bisect' ? 0 : 1) || subcommand === 'branch' && flags.some(flag => /^-[mM]$|^--move$/.test(flag))) budget.branch = null;
      const excludes = word => /^:(?:[^!^/(\w]*[!^]|\([^)]*exclude)/.test(word.value);
      // An exclusion beside other paths only takes some of theirs back out.
      const discardAll = words => { const named = words.filter(word => !excludes(word)); for (const word of named.length ? named : words) discard(word); };
      // A path as Git reads it: :/src counts from the top of the repository, and :!docs is everything else.
      const discard = word => {
        const magic = /^:(?:\([^)]*\)|[!^/]*)/.exec(word.value)?.[0];
        if (!magic) { add('git.discard', word, true, childDirectory); return; }
        const other = excludes(word), written = word.value.slice(magic.length), wild = written.search(/[*?[]/);
        let path = other ? '' : wild < 0 ? written : written.slice(0, written.lastIndexOf('/', wild) + 1), end = path.length;
        while (end > 0 && path[end - 1] === '/') end--;
        path = path.slice(0, end);
        const top = other || /[/]|top/.test(magic);
        add('git.discard', literalWord(top ? '.' : path || '.'), true, childDirectory);
        if (top) result.actions.at(-1).top = path;
      };
      // $(git diff --name-only), or a name given its output: files, and no branch.
      const listsFiles = ({ refs }) => refs?.some(ref => ref.prints ? LISTS_FILES.test(ref.runs?.[0] ?? '') : ref.name && possible(ref) === null && fileNames().has(ref.name));
      if (subcommand === 'commit') optional('git.commit');
      if (subcommand === 'filter-branch') add('git.discard');
      if (subcommand === 'apply' && applies(rest)) {
        const patch = !told && inspectPatch(spelled(rest, APPLY), childDirectory, true, stirredBefore);
        loses(locate(here(childDirectory), childDirectory), true, { only: { files: true, unread: true }, patch: patch || true });
      }
      // Commands Git runs in turn: in each submodule, whose folder is not known here, for each step of a search or after each commit.
      if (subcommand === 'submodule' && operands(rest)[0]?.value === 'foreach') {
        const script = rest.slice(rest.findIndex(word => word.value === 'foreach') + 1), start = skipOptions(script, 0, names(''));
        follow(script.slice(start).map(word => scriptOf(word)).join(' '), UNREAD, level, ownHome, { reads: NOTHING, lent: lentToShell() });
      }
      if (subcommand === 'bisect' && rest[0]?.value === 'run' && rest.length > 1) run(rest.slice(1), childDirectory, level + 1);
      if (subcommand === 'rebase') for (const script of getopt(rest, 'xsXC', 'exec onto strategy strategy-option').value('x exec')) follow(scriptOf(script), childDirectory, level, ownHome, { reads: NOTHING, lent: lentToShell() });
      // git am goes over the files of its mails. One that is under way had all of them judged when it began.
      if (subcommand === 'am' && !flags.some(flag => /^(?:-r|--(?:abort|quit|show-current-patch|continue|resolved|skip|retry))/.test(flag))) {
        const patch = !told && inspectPatch(rest, childDirectory, true, stirredBefore, true);
        loses(locate(here(childDirectory), childDirectory), true, { only: { files: true, unread: true }, patch: patch || true });
      }
      if (['archive', 'diff', 'log', 'show'].includes(subcommand)) for (const word of getopt(rest, subcommand === 'archive' ? 'o' : 'GSOUnl', 'output prefix format remote exec').value('o output')) save(word, childDirectory);
      if (subcommand === 'format-patch') for (const word of getopt(rest, 'oOUnv', 'output-directory').value('o output-directory')) save(word, childDirectory, true);
      if (subcommand === 'worktree' && rest[0]?.value === 'add') {
        add('file.write', operands(rest.slice(1), ['-b', '-B', '--reason'])[0], true, childDirectory);
      }
      // Forced, it goes with whatever was not committed in it. Git keeps such a worktree otherwise.
      if (subcommand === 'worktree' && rest[0]?.value === 'remove' && flags.some(flag => flag === '--force' || /^-[^-]*f/.test(flag))) remove(operands(rest.slice(1))[0], childDirectory);
      if (subcommand === 'mv') place(rest, childDirectory, { tree: true, moves: true });
      const pushTakes = ['--repo', '--receive-pack', '--exec', '--push-option', '-o', '--recurse-submodules'];
      // A trial run sends nothing and takes nothing away.
      if (subcommand === 'push' && !gitTrial(rest, pushTakes)) {
        const given = spelled(rest, pushTakes.map(option => option.replace(/^--/, '')));
        const takes = pushTakes, refs = operands(given, takes);
        const hasRepo = given.some(word => /^--repo(?:=|$)/.test(word.value));
        const branches = refs.slice(hasRepo ? 0 : 1);
        // Git takes a long option cut short as well.
        const gives = name => flags.some(flag => flag.length > 3 && name.startsWith(flag));
        const bulkTags = gives('--tags') || gives('--follow-tags') || gives('--mirror') || sendsTags && !flags.includes('--no-follow-tags');
        // Several tags at once: the gate looks up which there are. made: some may be there only when this runs.
        // from, to: the pattern of a refspec, as in refs/tags/v*:refs/tags/v*.
        const manyTags = (from, to) => ({ target: to?.startsWith('refs/tags/') ? to : 'refs/tags/**', tags: { folder: childDirectory || null, ...((budget.moved || told) && { made: true }), ...(budget.tagged && { named: [...budget.tagged] }), ...(from && { from, to }) } });
        const tagPattern = word => {
          const [from, to = from] = word.value.replace(/^\+/, '').split(':');
          return /[*]/.test(to) && (/^refs\/(?:tags\/|\*)/.test(to)) ? manyTags(from, to) : null;
        };
        // A word the shell may make several of can name the remote and a branch, or an option.
        const many = word => word.refs?.some(ref => ref.splits) || /\$(?:@|\{@|\{\w+\[@\])/.test(word.raw ?? word.value) && !word.literal;
        const force = gives('--mirror') || rest.some(word => /^(?:--force(?:=|$)|--force-with-lease(?:=|$)|-[^-]*f)/.test(word.value)) ||
          branches.some(word => word.value.startsWith('+'));
        const named = word => ({ ...word, value: word.value.replace(/^\+/, '').split(':').at(-1) });
        // A plain name is a tag where Git knows it as one: v1.0, v1.0:v1.0, and :v1.0, which takes it away.
        const mayBeTag = word => {
          const parts = word.value.replace(/^\+/, '').split(':'), tag = parts[0] || parts.at(-1);
          return !word.literal || parts.at(-1).startsWith('refs/') || !/^[\w./-]+$/.test(tag) ? {} : { tagFolder: childDirectory || null, ...(parts.length > 1 && { tag }), ...(budget.tagged?.has(tag) && { tagged: true }) };
        };
        // With no destination, the checked-out branch is a candidate. Git configuration can send another ref.
        // told: the command itself sets what Git's configuration files say.
        const head = () => ({ head: budget.branch === null || budget.branch && before === '||' ? null : childDirectory || null, ...(budget.branch && { switched: budget.branch }) });
        const wide = ['--all', '--branches', '--mirror'].some(gives) || rest.some(many) || flags.some(flag => /^--recurse-submodules=(?!check$|no$)/.test(flag));
        if (force) {
          const unnamed = how => result.actions.push({ action: 'git.force-push', target: '*', ...how, ...(how && (told || budget.moved) && { told: true }) });
          for (const word of branches) if (tagPattern(word)) result.actions.push({ action: 'git.force-push', ...tagPattern(word) });
          if (wide) unnamed({ head: null });
          // --tags alone sends the tags and no branch.
          else if (!branches.length) unnamed(rest.some(word => word.value === '--tags') ? null : head());
          if (bulkTags) result.actions.push({ action: 'git.force-push', ...manyTags() });
          for (const [index, word] of branches.entries()) {
            const to = named(word);
            if (tagPattern(word) && /^refs\/tags\//.test(to.value)) continue;
            if (!to.literal && !CURRENT_BRANCH.test(to.value) || /[*?[]/.test(to.value)) unnamed({ head: null });
            else if (['HEAD', '@'].includes(to.value) || CURRENT_BRANCH.test(to.value)) unnamed(head());
            else if (index && branches[index - 1].value === 'tag') add('git.force-push', { ...to, value: 'refs/tags/' + to.value });
            else if (to.value !== 'tag' || branches.length === 1) {
              add('git.force-push', to);
              Object.assign(result.actions.at(-1), mayBeTag(word));
            }
          }
        }
        const push = (word, how) => result.optional.push({ action: 'git.push', target: word ? target({ ...word, value: word.value.replace(/^(?:refs\/)?heads\//, '') }, false, null) : '*', ...how,
          // Where a branch is named, only a change of the configuration sends it to another.
          ...(how && (told || (word ? budget.rewired : budget.moved)) && { told: true }), ...(flags.includes('--no-follow-tags') && { noTags: true }) });
        // After || the checkout before it did not happen.
        const sent = () => push(null, head());
        if (wide) push(null, { head: null });
        else if (!branches.length && !rest.some(word => word.value === '--tags')) sent();
        else if (!branches.length) push(null);
        if (bulkTags) result.optional.push({ action: 'git.push', ...manyTags() });
        if (gives('--prune')) add('git.discard');
        for (const word of branches) {
          const to = named(word);
          const destination = word.value.includes(':') || gives('--delete') || flags.includes('-d');
          // The tag shorthand and explicit tag destinations do not send a branch: they are a push of that tag.
          const shorthand = word !== branches[0] && branches[branches.indexOf(word) - 1].value === 'tag';
          if (shorthand || /^refs\/tags\//.test(to.value)) {
            if (!shorthand && tagPattern(word)) { result.optional.push({ action: 'git.push', ...tagPattern(word) }); continue; }
            if (!to.literal && !shorthand) { push(null, { head: null }); continue; }
            // A rule may name the tag alone, as the command does here.
            result.optional.push({ action: 'git.push', target: to.literal ? to.value.replace(/^(?:refs\/tags\/)?/, 'refs/tags/') : 'refs/tags/*', ...(to.literal && { relativeTarget: to.value.replace(/^refs\/tags\//, '') }) });
            continue;
          }
          // Taking a branch away there is what git branch -D is here. A plain name may be a tag, which Git looks up.
          if (branches[0]?.value !== 'tag' && (gives('--delete') || flags.some(flag => /^-[^-]*d/.test(flag)) || /^\+?:./.test(word.value))) add('git.discard', { ...to, value: to.value.replace(/^(?:refs\/)?heads\//, '') });
          if (!destination && (['HEAD', '@'].includes(to.value) || CURRENT_BRANCH.test(to.value))) sent();
          else if (to.value === 'tag' && branches.length > 1) continue;
          else if (!to.value || !to.literal || /[*?[]/.test(to.value)) { push(null, { head: null }); if (tagPattern(word)) result.optional.push({ action: 'git.push', ...tagPattern(word) }); }
          else {
            push(to, destination ? undefined : { unnamed: true, folder: childDirectory || null });
            const { tagFolder, ...known } = mayBeTag(word);
            // One name alone is looked up in the folder it already gives.
            Object.assign(result.optional.at(-1), known, destination && tagFolder !== undefined && { tagFolder });
          }
        }
      }
      if (subcommand === 'reset' && flags.includes('--hard')) add('git.reset-hard', operands(rest)[0]);
      if (subcommand === 'reset' && flags.includes('--merge')) add('git.discard', literalWord('.'), true, childDirectory);
      if (subcommand === 'checkout-index' && !flags.some(flag => /^--prefix=./.test(flag)) && flags.some(flag => flag === '--force' || /^-[^-]*f/.test(flag))) {
        const paths = operands(rest, ['--prefix', '--stage']);
        discardAll(paths.length ? paths : [literalWord('.')]);
      }
      if (subcommand === 'clean' && flags.some(flag => flag === '--force' || /^-[^-]*f/.test(flag)) &&
          !gitTrial(rest, ['-e', '--exclude'])) {
        const paths = operands(rest, ['-e', '--exclude']), written = result.actions.length;
        if (!paths.length) add('git.discard', literalWord('.'), true, childDirectory);
        discardAll(paths);
        for (const item of result.actions.slice(written)) item.untracked = true;
      }
      if (subcommand === 'checkout') {
        const dash = rest.findIndex(word => word.value === '--');
        const after = dash >= 0 ? rest.slice(dash + 1) : [];
        // With these no commit stands before the paths: a new branch, or a side of a conflict.
        const moves = flags.some(flag => /^-(?:[^-]*[bBtd]|-orphan|-track|-detach|-ours|-theirs)/.test(flag));
        const plain = operands(rest, ['-b', '-B', '--orphan', '--pathspec-from-file', '--conflict']);
        // git checkout HEAD src: a commit, then the paths to take from it.
        if (dash < 0 && !moves && plain.length > 1) after.push(...plain.slice(1));
        // Paths taken from a commit may remove a folder; those from the index are only put back.
        const written = result.actions.length;
        const replaces = dash < 0 ? !moves && plain.length > 1 : operands(rest.slice(0, dash), ['-b', '-B', '--orphan']).length > 0;
        discardAll(after);
        // The paths stand in a file.
        if (flags.some(flag => flag.startsWith('--pathspec-from-file'))) add('git.discard');
        if (replaces) for (const item of result.actions.slice(written)) item.replaces = true;
        // A branch, or a path to put back: the words do not tell. For the person's own rules the gate
        // looks it up. With --ours or --theirs each word is a path.
        const sides = moves && !flags.some(flag => /^-(?:[^-]*[bBtd]|-orphan|-track|-detach)/.test(flag));
        if (dash < 0 && (!moves || sides) && !(plain.length === 1 && plain[0].value === '.')) {
          const folder = childDirectory === directory && folderMoves() ? null : childDirectory;
          for (const word of sides ? plain : plain.slice(0, 1)) {
            // No branch is called :/ or :!docs. After :/ a word may be from a commit message, where no path has it.
            const top = /^:\/(.+)$/.exec(word.value)?.[1];
            if (/^:[/!^(]/.test(word.value) && !top) { discard(word); continue; }
            if (listsFiles(word)) { add('git.discard'); continue; }
            // Each value a loop or a variable gives it.
            for (const one of word.refs ? fill(word).filter(({ first }) => first < 0).map(({ value, wild }) => wild ? { type: 'word', value, literal: false, glob: true } : literalWord(value)) : [top ? { ...word, value: top } : word]) {
              const place = target(one, true, folder);
              if (place !== '*') result.optional.push({ action: 'git.checkout', target: place, name: one.value, folder, ...((sides || top) && { path: true }), ...(top && { top }), ...(enters(one) && { entered: true }) });
            }
          }
        }
        if (!after.length && (flags.some(flag => flag === '--force' || /^-[^-bB]*f/.test(flag)) ||
            (plain.length === 1 && plain[0].value === '.'))) {
          const dot = plain.find(word => word.value === '.');
          add('git.discard', dot ?? literalWord('.'), true, childDirectory);
          // Forced without a path it goes to a commit, which may not have a folder.
          if (!dot) result.actions.at(-1).replaces = true;
        }
      }
      if (subcommand === 'switch' && flags.some(flag => ['--force', '--discard-changes'].includes(flag) || /^-[^-cC]*f/.test(flag))) {
        add('git.discard', literalWord('.'), true, childDirectory);
        result.actions.at(-1).replaces = true;
      }
      const rmEnd = subcommand === 'rm' ? rest.findIndex(word => word.value === '--') : -1;
      const rmFlags = subcommand === 'rm' ? (rmEnd < 0 ? rest : rest.slice(0, rmEnd)).map(word => word.value) : [];
      if (subcommand === 'rm' && !rmFlags.includes('--cached') && !gitTrial(rest, ['--pathspec-from-file'])) {
        const recursive = rmFlags.some(flag => /^-[^-]*r/.test(flag));
        const force = rmFlags.some(flag => flag === '--force' || /^-[^-]*f/.test(flag));
        const paths = operands(rest, ['--pathspec-from-file']);
        const written = result.actions.length;
        for (const word of paths) {
          if (recursive) add('fs.remove', asText(word), true, childDirectory);
          else unlink(asText(word), childDirectory);
        }
        if (!recursive) loses(result.actions.slice(written));
        for (const word of paths) reaches(asText(word), childDirectory);
        if (force) {
          if (!paths.length || rmFlags.some(flag => /^--pathspec-from-file(?:=|$)/.test(flag))) add('git.discard');
          discardAll(paths);
        }
      }
      if (subcommand === 'clone') {
        const { paths } = getopt(rest, 'bocju', 'branch origin config depth jobs reference reference-if-able separate-git-dir template upload-pack filter shallow-since shallow-exclude server-option bundle-uri');
        if (paths.length) save(paths[1] ?? here(childDirectory), childDirectory, true);
      }
      if (subcommand === 'restore' && (!flags.some(flag => ['--staged', '-S'].includes(flag)) ||
          flags.some(flag => ['--worktree', '-W'].includes(flag)))) {
        const paths = operands(rest, ['-s', '--source', '--pathspec-from-file']), written = result.actions.length;
        if (!paths.length) add('git.discard');
        discardAll(paths);
        // --source, or --staged which takes from HEAD, may remove a folder.
        if (flags.some(flag => /^(?:--(?:so|st)|-[^-]*[sS])/.test(flag))) for (const item of result.actions.slice(written)) item.replaces = true;
      }
      if (subcommand === 'branch' && (flags.some(flag => /^-[^-]*D/.test(flag)) ||
          flags.some(flag => flag === '--delete' || /^-[^-u]*d/.test(flag)) && flags.some(flag => flag === '--force' || /^-[^-u]*f/.test(flag)))) {
        const names = operands(rest);
        if (!names.length) add('git.discard');
        for (const word of names) add('git.discard', word);
      }
      if (subcommand === 'stash' && ['drop', 'clear'].includes(rest[0]?.value)) add('git.discard');
      return;
    }
    if (name === 'rimraf' || name === 'trash') {
      for (const word of operands(args)) remove(word, childDirectory);
      return;
    }
    if (name === 'chmod' || name === 'chown' || name === 'chgrp') {
      // A mode such as -w reads like an option.
      const end = args.findIndex(word => word.value === '--');
      const mode = name === 'chmod' ? args.findIndex((word, at) => (end < 0 || at < end) && /^-(?:[rwxXst]+|[ugo]|[0-7]+)(?:[-+=,].*)?$/.test(word.value)) : -1;
      const { paths, has, value } = getopt(args.filter((_, at) => at !== mode), '', 'reference from');
      // With --reference, or what macOS does to access lists by an option alone, no mode comes first.
      const given = mode >= 0 || value('reference').length || name === 'chmod' && has('CEINi');
      for (const word of paths.slice(given ? 0 : 1)) {
        if (has('R', 'recursive')) saveBelow(word, childDirectory);
        else save(word, childDirectory);
      }
      return;
    }
    if (name === 'patch') {
      const { paths, value, has } = getopt(args, 'BdDFgiIorpVYz', 'output directory input strip fuzz prefix suffix reject-file reject-format get define ifdef version-control quoting-style basename-prefix read-only');
      if (has('C', 'dry-run', 'check')) return;
      const folder = value('d directory').at(-1), output = value('o output');
      const written = output.length ? output : paths.slice(0, 1);
      for (const word of written) save(folder && word.value !== '-' && !isAbsolute(word.value) ? below(folder, word) : word, childDirectory);
      // The patch itself names the files.
      if (!written.length) {
        const patch = inspectPatch(args, childDirectory, false, stirredBefore);
        loses(locate(folder ?? here(childDirectory), childDirectory), true, { only: { files: true, unread: true }, patch: patch || true });
      }
      return;
    }
    if (name === 'eslint') for (const word of getopt(args, FORMATS.eslint.short, FORMATS.eslint.long).value('o output-file')) save(word, childDirectory);
    const formatted = formatting(name, args);
    if (formatted) {
      const { entry, names, has, value } = formatted;
      const ignore = value('ignore-path'), known = typeof childDirectory === 'string' && isAbsolute(childDirectory) && !folderMoves() && !result.actions.length;
      // An option that says what to leave out can replace .gitignore and the folders left out by default.
      const told = has('', 'config', 'exclude', 'skip', 'no-respect-gitignore', 'isolated') || has('c');
      const formatter = !entry.ignores || !known ? null : name !== 'prettier' ? told ? null : { cwd: childDirectory, ignore: [childDirectory + '/.gitignore'], folders: true } :
        !has('', 'ignore-path') ? { cwd: childDirectory, ignore: [childDirectory + '/.prettierignore', childDirectory + '/.gitignore'], prettier: true } :
        ignore.length && ignore.every(word => word.literal && !word.glob) ? { cwd: childDirectory, ignore: ignore.map(word => resolve(childDirectory, word.value)) } : null;
      const skips = entry.skips && typeof childDirectory === 'string' && isAbsolute(childDirectory) && !told ? entry.skips : null;
      for (const word of formatted.whole ? [here(childDirectory)] : formatted.paths) {
        // "!dist/**" leaves files out.
        if (!word || word.literal && !word.glob && word.value.startsWith('!')) continue;
        // What it is given by name it goes over in any case, and a wildcard gives it names.
        const given = word.literal && !word.glob ? resolve(childDirectory, word.value) : null;
        const own = name === 'prettier' ? formatter : skips && given === childDirectory ? { cwd: childDirectory, ignore: [], folders: true, ...formatter, skips } :
          formatter && given !== null ? { ...formatter, ...(given.startsWith(childDirectory + '/') && { given }) } : null;
        const only = { names, unread: true, ...(own && { formatter: own }) };
        const ways = word.literal && !word.glob && !word.found && /[*?[{(]/.test(word.value) ? quotedPattern(word.value) : null;
        saveBelow(word, childDirectory, only);
        for (const way of ways ?? []) {
          const place = literalWord(way.path ?? way.folder);
          loses(locate(place, childDirectory), true, { only: { files: true, ...only, ...(way.name && { names: [{ pattern: way.name }] }), ...(way.above && { above: way.above }) }, formats: true });
        }
      }
      return;
    }
    if (name === 'rm' || name === 'unlink') {
      const options = values.slice(0, values.indexOf('--') < 0 ? values.length : values.indexOf('--'));
      const recursive = name === 'rm' && options.some(flag => flag === '--recursive' || /^-[^-]*[rR]/.test(flag));
      const paths = operands(args);
      if (recursive && !paths.length) add('fs.remove');
      const written = result.actions.length;
      for (const word of paths) {
        if (recursive) add('fs.remove', word, true, childDirectory);
        // unlink takes no folder, and link/ is one or nothing.
        else if (name !== 'unlink' || !word.literal || !enters(word)) unlink(word, childDirectory);
      }
      // For a wildcard the gate looks at what it takes; there removing differs from writing.
      // With -d an empty folder the wildcard names goes too.
      const folders = options.some(flag => flag === '--dir' || /^-[^-]*d/.test(flag));
      if (!recursive) for (const item of result.actions.slice(written)) {
        if (/[*?[]/.test(item.target) && item.target !== '*') item.removes = folders ? 'folders' : true;
      }
      if (!recursive) loses(result.actions.slice(written));
      return;
    }
    if (name === 'mkdir') {
      for (const word of operands(args, ['-m', '--mode'])) for (const { target: place, pathHint, open } of locate(word, childDirectory)) {
        if (place === '*' || open) budget.stirred = true;
        else budget.made.push(pathHint ?? place);
      }
    }
    if (name === 'rmdir') {
      const parents = args.some(word => /^(?:--parents|-[^-]*p)/.test(word.value));
      for (const word of operands(args)) {
        // rmdir refuses a path that ends in . or .., so it takes nothing.
        if (!word.found && fill(word).every(({ value }) => /(?:^|\/)\.\.?\/*$/.test(value))) continue;
        // What find or xargs hands on is some folder below where it looks.
        const value = word.found ? word.value.replace(/\/[^/]*$/, '') : word.value.includes('{}') ? '.' : null;
        // -p goes on to each folder the operand names above the last, as far back as a ..
        const up = !parents ? 0 : Math.max(0, ...fill(value === null ? word : literalWord(value)).map(filled => {
          const parts = filled.value.split('/').filter(part => part && part !== '.');
          return parts.length - parts.lastIndexOf('..') - 2;
        }));
        sweep(value === null ? word : literalWord(value), childDirectory, { ...(up && { up }), ...(value !== null && { some: true, tree: true }), ...(enters(word) && { entered: true }) });
      }
    }
    if (name === 'find') {
      let i = 0;
      while (['-H', '-L', '-P'].includes(args[i]?.value)) i++;
      const roots = [];
      while (args[i] && !/^[-(!]/.test(args[i].value)) roots.push(args[i++]);
      const expression = args.slice(i);
      const empties = emptySearch(expression);
      // find takes no link it was given. Following links it goes into one, and link/ is the folder itself.
      const linked = args.slice(0, i).some(word => ['-H', '-L'].includes(word.value));
      if (empties) for (const word of roots.length ? roots : [literalWord('.')]) {
        const below = Math.max(empties.below, /(?:^|\/)\.\.?\/*$/.test(word.value) ? 1 : 0);
        sweep(word, childDirectory, { ...(below && { below }), tree: true, ...(enters(word) ? { entered: true } : linked && { followed: true }) });
      }
      // Only the plain spelling raises no question of its own, and none by words.
      if (expression.map(word => word.value).join(' ') !== '-type d -empty -delete' && expression.some(word => word.value === '-delete')) {
        const follows = args.slice(0, i).some(word => ['-H', '-L'].includes(word.value)) || expression.some(word => word.value === '-follow');
        const only = findFilter(expression);
        for (const word of roots.length ? roots : [literalWord('.')]) {
          remove(follows && roots.length && !enters(word) ? { ...word, value: word.value + '/' } : word, childDirectory);
          // find removes no root written as . or .., whatever it takes from inside it.
          const limits = { ...only, ...(follows && only?.files && { links: true }), ...(/(?:^|\/)\.\.?\/*$/.test(word.value) && { below: only?.below || 1 }) };
          // swept: for the person's own rules the search for empty folders above judges it.
          Object.assign(result.actions.at(-1), Object.keys(limits).length ? { only: limits } : {}, empties ? { swept: true } : sofar());
        }
      }
      for (let k = 0; k < expression.length; k++) {
        if (/^-(?:fprint0?|fprintf|fls)$/.test(expression[k].value)) save(expression[k + 1], childDirectory);
        if (!['-exec', '-execdir', '-ok', '-okdir'].includes(expression[k].value)) continue;
        const inner = [], before = expression.slice(0, k);
        for (k++; expression[k] && ![';', '+'].includes(expression[k].value); k++) {
          inner.push(expression[k]);
        }
        if (inner.length) handOn(inner, '{}', findSource(args, before), childDirectory, level + 1);
      }
      return;
    }
    if (name === 'xargs') {
      result.unknown = true;
      const start = skipOptions(args, 0, XARGS_VALUE, true), inner = args.slice(start), options = args.slice(0, start);
      // With -I each item replaces its placeholder and none is added at the end.
      let holder = null, elsewhere = false;
      for (const [at, { value }] of options.entries()) {
        const short = /^-[0oprtx]*([IJi])(.*)$/.exec(value), long = /^--replace(?:=(.*))?$/.exec(value);
        if (short) holder = short[2] || (short[1] === 'i' ? '{}' : options[at + 1]?.value) || '{}';
        else if (long) holder = long[1] || '{}';
        // The items come from a file, not from the pipe.
        else if (/^(?:-[0oprtx]*a|--arg-file)/.test(value)) elsewhere = true;
      }
      // xargs reads the pipe itself.
      const input = reading;
      reading = NOTHING;
      if (inner.length) handOn(inner, holder, elsewhere ? null : input.source ?? itemsOf(input), childDirectory, level + 1);
      reading = input;
      return;
    }
    if (SHELLS.has(name)) {
      const { code } = shellCode(name, args), script = code >= 0 ? args[code] : null;
      const text = script ? scriptOf(script) : code < 0 && runsInput([first, ...args]) ? reading.text : null;
      if (text === null || script && !script.literal) result.unknown = budget.stirred = true;
      if (text !== null) {
        const lent = lentToShell();
        // Where the script leaves its positional arguments alone, bind the supplied words.
        if (script?.literal && !/(?:^|[^\w.-])(?:set|shift|eval|source|function|shopt)(?![\w.-])|[()]/.test(text))
          for (const [index, word] of args.slice(code + 1).entries()) {
            if (!word.refs && !word.opaque && (word.literal || word.found)) lent.values.set(String(index), [word.value]);
          }
        follow(text, childDirectory, level, unwrapped.elevated || ownHome, { zsh: name === 'zsh', lent, ...(script && { reads: reading }) });
      }
      return;
    }
    if (name === 'ssh') {
      result.unknown = true;
      // ssh reads options behind the host as well.
      const remote = args.slice(skipOptions(args, skipOptions(args, 0, SSH_VALUE) + 1, SSH_VALUE));
      // Without a command, the shell at the other end reads its script from here.
      const text = remote.length ? remote.map(word => scriptOf(word)).join(' ') : args.length ? reading.text : null;
      if (!remote.length && args.length && (text === null || reading.partial) && reading.fetched) add('exec.remote');
      if (text !== null) follow(text, REMOTE, level, true, { zsh: null, ...(remote.length && { reads: reading }) });
      return;
    }
    // What kubectl exec runs behind the -- runs in a pod.
    if (name === 'kubectl' && operands(args, ['-n', '--namespace', '--context', '--kubeconfig', '--cluster', '--user', '-c', '--container'])[0]?.value === 'exec') {
      const split = values.indexOf('--');
      if (split >= 0 && split + 1 < args.length) run(args.slice(split + 1), REMOTE, level + 1);
      return;
    }
    if (['docker', 'docker-compose', 'podman'].includes(name)) {
      let i = 0, compose = name === 'docker-compose';
      if (!compose) {
        i = skipOptions(args, 0, DOCKER_GLOBAL_VALUE);
        if (args[i]?.value === 'compose') { compose = true; i++; }
        else if (args[i]?.value === 'container' && ['exec', 'run'].includes(args[i + 1]?.value)) i++;
      }
      if (compose) i = skipOptions(args, i, COMPOSE_GLOBAL_VALUE);
      const subcommand = args[i]?.value;
      if (subcommand === 'volume' && ['rm', 'remove', 'prune'].includes(args[i + 1]?.value) || subcommand === 'system' && args[i + 1]?.value === 'prune' && values.some(value => /^--volumes(?:=(?!false$|0$|f$).*)?$/i.test(value)))
        result.actions.push({ action: 'fs.remove', target: '*', remote: true });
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
    const runner = Object.hasOwn(RUNNERS, name) && RUNNERS[name];
    if (runner) {
      const valued = names([runner.value, runner.script].filter(Boolean).join(' '));
      let at = skipOptions(args, 0, valued);
      if (name === 'yarn' && values[at] === 'workspace') { run([first, ...args.slice(at + 2)], childDirectory, level + 1); return; }
      if (name === 'uv' && values[at] === 'tool' && values[at + 1] === 'run') at++;
      const verb = Boolean(runner.verbs) && names(runner.verbs).has(values[at]);
      if (verb) at = skipOptions(args, at + 1, valued);
      if (runner.direct || verb || runner.tools && args[at]?.literal && !BUILT_IN.has(values[at])) {
        // Keep the runner itself ordinary: only a recognized inner command adds anything.
        const before = result.unknown, own = args.slice(0, at);
        let base = childDirectory;
        for (const [i, word] of own.entries()) {
          const cut = word.value.indexOf('=') + 1, folder = names(runner.folder ?? '');
          if (folder.has(word.value) && args[i + 1]) base = enter(base, args[i + 1]);
          else if (cut && folder.has(word.value.slice(0, cut - 1))) base = enter(base, afterOption(word, cut));
        }
        const script = own.findLastIndex(word => runner.script && names(runner.script).has(word.value));
        const inner = args.slice(at);
        if (script >= 0) follow(scriptOf(args[script + 1] ?? literalWord('')), base, level, ownHome, { reads: reading, lent: lentToShell() });
        // One word that holds a whole command line.
        else if (inner[0] && /\s/.test(inner[0].value) && !inner[0].opaque) follow(inner.map(word => scriptOf(word)).join(' '), base, level, ownHome, { reads: reading, lent: lentToShell() });
        else if (inner.length) {
          // npm takes the first -- for itself; prisma@6 and twine==5 are prisma and twine.
          if (inner[1]?.value === '--') inner.splice(1, 1);
          run([inner[0].literal ? { ...inner[0], value: inner[0].value.replace(/(?<=[^/])(?:@|==)[^/@=]*$/, '') } : inner[0], ...inner.slice(1)], base, level + 1);
        }
        result.unknown = before;
        return;
      }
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
          if (!isSink(literalWord(path))) add('file.write', literalWord(word.literal ? path : ''), true, childDirectory);
      }
      if (inPlace) for (const word of files) add('file.write', word, true, childDirectory);
      return;
    }
    if (['tee', 'touch'].includes(name)) {
      const written = result.actions.length;
      for (const word of operands(args, name === 'touch' ? ['-r', '--reference', '-d', '--date', '-t', '--time'] : [])) if (!isSink(word)) add('file.write', word, true, childDirectory);
      if (name === 'tee' && reading.fetched) remember(result.actions.slice(written));
      return;
    }
    if (name === 'truncate') {
      for (const word of operands(args, ['-s', '--size', '-r', '--reference'])) add('file.write', word, true, childDirectory);
      return;
    }
    if (OUTPUTS[name]) { for (const word of OUTPUTS[name](args)) save(word, childDirectory); return; }
    if (PACKERS.test(name)) {
      const { paths, has, value } = getopt(args, name.includes('zst') ? 'oTDM' : name.includes('z') && !/^(?:un)?(?:xz|lz)/.test(name) ? 'S' : 'SFCTM', 'suffix format check threads memlimit memory output-dir-flat');
      if (has('clt', 'stdout', 'to-stdout', 'list', 'test')) return;
      const unpacks = /un/.test(name) || has('d', 'decompress', 'uncompress'), ending = /\.(?:t?gz|t?bz2|t?xz|lzma|t?zst|lz4|Z)$/;
      const zstd = name.includes('zst'), lz4 = name.includes('lz4');
      // They only measure with -b.
      if ((zstd || lz4) && has('b')) return;
      // The packed file takes the place of the plain one, or the other way round. zstd and lz4 leave what they read.
      const kept = zstd || lz4 ? !has('', 'rm') : has('k', 'keep', 'stdin'), into = lz4 ? paths.slice(1, 2) : zstd ? value('o') : [];
      for (const word of into) save(word, childDirectory);
      for (const word of lz4 && into.length ? paths.slice(0, 1) : paths) {
        if (!kept) save(word, childDirectory);
        if (into.length || !word.literal && !(kept && !unpacks && word.glob && !word.refs && !word.opaque)) { if (!into.length && kept) save(word, childDirectory); continue; }
        if (!unpacks) save({ ...word, value: word.value + (zstd ? '.zst' : lz4 ? '.lz4' : /bz/.test(name) ? '.bz2' : /lzma/.test(name) ? '.lzma' : /xz/.test(name) ? '.xz' : '.gz') }, childDirectory);
        else if (ending.test(word.value)) save({ ...word, value: word.value.replace(ending, '') }, childDirectory);
      }
      return;
    }
    if (name === 'curl') {
      const { paths, has, value } = getopt(args, 'AbcCdDeEFHKmoPQrtTuUwxXyYz', CURL_LONG, '', CURL_LEGACY_LONG);
      const folder = value('output-dir').at(-1);
      for (const word of value('o output')) saveDownload(folder && word.value !== '-' && !isSink(word) ? below(folder, word) : word, childDirectory);
      for (const word of value('D dump-header c cookie-jar trace trace-ascii stderr etag-save')) save(word, childDirectory);
      const into = folder ?? here(childDirectory);
      if (into && has('O', 'remote-name', 'remote-name-all')) for (const word of [...paths, ...value('url')]) saveDownload(below(into, remoteName(word)), childDirectory);
      return;
    }
    if (name === 'wget') {
      const { paths, has, value } = getopt(args, 'aABDeiIloOPQRtTUwX', 'output-document output-file append-output directory-prefix input-file user-agent header post-data post-file timeout tries wait user password');
      const documents = value('O output-document'), into = value('P directory-prefix').at(-1) ?? here(childDirectory);
      for (const word of documents) saveDownload(word, childDirectory);
      for (const word of value('o output-file a append-output')) save(word, childDirectory);
      if (documents.length || !into || has('', 'spider', 'help', 'version')) return;
      if (has('rmi', 'recursive', 'mirror', 'input-file')) save(into, childDirectory, true);
      else for (const word of paths) saveDownload(below(into, remoteName(word)), childDirectory);
      return;
    }
    if (['tar', 'bsdtar', 'gtar'].includes(name)) {
      const valued = 'fCbTXIgKNVH';
      let given = args;
      // tar xzfC a.tgz folder: letters without a dash take their values in turn.
      if (args[0]?.literal && /^[A-Za-z]+$/.test(args[0].value)) {
        const letters = args[0].value.slice(0, 32), rest = args.slice(1);
        given = [...[...letters].flatMap(letter => [literalWord('-' + letter), ...(valued.includes(letter) ? rest.splice(0, 1) : [])]), ...rest];
      }
      const { has, value } = getopt(given, valued, 'file directory cd exclude files-from exclude-from strip-components transform use-compress-program owner group mode');
      if (has('x', 'extract', 'get')) {
        if (has('O', 'to-stdout')) return;
        const folders = value('C directory cd');
        const start = result.actions.length;
        for (const word of folders.length ? folders : [here(childDirectory)]) save(word, childDirectory, true);
        members(start, has('T', 'files-from', 'strip-components', 'transform', 's') ? [] : getopt(given, valued, 'file directory cd exclude files-from exclude-from strip-components transform use-compress-program owner group mode').paths);
      } else if (has('cru', 'create', 'append', 'update')) for (const word of value('f file')) if (!elsewhere(word)) {
        const folder = value('C directory cd').at(-1), { paths } = getopt(given, valued, 'file directory cd exclude files-from exclude-from strip-components transform use-compress-program owner group mode');
        if (has('', 'remove-files')) pack(word, paths.map(path => folder && !isAbsolute(path.value) ? path.value === '.' ? folder : below(folder, path) : path), childDirectory);
        else save(word, childDirectory);
      }
      return;
    }
    if (name === 'zip') {
      const { paths, has } = getopt(args, 'bnPstxiZO', 'temp-path suffixes password split-size exclude include compression-method output-file from-date before-date');
      if (paths.length > 1 && has('m', 'move')) pack(paths[0], paths.slice(1), childDirectory);
      else if (!has('T', 'test', 'show-files') && !args.some(word => /^-sf$/.test(word.value))) save(paths[0], childDirectory);
      return;
    }
    if (name === 'unzip') {
      const { paths, has, value } = getopt(args, 'dP');
      const start = result.actions.length;
      if (paths.length && !has('lptvzZc')) save(value('d')[0] ?? here(childDirectory), childDirectory, true);
      members(start, paths.slice(1));
      return;
    }
    if (['rsync', 'scp', 'install'].includes(name)) {
      const { paths, has, value } = name === 'rsync' ? getopt(args, 'efBTM@', RSYNC_LONG) : name === 'scp' ? getopt(args, 'cDFiJloPSX') : getopt(args, 'mogtBfN', 'mode owner group suffix target-directory', 'S');
      if (name === 'rsync' && has('n', 'dry-run', 'list-only') && !has('', 'no-dry-run', 'no-n') || name === 'install' && has('d', 'directory')) return;
      const all = [...paths, ...name === 'install' ? value('t target-directory') : []], destination = all.at(-1);
      if (all.length < 2 || name !== 'install' && elsewhere(destination)) return;
      if (name === 'rsync' && has('', 'del', 'delete', 'delete-before', 'delete-during', 'delete-delay', 'delete-after', 'delete-excluded', 'delete-missing-args')) remove(destination, childDirectory);
      const sources = all.slice(0, -1).map(word => name !== 'install' && elsewhere(word) ? { ...word, value: word.value.replace(/^[^/]*:/, '') } : word);
      // The files it sends from this machine are then only there.
      const moves = name === 'rsync' && has('', 'remove-source-files', 'remove-sent-files') && !all.some(elsewhere);
      const written = result.actions.length;
      place([...sources, destination], childDirectory, { tree: name !== 'install', contents: name === 'rsync', moves,
        single: !has(name === 'rsync' ? 'ar' : 'rR', 'archive', 'recursive', 'files-from', 'dirs') });
      // The folders they lay in stay, and a filter may keep some.
      if (moves) for (const item of result.actions.slice(written)) if (item.from) item.perhaps = true;
      return;
    }
    if (['perl', 'ruby'].includes(name)) {
      const { paths, has, value } = getopt(args, 'eEIr', '', 'iMmFxC');
      if (!has('i')) { result.unknown = true; return; }
      for (const word of value('e E').length ? paths : paths.slice(1)) save(word, childDirectory);
      return;
    }
    if (name === 'dd') {
      for (const word of args) {
        if (word.value.startsWith('of=') && !isSink(afterOption(word, 3))) add('file.write', afterOption(word, 3), true, childDirectory);
      }
      return;
    }
    // The script an interpreter is given, or the module of its -m, and what comes after that.
    const python = name === 'python3' || name === 'python';
    let script = 0;
    if (python || name === 'php') while (/^-./.test(values[script] ?? '') && !codeOption(name, values[script])) script += OPTION_VALUE[name].test(values[script]) ? 2 : 1;
    const joined = python && /^-[A-Za-z]*?m(.*)$/.exec(values[script] ?? ''), module = joined && codeOption(name, values[script]) ? joined[1] ? afterOption(args[script], values[script].length - joined[1].length) : args[script + 1] : null;
    if (module?.literal) {
      const tool = module.value === 'django' ? 'django-admin' : module.value;
      if (tool === 'pip' || tool === 'django-admin' || PUBLISH[tool] || PACKAGES[tool] || DATABASES[tool] || FORMATS[tool] || FORMAT_VERBS.has(tool)) {
        run([literalWord(tool), ...args.slice(script + (joined[1] ? 1 : 2))], childDirectory, level + 1);
        return;
      }
    }
    if ((name === 'php' && values[script] && basename(values[script]) === 'artisan') || name === 'artisan') {
      if (values.some(value => ['migrate:fresh', 'db:wipe', 'migrate:refresh', 'migrate:reset'].includes(value))) add('db.reset');
      else if (values.some(value => ['migrate', 'migrate:rollback', 'db:seed'].includes(value))) optional('db.migrate');
      return;
    }
    if (['rails', 'rake'].includes(name)) {
      if (values.some(value => ['db:drop', 'db:reset', 'db:schema:load', 'db:migrate:reset'].includes(value))) add('db.reset');
      else if (values.some(value => ['db:migrate', 'db:rollback', 'db:seed'].includes(value))) optional('db.migrate');
      return;
    }
    const django = ['manage.py', 'django-admin'].includes(name), managed = python && !module && basename(values[script] ?? '') === 'manage.py';
    if (django || managed) {
      const verb = operands(args.slice(managed ? script + 1 : 0), ['--settings', '--pythonpath', '-v', '--verbosity'])[0]?.value;
      if (verb === 'flush') add('db.reset');
      else if (verb === 'migrate') optional('db.migrate');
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
    if (name === 'mongosh' || name === 'mongo') {
      const code = getopt(args, 'uph', 'eval host port username password file').value('eval').map(word => scriptOf(word));
      if (!code.length && reading.text !== null) code.push(reading.text);
      for (const text of code) for (const [, called, keyed, dotted] of text.matchAll(/\bdropDatabase\s*\(|(?:\.\s*getCollection\s*\(\s*(?:["']([^"']+)["']|[^()]*)\s*\)|\[\s*(?:["']([^"']+)["']|[^[\]]*)\s*\]|\.\s*(\w+(?:\.\w+){0,8}))\s*\.\s*drop\s*\(/g)) {
        const table = called ?? keyed ?? dotted?.replace(/^(?:\w+\.)*?db\./, '');
        add('db.drop', table ? literalWord(table) : undefined);
      }
      return;
    }
    if (['mysql', 'mariadb', 'psql', 'sqlite3'].includes(name)) {
      const { paths, value } = name === 'psql' ? getopt(args, 'cdfFhLopPRTUv', 'command file dbname host port username set variable output')
        : name === 'sqlite3' ? { paths: operands(args, ['-cmd', '-separator', '-init', '-newline', '-nullvalue']), value: () => args.filter((_, i) => args[i - 1]?.value === '-cmd') }
        : getopt(args, 'ehPuDS', 'execute host port user database socket defaults-file defaults-extra-file default-character-set', 'p');
      const sql = value(name === 'psql' ? 'c command' : 'e execute').map(word => ({ text: scriptOf(word), literal: word.literal }));
      if (name === 'sqlite3') for (const word of paths.slice(1)) sql.push({ text: scriptOf(word), literal: word.literal });
      // With neither a statement nor a file named, it runs what it reads.
      if (!sql.length && reading.text !== null && !(name === 'psql' && value('f file').some(word => !['-', '/dev/stdin'].includes(word.value)))) sql.push({ text: reading.text, literal: true });
      for (const { text, literal } of sql) {
        if (!literal) result.unknown = true;
        const drop = match => { const value = match.slice(1).find(Boolean); add('db.drop', value.includes('$(') ? undefined : literalWord(value)); };
        const pattern = /\bDROP\s+(?:DATABASE|TABLE|SCHEMA)\s+(?:IF\s+EXISTS\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|((?:[\w.-]|\$\(\))+))/gi;
        const statement = text.replace(/'(?:''|\\.|[^'])*'|--[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
        for (const match of statement.matchAll(pattern)) drop(match);
        // Emptying a table loses its rows as surely as dropping it.
        for (const match of statement.matchAll(/\bTRUNCATE\s+(?:TABLE\s+)?(?:"([^"]+)"|`([^`]+)`|\[([^\]]+)\]|((?:[\w.-]|\$\(\))+))/gi)) drop(match);
      }
      return;
    }
    const wheels = name === 'uv' && values[0] === 'pip';
    if (!wheels && (PUBLISH[name] || PACKAGES[name] || DATABASES[name])) {
      const words = operands(args, VALUED[name]?.split(' ')).map(word => word.value);
      const word = value => args.find(item => item.value === value);
      if (PUBLISH[name]?.(words, values) && !(TRIAL.has(name) && trial(values, ['cargo', 'cap'].includes(name)))) add('deploy.publish');
      const packages = PACKAGES[name]?.(words, values);
      if (packages && !packages.length) changePackage();
      for (const value of packages ?? []) changePackage(word(value) ?? literalWord(value));
      const database = DATABASES[name]?.(words, values);
      if (database === 'reset') add('db.reset');
      else if (database === 'drop') add('db.drop');
      else if (database === 'migrate') optional('db.migrate');
      return;
    }
    let manager = name, packageArgs = args;
    if (wheels) { manager = 'pip'; packageArgs = args.slice(1); }
    if (['npm', 'yarn', 'pnpm', 'bun', 'composer', 'pip', 'pip3'].includes(manager)) {
      const pip = manager.startsWith('pip');
      if (pip) packageArgs = packageArgs.map(word => /^--editable=/.test(word.value) ? afterOption(word, 11) : /^-e./.test(word.value) ? afterOption(word, 2) : word);
      const commandArgs = operands(packageArgs, RUNNERS[manager]?.value.split(' ') ?? (manager === 'composer' ? ['--working-dir', '-d'] : ['--prefix', '--cache', '--index-url', '--extra-index-url', '-r', '--requirement', '-c', '--constraint', '--target', '--python']));
      let verb = commandArgs.shift()?.value;
      if (manager === 'yarn' && verb === 'global') verb = commandArgs.shift()?.value;
      if (manager !== 'composer' && !pip && verb === 'publish' && !(TRIAL.has(manager) && trial(values))) add('deploy.publish');
      // npm audit fix installs other versions, as an update does.
      if (manager === 'npm' && verb === 'audit' && commandArgs[0]?.value === 'fix') { commandArgs.length = 0; verb = 'update'; }
      const verbs = manager === 'composer' ? ['require', 'remove', 'update', 'u', 'upgrade'] :
        ['add', 'install', 'i', 'uninstall', 'remove', 'rm', 'un', 'r', // bun upgrade is a new Bun, not a new version of a package.
          ...(pip ? [] : ['update', 'up', ...(manager === 'bun' ? [] : ['upgrade', 'upgrade-interactive'])])];
      if (verbs.includes(verb)) {
        const packages = pip && verb === 'install' ? commandArgs.filter(word => !ownProject(word, childDirectory)) : commandArgs;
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

  // Returns what the segment prints. input: what it finds on its standard input.
  const classify = (segment, input, changed) => {
    const words = [], seen = new Set();
    reading = input;
    const redirected = [], downloads = segment.some(token => token.type === 'word' && token.literal && DOWNLOADERS.has(basename(token.value)));
    // What the shell runs to build the words comes first. It starts from what this shell
    // knows, and nothing it sets comes back.
    for (const token of segment) for (const ref of (token.text ?? token).refs ?? []) for (const text of ref.runs ?? []) {
      if (seen.has(text)) continue;
      seen.add(text);
      const inner = follow(text, directory, depth, ownHome || changed.has('HOME'), { lent: lend(text, changed), reads: ref.process === '>' ? { text: null, fetched: input.fetched || downloads } : input });
      if (inner) printed.set(text, inner.prints);
    }
    for (let i = 0; i < segment.length; i++) {
      const token = segment[i];
      if (token.type !== 'redirect') { words.push(token); continue; }
      const destination = segment[++i];
      if (!destination || destination.type !== 'word') { result.unknown = true; continue; }
      if (token.value.includes('>') && !(token.value.endsWith('>&') && destination.literal && /^(?:\d+-?|-)$/.test(destination.value)) && !isSink(destination)) {
        const written = result.actions.length;
        add('file.write', destination, true);
        if (/^(?:1?>[>|&]?|&>>?)$/.test(token.value)) redirected.push(...result.actions.slice(written));
      }
      if (token.value.includes('<<')) result.unknown = true;
      if (/^0?<(?!&)/.test(token.value)) reading = {
        text: token.text ? scriptOf(token.text) : token.value.endsWith('<<<') ? scriptOf(destination) : null,
        literal: token.text?.literal === true || token.value.endsWith('<<<') && destination.literal,
        file: /^0?<$/.test(token.value) && destination.literal && !destination.glob && destination.value !== '-' ? { ...destination, base: directory } : null,
        fetched: fetches(token.text) || fetches(destination) || fromDownload(destination, directory),
      };
    }
    if (!words.length) return NOTHING;
    const inner = unwrap(words, directory).words, name = inner[0]?.literal ? program(inner[0].value) : '', args = inner.slice(1);
    const fetched = DOWNLOADERS.has(name) || reading.fetched || name === 'cat' && args.some(word => fromDownload(word, directory)) || args.some(word => word.refs?.some(ref => printed.get(ref.runs?.[0])?.fetched));
    // curl … > i.sh, and curl … | tee i.sh.
    if (fetched) remember(redirected);
    const copying = name === 'tee' || name === 'cat' && args.every(word => word.value === '-');
    let text = null, partial = false, whole = true;
    if (['echo', 'printf'].includes(name)) {
      const parts = args.slice(args.findIndex(word => !/^-(?:-|[neE]+)$/.test(word.value))).map(word => scriptOf(word));
      text = (name === 'printf' ? formatted(parts, enough) : parts.join(' ') + (/^-\w*n/.test(args[0]?.value) ? '' : '\n')).replace(/\\[nrt]/g, '\n');
    } else if (copying) ({ text, partial, whole } = reading);
    // What a redirect sends elsewhere does not reach the pipe.
    const prints = { text, fetched, partial, whole };
    if (!sentElsewhere(segment)) {
      const source = copying ? reading.source : reading.source && passes(name, args) ? { ...reading.source, filter: { ...reading.source.filter, unread: true } } : listed(name, args);
      if (source) prints.source = source;
      // For git apply and patch: where the patch in the pipe comes from.
      if (copying) for (const key of ['file', 'literal', 'own']) { if (reading[key]) prints[key] = reading[key]; }
      else if (name === 'cat' && inner[0] === words[0] && args.length === 1 && args[0].literal && !args[0].glob && !args[0].value.startsWith('-')) prints.file = { ...args[0], base: directory };
      else if (name === 'git' && makesPatch(args) && typeof directory === 'string' && isAbsolute(directory)) prints.own = { base: directory, message: args.some(word => ['show', 'log'].includes(word.value)) && args[0].value !== 'stash' };
    }
    run(words, directory, depth, true);
    return prints;
  };
  // Follow variables and the working directory only where their value is certain:
  // not from a loop or condition, a subshell, or a chain that may have stopped.
  // acts: a part of the chain, still to end or go to the background, may make folders; budget.acted: one that ran did.
  // budget.brewing: one is at it in the background. Only a cd right behind it comes before it: any other command gives it time.
  // kept: a chain sent to the background has moved this shell. missed: the cd just read fails. skipped: so this part of its chain does not run.
  let before = ';', chained = [], hoped = [], moved = false, steady = true, escape = null, kept = false, missed = false, skipped = false, acts = false;
  const scopes = [];
  const snapshot = () => ({ directory, places, remoteScratch, vars: new Map(vars), sure: new Set(sure), mixed: new Set(mixed), values: new Map(values), moved, passed: passed && [...passed], chained: [...chained], hoped: [...hoped] });
  const restore = state => { ({ directory, places, remoteScratch, vars, sure, mixed, moved, passed, chained, hoped } = state); values.clear(); for (const [name, found] of state.values) values.set(name, found); };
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
    if (namesOther(words)) aliased = true;
    const unnamed = changesAny(words, lines, budget.wary);
    if (unnamed) anyGiven = true;
    if (runsText(words) || unnamed) { vars.clear(); values.clear(); sure.clear(); }
    else if (changesAny(words, null, true)) for (const ref of words.flatMap(word => word.refs ?? []))
      if (fromFile(ref) || lines.has(ref.name)) budget.loads.push(...sourceFiles(fromFile(ref) ? { text: ref.runs[0] } : lines.source, directory));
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
      if (word?.literal && !word.value) blank.add(name); else blank.delete(name);
      const earlier = values.get(name), replaces = runs && steady && !compound && !functions;
      // Looked at before the old value goes: the new one may be made of it.
      const unsure = (items ?? [word]).some(item => item && isMixed(item));
      if (replaces) mixed.delete(name);
      if (unsure || !replaces && !items && earlier && found?.some(value => !earlier.includes(value))) mixed.add(name);
      values.set(name, replaces || earlier === undefined ? found : earlier && found && [...new Set([...earlier, ...found])]);
      if (!found) sure.delete(name);
      // The body of a loop runs only with its variable set, whatever came before the loop.
      else if (runs) { if (!steady && !items && !sure.has(name)) hoped.push(name); sure.add(name); }
    }
    if (words.some(word => ENTERS.has(word.value)) && (conditional || after === '|' || after === '&')) doubt();
    else if (ENTERS.has(words[0]?.value) && !(steady && arrived) && !missed) moved = true;
    const set = ['export', 'readonly', 'declare', 'typeset'].includes(words[0]?.value) ? words.slice(1) : words;
    if (conditional || after === '|' || after === '&' || !set.length || !set.every(assignment)) return;
    for (const word of set) {
      const name = word.value.slice(0, word.value.indexOf('=')), known = expand(word);
      const value = known.literal ? known.value.slice(name.length + 1) : temporaryName(word.value.slice(name.length + 1));
      if (!value || !PLAIN_VALUE.test(value) || !(once ??= assignedOnce(functions ? command : command.replace(EMPTIED, ''))).has(name)) { vars.delete(name); continue; }
      vars.set(name, value);
      if (!steady) chained.push(name);
    }
  };
  // What one branch or loop sets is sure only until that branch or loop ends. An & inside
  // it sends only the chain it ends there to the background: start is where that one began,
  // kept only while an & still follows, as copying it each time takes long.
  const background = segments.findLastIndex(({ end }) => end === '&'), begin = () => at <= background ? snapshot() : null;
  // ran: where the last && or || of the chain stood. zsh has run all before it in this very shell.
  let start = begin(), ran = null;
  const scope = words => {
    for (const word of words) {
      if (!KEYWORDS.has(word.value) || word.literal === false) break;
      if (OPENERS.has(word.value)) { nesting++; scopes.push({ sure: new Set(sure), kind: word.value, start, ran }); start = begin(); ran = null; }
      else if (CLOSERS.has(word.value) && nesting > 0) { nesting--; const closed = scopes.pop(); sure = closed.sure; ({ start, ran } = closed); }
      else if (['else', 'elif'].includes(word.value) && scopes.length) sure = new Set(scopes.at(-1).sure);
    }
  };
  // What a pipe carries on. A group reads what stands before it and prints what is in it.
  // A group keeps the text its commands print, as far as the script shows it.
  const group = (reads, looped, paren) => ({ reads, looped, paren, text: '', whole: true, fetched: false, partial: false });
  const print = (into, part) => {
    // In a loop $() stands for another value each time, and what one line does with it is not known.
    const shown = part.text !== null && into.text.length < enough && !(into.looped && part.text.includes('$()'));
    if (shown) into.text += part.text;
    into.whole &&= shown && part.whole !== false;
    into.fetched ||= part.fetched;
    into.partial ||= part.partial || part.fetched && !shown;
  };
  // What a trap set for this shell runs once all else is done.
  const atEnd = [], traps = [], blank = new Set();
  // What the traps set so far would find if they ran now. A name this command has not set yet says nothing
  // here: the end tells what it is.
  let looks = 4 * MAX_COMMANDS;
  const watch = changed => {
    for (const trap of traps) {
      const { seen, names } = trap, here = seen.size && trap.directory === directory && trap.places === places;
      if (here && ![...changed ?? []].some(name => names.has(name))) continue;
      trap.directory = directory; trap.places = places;
      if (looks <= 0) { result.unknown = true; return; }
      looks -= 1 + trap.text.length / 1000;
      const set = [...names].filter(name => values.has(name));
      if (names.size && !set.length) continue;
      // As it is now: a later part of the command can give the name one value again.
      const lent = { vars: new Map(), values: new Map(), mixed: new Set(mixed), ownPwd }, empty = new Set();
      for (const name of names) {
        const found = values.get(name);
        if (found) { lent.values.set(name, found); if (found.length === 1 && PLAIN_VALUE.test(found[0])) lent.vars.set(name, found[0]); }
        else if (found === undefined || blank.has(name)) empty.add(name);
      }
      // Empty, the name is no file at all, as a new one is nobody's yet. Before a / it may lead to the top of
      // the disk: that stays unread.
      const text = !empty.size ? trap.text : trap.text
        .replace(/(?<!\S)("?)\$(?:(\w+)|\{(\w+)\})\1(?=[\s;&|)]|$)/g, (all, _quote, bare, braced) => empty.has(bare ?? braced) ? NEW_ITEM : all)
        .replace(/\$(?:(\w+)|\{(\w+)\})(?!"?\/)/g, (all, bare, braced) => empty.has(bare ?? braced) ? '' : all);
      const key = JSON.stringify([directory, places, text, [...lent.values], [...names].filter(name => mixed.has(name))]);
      if (!seen.has(key)) seen.set(key, { text, lent, directory, places });
    }
  };
  let flow = NOTHING, closed = null;
  const groups = [group(reads, false)];
  const carry = (words, end, changed, segment) => {
    const input = before === '|' ? flow : groups.at(-1).reads;
    let done = words.length ? null : closed;
    for (const word of words) {
      if (!KEYWORDS.has(word.value) || word.literal === false) break;
      if (OPENERS.has(word.value)) groups.push(group(input, groups.at(-1).looped || ['for', 'while', 'until', 'select'].includes(word.value)));
      else if (CLOSERS.has(word.value) && groups.length > 1) { if (done) print(groups.at(-1), done); done = groups.pop(); }
    }
    const out = classify(segment.map(expand), input, changed);
    const part = done ? { ...done, text: done.text, fetched: done.fetched || out.fetched, partial: done.partial || out.fetched } : out;
    closed = null;
    if (end === '(') groups.push(group(input, groups.at(-1).looped, true));
    else {
      if (end !== '|' && (words.length || done)) print(groups.at(-1), sentElsewhere(segment) ? { ...part, text: null } : part);
      if (end === ')' && groups.at(-1).paren) closed = groups.pop();
    }
    flow = end === '|' ? part : NOTHING;
  };
  for (let { segment, words, end, changed } of segments) {
    // A pipe goes on after a line break.
    if (before === '|' && end === '\n' && !segment.length) { at++; continue; }
    skipped = (before === '&&' && missed || ['&&', '|'].includes(before) && skipped) && end !== '(' && !words.some(word => KEYWORDS.has(word.value) && word.literal);
    if (skipped) segment = words = [];
    else missed = false;
    scope(words);
    arrived = false;
    carry(words, end, changed, segment);
    missed &&= skipped || ENTERS.has(words[0]?.value);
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
    steady = steady && (words.length === 0 || ENTERS.has(words[0].value) && arrived || segment.length === words.length && words.every(word => assignment(word) && !word.opaque));
    if (end === ';;' && scopes.length) sure = new Set(scopes.at(-1).sure);
    if (end === '(') outer.push({ ...snapshot(), depth: scopes.length, start, ran });
    // The ) after a case pattern closes no subshell.
    const pattern = scopes.at(-1)?.kind === 'case' && scopes.length > (outer.at(-1)?.depth ?? 0);
    if (end === ')' && outer.length && !pattern) { const opened = outer.pop(); restore(opened); ({ start, ran } = opened); steady = false; }
    else if (end === ')' || end === '(') { start = begin(); ran = null; }
    if (end === '||') {
      if (segments[at + 1]?.words[0]?.value === 'exit') escape = snapshot();
      for (const name of chained) vars.delete(name);
      for (const name of hoped) sure.delete(name);
      if (!passed || passed.length) doubt();
    }
    if (budget.brewing && words.length && !ENTERS.has(words[0].value)) budget.acted = true;
    acts ||= mayMakeFolders(words);
    if (end === '&') { budget.brewing ||= acts; acts = false; }
    else if (acts && !['|', '(', ')'].includes(end)) { budget.acted = true; acts = false; }
    // Where another && or || of the same chain follows at once, that one counts.
    const next = segments[at + 1];
    if (['&&', '||'].includes(end) && !(['&&', '||'].includes(next?.end) && !KEYWORDS.has(next.words[0]?.value))) ran = begin();
    // A chain sent to the background changes nothing in this shell. zsh sends only its last part there.
    if (end === '&') {
      if (ran && zsh === null) budget.shell.differs = true;
      const stays = ran && (zsh ?? budget.shell.zsh);
      restore(stays ? ran : start);
      if (stays) kept = true;
    }
    if ([';', '\n', '&'].includes(end)) {
      for (const name of chained.splice(0)) vars.delete(name);
      for (const name of hoped.splice(0)) sure.delete(name);
      if (moved) doubt();
      moved = false; steady = true; passed = [];
    }
    if (!['&&', '||', '|', '(', ')'].includes(end)) { start = begin(); ran = null; }
    // A subshell does not run the traps of the shell around it.
    if (traps.length && !outer.length) watch(changed);
    before = end; at++;
  }
  const last = { directory, places };
  for (const { seen, level, ownHome } of traps) {
    const runs = [];
    for (const { text, lent, ...then } of seen.values()) {
      const from = result.actions.length;
      ({ directory, places } = then);
      follow(text, directory, level, ownHome, { lent, reads: NOTHING });
      runs.push(result.actions.slice(from));
    }
    // It runs at one of these moments: what it does at every one of them is certain, the rest is not.
    const named = runs.map(run => new Set(run.map(({ action, target }) => action + ' ' + target)));
    for (const item of runs.flat()) if (!named.every(names => names.has(item.action + ' ' + item.target))) item.either = true;
  }
  ({ directory, places } = last);
  for (const run of atEnd) run();
  result.prints = { text: groups.length === 1 && groups[0].whole ? groups[0].text : null, fetched: groups.some(item => item.fetched) };
  return result;
}
