import test from 'node:test';
import assert from 'node:assert/strict';
import { checkNarrative } from '../app/core/narrative.js';

const matterLabel = 'Acme Corp — Supply agreement dispute';
const ok = (t) => checkNarrative(t, { matterLabel }).ok;

test('real narratives, including legal shorthand, pass', () => {
  for (const t of [
    'Draft motion to compel; review deposition transcript',
    'Call with client',
    'Conf w/ OC re depo',
    'Draft MSJ brief',
    'Tel conf w/ client re settlement terms',
    'mtg w/ client re: SJ brief',
    'Review and revise engagement letter',
    'Research statute of limitations for breach claim',
    'Prepare for and attend hearing on preliminary injunction',
    'Email opposing counsel re: discovery schedule',
    'Strategy call re construction claims and transcripts',
    'Review supply agreement amendment',               // uses matter words, but says what was done
  ]) assert.ok(ok(t), t);
});

test('blanks, filler and vague entries are rejected', () => {
  for (const t of ['', '   ', 'work', 'worked on matter', 'misc', 'various tasks', 'see above', 'same as prior entry',
    'test', 'test narrative', 'stuff', 'n/a', 'TBD', 'did work on things', 'billable time']) {
    assert.equal(ok(t), false, JSON.stringify(t));
  }
});

test('keyboard mashing, repeated characters and repeated words are rejected', () => {
  for (const t of ['asdf', 'asdf jkl', 'qwerty uiop', 'asdf asdf asdf', 'aaaa', 'xxxxxxx', '........', 'jjjjj kkkk',
    'fjdkal sjdkfl wieoru', 'dkfjei slkdje', 'zxcv bnm', 'test test test', 'lkjh gfds', 'hjkl review']) {
    assert.equal(ok(t), false, JSON.stringify(t));
  }
});

test('restating the matter name is rejected with a specific reason', () => {
  const r = checkNarrative('Acme supply agreement dispute', { matterLabel });
  assert.equal(r.ok, false);
  assert.match(r.reason, /matter/);
});
