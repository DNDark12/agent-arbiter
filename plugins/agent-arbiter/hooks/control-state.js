// Shared process state for commands and human pane callbacks.
export const modes = new Map();
export const enforcedSessions = new Map();
let emergencyOff = false, masterEnabled = true;
export function setMasterEnabled(value) {
  const enabled = value !== false;
  if (enabled !== masterEnabled) sessionAllows.clear();
  masterEnabled = enabled;
}
export function masterIsEnabled() { return masterEnabled; }
export function emergencyStopped() { return emergencyOff; }
export function setEmergencyOff(value) { emergencyOff = value === true; }
export function courtDisabled() { return !masterEnabled || emergencyOff; }
// Whether a model may be asked about reviews now: every switch that stops it counts.
export const judging = settings => !courtDisabled() && settings.mode !== 'off' && Boolean(settings.judge);
export function enforcementArmed() { return enforcedSessions.size > 0 && !emergencyOff; }
// The rules the person allowed for the rest of a session, by project and session. Switching the mode
// or putting the rules back takes these answers back too.
export const sessionAllows = new Map();
export const consentScope = ctx => ctx.projectId + ':' + ctx.sessionId;
export function resetEnforcement(ctx) {
  if (ctx) sessionAllows.delete(consentScope(ctx)); else sessionAllows.clear();
  if (ctx) { enforcedSessions.delete(ctx.sessionId); modes.delete(`${ctx.projectId}:${ctx.sessionId}`); }
  else { enforcedSessions.clear(); modes.clear(); }
}
