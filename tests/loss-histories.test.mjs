import test from 'node:test';
import assert from 'node:assert/strict';
import { runHistory } from './loss-model.mjs';

// Whatever is lost, whatever the clock says and whoever answers late: no agent is taught what the
// last answer turned down, no rule is removed that a finding still backs or saved that the person
// skipped, and a new confirmation always counts. A failure prints its seed and its steps.
test('random histories of answers and damaged records never teach what was turned down', async () => {
  for (let seed = 1; seed <= 250; seed += 1) {
    const wrong = await runHistory(seed);
    assert.equal(wrong, null, wrong && `seed ${wrong.seed}: ${wrong.error}\n  ${wrong.log.join('\n  ')}`);
  }
});
