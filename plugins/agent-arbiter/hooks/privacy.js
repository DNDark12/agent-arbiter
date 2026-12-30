import { digest } from './ledger.js';

// Masking is best effort: it catches common secret shapes, not every secret.
const SECRET_NAME = String.raw`(?:api|access|private|secret|app|encryption|signing|jwt|master|auth|account|storage|service)[_-]?key|client[_-]?secret|secret|password|passwd|pwd|passphrase|[_-]pass|token|auth(?:orization)?|credentials?`;
// A value in quotes is masked up to the closing one, whatever it holds.
const FIELD_REFERENCE = String.raw`\x60(?:${SECRET_NAME}):\x60`;
const QUOTED_SECRET = new RegExp(String.raw`${FIELD_REFERENCE}|((?:${SECRET_NAME})["']?\s*(?:=>|[=:])\s*)(?:"(?:[^"\\]|\\.)+"|'[^']+'|\x60[^\x60\n]+\x60)`, 'gi');
const PLAIN_SECRET = new RegExp(String.raw`${FIELD_REFERENCE}|((?:${SECRET_NAME})["']?\s*(?:=>|[=:])\s*["']?)[^\s,;"'&]+`, 'gi');
// An option of a tool with its value in the next word: --password x.
const OPTION_SECRET = new RegExp(String.raw`((?<![\w-])--[\w-]{0,40}?(?:${SECRET_NAME})\s+)(?!-)(?:"(?:[^"\\]|\\.)+"|'[^']+'|[^\s"']+)`, 'gi');
// After "name:" a common word that goes on into a sentence is prose, not the value: "password:
// reset page". Anything else is masked.
const PROSE_WORDS = new Set(('a an the this that these those it its is are was be been not no must should may can cannot could will would does ' +
  'of to for and or if when on in at by with from as field fields page form input button link flow screen logic handling check checks ' +
  'validation reset change update add remove fix login refresh expires expired required optional empty missing invalid wrong incorrect fails failed see use').split(' '));
const isProse = (text, at, value) => PROSE_WORDS.has(value.toLowerCase()) && /^[ \t]+[A-Za-z][a-z']*(?=[\s,.;:!?)]|$)/.test(text.slice(at, at + 40));
// "password is x7Kp9q": told in words, masked when the value looks like a secret. What ends the sentence is no
// part of that, and the folder pwd prints is none.
const TOLD_PASSWORD = /(\b(password|passwd|pwd|passphrase)\x60?\s+is\s+["'\x60]?)([^\s"'\x60,;]{6,200})/gi;
const TOLD_PROSE = new Set([...PROSE_WORDS, ...'correct changed updated saved stored hashed encrypted working valid protected secure strong weak needed mandatory unknown visible hidden masked public private shared default unchanged accepted rejected'.split(' ')]);
function maskTold(all, told, word, given) {
  const value = given.replace(/[.,;:!?)]+$/, '');
  if (value.length < 6 || !/[A-Za-z]/.test(value) || !/[0-9!@#$%^&*]/.test(given) || TOLD_PROSE.has(value.toLowerCase()) ||
    /^pwd$/i.test(word) && /^(?:~|\.{1,2}|[a-z]:)?[\\/]/i.test(value)) return all;
  return told + '[REDACTED]' + given.slice(value.length);
}
function maskLine(text) {
  return text
    .replace(/\b(Bearer|Basic)\s+[^\s"'<>]+/gi, '$1 [REDACTED]')
    .replace(/\b([a-z][a-z0-9+.-]*:\/\/)[^\s/@:]*:[^\s/@]+@/gi, '$1[REDACTED]@')
    .replace(/\b(authorization["']?\s*[=:]\s*["']?(?:token|api-?key|digest|negotiate|ntlm)\s+)[^\s"'<>]+/gi, '$1[REDACTED]')
    .replace(OPTION_SECRET, '$1[REDACTED]')
    // The address of a webhook is its key.
    .replace(/\b(hooks\.slack\.com\/(?:services|workflows|triggers)\/|discord(?:app)?\.com\/api\/webhooks\/)[^\s"'<>]+/gi, '$1[REDACTED]')
    // curl -u name:password, and the password mysql and sshpass take in the same word or the next.
    .replace(/(\b(?:curl|https?|xh|wget)\s(?:[^|;&\n]*?\s)?(?:-[a-zA-Z#]{0,12}[uU]|--user|--proxy-user)(?:\s+|=)?)(?:("[^\s:"']+:)(?:[^"\\]|\\.)+|('[^\s:"']+:)[^']+|([^\s:"']+:)(?:"(?:[^"\\]|\\.)*"|'[^']*'|[^\s"'])+)/g, (_, tool, double = '', single = '', bare = '') => tool + double + single + bare + '[REDACTED]')
    .replace(/(\b(?:mysql|mysqldump|mysqladmin|mariadb|mariadb-dump)\s(?:[^|;&\n]*?\s)?-p)(?!\s)(?:"[^"]+"|'[^']+'|[^\s"']+)/g, '$1[REDACTED]')
    .replace(/(\bsshpass\s+-p\s*)(?:"[^"]+"|'[^']+'|[^\s"']+)/g, '$1[REDACTED]')
    .replace(QUOTED_SECRET, (all, name) => { const quote = all.at(-1); return name?`${name}${quote}[REDACTED]${quote}`:all; })
    .replace(PLAIN_SECRET, (all, name, at, line) => !name || /^\x60?\[REDACTED/.test(all.slice(name.length)) ||
      /:\s+$/.test(name) && isProse(line, at + all.length, all.slice(name.length)) ? all : name + '[REDACTED]')
    .replace(TOLD_PASSWORD, maskTold)
    .replace(/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, '[REDACTED]')
    .replace(/\b(?:gh[pousr]_[A-Za-z0-9_]+|github_pat_[A-Za-z0-9_]+|glpat-[A-Za-z0-9_-]{20,}|npm_[A-Za-z0-9]{36}|sk-[A-Za-z0-9_-]{12,}|(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AIza[0-9A-Za-z_-]{35})\b/g, '[REDACTED]')
    // Hugging Face, PyPI, webhook signing, Shopify and Linear keys.
    .replace(/\b(?:hf_[A-Za-z0-9]{30,}|pypi-[A-Za-z0-9_-]{50,}|whsec_[A-Za-z0-9+/=]{24,}|shpat_[A-Fa-f0-9]{32,}|lin_api_[A-Za-z0-9]{32,})(?![A-Za-z0-9])/g, '[REDACTED]')
    .replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g, '[REDACTED]');
}

// Metadata only. Prompts, commands, source, results and transcripts are never logged.
export function redact(value) {
  return maskLine(String(value ?? '').replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]')).slice(0, 512);
}

// A whole text, such as a file sent to the judge: key blocks first, then line by line.
export function maskText(value) {
  return String(value ?? '').replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(-----END [A-Z ]*PRIVATE KEY-----|$)/g, '[REDACTED PRIVATE KEY]')
    .split('\n').map(line => maskLine(line.length > 2000 ? `${line.slice(0, 2000)}…` : line)).join('\n');
}

// Files the judge never reads: credentials, keys, keystores, infrastructure state.
export const SECRET_FILE = /(^|\/)(\.env[^/]*|\.npmrc|\.pypirc|\.netrc|\.pgpass|\.htpasswd|\.git-credentials|\.dockercfg|auth\.json|kubeconfig[^/]*|[^/]*\.(pem|key|p8|p12|pfx|jks|keystore|kdbx|asc|gpg|ovpn|tfvars|tfstate)|id_[a-z0-9]+|[^/]*credentials[^/]*|[^/]*secrets?[^/]*|service[-_]?account[^/]*\.json)$|(^|\/)\.(ssh|aws|gnupg|docker)\//i;

function normalize(path) {
  const parts = [];
  for (const part of path.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') parts.pop(); else parts.push(part);
  }
  return '/' + parts.join('/');
}

export async function fileMetadata(root, path, $, sessionRoot = root) {
  const base = normalize(root);
  let absolute = normalize(path.startsWith('/') ? path : `${sessionRoot}/${path}`);
  let resolution = 'lexical';
  {
    try {
      const info = await $.fs.stat(absolute, { resolve: true });
      if (info.realPath) { absolute = normalize(info.realPath); resolution = 'realpath'; }
    } catch {
      // New Write files do not exist yet; resolve their parent directory.
      const slash = absolute.lastIndexOf('/');
      try {
        const parent = await $.fs.stat(absolute.slice(0, slash) || '/', { resolve: true });
        if (parent.realPath) { absolute = normalize(parent.realPath + '/' + absolute.slice(slash + 1)); resolution = 'parent-realpath'; }
      } catch { /* Keep explicit lexical fallback. */ }
    }
  }
  const inside = absolute === base || absolute.startsWith(base === '/' ? '/' : base + '/');
  return {
    scope: inside ? 'project' : 'external',
    path: inside ? redact(absolute.slice(base === '/' ? 1 : base.length + 1) || '.') : `sha256:${await digest(absolute)}`,
    // Lexical path scope is not an authorization check (symlinks can escape).
    pathResolution: resolution,
  };
}
