import assert from 'node:assert/strict';
import test from 'node:test';
import { ResultsQueue, hatchTiming } from '../src/client/cloud/results/state.js';

const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => {
  const number = from + i;
  return { id: String(number), number };
});
const ids = (from: number, to: number) => range(from, to).map(item => item.id).reverse();
const cards = (queue: ResultsQueue) => queue.cells.filter(Boolean);
const sync = (queue: ResultsQueue, results: ReturnType<typeof range>, now: number, animate = true, initial = new Set<string>()) =>
  queue.sync(results, now, animate, initial, new Set(results.map(item => item.id)));

test('bootstraps the newest page in descending number order with bounded navigation and no rotation', () => {
  const queue = new ResultsQueue();
  queue.bootstrap(range(1, 20).reverse(), []);
  assert.deepEqual(cards(queue), ['20', '19']);
  assert.equal(queue.phase, 'result');
  assert.equal(queue.pageCount, 3);
  assert.equal(queue.nextWake(0), null);
  queue.advance(60_000);
  queue.turn(1, 60_000);
  assert.deepEqual(cards(queue), ['20', '19']);
  queue.turn(-1, 60_000);
  queue.turn(-1, 60_001);
  assert.deepEqual(cards(queue), ids(10, 18));
  queue.advance(60_700);
  queue.turn(-1, 60_700);
  queue.advance(61_400);
  queue.turn(-1, 61_400);
  assert.deepEqual(cards(queue), ids(1, 9));
  assert.equal(queue.hasPrevious, false);
});

test('an egg shifts cards in row order and hatches in its reserved cell', () => {
  const queue = new ResultsQueue();
  queue.bootstrap(range(1, 7), []);
  sync(queue, range(1, 8), 0);
  assert.deepEqual(cards(queue), ids(1, 8));
  assert.equal(queue.hatchId, '8');
  assert.equal(queue.phase, 'egg');
  queue.advance(hatchTiming.reveal);
  assert.equal(queue.phase, 'reveal');
  queue.advance(hatchTiming.done);
  assert.equal(queue.hatchId, null);
  assert.deepEqual(cards(queue), ids(1, 8));
});

test('a full freshest page opens a new one on the next egg and keeps the earlier page intact', () => {
  const queue = new ResultsQueue();
  queue.bootstrap(range(1, 9), []);
  sync(queue, range(1, 11), 0);
  assert.equal(queue.page, 1);
  assert.equal(queue.hatchId, '10');
  assert.deepEqual(cards(queue), ['10']);
  queue.advance(hatchTiming.done);
  assert.deepEqual(cards(queue), ['11', '10']);
  assert.equal(queue.hatchId, '11');
  queue.turn(-1, hatchTiming.done);
  assert.deepEqual(cards(queue), ids(1, 9));
  assert.equal(queue.phase, 'result');
});

test('arrivals can open a fresh page in the background, then reload preserves membership and selection', () => {
  const queue = new ResultsQueue();
  const ready = range(1, 19).filter(item => item.number !== 5);
  queue.bootstrap(ready.slice(0, -1), []);
  queue.turn(-1, 0);
  const old = cards(queue);
  sync(queue, [...ready, ...range(20, 20)], 1000);
  queue.advance(1000 + hatchTiming.done);
  assert.equal(queue.pageCount, 3);
  assert.deepEqual(cards(queue), old);
  const reloaded = new ResultsQueue();
  reloaded.bootstrap([...ready, ...range(20, 20)], queue.pages, queue.page);
  assert.deepEqual(cards(reloaded), old);
  reloaded.turn(1, 0);
  assert.deepEqual(cards(reloaded), ids(11, 19));
  reloaded.advance(700);
  reloaded.turn(1, 700);
  assert.deepEqual(cards(reloaded), ['20']);
  assert.equal(reloaded.phase, 'result');
});

test('expiry retains the selected snapshot until leaving, and manual hide removes an active egg', () => {
  const queue = new ResultsQueue();
  queue.bootstrap(range(1, 10), []);
  queue.turn(-1, 0);
  sync(queue, range(2, 11), 700);
  assert.deepEqual(cards(queue), ids(1, 9));
  queue.turn(1, 700);
  assert.equal(queue.hatchId, '11');
  queue.hide('11');
  assert.equal(queue.hatchId, null);
  queue.advance(1400);
  queue.turn(-1, 1400);
  assert.deepEqual(cards(queue), ids(2, 9));
});

test('a late opening-snapshot decode is ordinary and waits for the active hatch', () => {
  const queue = new ResultsQueue();
  queue.reduced = true;
  queue.bootstrap(range(2, 3), []);
  sync(queue, range(2, 4), 100);
  sync(queue, range(1, 4), 200, false, new Set(['1', '2', '3']));
  queue.shiftTime(500);
  queue.advance(2000);
  assert.equal(queue.phase, 'reveal');
  assert.deepEqual(cards(queue), ids(2, 4));
  queue.advance(2450);
  assert.deepEqual(cards(queue), ids(1, 4));
  assert.equal(queue.phase, 'result');
});

test('a late smaller number hatches on the fresh page and crosses the boundary without changing selection', () => {
  const queue = new ResultsQueue();
  const ready = range(1, 12).filter(item => item.number !== 5);
  queue.bootstrap(ready, []);
  sync(queue, range(1, 12), 0);
  assert.equal(queue.hatchId, '5');
  assert.deepEqual(cards(queue), ['5', '12', '11']);

  queue.turn(-1, 0);
  assert.deepEqual(cards(queue), ids(1, 10).filter(id => id !== '5'));
  const pageVersion = queue.pageVersion;
  queue.advance(hatchTiming.done);
  assert.equal(queue.page, 0);
  assert.equal(queue.pageVersion, pageVersion);
  assert.deepEqual(cards(queue), ids(1, 9));
  queue.turn(1, hatchTiming.done);
  assert.deepEqual(cards(queue), ids(10, 12));
});

test('reloading during a late hatch normalizes saved membership and restores the selected page', () => {
  const queue = new ResultsQueue();
  queue.bootstrap(range(1, 12).filter(item => item.number !== 5), []);
  sync(queue, range(1, 12), 0);
  const reloaded = new ResultsQueue();
  reloaded.bootstrap(range(1, 12), queue.pages, queue.page);
  assert.equal(reloaded.page, 1);
  assert.equal(reloaded.phase, 'result');
  assert.deepEqual(cards(reloaded), ids(10, 12));
  reloaded.turn(-1, 0);
  assert.deepEqual(cards(reloaded), ids(1, 9));
});

test('a late bootstrap decode crosses the page boundary without hatching or navigating', () => {
  const queue = new ResultsQueue();
  const ready = range(1, 12).filter(item => item.number !== 5);
  queue.bootstrap(ready, []);
  assert.deepEqual(cards(queue), ['12', '11']);
  sync(queue, range(1, 12), 0, true, new Set(['5']));
  assert.equal(queue.page, 1);
  assert.equal(queue.pageVersion, 0);
  assert.equal(queue.phase, 'result');
  assert.deepEqual(cards(queue), ids(10, 12));
  queue.turn(-1, 0);
  assert.deepEqual(cards(queue), ids(1, 9));
});

test('bootstrap sorts saved pages even when a saved result has not decoded yet', () => {
  const queue = new ResultsQueue();
  const ready = range(1, 12);
  const saved = [ids(1, 10).filter(id => id !== '5'), ['5', '12', '11']];
  queue.bootstrap(ready.filter(item => item.number !== 10), saved, 1, ready);
  assert.deepEqual(cards(queue), ['12', '11']);
  sync(queue, ready, 0, true, new Set(ready.map(item => item.id)));
  assert.deepEqual(cards(queue), ids(10, 12));
  assert.equal(queue.phase, 'result');
  queue.turn(-1, 0);
  assert.deepEqual(cards(queue), ids(1, 9));
});

test('a late opening-snapshot card beyond capacity does not turn the page without an egg', () => {
  const queue = new ResultsQueue();
  queue.bootstrap(range(1, 9), []);
  sync(queue, range(1, 10), 0, true, new Set(['10']));
  assert.equal(queue.page, 0);
  assert.equal(queue.pageCount, 2);
  assert.deepEqual(cards(queue), ids(1, 9));
  queue.turn(1, 0);
  assert.deepEqual(cards(queue), ['10']);
  assert.equal(queue.hatchId, null);
});
