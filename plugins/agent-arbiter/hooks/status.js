// What needs the person, per project: detained agents and review decisions.
// The band above the prompt draws it; a toast says when something new arrives.
import { disciplineState, sessionsOf } from './discipline.js';
import { projectRound, readProjectShared } from './events.js';
import { reduceReviews, judgeUsage, PENDING_DAYS } from './judge.js';
import { autoReviews, gateSettings, loadProjectSettings, withAutoReviews } from './project-rules.js';
import { t } from './i18n.js';
import { sessionTimeline } from './history.js';
import {replay} from './ledger.js';
import {courtDisabled} from './control-state.js';
import { checklistOf } from './checklist.js';
import { activeAgentIds, pendingWaits } from './notes.js';

const DAY_MS = 24 * 60 * 60 * 1000;
// A detention this recent still flashes in the band.
export const PULSE_MS = 8000;

export async function diagnostics($,ctx,failures=0) {
  const read=await readProjectShared($,ctx),state=replay(read.events),settings=await loadProjectSettings($,ctx);
  return {mode:courtDisabled()?'off':settings.mode,events:state.eventCount,runs:state.runs.length,calls:state.toolCalls.length,
    invalid:read.invalid.length,conflicts:state.conflicts.length,parts:read.parts.length,
    ...statusCounts(await disciplineState($,ctx,true,true),reduceReviews(read.events,ctx.projectId),Date.now(),settings),failures};
}

// decided counts the decisions made on reviews still in their waiting window,
// so pending and decided share one total: the reviews that asked for a decision.
// Nothing is pending for the person while a model settles the findings.
export function statusCounts(discipline, reviews, now = Date.now(), settings = { autoReviews: false }) {
  const recent = reviews.filter(review => now - review.at < PENDING_DAYS * DAY_MS);
  const held = discipline.violations.filter(record => record.sanction === 'detain' && record.status === 'active');
  return { detainee: held.at(-1)?.citizen?.name ?? null, detained: new Set(discipline.violations.filter(record => record.sanction === 'detain' && record.status === 'active')
      .map(record => `${record.sessionId}:${record.agentId}`)).size,
    // An exemplar candidate is a suggestion the person may take or leave: it never counts as a wait.
    pending: autoReviews(settings) ? 0 : reviews.reduce((sum, review) => sum + review.findings.filter(finding => finding.state === 'open').length, 0),
    decided: recent.reduce((sum, review) => sum + review.findings.filter(finding => ['confirmed', 'dismissed'].includes(finding.state)).length +
      (['approved', 'rejected'].includes(review.exemplar.state) ? 1 : 0), 0) };
}

// A short sound when something new waits; the person turns it off in /config.
let soundsOn = true;
export const soundsEnabled = () => soundsOn;
export function setSounds(enabled) { soundsOn = enabled !== false; }
export function chime($, name) {
  if (!soundsOn) return;
  try { void $.audio.play({ asset: `sounds/${name}.wav` }).catch(() => {}); } catch { /* Sound is a courtesy. */ }
}

// This session's subagents worth a strip: those at work, those held, and the
// ones that ended a moment ago, oldest first.
export const RECENT_AGENT_MS = 2 * 60 * 1000;
export function bandAgents(timeline, now = Date.now()) {
  return (timeline?.agents ?? []).filter(agent => agent.status === 'running' || agent.detained ||
    (agent.endedAt !== null && now - agent.endedAt < RECENT_AGENT_MS));
}

const snapshots = new Map();
const refreshes = new Map();
const keyOf = ctx => JSON.stringify([ctx.archiveRoot, ctx.projectId, ctx.sessionId]);

// The band's numbers for this project; null until first counted. A question or approval
// that began after the person closed the band is new, so it opens the band again.
export function bandSnapshot(ctx) {
  const key = keyOf(ctx), snapshot = snapshots.get(key) ?? null;
  if (!snapshot?.hidden || pendingWaits(ctx).every(wait => snapshot.hiddenWaits.includes(wait.episode))) return snapshot;
  const shown = { ...snapshot, hidden: false };
  snapshots.set(key, shown);
  return shown;
}
// A Desktop client can ask for the footer before the prompt or startup scan.
export function loadBandSnapshot($, ctx) {
  const snapshot = bandSnapshot(ctx);
  if (!snapshot && !refreshes.has(keyOf(ctx))) void refreshStatus($, ctx);
  return snapshot;
}

export function bandActive(ctx, snapshot) {
  return snapshot?.active ?? (ctx.preferences.mode !== 'off' && !courtDisabled());
}

// Everything that waits for the person in this session: the footer and the menu show this one number.
export function waitingCount(ctx) {
  const snapshot = bandSnapshot(ctx);
  return bandActive(ctx, snapshot) ? (snapshot?.detained ?? 0) + (snapshot?.pending ?? 0) + pendingWaits(ctx).length : 0;
}
export function forgetSnapshots() { snapshots.clear(); refreshes.clear(); }

// Counts again each time a later look at the ledger finds what the count lacked.
const following = new Set();
async function followRounds($, ctx, key) {
  if (following.has(key)) return;
  following.add(key);
  try { for (let round; round = projectRound(ctx);) if (await round) await refreshStatus($, ctx); }
  finally { following.delete(key); }
}

// Counts again, redraws the band, and says so once when something new waits.
// Returns the one-line summary, or null when nothing waits. Never throws.
export async function refreshStatus($, ctx, newChecklistRevision = 0) {
  const key = keyOf(ctx);
  const refresh = { checklistReveal: Math.max(newChecklistRevision, refreshes.get(key)?.checklistReveal ?? 0) };
  refreshes.set(key, refresh);
  try {
    // The gate goes on with damaged settings, so what it locks is counted with the same ones.
    const settings = await withAutoReviews($, ctx, (await gateSettings($, ctx)).settings);
    const active = settings.mode !== 'off' && !courtDisabled();
    let counts = { detained: 0, pending: 0, decided: 0, detainee: null, judgedToday: 0, violations: 0 };
    let recentReviews = [], detainedRecords = [], agents = [], checklist = null;
    if (active) {
      const read = readProjectShared($, ctx);
      void followRounds($, ctx, key);
      const { events } = await read, discipline = await disciplineState($, ctx, true, true, events);
      const now = Date.now(), reviews = reduceReviews(events, ctx.projectId, now);
      recentReviews = reviews.filter(review => now - review.at < PENDING_DAYS * DAY_MS);
      detainedRecords = discipline.violations.filter(record => record.sanction === 'detain' && record.status === 'active');
      agents = sessionTimeline(events, ctx.projectId, ctx.sessionId, { discipline, reviews, now, includeProgress: false,runningAgents:activeAgentIds(ctx) })?.agents ?? [];
      // Agents left running by /clear still work here, though their records began before it.
      for (const earlier of sessionsOf(ctx.sessionId).slice(1)) {
        const moved = events.map(event => event.agentId && event.sessionId === ctx.sessionId ? { ...event, sessionId: earlier } : event);
        agents.push(...(sessionTimeline(moved, ctx.projectId, earlier, { discipline, reviews, now, includeProgress: false, runningAgents: activeAgentIds(ctx) })?.agents ?? [])
          .filter(agent => agent.status === 'running' && !agents.some(other => other.agentId === agent.agentId)).map(agent => ({ ...agent, sessionId: earlier })));
      }
      if (settings.checklist) checklist = checklistOf(events, ctx.sessionId, now);
      counts = { ...statusCounts(discipline, reviews, now, settings), judgedToday: judgeUsage(events, ctx.projectId, now).today,
        violations: discipline.violations.filter(record => record.status === 'active').length };
    }
    // A scan started before a spawn can finish after the scan that saw it.
    if (refreshes.get(key) !== refresh) return null;
    const previous = bandSnapshot(ctx), now = Date.now();
    const detainedAt = previous && counts.detained > previous.detained ? now : previous?.detainedAt ?? 0;
    const checklistReveal = active && settings.checklist ? Math.max(previous?.checklistReveal ?? 0, refresh.checklistReveal) : 0;
    snapshots.set(key, { ...counts, recentReviews, detainedRecords, agents, checklist, checklistReveal, active, detainedAt,
      expanded: previous?.expanded ?? false, selected: previous?.selected ?? null,
      hidden: previous?.hidden && counts.detained <= previous.detained && counts.pending <= previous.pending, hiddenWaits: previous?.hiddenWaits ?? [] });
    if (snapshots.size > 40) snapshots.delete(snapshots.keys().next().value);
    if (previous) {
      try {
        if (counts.detained > previous.detained) { $.ui.toast(t('toast.detained', { count: counts.detained })); chime($, 'detained'); }
        else if (counts.pending > previous.pending) { $.ui.toast(t('toast.pending', { count: counts.pending })); chime($, 'review'); }
      } catch { /* A toast is a courtesy. */ }
    }
    try { $.ui.status(undefined); } catch { /* The band replaced the status line. */ }
    try { $.ui.invalidate('ui.render'); } catch { /* Redrawn at the next frame anyway. */ }
    return counts.detained || counts.pending ? t('statusline', counts) : null;
  } catch { return null; }
  finally { if (refreshes.get(key) === refresh) refreshes.delete(key); }
}

// A live creation opens the Desktop list once. Restoring the ledger and status-only changes leave the selection alone.
export function revealNewChecklist(ctx, snapshot) {
  if (!snapshot.checklistReveal || !(snapshot.checklist?.revision >= snapshot.checklistReveal)) return snapshot;
  const next = { ...snapshot, checklistReveal: 0 };
  if (!snapshot.selected && snapshot.checklist.tasks.some(task => task.status === 'pending' || task.status === 'in_progress')) {
    next.selected = 'checklist';
    next.hidden = false;
  }
  snapshots.set(keyOf(ctx), next);
  return next;
}

// The band's list of bars, or only the one that matters most. expanded: true for as many
// as fit, 'all' once the person asked for the rest.
export function setBandExpanded($, ctx, expanded) {
  const snapshot = snapshots.get(keyOf(ctx));
  if (snapshot) snapshots.set(keyOf(ctx), { ...snapshot, expanded, selected: null });
  try { $.ui.invalidate('ui.render'); } catch { /* Best effort. */ }
}

export function selectBandProgress($, ctx, key) {
  const snapshot = snapshots.get(keyOf(ctx));
  if (snapshot) snapshots.set(keyOf(ctx), { ...snapshot, selected: snapshot.selected === key ? null : key });
  try { $.ui.invalidate('ui.render'); } catch { /* Best effort. */ }
}

// The person closed the band: it stays closed until something new waits.
export function hideBand($, ctx) {
  const snapshot = snapshots.get(keyOf(ctx));
  if (snapshot) snapshots.set(keyOf(ctx), { ...snapshot, hidden: true, selected: null, hiddenWaits: pendingWaits(ctx).map(wait => wait.episode) });
  try { $.ui.invalidate('ui.render'); } catch { /* Best effort. */ }
}

export function showBand($,ctx){
  const snapshot=snapshots.get(keyOf(ctx));
  if(snapshot)snapshots.set(keyOf(ctx),{...snapshot,hidden:false,hiddenWaits:[]});
  try{$.ui.invalidate('ui.render');}catch{ /* Best effort. */ }
}
