import { canonical, digest, frozen, publish, readLedger, cleanupParts, replay, storeKept, storeMark, STORE_DELETED } from './ledger.js';
import { PROJECT_LOCK_BUSY, withProjectLock } from './project-rules.js';
const payloads = new Map();
const inFlight = new Map();
// Records this process wrote, by kind: lets a reader skip a full scan when no
// record that could change its answer was written since it last read.
const written = new Map();
export const writtenCount = kinds => kinds.reduce((total, kind) => total + (written.get(kind) ?? 0), 0);
const FINAL = /^[a-f0-9]{64}\.json$/;
const MONTH = /^\d{4}-\d{2}$/;

const eventsFolder = ctx => `${ctx.dataRoot}/events/${ctx.projectId}`;

// The verified records of the projects read last, by month folder, limit of them in all. When it
// is full the project read longest ago gives way. One project that is larger keeps what it has:
// to replace its records in the order they are read would leave none of use to the next scan.
export function recordCache(limit) {
  const projects = new Map();
  const count = () => { let total = 0; for (const { months } of projects.values()) for (const month of months.values()) total += month.size; return total; };
  return {
    count,
    // The month folders of one project, and whether they may take one more record.
    project(key, folder) {
      const own = projects.get(key) ?? { folder, months: new Map() };
      projects.delete(key); projects.set(key, own);
      return { months: own.months, room: () => {
        while (projects.get(key) === own && count() >= limit) {
          const [oldest, entry] = projects.entries().next().value;
          if (entry === own) return false;
          projects.delete(oldest);
        }
        return projects.get(key) === own;
      } };
    },
    forget(folder, name) { for (const own of projects.values()) if (own.folder === folder) for (const month of own.months.values()) month.delete(name); },
    clear() { projects.clear(); },
  };
}
// A record takes about 1.5 KB here, so this is at most some 90 MB, and more records than the largest
// projects keep. What does not fit is read from its file and checked again on every scan.
const verified = recordCache(60000);

async function recordConflict($, ctx, actor, id, data) {
  // Hash only: neither the original nor the rejected payload is copied here.
  const rejectedHash = await digest(canonical(data));
  await emit($, ctx, actor, 'ledger.conflict', `${id}:${rejectedHash}`,
    { targetId: id, rejectedHash });
  throw new Error('Event payload conflict');
}

export async function emit($, ctx, actor, kind, key, data) {
  if (ctx.authError) throw new Error('Authenticated evidence unavailable');
  data = { ...data, checkoutId: ctx.checkoutId };
  const id = await digest(canonical([ctx.projectId, ctx.sessionId, kind.startsWith('tool.') ? null : actor, kind, key]));
  const previous = inFlight.get(id) || Promise.resolve();
  const pending = previous.catch(() => {}).then(() => emitOne($, ctx, actor, kind, id, data)).catch(async error => {
    // Whatever step the deletion of the ledger made fail.
    if (!await storeKept($, ctx)) { payloads.delete(id); error.code = STORE_DELETED; }
    throw error;
  });
  inFlight.set(id, pending);
  try { await pending; return id; }
  finally { if (inFlight.get(id) === pending) inFlight.delete(id); }
}

function sameData(prior, current) {
  // Legacy evidence predates checkout metadata; preserve its exact original bytes.
  const candidate = { ...current };
  // Nor did version 1.7.14 note the names of what a call ran, or that it left something running.
  for (const key of ['checkoutId', 'names', 'background']) if (!Object.hasOwn(prior, key)) delete candidate[key];
  return canonical(prior) === canonical(candidate);
}

async function setAside($, ctx, { id, occurredAt }) {
  const month = new Date(occurredAt).toISOString().slice(0, 7), directory = `${ctx.dataRoot}/quarantine/${ctx.projectId}/${month}`;
  return !await $.fs.exists(`${ctx.dataRoot}/events/${ctx.projectId}/${month}/${id}.json`) && await $.fs.exists(directory) &&
    (await $.fs.list(directory)).some(entry => entry.name.startsWith(`${id}-`));
}

async function emitOne($, ctx, actor, kind, id, data) {
  let event = payloads.get(id);
  // Once the first record was damaged and set aside, only this process still remembers it.
  if (event && !sameData(event.data, data) && await setAside($, ctx, event)) event = undefined;
  if (event && (event.agentId !== actor || !sameData(event.data, data))) {
    if (kind === 'ledger.conflict') throw new Error('Conflict evidence differs');
    return recordConflict($, ctx, actor, id, data);
  }
  if (!event) {
    // Reuse persisted time/body across hook restarts; never overwrite first evidence.
    const base = `${ctx.dataRoot}/events/${ctx.projectId}`;
    if (await $.fs.exists(base)) {
      for (const entry of await $.fs.list(base)) {
        if (entry.kind !== 'dir' || entry.isLink || !/^\d{4}-\d{2}$/.test(entry.name)) continue;
        const path = `${base}/${entry.name}/${id}.json`;
        if (!await $.fs.exists(path)) continue;
        const info = await $.fs.stat(path);
        if (info.kind !== 'file' || info.isLink) throw new Error('Invalid prior evidence');
        const envelope = JSON.parse(await $.fs.read(path));
        const prior = JSON.parse(envelope.body);
        if ((ctx.signer && !await ctx.signer.verify(envelope.body,envelope.auth)) || envelope.id !== id || prior.id !== id || await digest(envelope.body) !== envelope.sha256 ||
          canonical(prior) !== envelope.body || prior.schemaVersion !== 1 || prior.projectId !== ctx.projectId ||
          prior.sessionId !== ctx.sessionId || prior.agentId !== actor || prior.kind !== kind ||
          !Number.isFinite(prior.occurredAt) || !sameData(prior.data, data)) {
          if (kind === 'ledger.conflict') throw new Error('Invalid prior conflict evidence');
          return recordConflict($, ctx, actor, id, data);
        }
        event = prior;
      }
    }
    event ||= { schemaVersion: 1, id, projectId: ctx.projectId, sessionId: ctx.sessionId,
      agentId: actor, kind, occurredAt: Date.now(), data: JSON.parse(canonical({ ...data, checkoutId: ctx.checkoutId })) };
    payloads.set(id, event);
    if (payloads.size > 4096) payloads.delete(payloads.keys().next().value);
  }
  const month = new Date(event.occurredAt).toISOString().slice(0, 7);
  const directory = `${eventsFolder(ctx)}/${month}`;
  let result;
  try { result = await publish($, directory, event, ctx.signer, () => storeKept($, ctx)); }
  catch (error) {
    if (error?.code === STORE_DELETED) await leaveNothing($, directory);
    throw error;
  }
  verified.forget(eventsFolder(ctx), `${id}.json`);
  if (result !== 'published' || !await joinScan($, ctx, event)) invalidateProjectScan(ctx);
  written.set(kind, (written.get(kind) ?? 0) + 1);
  if (result === 'conflict') {
    // Another process may have published identical metadata with an earlier time.
    const path = `${ctx.dataRoot}/events/${ctx.projectId}/${month}/${id}.json`;
    const info = await $.fs.stat(path);
    if (info.kind === 'file' && !info.isLink) {
      const envelope = JSON.parse(await $.fs.read(path));
      const winner = JSON.parse(envelope.body);
      if ((!ctx.signer || await ctx.signer.verify(envelope.body,envelope.auth)) && envelope.id === id && await digest(envelope.body) === envelope.sha256 &&
          canonical(winner) === envelope.body && winner.schemaVersion === 1 && winner.id === id &&
          winner.projectId === ctx.projectId && winner.sessionId === ctx.sessionId &&
          winner.agentId === actor && winner.kind === kind && Number.isFinite(winner.occurredAt) &&
          sameData(winner.data, data)) {
        payloads.set(id, winner);
        return;
      }
    }
    if (kind === 'ledger.conflict') throw new Error('Conflict record could not be published');
    return recordConflict($, ctx, actor, id, data);
  }
}

// The folders a write to a deleted store made again: a month and its project. Only empty ones go.
async function leaveNothing($, directory, file) {
  try {
    if (file) await $.process.run(['/bin/rm', '-f', file]);
    for (const path of [directory, directory.slice(0, directory.lastIndexOf('/'))]) await $.process.run(['/bin/rmdir', path]);
  } catch { /* An empty folder says nothing. */ }
}

// Marks daily upkeep as done. False when the store was deleted meanwhile.
export async function noteUpkeep($, ctx, marker, text) {
  if (!await storeKept($, ctx)) return false;
  await $.fs.write(marker, text);
  if (await storeKept($, ctx)) return true;
  await $.process.run(['/bin/rm', '-f', marker]);
  try { await $.process.run(['/bin/rmdir', marker.slice(0, marker.lastIndexOf('/'))]); } catch { /* As above. */ }
  return false;
}

async function checkedDirectory($, path) {
  const info = await $.fs.stat(path);
  if (info.kind !== 'dir' || info.isLink) {
    throw new Error('Ledger directory is not canonical');
  }
  return info;
}

async function quarantineDirectory($, ctx, month) {
  await checkedDirectory($, ctx.dataRoot);
  let path = ctx.dataRoot;
  for (const name of ['quarantine', ctx.projectId, month]) {
    path += `/${name}`;
    if (!await $.fs.exists(path)) {
      const made = await $.process.run(['/bin/mkdir', path]);
      if (made.exitCode !== 0 && !await $.fs.exists(path)) throw new Error('Quarantine directory unavailable');
    }
    await checkedDirectory($, path);
  }
  return path;
}

async function isolateFinal($, ctx, month, issue) {
  const source = `${ctx.dataRoot}/events/${ctx.projectId}/${month}/${issue.name}`;
  const result = { ...issue, source };
  if (!FINAL.test(issue.name) || !MONTH.test(month)) return result;
  let directory, report;
  try {
    if (!await storeKept($, ctx)) return result;
    await checkedDirectory($, ctx.dataRoot);
    await checkedDirectory($, `${ctx.dataRoot}/events`);
    await checkedDirectory($, `${ctx.dataRoot}/events/${ctx.projectId}`);
    await checkedDirectory($, `${ctx.dataRoot}/events/${ctx.projectId}/${month}`);
    if (!await $.fs.exists(source)) return result;
    const info = await $.fs.stat(source);
    // Never move/follow a symlink, directory, or unrelated file.
    if (info.kind !== 'file' || info.isLink) return result;
    directory = await quarantineDirectory($, ctx, month);
    const token = `${issue.name.slice(0, -5)}-${crypto.randomUUID()}`;
    const target = `${directory}/${token}.json`;
    report = `${directory}/${token}.report.json`;
    await $.fs.write(report, canonical({ source, target, reason: issue.reason, isolatedAt: Date.now() }));
    const moved = await $.process.run(['/bin/mv', '-n', source, target]);
    if (moved.exitCode !== 0 || !await $.fs.exists(target)) throw new Error('Quarantine move unavailable');
    result.quarantined = target;
    result.report = report;
    verified.forget(eventsFolder(ctx), issue.name);
    invalidateProjectScan(ctx);
  } catch (error) {
    result.quarantineError = error.message;
    // Another session moved it first, or the person deleted the project's data: no report without a record.
    if (report) await leaveNothing($, directory, report);
  }
  return result;
}

// seen: takes the mark of the ledger and when its folders last changed, as they were just before
// they were listed.
async function scanProject($, ctx, cleanup, isolate, maxAge, seen = null, pause = null) {
  if (ctx.authError) return {events:[],invalid:[{reason:'Authentication unavailable'}],parts:[],removed:0};
  if (!/^[a-f0-9]{64}$/.test(ctx.projectId)) throw new Error('Invalid project identity');
  const directory = eventsFolder(ctx);
  const events = [], invalid = [], parts = [];
  let removed = 0;
  const cache = verified.project(sharedScanKey(ctx), directory);
  if (seen) seen.mark = await storeMark($, ctx).catch(() => undefined);
  if (await $.fs.exists(directory)) {
    // A folder that goes between two calls was deleted: there is nothing to read in it.
    let months = [];
    try { const { mtimeMs } = await checkedDirectory($, directory); seen?.folders.set(directory, mtimeMs); months = await $.fs.list(directory); }
    catch (error) { if (await $.fs.exists(directory)) throw error; }
    for (const name of cache.months.keys()) if (!months.some(entry => entry.name === name)) cache.months.delete(name);
    for (const entry of months) {
      if (entry.kind !== 'dir' || entry.isLink || !MONTH.test(entry.name)) continue;
      const month = `${directory}/${entry.name}`;
      try { const { mtimeMs } = await checkedDirectory($, month); seen?.folders.set(month, mtimeMs); }
      catch (error) { if (await $.fs.exists(month)) throw error; continue; }
      if (cleanup) removed += await cleanupParts($, month, 24 * 60 * 60 * 1000);
      if (!cache.months.has(entry.name)) cache.months.set(entry.name, new Map());
      const read = await readLedger($, month, ctx.signer, cache.months.get(entry.name), { room: cache.room, maxAge, pause });
      // A valid envelope from another project is still misplaced evidence.
      for (const event of read.events) {
        if (event.projectId === ctx.projectId) events.push(event);
        else read.invalid.push({name:`${event.id}.json`,reason:'Event project identity differs'});
      }
      for (const issue of read.invalid) invalid.push(isolate ? await isolateFinal($, ctx, entry.name, issue) : { ...issue, source: `${month}/${issue.name}` });
      parts.push(...read.parts);
    }
  } else cache.months.clear();
  events.sort(byTime);
  return {events,invalid,parts,removed};
}

// The panel and the band ask for the same ledger several times in one breath
// (status, scores, reviews, discipline). Those views share one scan for a few
// seconds, and nothing that enforces a rule reads through it. A record this process
// writes joins that scan at once, without listing thousands of files again for each
// tool call an open panel follows. What other sessions wrote or removed meanwhile
// cannot be told from the folder: it changed anyway. So a read of a list that may lack
// something is followed by one listing in the background, and by a redraw when that one differs.
const scans = new Map();
const SCAN_SHARE_MS = 5000;
// The least time from the end of one listing to the next one in the background.
const SCAN_PAUSE_MS = 800;
// Some file systems keep the time of a folder in steps of up to two seconds.
const FOLDER_TIME_MS = 2000;
const byTime = (a, b) => a.occurredAt - b.occurredAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const sharedScanKey = ctx => canonical([ctx.dataRoot, ctx.projectId, ctx.anchor || null, ctx.signer ? ctx.signer.keyId || null : 'unsigned', ctx.epoch || null]);
export const invalidateProjectScan = ctx => scans.delete(sharedScanKey(ctx));
// A clock that was set back makes a scan look as if it were yet to come.
const shareable = scan => { const age = Date.now() - scan.at; return age >= 0 && age < SCAN_SHARE_MS; };
export function sharedProjectScan($, ctx, refresh = false) {
  const key = sharedScanKey(ctx), hit = scans.get(key);
  if (!refresh && hit && shareable(hit)) {
    if (hit.unread || hit.checkedAt !== null && Math.abs(Date.now() - hit.checkedAt) >= SCAN_PAUSE_MS) follow($, ctx, key, hit);
    hit.unread = false;
    return hit.promise;
  }
  // own: the records this process wrote while a listing runs. unread: whether it wrote any since the
  // last read. checkedAt: when the last look at the folders ended.
  const scan = { at: 0, checkedAt: null, folders: new Map(), mark: null, result: null, own: null, unread: false, wanted: false, round: null };
  scan.promise = listScan($, ctx, scan).then(() => scan.result)
    .catch(error => { if (scans.get(key) === scan) scans.delete(key); throw error; });
  scans.set(key, scan);
  if (scans.size > 16) scans.delete(scans.keys().next().value);
  return scan.promise;
}

function withEvent(result, added) {
  const events = [...result.events];
  let place = events.length;
  while (place && byTime(events[place - 1], added) > 0) place -= 1;
  if (events[place - 1]?.id !== added.id) events.splice(place, 0, added);
  return { ...result, events };
}
// Lists the ledger for this scan. Returns whether it shows anything else than it did.
async function listScan($, ctx, scan) {
  const own = [], seen = { folders: new Map(), mark: null }, at = Date.now();
  Object.assign(scan, { own, wanted: false });
  if (!scan.result) scan.at = at;
  let result = await scanProject($, ctx, false, healing(ctx), undefined, seen);
  // Written after the folder was listed; nothing of a ledger the person deleted since.
  for (const { event, mark } of own) if (mark === seen.mark) result = withEvent(result, event);
  // The same promise as long as nothing changed: the panel then has nothing to count again.
  const changed = Boolean(scan.result) && !sameRecords(scan.result, result);
  Object.assign(scan, seen, { at, checkedAt: Date.now(), own: null, result });
  if (changed) scan.promise = Promise.resolve(result);
  return changed;
}
// Shows a record this process just wrote. False when the list must be read again instead.
async function joinScan($, ctx, event) {
  const key = sharedScanKey(ctx);
  if (!scans.has(key)) return true;
  const mark = await storeMark($, ctx).catch(() => null), scan = scans.get(key);
  if (!scan) return true;
  // The person deleted the ledger it shows, or nobody looked at it lately.
  if (!shareable(scan) || scan.result && mark !== scan.mark) return false;
  const added = frozen(JSON.parse(canonical(event)));
  scan.own?.push({ event: added, mark });
  scan.unread = true;
  if (scan.result) { scan.result = withEvent(scan.result, added); scan.promise = Promise.resolve(scan.result); }
  return true;
}

// Looks once more, soon after a read of a list that may lack something. It ends by itself: only
// another such read asks for one more look.
function follow($, ctx, key, scan) {
  scan.wanted = true;
  scan.round ??= lookAgain($, ctx, key, scan);
}
// The look under way, or null. It tells whether the list changed.
export const projectRound = ctx => scans.get(sharedScanKey(ctx))?.round ?? null;
async function lookAgain($, ctx, key, scan) {
  let changed = true;
  try {
    await scan.promise;
    const wait = Math.min(SCAN_PAUSE_MS, scan.checkedAt + SCAN_PAUSE_MS - Date.now());
    if (wait > 0) try { await $.clock.sleep(wait); } catch { /* Without a clock it looks at once. */ }
    if (scans.get(key) === scan) {
      scan.wanted = false;
      if (await unchanged($, scan)) { changed = false; scan.checkedAt = Date.now(); }
      else changed = await listScan($, ctx, scan);
      changed ||= scans.get(key) !== scan;
    }
  } catch { if (scans.get(key) === scan) scans.delete(key); }
  scan.round = scan.wanted && scans.get(key) === scan ? lookAgain($, ctx, key, scan) : null;
  if (changed) try { $.ui.invalidate('ui.render'); } catch { /* Drawn at the next event. */ }
  return changed;
}
// Whether no name came or went since the listing: every folder still has the time it had then, and
// that lies far enough back for a later change to give it another.
async function unchanged($, scan) {
  if (!scan.folders.size) return false;
  for (const [path, time] of scan.folders) {
    if (!(time < scan.at - FOLDER_TIME_MS) || (await $.fs.stat(path)).mtimeMs !== time) return false;
  }
  return true;
}
const sameRecords = (left, right) => left.events.length === right.events.length && left.invalid.length === right.invalid.length &&
  left.events.every((event, index) => event === right.events[index] || event.id === right.events[index].id && canonical(event) === canonical(right.events[index])) &&
  left.invalid.every((issue, index) => issue.source === right.invalid[index].source && issue.reason === right.invalid[index].reason);
export function readProjectShared($, ctx) {
  return sharedProjectScan($, ctx).then(result => ({ ...result, events: [...result.events] }));
}

// Authenticated authority cannot heal itself by removing failed authentication.
// Only the explicit human recovery path may move those records out of the epoch.
const healing = ctx => !ctx.signer && !ctx.authConfigured;
// The events are frozen and shared with other readers; the list is the caller's own.
// pause: waited for between the parts of a long reading nobody is waiting for.
export async function readProject($, ctx, cleanup = false, maxAge = undefined, pause = null) {
  return scanProject($, ctx, cleanup, healing(ctx), maxAge, null, pause);
}

// Reviews, rule classification and decisions each read the ledger under the
// project lock before they write. In this process they take turns, and the
// records are verified before the lock is taken, so it is held only while the
// ledger is listed again. A lock another session holds is tried once more.
const VERIFY_AHEAD_MS = 15000;
const ledgerTurns = new Map();
export function withProjectEvents($, ctx, work) {
  const key = sharedScanKey(ctx);
  if (!ledgerTurns.has(key)) ledgerTurns.set(key, { tail: Promise.resolve(), verifiedAt: 0 });
  const turn = ledgerTurns.get(key);
  const run = async () => {
    // What this read accepts stays reusable for at least VERIFY_AHEAD_MS more.
    if (Date.now() - turn.verifiedAt >= VERIFY_AHEAD_MS - 5000) {
      const at = Date.now();
      await readProject($, ctx, false, VERIFY_AHEAD_MS);
      turn.verifiedAt = at;
    }
    return withProjectLock($, ctx, async () => { const { events, invalid } = await readProject($, ctx); return work(events, invalid); });
  };
  const pending = turn.tail.then(run).catch(error => {
    if (error?.code !== PROJECT_LOCK_BUSY) throw error;
    return run();
  });
  turn.tail = pending.catch(() => {});
  return pending;
}

// Records what came of an earlier record once the model has answered. When that record is gone, the
// person deleted the project's data meanwhile (purgeData), and nothing that rests on it may come
// back. storeKept says so as well, but only where the store was open when the work began. An answer already paid for waits for a busy lock longer than other work does.
export async function withRecord($, ctx, id, work) {
  for (let attempt = 0; ; attempt += 1) {
    try { return await withProjectEvents($, ctx, async (events, invalid) => events.some(event => event.id === id) ? work(events, invalid) : null); }
    catch (error) { if (error?.code !== PROJECT_LOCK_BUSY || attempt >= 2) throw error; }
  }
}

// One damaged record, or null when it is no longer there. What cannot be looked at throws: a
// loss is named by the time in its file, and a name that changes later would be a second loss.
async function damagedRecord($, path) {
  let info, kind = null;
  try { info = await $.fs.stat(path); }
  catch (error) { if (await $.fs.exists(path)) throw error; return null; }
  try { if (info.kind === 'file' && !info.isLink) kind = JSON.parse(JSON.parse(await $.fs.read(path)).body).kind; }
  catch { /* Its kind is lost as well. */ }
  return { id: path.split('/').at(-1).slice(0, 64), at: Number.isFinite(info.mtimeMs) ? info.mtimeMs : Infinity, kind: typeof kind === 'string' ? kind : null };
}

// The records found damaged, set aside or still in place (the invalid ones of a read): the id of
// each, when it was last written, and its kind while that can be read. What they said is lost to every
// reader, and once one is set aside the ledger itself no longer shows that it is missing.
export async function damagedRecords($, ctx, invalid = []) {
  const found = new Map(), add = record => { if (record) found.set(`${record.id}@${record.at}`, record); };
  // First those in place: another session can set one aside at any moment, and is then seen below
  // with the same time. One that is in neither place was deleted.
  for (const issue of invalid) if (!issue.quarantined) {
    if (typeof issue.source !== 'string') throw new Error('Damaged records unavailable');
    add(await damagedRecord($, issue.source));
  }
  const directory = `${ctx.dataRoot}/quarantine/${ctx.projectId}`;
  if (await $.fs.exists(directory)) {
    await checkedDirectory($, directory);
    for (const month of await $.fs.list(directory)) {
      if (month.kind !== 'dir' || month.isLink || !MONTH.test(month.name)) continue;
      for (const entry of await $.fs.list(`${directory}/${month.name}`)) {
        if (/^[a-f0-9]{64}-[a-f0-9-]{36}\.json$/.test(entry.name)) add(await damagedRecord($, `${directory}/${month.name}/${entry.name}`));
      }
    }
  }
  return [...found.values()];
}

async function priorQuarantines($, ctx) {
  const issues = [];
  const directory = `${ctx.dataRoot}/quarantine/${ctx.projectId}`;
  if (!await $.fs.exists(directory)) return issues;
  try {
    await checkedDirectory($, ctx.dataRoot);
    await checkedDirectory($, `${ctx.dataRoot}/quarantine`);
    await checkedDirectory($, directory);
  } catch { return issues; }
  for (const month of await $.fs.list(directory)) {
    if (month.kind !== 'dir' || month.isLink || !MONTH.test(month.name)) continue;
    const path = `${directory}/${month.name}`;
    await checkedDirectory($, path);
    for (const entry of await $.fs.list(path)) {
      if (entry.kind !== 'file' || entry.isLink ||
          !/^[a-f0-9]{64}-[a-f0-9-]{36}\.report\.json$/.test(entry.name)) continue;
      const report = `${path}/${entry.name}`;
      const target = `${path}/${entry.name.replace('.report.json', '.json')}`;
      if (!await $.fs.exists(target)) continue;
      const info = await $.fs.stat(target);
      if (info.kind !== 'file' || info.isLink) continue;
      try {
        const recorded = JSON.parse(await $.fs.read(report));
        const name = `${entry.name.slice(0, 64)}.json`;
        const source = `${ctx.dataRoot}/events/${ctx.projectId}/${month.name}/${name}`;
        if (recorded.source !== source || recorded.target !== target || typeof recorded.reason !== 'string') continue;
        issues.push({ name, source, reason: recorded.reason, quarantined: target, report });
      } catch { /* A damaged report cannot authorize changes to its stored evidence. */ }
    }
  }
  return issues;
}

export async function quarantineProject($, ctx) {
  const read = await scanProject($, ctx, false, true);
  const issues = [...read.invalid];
  const reports = new Set(issues.map(issue => issue.report));
  for (const issue of await priorQuarantines($, ctx)) {
    if (!reports.has(issue.report)) issues.push(issue);
  }
  return { events: read.events.length, issues, conflicts: replay(read.events).conflicts,
    paths: issues.filter(issue => issue.quarantined).map(issue => issue.quarantined),
    reports: issues.filter(issue => issue.report).map(issue => issue.report) };
}

// After the person deletes Arbiter data, nothing cached may bring it back.
export function forgetCaches() {
  payloads.clear(); inFlight.clear(); verified.clear(); scans.clear();
  for (const turn of ledgerTurns.values()) turn.verifiedAt = 0;
}
