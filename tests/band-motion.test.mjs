import test from 'node:test';
import assert from 'node:assert/strict';
import motion from '../plugins/agent-arbiter/hooks/band-motion-client.js';
import { drawBandMotion, hasBandMotionRows, prepareBandMotion, retainBandMotion, settleBandMotion } from '../plugins/agent-arbiter/hooks/band-motion.js';

const h = Object.fromEntries(['Box', 'Client'].map(type => [type, props => ({ type, ...props })]));
const host = { clock: { after: () => ({ cancel() {} }) }, ui: { invalidate() {} } };
const rows = (...keys) => keys.map(key => ({ key, height: 1.2, value: key }));
const near = (actual, expected) => assert.ok(Math.abs(actual - expected) < .001, `${actual} is not ${expected}`);

// A surface as Desktop keeps one: the page sends the ticks, and the time passes between them.
function surface(t) {
  t.mock.timers.enable({ apis: ['Date'], now: 1000 });
  const s = { isWindowFocused: true, isMotionReduced: false, posts: [], tick: null, elements: { Box: props => props },
    every(_ms, fn) { s.tick = fn; return () => { s.tick = null; }; }, setState() {}, post(data) { s.posts.push(data); } };
  s.after = ms => { t.mock.timers.setTime(Date.now() + ms); s.tick?.(); };
  return s;
}

test('a slide keeps the pace of the clock through late ticks and ticks that arrive together', t => {
  const s = surface(t), props = { seq: 1, ms: 320, from: 1, to: 9 }, height = () => motion(props, s).height;
  assert.equal(height(), 1);
  const at = elapsed => 9 - 8 * (1 - elapsed / 320) ** 3;
  s.after(16); near(height(), at(16));
  s.after(40); near(height(), at(56));
  s.after(0); near(height(), at(56));
  s.after(8); near(height(), at(64));
  const before = height();
  s.after(5000); near(height(), at(112));
  assert.ok(height() > before && height() < 9, 'a long stall goes on from about where it stood');
  for (let n = 0; n < 20; n++) { s.after(16); height(); }
  assert.equal(height(), 9);
  assert.deepEqual(s.posts, [{ rest: 1 }]);
});

test('a slide turned back on the way starts from the height it reached', t => {
  const s = surface(t);
  motion({ seq: 1, ms: 300, from: 1, to: 9 }, s);
  s.after(48);
  const reached = motion({ seq: 1, ms: 300, from: 1, to: 9 }, s).height;
  assert.ok(reached > 1 && reached < 9);
  assert.equal(motion({ seq: 2, ms: 300, from: 9, to: 1, turned: true }, s).height, reached);
});

test('less motion or a window without the focus goes straight to the end', t => {
  for (const still of [{ isMotionReduced: true }, { isWindowFocused: false }]) {
    const s = Object.assign(surface(t), still);
    assert.equal(motion({ seq: 1, ms: 300, from: 1, to: 9 }, s).height, 9);
    assert.deepEqual(s.posts, [{ rest: 1 }]);
    t.mock.timers.reset();
  }
});

test('a list opens from nothing above the row a Client always takes, and its rows stay with the bar', () => {
  const id = 'opening', state = prepareBandMotion(host, id, 'agents', 'x', rows('a', 'b'), true);
  const list = drawBandMotion(h, 'agents', state, key => key), [ruler] = list.children, [client, frame] = ruler.children;
  assert.equal(client.props.from, 1);
  near(client.props.to, 1 + .4 + 1.2 + .4 + 1.2);
  assert.equal(ruler.marginBottom, -2, 'the extra row is taken back');
  assert.equal(list.overflow, 'hidden');
  frame.children.forEach((row, index) => near(row.top, .4 + 1.6 * index));
  settleBandMotion(host, id, 'agents', state.plan.seq);
  const still = prepareBandMotion(host, id, 'agents', 'x', rows('a', 'b'), true);
  assert.equal(still.plan.ms, 0);
  near(drawBandMotion(h, 'agents', still, key => key).height, 3.2);
  const closing = prepareBandMotion(host, id, 'agents', 'x', []);
  near(closing.plan.from, 4.2);
  assert.equal(closing.plan.to, 1);
  settleBandMotion(host, id, 'agents', closing.plan.seq);
  assert.equal(hasBandMotionRows(id, 'agents'), false);
});

test('a list that takes the place of another one is swapped in at once', () => {
  const id = 'swap';
  settleBandMotion(host, id, 'agents', prepareBandMotion(host, id, 'agents', 'x', rows('a', 'b'), true).plan.seq);
  const replaces = retainBandMotion(id, 'checklist');
  assert.equal(replaces, true);
  assert.equal(prepareBandMotion(host, id, 'checklist', 'x', rows('c'), !replaces).plan.ms, 0);
  assert.equal(retainBandMotion(id, 'checklist'), false);
  assert.equal(retainBandMotion(id), false, 'closing the last list replaces nothing');
});
