// Decides whether a narrative is a real description of work or an attempt to
// get past the "enter a narrative" prompt. It can't tell a plausible fake from
// the truth; the aim is that a real narrative is the quickest way through.
//
// Legal shorthand is fine ("Conf w/ OC re depo", "Draft MSJ brief"). What's
// rejected: blanks, vague filler ("work", "misc", "see above"), keyboard
// mashing ("asdf", "fjdksl"), repeated characters or words, and narratives
// that only restate the matter's name.

// Words that say nothing about what was done.
const FILLER = new Set([
  'work', 'worked', 'working', 'works', 'stuff', 'things', 'thing', 'misc', 'miscellaneous', 'various', 'general',
  'task', 'tasks', 'time', 'matter', 'matters', 'item', 'items', 'etc', 'same', 'see', 'above', 'below', 'prior',
  'previous', 'test', 'testing', 'tbd', 'todo', 'xxx', 'blah', 'lorem', 'ipsum', 'placeholder', 'narrative',
  'description', 'entry', 'entries', 'billing', 'billable', 'hours', 'hour', 'nothing', 'something', 'anything',
  'whatever', 'asdf', 'qwerty', 'foo', 'bar', 'baz', 'none', 'null', 'more', 'stuff', 'done', 'did', 'doing',
]);

const STOP = new Set([
  'the', 'and', 'for', 'with', 'from', 'this', 'that', 'was', 'are', 'its', 'our', 'his', 'her', 'their', 'them',
  'into', 'onto', 'about', 'per', 'via', 'all', 'any', 'some', 'had', 'has', 'have', 'been', 'will', 'also',
]);

// Letters typed in a row along a keyboard row, either direction.
const ROWS = ['qwertyuiop', 'asdfghjkl', 'zxcvbnm'];
const ROW_RUNS = [...ROWS, ...ROWS.map((r) => [...r].reverse().join(''))];

// Consonant clusters that can start an English word.
const OK_ONSETS = /^(str|spr|scr|spl|squ|thr|chr|sch|phr|shr|sph)/;

export const NARRATIVE_EXAMPLE = 'Draft motion to compel; review deposition transcript';

export function isMash(word) {
  if (word.length < 3) return false;
  if (ROW_RUNS.some((r) => r.includes(word))) return true;
  if (!/[aeiouy]/.test(word)) return word.length >= 5; // short vowel-less words are often abbreviations (mtg, tel)
  if (/[bcdfghjklmnpqrstvwxz]{5,}/.test(word)) return true;
  if (/^[bcdfghjklmnpqrstvwxz]{3}/.test(word) && !OK_ONSETS.test(word)) return true;
  return false;
}

// Returns { ok: true } or { ok: false, reason } with a reason a person can act on.
export function checkNarrative(text, { matterLabel = '' } = {}) {
  const t = String(text || '').trim();
  if (!t) return { ok: false, reason: 'Enter a narrative describing what you did.' };
  if (/(\S)\1{3,}/.test(t)) return { ok: false, reason: 'That has a character repeated over and over. Describe what you did.' };

  const words = t.toLowerCase().match(/[a-z]+/g) || [];
  if (words.length < 2) return { ok: false, reason: 'Use at least two words: what you did and what it was about.' };
  if (words.length >= 3 && new Set(words).size / words.length < 0.5) {
    return { ok: false, reason: 'That repeats the same words. Describe what you did.' };
  }

  const longWords = words.filter((w) => w.length >= 3);
  const mashed = longWords.filter(isMash);
  if (mashed.length && mashed.length / Math.max(1, longWords.length) > 0.3) {
    return { ok: false, reason: 'That looks like random typing. Describe what you did.' };
  }

  const matterWords = new Set(String(matterLabel).toLowerCase().match(/[a-z]+/g) || []);
  const substantive = longWords.filter((w) => !STOP.has(w) && !FILLER.has(w) && !isMash(w) && !matterWords.has(w));
  if (substantive.length < 2) {
    return {
      ok: false,
      reason: matterWords.size && longWords.some((w) => matterWords.has(w))
        ? 'Restating the matter isn\'t enough. Say what you did on it.'
        : 'Too vague. Say what you did and what it was about.',
    };
  }
  return { ok: true };
}
