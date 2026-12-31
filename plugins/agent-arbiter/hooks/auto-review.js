// Settles what the judge raises, so that nothing it finds waits for the person: a model
// checks each finding that needs a decision, and each suggested example, against the files
// and checks its review names. What it cannot settle is noted, without effect. The person
// can still change any answer from the review's details.
import { emit, readProjectShared, withProjectEvents } from './events.js';
import { CHECK_LEASE_MS, checksTaken, decideExemplar, decideFinding, JUDGE_MODEL, reduceReviews, settlesReviews } from './judge.js';
import { loadProjectSettings } from './project-rules.js';
import { checkExemplar, checkFinding } from './review-assist.js';

// One pass settles this many at most, newest first. A session takes an item in the ledger
// before it asks the model, so that no other session pays for it too. The item is free
// again when the lease ends without an answer, and is left to expire after a few tries.
// A take that asked nothing, as settling was switched off by then, is given back and is no try.
// The answer is written only while that take is still the latest one (judge.js, mayAnswer).
const PASS = 10, TRIES = 3;
const running = new Map();

function nextItem(events, ctx) {
  const takes = new Map();
  for (const event of checksTaken(events)) {
    const key = `${event.data.reviewId}:${event.data.finding}`, take = takes.get(key) ?? { count: 0, at: 0 };
    takes.set(key, { count: take.count + 1, at: Math.max(take.at, event.occurredAt) });
  }
  const free = (review, index) => {
    const take = takes.get(`${review.id}:${index}`);
    return !take || take.count < TRIES && Date.now() - take.at >= CHECK_LEASE_MS;
  };
  for (const review of reduceReviews(events, ctx.projectId).reverse()) {
    // A finding is about files: only the working copy it was raised in can show them.
    const finding = review.checkoutId === ctx.checkoutId ? review.findings.find(item => item.state === 'open' && free(review, item.index)) : null;
    if (finding) return { review, finding };
    if (review.exemplar.state === 'candidate' && free(review, null)) return { review, finding: null };
  }
  return null;
}

async function takeItem($, ctx) {
  // Most turns leave nothing to settle: seen without taking the project lock.
  if (!nextItem((await readProjectShared($, ctx)).events, ctx)) return null;
  return withProjectEvents($, ctx, async events => {
    const item = nextItem(events, ctx);
    return item && { ...item, take: await emit($, ctx, null, 'judge.check', crypto.randomUUID(), { reviewId: item.review.id, finding: item.finding?.index ?? null }) };
  });
}

async function pass($, ctx) {
  let settled = 0, stopped = false;
  const goesOn = async () => { stopped = !settlesReviews(await loadProjectSettings($, ctx)); return !stopped; };
  for (let count = 0; count < PASS; count += 1) {
    const settings = await loadProjectSettings($, ctx);
    if (!settlesReviews(settings)) break;
    const item = await takeItem($, ctx);
    if (!item) break;
    const { review, finding, take } = item, model = settings.judgeModel ?? JUDGE_MODEL;
    let verdict = null;
    try { verdict = finding ? await checkFinding($, ctx, review, finding, model, goesOn) : await checkExemplar($, review, model, goesOn); }
    catch { /* The same as no answer. */ }
    // No usable answer: likely the model, so the rest waits for a later turn too.
    if (!verdict) {
      if (stopped) await emit($, ctx, null, 'judge.check.released', take, { take });
      break;
    }
    const source = { kind: 'auto', origin: 'auto', auto: true, model, id: take };
    if (finding ? await decideFinding($, ctx, [review], finding.ref, verdict.decision, source)
      : await decideExemplar($, ctx, [review], review.ref, verdict.decision, source)) settled += 1;
  }
  return settled;
}

// Returns how many answers were recorded. Never throws. A call made while a pass runs
// asks for one more pass, which sees what was raised since.
export async function settleReviews($, ctx) {
  const scope = `${ctx.archiveRoot}:${ctx.projectId}:${ctx.checkoutId}`;
  if (running.has(scope)) { running.set(scope, true); return 0; }
  let settled = 0;
  try {
    do { running.set(scope, false); settled += await pass($, ctx); } while (running.get(scope));
  } catch { /* A later turn tries again. */ }
  finally { running.delete(scope); }
  return settled;
}
