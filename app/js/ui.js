import * as T from '../core/time.js';
import * as R from '../core/report.js';
import { engine, subscribe, dispatch, start, takeOver, notify, notifications,
  requestNotificationPermission, requestIdlePermission } from './engine.js';
import * as storage from './storage.js';
import { pip, openPip, renderPip, withRoom } from './pip.js';
import { h, fill } from './dom.js';
import { checkNarrative, NARRATIVE_EXAMPLE } from '../core/narrative.js';
import { VERSION } from './version.js';

const FAILED = Symbol('failed');
const GAP_MIN_MS = 5 * T.MINUTE;

let state = null;
const view = {
  tab: 'day',
  day: T.dateKey(Date.now()),
  sel: 0,
  dayForm: null, // { mode: 'edit'|'gap'|'new', id?, start?, end? }
  matterEditId: null,
};

const $ = (id) => document.getElementById(id);

// --- Helpers ------------------------------------------------------------------

const inc = () => state.settings.increment;
const fmtH = (hours) => T.formatHours(hours, inc());
const clock = (ms) => T.formatClock(ms);
const running = () => state.entries.find((e) => e.end == null) || null;
const matterById = (id) => state.matters.find((m) => m.id === id) || null;
const label = (id) => R.matterLabel(matterById(id));

function clockWithDay(ms) {
  if (T.dateKey(ms) === T.dateKey(Date.now())) return clock(ms);
  return `${new Date(ms).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })} ${clock(ms)}`;
}

function toast(msg, isError = false) {
  const el = $('toast');
  el.textContent = msg;
  el.className = isError ? 'toast error' : 'toast';
  el.hidden = false;
  clearTimeout(toast.timer);
  toast.timer = setTimeout(() => { el.hidden = true; }, isError ? 6000 : 2500);
}

function act(type, payload) {
  try {
    const result = dispatch(type, payload);
    return result === undefined ? null : result;
  } catch (err) {
    toast(String(err.message || err), true);
    return FAILED;
  }
}

function sortedMatters(list) {
  return [...list].sort((a, b) => (b.lastUsed || 0) - (a.lastUsed || 0) || R.matterLabel(a).localeCompare(R.matterLabel(b)));
}

function filteredMatters(query) {
  const tokens = query.toLowerCase().split(/\s+/).filter(Boolean);
  const list = state.matters.filter((m) => {
    if (m.archived) return false;
    const hay = `${m.client} ${m.name} ${m.number}`.toLowerCase();
    return tokens.every((t) => hay.includes(t));
  });
  return sortedMatters(list);
}

function matterSelect(selectedId) {
  const list = [...state.matters.filter((m) => !m.archived || m.id === selectedId)]
    .sort((a, b) => R.matterLabel(a).localeCompare(R.matterLabel(b)));
  return h('select', { required: true },
    h('option', { value: '' }, 'Choose a matter…'),
    list.map((m) => {
      const opt = h('option', { value: m.id }, R.matterLabel(m) + (m.number ? ` (${m.number})` : ''));
      if (m.id === selectedId) opt.selected = true;
      return opt;
    }));
}

function todayGaps(now) {
  const key = T.dateKey(now);
  return R.findGaps(state.activity, state.entries, T.dayStart(key), now, now, GAP_MIN_MS);
}

// --- Now / running timer --------------------------------------------------------

let nowKey = '';

function backdateHint(r, now) {
  if (!r || now - r.start > 15 * T.MINUTE) return null;
  const gap = R.findGaps(state.activity, state.entries.filter((e) => e.id !== r.id), r.start - 12 * T.HOUR, r.start + 1, now, GAP_MIN_MS)
    .find((g) => Math.abs(g.end - (r.start + 1)) < T.MINUTE);
  return gap && r.start - gap.start >= GAP_MIN_MS ? gap : null;
}

function renderNow(force = false) {
  const el = $('now');
  const now = Date.now();
  const r = running();
  const hint = backdateHint(r, now);
  const untracked = !r ? todayGaps(now).find((g) => g.end >= now - 2 * T.MINUTE) : null;
  const key = JSON.stringify([r && [r.id, r.start, r.matterId, r.description, !!r.aiUsed], state.interruptStack, hint && hint.start, untracked && untracked.start]);
  // Don't redraw under someone typing (a focused checkbox isn't typing).
  const active = document.activeElement;
  const typing = el.contains(active) && active.tagName === 'INPUT' && active.type !== 'checkbox';
  if (!force && (key === nowKey || typing)) return updateElapsed();
  nowKey = key;

  const top = state.interruptStack[state.interruptStack.length - 1];
  const resumeRow = top && h('div', { class: 'resume' },
    h('span', { class: 'what' }, 'Interrupted: ', h('strong', {}, label(top.matterId)), top.description ? ` (${top.description})` : ''),
    h('button', { onclick: () => guardedAct('resume') }, 'Back to it'),
    h('button', { class: 'secondary small', title: 'Forget this', onclick: () => act('dismissResume') }, '✕'));

  el.classList.toggle('stopped', !r);
  if (!r) {
    fill(el,
      h('div', { class: 'now-top' },
        h('div', { class: 'now-label' }, h('span', { class: 'dot stopped' }), 'Not timing'),
        h('div', { class: 'now-matter idle' },
          untracked
            ? `You've been at your computer since ${clock(untracked.start)} without a timer. Pick a matter below.`
            : 'Pick a matter below to start timing.'),
        popOutButton()),
      resumeRow);
    return;
  }

  const m = matterById(r.matterId);
  fill(el,
    h('div', { class: 'now-top' },
      h('div', { class: 'now-label' }, h('span', { class: 'dot running' }), 'Timing'),
      h('div', { class: 'now-matter' }, label(r.matterId), m && !m.billable ? h('span', { class: 'badge' }, 'Non-billable') : null),
      h('div', { class: 'now-clock' }, h('span', { id: 'elapsed' }), h('span', { id: 'elapsedHours', class: 'hours' }))),
    h('div', { class: 'now-fields' },
      h('input', {
        class: 'desc', type: 'text', value: r.description, placeholder: 'What are you working on? (becomes the bill narrative)',
        oninput: (e) => saveNarrativeSoon(r.id, e.target.value),
        onchange: (e) => saveNarrativeSoon(r.id, e.target.value, 0),
        onkeydown: (e) => { if (e.key === 'Enter') e.target.blur(); },
      }),
      h('label', { class: 'check ai-check', title: 'Tick if you used AI in a significant way on this matter during this time block' },
        h('input', {
          type: 'checkbox', checked: !!r.aiUsed,
          onchange: (e) => act('updateEntry', { id: r.id, patch: { aiUsed: e.target.checked } }),
        }), 'AI used'),
      h('label', { class: 'check muted' }, 'Started',
        h('input', {
          type: 'time', value: T.timeInputValue(r.start),
          onchange: (e) => act('setRunningStart', { start: T.parseClockOnDay(T.dateKey(r.start), e.target.value) })
            .then(() => renderNow(true)),
        })),
      h('button', { class: 'danger', onclick: () => guardedAct('stop') }, 'Stop'),
      popOutButton()),
    hint && h('div', { class: 'notice' },
      `You were at your computer from ${clock(hint.start)} before starting this timer.`,
      h('button', { class: 'small', onclick: () => act('setRunningStart', { start: hint.start }) }, `Count it from ${clock(hint.start)}`)),
    resumeRow);
  updateElapsed();
}

// Save the narrative shortly after typing pauses, so the pop-out timer and
// backups pick it up without having to press Enter or click away.
let narrativeTimer = null;
function saveNarrativeSoon(id, text, delay = 700) {
  clearTimeout(narrativeTimer);
  const save = () => {
    const e = state.entries.find((x) => x.id === id);
    if (e && e.description !== text.trim()) act('updateEntry', { id, patch: { description: text } });
  };
  if (delay) narrativeTimer = setTimeout(save, delay);
  else save();
}

// --- Narrative required when leaving a timer ---------------------------------------

// Stopping, switching, interrupting or going "back to it" ends the running
// block. If that block has no real narrative, ask for one first. The only
// way out without one is Cancel, which leaves the timer running.
let narrativePrompt = null;

function needsNarrative(r) {
  if (!r || !state.settings.requireNarrative) return false;
  if (Date.now() - r.start < T.MINUTE && !r.description) return false; // discarded as an accidental blip
  const m = matterById(r.matterId);
  if (!m || !m.billable) return false; // non-billable time can use short codes (e.g. "etm")
  return !checkNarrative(r.description, { matterLabel: label(r.matterId) }).ok;
}

function askNarrative(r, verb, doc = document) {
  if (narrativePrompt) return Promise.resolve(false);
  return new Promise((resolve) => {
    const matterLabel = label(r.matterId);
    const now = Date.now();
    const box = h('textarea', { class: 'narr-box', rows: '3', placeholder: `e.g. ${NARRATIVE_EXAMPLE}` });
    box.value = r.description || '';
    const ai = h('input', { type: 'checkbox', checked: !!r.aiUsed });
    const msg = h('div', { class: 'narr-msg', role: 'alert' });
    msg.hidden = true;
    const finish = (ok) => {
      overlay.remove();
      narrativePrompt = null;
      resolve(ok);
    };
    const submit = (e) => {
      if (e) e.preventDefault();
      const check = checkNarrative(box.value, { matterLabel });
      if (!check.ok) {
        msg.textContent = check.reason;
        msg.hidden = false;
        box.focus();
        return;
      }
      if (act('updateEntry', { id: r.id, patch: { description: box.value, aiUsed: ai.checked } }) === FAILED) return;
      finish(true);
    };
    box.addEventListener('input', () => {
      if (!msg.hidden && checkNarrative(box.value, { matterLabel }).ok) msg.hidden = true;
    });
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey) submit(e);
      if (e.key === 'Escape') finish(false);
    });
    const overlay = h('div', { class: 'modal narr-modal' },
      h('form', { class: 'modal-card narr-card', onsubmit: submit },
        h('h2', {}, 'What did you do?'),
        h('p', { class: 'muted' }, h('strong', {}, matterLabel),
          ` · ${clock(r.start)}–${clock(now)} · ${fmtH(T.billableHours(now - r.start, inc()))} hr`),
        box,
        msg,
        h('label', { class: 'check ai-check', title: 'Tick if you used AI in a significant way on this matter during this time block' }, ai, 'AI used'),
        h('div', { class: 'row' },
          h('button', { type: 'submit' }, `Save and ${verb}`),
          h('button', { type: 'button', class: 'secondary', onclick: () => finish(false) }, 'Cancel (keep timing)'))));
    narrativePrompt = overlay;
    doc.body.append(overlay);
    box.focus();
    box.setSelectionRange(box.value.length, box.value.length);
  });
}

// Like act(), but asks for the narrative first when the action ends the
// running block. `doc` is where to show the prompt (the main window or the
// pop-out timer).
async function guardedAct(type, payload = {}, doc = document) {
  const r = running();
  const leaving = r && (type === 'stop' || type === 'resume' || (type === 'start' && payload.matterId !== r.matterId));
  if (leaving && needsNarrative(r)) {
    const verb = type === 'stop' ? 'stop' : type === 'resume' ? 'go back' : payload.interrupt ? 'interrupt' : 'switch';
    const ok = doc === document ? await askNarrative(r, verb, doc) : await withRoom(() => askNarrative(r, verb, doc));
    if (!ok) return FAILED;
    const now = running();
    if (!now || now.id !== r.id) return FAILED; // something else changed the timer meanwhile
  }
  return act(type, payload);
}

// Actions from the pop-out timer show any prompt inside the pop-out.
function pipAct(type, payload) {
  if (type === 'start' || type === 'stop' || type === 'resume') return guardedAct(type, payload, pip.win ? pip.win.document : document);
  return act(type, payload);
}

function popOutButton() {
  if (!pip.supported) return null;
  return h('button', {
    class: 'secondary small', title: 'Open a small timer window that stays on top of Word, Outlook, etc.',
    onclick: () => openPip(pipAct).catch((err) => toast(`Couldn't open the mini timer: ${err.message}`, true)),
  }, 'Pop out timer');
}

function updateElapsed() {
  renderPip();
  const r = running();
  if (!r) return;
  const ms = Date.now() - r.start;
  const el = $('elapsed');
  if (el) el.textContent = T.formatDuration(ms, true);
  const hrs = $('elapsedHours');
  if (hrs) hrs.textContent = `${fmtH(T.billableHours(ms, inc()))} hr`;
  document.title = `${T.formatDuration(ms)} · ${label(r.matterId)}`;
}

// --- Matter switcher ----------------------------------------------------------

function renderMatterList() {
  const q = $('search').value.trim();
  const list = filteredMatters(q).slice(0, q ? 20 : 8);
  view.sel = Math.min(view.sel, Math.max(0, list.length - 1));
  const r = running();
  const items = list.map((m, i) => {
    const isRunning = r && r.matterId === m.id;
    return h('li', { class: i === view.sel ? 'sel' : '', onclick: () => startMatter(m.id, false) },
      h('div', { class: 'ml-main' },
        m.client ? h('span', { class: 'ml-client' }, m.client) : null,
        h('span', { class: 'ml-name' }, m.name),
        m.number ? h('span', { class: 'ml-num' }, m.number) : null,
        !m.billable ? h('span', { class: 'badge' }, 'Non-billable') : null),
      h('div', { class: 'ml-actions' },
        isRunning
          ? h('span', { class: 'badge live' }, 'running')
          : [
            h('button', { class: 'small', onclick: (e) => { e.stopPropagation(); startMatter(m.id, false); } }, r ? 'Switch' : 'Start'),
            r ? h('button', {
              class: 'secondary small',
              title: 'Pause the current matter, time this one, then go back with one click',
              onclick: (e) => { e.stopPropagation(); startMatter(m.id, true); },
            }, 'Interrupt') : null,
          ]));
  });
  if (q && !list.length) {
    items.push(h('li', { onclick: () => newMatterFromSearch(q) },
      h('div', { class: 'ml-main muted' }, `No matter matches “${q}”.`),
      h('button', { class: 'small' }, 'Add it as a new matter')));
  }
  $('matterList').replaceChildren(...items);
}

async function startMatter(id, interrupt) {
  const r = running();
  if (r && r.matterId === id) return;
  if ((await guardedAct('start', { matterId: id, interrupt })) === FAILED) return;
  $('search').value = '';
  view.sel = 0;
  renderMatterList();
}

function newMatterFromSearch(q) {
  switchTab('matters');
  const form = $('matterForm');
  form.elements.name.value = q;
  form.elements.client.focus();
  $('search').value = '';
  renderMatterList();
}

function onSearchKey(e) {
  const list = filteredMatters($('search').value.trim()).slice(0, 20);
  if (e.key === 'ArrowDown') { view.sel = Math.min(view.sel + 1, list.length - 1); renderMatterList(); e.preventDefault(); }
  else if (e.key === 'ArrowUp') { view.sel = Math.max(view.sel - 1, 0); renderMatterList(); e.preventDefault(); }
  else if (e.key === 'Enter') {
    const m = list[view.sel];
    if (m) startMatter(m.id, e.shiftKey && !!running());
    else if ($('search').value.trim()) newMatterFromSearch($('search').value.trim());
  } else if (e.key === 'Escape') { $('search').value = ''; view.sel = 0; renderMatterList(); $('search').blur(); }
}

// --- Day view -------------------------------------------------------------------

function renderDay(force = false) {
  if (!force && view.dayForm) return;
  const key = view.day;
  const now = Date.now();
  const from = T.dayStart(key);
  const to = T.dayEnd(key);
  const entries = R.entriesBetween(state.entries, from, to);
  const gaps = R.findGaps(state.activity, state.entries, from, Math.min(to, now), now, GAP_MIN_MS);
  const lines = R.billingLines(state, entries, { combine: state.settings.combineOnExport, now });
  const tot = R.totals(lines);
  const untrackedMs = gaps.reduce((s, g) => s + g.end - g.start, 0);

  const isToday = key === T.dateKey(now);
  $('dayLabel').textContent = (isToday ? 'Today, ' : '') +
    new Date(from).toLocaleDateString([], { weekday: 'long', month: 'long', day: 'numeric', year: isToday ? undefined : 'numeric' });
  $('nextDay').disabled = isToday;
  $('todayBtn').hidden = isToday;

  const stat = (k, v, cls = '') => h('div', { class: `stat ${cls}` }, h('div', { class: 'v' }, v), h('div', { class: 'k' }, k));
  $('dayTotals').replaceChildren(
    stat('Billable', `${fmtH(tot.billable)} hr`),
    stat('Non-billable', `${fmtH(tot.nonBillable)} hr`),
    stat('Untracked', T.formatDuration(untrackedMs), untrackedMs ? 'gap' : ''));

  renderTimeline(entries, gaps, from, now, isToday);

  const rows = [
    ...entries.map((e) => ({ kind: 'entry', start: e.start, e })),
    ...gaps.map((g) => ({ kind: 'gap', start: g.start, g })),
  ].sort((a, b) => a.start - b.start);

  const out = [];
  const f = view.dayForm;
  for (const row of rows) {
    if (row.kind === 'entry') {
      out.push(f && f.mode === 'edit' && f.id === row.e.id ? editForm(row.e) : entryRow(row.e, now));
    } else {
      const open = f && f.mode === 'gap' && f.start === row.g.start;
      out.push(open ? gapForm(row.g) : gapRow(row.g));
    }
  }
  if (f && f.mode === 'new') out.push(newForm());
  if (!out.length) {
    out.push(h('div', { class: 'empty' }, isToday
      ? 'Nothing logged yet today. Start a timer above, or add time manually.'
      : 'Nothing was logged on this day.'));
  }
  $('dayList').replaceChildren(...out);
  $('addManual').hidden = !!(f && f.mode === 'new');
  const first = $('dayList').querySelector('.entry-form select, .entry-form input');
  if (force && first && f) first.focus();
}

function renderTimeline(entries, gaps, from, now, isToday) {
  let startH = 8, endH = 18;
  const hourOf = (ms) => (ms - from) / T.HOUR;
  for (const x of [...entries, ...gaps]) {
    startH = Math.min(startH, Math.floor(hourOf(x.start)));
    endH = Math.max(endH, Math.ceil(hourOf(x.end == null ? now : x.end)));
  }
  startH = Math.max(0, startH);
  endH = Math.min(24, endH);
  const t0 = from + startH * T.HOUR;
  const span = (endH - startH) * T.HOUR;
  const pct = (ms) => `${Math.max(0, Math.min(100, ((ms - t0) / span) * 100))}%`;
  const block = (start, end, cls, title) => {
    const el = h('div', { class: `blk ${cls}`, title });
    el.style.left = pct(start);
    el.style.width = `calc(${pct(end)} - ${pct(start)})`;
    return el;
  };
  const kids = [];
  const step = endH - startH > 12 ? 2 : 1;
  for (let hr = startH + step; hr < endH; hr += step) {
    const t = h('div', { class: 'tick' }, new Date(from + hr * T.HOUR).toLocaleTimeString([], { hour: 'numeric' }));
    t.style.left = pct(from + hr * T.HOUR);
    kids.push(t);
  }
  for (const g of gaps) kids.push(block(g.start, g.end, 'gap', `Untracked ${clock(g.start)}–${clock(g.end)}`));
  for (const e of entries) {
    const m = matterById(e.matterId);
    const end = e.end == null ? now : e.end;
    kids.push(block(e.start, end, `${m && m.billable ? 'billable' : 'nonbillable'}${e.end == null ? ' running' : ''}`,
      `${label(e.matterId)}  ${clock(e.start)}–${e.end == null ? 'now' : clock(end)}`));
  }
  if (isToday) {
    const line = h('div', { class: 'now-line', title: 'Now' });
    line.style.left = pct(now);
    kids.push(line);
  }
  $('timeline').replaceChildren(...kids);
}

// A small "copy" icon that puts the narrative on the clipboard, for pasting
// into iTimeKeep by hand.
const SVG_NS = 'http://www.w3.org/2000/svg';
function icon(paths) {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('aria-hidden', 'true');
  for (const [tag, attrs] of paths) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    svg.append(el);
  }
  return svg;
}
const COPY_ICON = [['rect', { x: '9', y: '9', width: '11', height: '11', rx: '2' }], ['path', { d: 'M5 15V6a2 2 0 0 1 2-2h9' }]];
const CHECK_ICON = [['path', { d: 'M5 12.5l4.5 4.5L19 7.5' }]];

function copyButton(text) {
  const btn = h('button', { type: 'button', class: 'copy-btn', title: 'Copy narrative', 'aria-label': 'Copy narrative' });
  btn.append(icon(COPY_ICON));
  btn.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      toast("Couldn't copy to the clipboard. Click the page and try again.", true);
      return;
    }
    btn.classList.add('copied');
    btn.replaceChildren(icon(CHECK_ICON));
    btn.title = 'Copied';
    setTimeout(() => {
      btn.classList.remove('copied');
      btn.replaceChildren(icon(COPY_ICON));
      btn.title = 'Copy narrative';
    }, 1500);
  });
  return btn;
}

function entryRow(e, now) {
  const m = matterById(e.matterId);
  const end = e.end == null ? now : e.end;
  return h('div', { class: `item ${m && m.billable ? '' : 'nonbillable'}` },
    h('div', { class: 'when' }, `${clock(e.start)} – ${e.end == null ? 'now' : clock(end)}`),
    h('div', { class: 'what' },
      h('div', { class: 'm' }, label(e.matterId), e.end == null ? h('span', { class: 'badge live' }, 'running') : null,
        e.aiUsed ? h('span', { class: 'badge ai', title: 'AI used in a significant way' }, 'AI') : null),
      h('div', { class: 'd' }, e.description || h('em', {}, 'No description'), e.description ? copyButton(e.description) : null)),
    h('div', { class: 'hrs', title: T.formatDuration(end - e.start) }, fmtH(T.billableHours(end - e.start, inc()))),
    h('div', { class: 'acts' },
      h('button', { class: 'link', onclick: () => openDayForm({ mode: 'edit', id: e.id }) }, 'Edit'),
      h('button', {
        class: 'link',
        onclick: async () => {
          if (!confirm(`Delete this entry?\n\n${label(e.matterId)}, ${clock(e.start)}–${e.end == null ? 'now' : clock(end)}`)) return;
          await act('deleteEntry', { id: e.id });
        },
      }, 'Delete')));
}

function gapRow(g) {
  return h('div', { class: 'item gap' },
    h('div', { class: 'when' }, `${clock(g.start)} – ${clock(g.end)}`),
    h('div', { class: 'what' },
      h('div', { class: 'm' }, 'Untracked time'),
      h('div', { class: 'd' }, engine.idle.running
        ? `You were using your computer for ${T.formatMinutes(g.end - g.start)} with no timer running.`
        : `Time Logger was open for ${T.formatMinutes(g.end - g.start)} with no timer running.`)),
    h('div', { class: 'hrs' }, ''),
    h('div', { class: 'acts' },
      h('button', { class: 'small', onclick: () => openDayForm({ mode: 'gap', start: g.start, end: g.end }) }, 'Log this time')));
}

function openDayForm(f) {
  view.dayForm = f;
  renderDay(true);
}

function closeDayForm() {
  view.dayForm = null;
  renderDay(true);
}

// Shared form for editing, logging a gap, or adding time by hand.
function entryForm({ matterId, start, end, description, aiUsed, isRunning }, onSave) {
  const key = view.day;
  const sel = matterSelect(matterId);
  const s = h('input', { type: 'time', required: true, value: start != null ? T.timeInputValue(start) : '' });
  const e = isRunning ? null : h('input', { type: 'time', required: true, value: end != null ? T.timeInputValue(end) : '' });
  const d = h('input', { class: 'desc', type: 'text', value: description || '', placeholder: 'Description for the bill' });
  const ai = h('input', { type: 'checkbox', checked: !!aiUsed });
  return h('form', {
    class: 'entry-form',
    onsubmit: async (ev) => {
      ev.preventDefault();
      // Keep the exact (to-the-second) time unless the user changed the
      // minutes shown; re-saving rounded times would shift entries.
      const timeFrom = (input, original) => (original != null && input.value === T.timeInputValue(original)
        ? original : T.parseClockOnDay(key, input.value));
      const payload = { matterId: sel.value, start: timeFrom(s, start), description: d.value, aiUsed: ai.checked };
      if (e) payload.end = timeFrom(e, end);
      if ((await onSave(payload)) !== FAILED) closeDayForm();
    },
    onkeydown: (ev) => { if (ev.key === 'Escape') closeDayForm(); },
  },
  sel, s, isRunning ? h('span', { class: 'muted' }, '– now') : ['–', e], d,
  h('label', { class: 'check ai-check', title: 'Tick if you used AI in a significant way on this matter during this time block' }, ai, 'AI used'),
  h('button', { type: 'submit' }, 'Save'),
  h('button', { type: 'button', class: 'secondary', onclick: closeDayForm }, 'Cancel'));
}

function editForm(entry) {
  return entryForm({ ...entry, isRunning: entry.end == null }, (p) => {
    const patch = { matterId: p.matterId, start: p.start, description: p.description, aiUsed: p.aiUsed };
    if (entry.end != null) patch.end = p.end;
    return act('updateEntry', { id: entry.id, patch });
  });
}

function gapForm(g) {
  return entryForm({ start: g.start, end: g.end }, (p) => act('addEntry', p));
}

function newForm() {
  return entryForm({}, (p) => act('addEntry', p));
}

// --- Matters tab ------------------------------------------------------------------

function renderMatters(force = false) {
  if (!force && view.matterEditId) return;
  const q = $('matterFilter').value.trim().toLowerCase();
  const showArchived = $('showArchived').checked;
  const list = state.matters
    .filter((m) => showArchived || !m.archived)
    .filter((m) => !q || `${m.client} ${m.name} ${m.number}`.toLowerCase().includes(q))
    .sort((a, b) => R.matterLabel(a).localeCompare(R.matterLabel(b)));

  const rows = list.map((m) => {
    if (view.matterEditId === m.id) {
      const client = h('input', { value: m.client });
      const name = h('input', { value: m.name });
      const number = h('input', { value: m.number });
      const billable = h('input', { type: 'checkbox', checked: m.billable });
      const save = async () => {
        const res = await act('updateMatter', { id: m.id, patch: { client: client.value, name: name.value, number: number.value, billable: billable.checked } });
        if (res === FAILED) return;
        view.matterEditId = null;
        renderMatters(true);
      };
      return h('tr', { onkeydown: (e) => { if (e.key === 'Enter') save(); if (e.key === 'Escape') { view.matterEditId = null; renderMatters(true); } } },
        h('td', {}, client), h('td', {}, name), h('td', {}, number), h('td', {}, billable),
        h('td', { class: 'num' },
          h('button', { class: 'small', onclick: save }, 'Save'), ' ',
          h('button', { class: 'secondary small', onclick: () => { view.matterEditId = null; renderMatters(true); } }, 'Cancel')));
    }
    return h('tr', { class: m.archived ? 'archived' : '' },
      h('td', {}, m.client), h('td', {}, m.name), h('td', {}, m.number), h('td', {}, m.billable ? 'Billable' : 'Non-billable'),
      h('td', { class: 'num' },
        h('button', { class: 'link', onclick: () => { view.matterEditId = m.id; renderMatters(true); } }, 'Edit'),
        h('button', { class: 'link', onclick: () => act('updateMatter', { id: m.id, patch: { archived: !m.archived } }) },
          m.archived ? 'Unarchive' : 'Archive')));
  });

  $('matterTable').replaceChildren(list.length
    ? h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Client'), h('th', {}, 'Matter'), h('th', {}, 'Number'), h('th', {}, 'Type'), h('th', {}, ''))),
      h('tbody', {}, rows))
    : h('div', { class: 'empty' }, 'No matters match.'));
}

async function onAddMatter(e) {
  e.preventDefault();
  const f = e.target.elements;
  const res = await act('addMatter', { client: f.client.value, name: f.name.value, number: f.number.value, billable: f.billable.checked });
  if (res === FAILED) return;
  toast(`Added ${R.matterLabel(res)}`);
  e.target.reset();
  f.client.focus();
}

// --- Export tab -------------------------------------------------------------------

function setRange(kind) {
  const today = T.dateKey(Date.now());
  const d = new Date();
  const mondayOffset = (d.getDay() + 6) % 7;
  const monday = T.addDays(today, -mondayOffset);
  const firstOfMonth = `${today.slice(0, 8)}01`;
  let from = today, to = today;
  if (kind === 'week') from = monday;
  if (kind === 'lastweek') { from = T.addDays(monday, -7); to = T.addDays(monday, -1); }
  if (kind === 'month') from = firstOfMonth;
  if (kind === 'lastmonth') { to = T.addDays(firstOfMonth, -1); from = `${to.slice(0, 8)}01`; }
  $('expFrom').value = from;
  $('expTo').value = to;
  renderExport();
}

function renderExport() {
  const from = $('expFrom').value;
  const to = $('expTo').value;
  if (!from || !to) return;
  const entries = R.entriesBetween(state.entries, T.dayStart(from), T.dayEnd(to)).filter((e) => e.end != null);
  const lines = R.billingLines(state, entries, { combine: $('expCombine').checked });
  const tot = R.totals(lines);
  const runningNote = running() && R.entriesBetween([running()], T.dayStart(from), T.dayEnd(to)).length
    ? ' The running timer is not included until you stop it.' : '';
  $('exportStatus').textContent = `${lines.length} line${lines.length === 1 ? '' : 's'} · ${fmtH(tot.billable)} billable hr · ${fmtH(tot.nonBillable)} non-billable hr.${runningNote}`;
  $('exportPreview').replaceChildren(lines.length
    ? h('table', {},
      h('thead', {}, h('tr', {}, h('th', {}, 'Date'), h('th', {}, 'Client'), h('th', {}, 'Matter'), h('th', {}, 'Description'), h('th', { class: 'num' }, 'Hours'))),
      h('tbody', {}, lines.map((l) => h('tr', { class: l.billable ? '' : 'archived' },
        h('td', {}, l.date), h('td', {}, l.matter ? l.matter.client : ''), h('td', {}, l.matter ? l.matter.name : '(deleted matter)'),
        h('td', {}, l.description), h('td', { class: 'num' }, fmtH(l.hours))))))
    : h('div', { class: 'empty' }, 'No completed time in this range.'));
}

function onExport() {
  const from = $('expFrom').value;
  const to = $('expTo').value;
  if (!from || !to || from > to) return toast('Choose a valid date range.', true);
  const csv = R.toCsv(state, from, to, { combine: $('expCombine').checked });
  const name = from === to ? `time-${from}.csv` : `time-${from}-to-${to}.csv`;
  storage.downloadFile(name, `\uFEFF${csv}`, 'text/csv;charset=utf-8'); // BOM so Excel reads UTF-8
  toast(`Downloaded ${name}`);
}

// --- iTimeKeep helper -----------------------------------------------------------------

async function onCopyItk() {
  const from = $('expFrom').value;
  const to = $('expTo').value;
  if (!from || !to || from > to) return toast('Choose a valid date range.', true);
  const { payload, missing } = R.itkExport(state, from, to, { combine: $('expCombine').checked });
  if (!payload.entries.length && !missing.length) return toast('No completed time in this range.', true);
  try {
    await navigator.clipboard.writeText(JSON.stringify(payload));
  } catch {
    return toast("Couldn't copy to the clipboard. Click the page and try again.", true);
  }
  const n = payload.entries.length;
  const msg = `Copied ${n} entr${n === 1 ? 'y' : 'ies'} for iTimeKeep.`;
  if (missing.length) {
    toast(`${msg} Skipped time on ${missing.join(', ')}: add the iTK matter number on the Matters tab.`, true);
  } else {
    toast(`${msg} Now click the TL → iTimeKeep favorite in iTimeKeep and paste.`);
  }
}

// The helper is a bookmarklet: the script itself, packed into a javascript: link.
let helperCode = '';

async function setupItkHelper() {
  try {
    const res = await fetch('js/itk-helper.js', { cache: 'no-cache' });
    const src = await res.text();
    const compact = src.split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('//')).join('\n');
    helperCode = `javascript:${encodeURIComponent(`${compact}\nvoid 0;`)}`;
    $('itkLink').href = helperCode;
    const v = /HELPER_VERSION = (\d+)/.exec(src);
    if (v) {
      $('itkVersion').textContent = `Current helper: version ${v[1]}. After an update, drag the button to the favorites bar again `
        + '(replacing the old one), then click it in iTimeKeep. ⚙ in its panel shows which version is running.';
    }
  } catch {
    $('itkLink').removeAttribute('href');
  }
}

// --- Settings tab -----------------------------------------------------------------

const DAY_NAMES = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

function fillSettings() {
  const s = state.settings;
  const f = $('settingsForm').elements;
  f.idleMinutes.value = s.idleMinutes;
  f.nudgeEnabled.checked = s.nudgeEnabled;
  f.nudgeMinutes.value = s.nudgeMinutes;
  f.reviewEnabled.checked = s.reviewEnabled;
  f.workStart.value = s.workStart;
  f.workEnd.value = s.workEnd;
  f.increment.value = String(s.increment);
  f.combineOnExport.checked = s.combineOnExport;
  f.requireNarrative.checked = s.requireNarrative;
  $('workDays').replaceChildren(...DAY_NAMES.map((name, i) =>
    h('label', { class: 'check' }, h('input', { type: 'checkbox', name: 'workDay', value: String(i), checked: s.workDays.includes(i) }), name)));
}

async function onSaveSettings(e) {
  e.preventDefault();
  const f = e.target.elements;
  const res = await act('updateSettings', {
    idleMinutes: f.idleMinutes.value,
    nudgeEnabled: f.nudgeEnabled.checked,
    nudgeMinutes: f.nudgeMinutes.value,
    reviewEnabled: f.reviewEnabled.checked,
    workStart: f.workStart.value,
    workEnd: f.workEnd.value,
    workDays: [...e.target.querySelectorAll('input[name="workDay"]:checked')].map((x) => Number(x.value)),
    increment: f.increment.value,
    combineOnExport: f.combineOnExport.checked,
    requireNarrative: f.requireNarrative.checked,
  });
  if (res === FAILED) return;
  fillSettings();
  toast('Settings saved');
}

// --- Setup check, backups, install ----------------------------------------------------

let deferredInstall = null;
let persisted = null;

const isInstalled = () => matchMedia('(display-mode: standalone)').matches || matchMedia('(display-mode: window-controls-overlay)').matches;

function safeLocal(key, value) {
  try {
    if (value === undefined) return localStorage.getItem(key);
    localStorage.setItem(key, value);
  } catch { /* storage unavailable */ }
  return null;
}

async function testNotification() {
  if (notify('Time Logger', 'Notifications are working. Reminders will appear like this.', { tag: 'test' })) {
    toast('Test notification sent. If nothing appeared, check Windows notification settings and Focus / Do not disturb.');
  } else {
    toast('The notification could not be shown.', true);
  }
}

async function allowNotifications() {
  const res = await requestNotificationPermission();
  if (res === 'granted') testNotification();
  else if (res === 'denied') toast('Notifications are blocked for this site. See the Setup check in Settings to turn them back on.', true);
  renderSetup();
}

async function allowIdle() {
  try {
    const res = await requestIdlePermission();
    if (res === 'granted') toast('Away detection is on.');
    else if (res === 'denied') toast('Away detection was not allowed.', true);
  } catch (err) {
    toast(`Away detection isn't available: ${err.message}`, true);
  }
  renderSetup();
}

async function chooseBackup() {
  try {
    await storage.chooseBackupFolder(engine.state);
    toast(`Backups will be saved to “${storage.backup.folderName}”.`);
  } catch (err) {
    if (err.name !== 'AbortError') toast(`Couldn't use that folder: ${err.message}`, true);
  }
  renderSetup();
}

async function reconnectBackup() {
  try {
    await storage.reconnectBackupFolder(engine.state);
  } catch (err) {
    toast(`Couldn't reconnect the backup folder: ${err.message}`, true);
  }
  renderSetup();
}

async function install() {
  if (!deferredInstall) return;
  deferredInstall.prompt();
  await deferredInstall.userChoice;
  deferredInstall = null;
  renderSetup();
}

function setupItems() {
  const items = [];
  const btn = (text, onclick, cls = 'small') => h('button', { type: 'button', class: cls, onclick }, text);

  const np = notifications.permission;
  items.push({
    key: 'notify', essential: true, name: 'Reminder notifications',
    ok: np === 'granted', warn: np === 'denied',
    detail: np === 'granted' ? 'On. Reminders appear as Windows notifications.'
      : np === 'denied' ? 'Blocked for this site. Click the icon at the left of the address bar, open Permissions, and set Notifications to Allow.'
        : np === 'unsupported' ? 'This browser cannot show notifications.'
          : 'Lets Time Logger remind you when no timer is running, even while you work in other programs.',
    action: np === 'granted' ? btn('Send a test', testNotification, 'secondary small') : np === 'default' ? btn('Allow notifications', allowNotifications) : null,
  });

  const idle = engine.idle;
  items.push({
    key: 'idle', essential: true, name: 'Away detection',
    ok: idle.running, warn: idle.supported && idle.permission === 'denied',
    detail: idle.running ? 'On. Time Logger notices when you step away or lock your screen.'
      : !idle.supported ? 'Not available in this browser. Time Logger can still catch sleep and closed-browser gaps.'
        : idle.permission === 'denied' ? 'Blocked for this site. Click the icon at the left of the address bar, open Permissions, and allow "Idle detection" (or "Your device use").'
          : 'Lets Time Logger see when your keyboard and mouse have been idle or the screen is locked (not what you are doing).',
    action: !idle.running && idle.supported && idle.permission !== 'denied' ? btn('Allow away detection', allowIdle) : null,
  });

  const b = storage.backup;
  const last = b.lastWritten ? `Last saved ${new Date(b.lastWritten).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}.` : '';
  items.push({
    key: 'backup', essential: true, name: 'Automatic backups',
    ok: b.status === 'ok', warn: b.status === 'needs-permission' || b.status === 'error',
    detail: !b.supported ? 'This browser cannot write to a folder. Use "Download a backup file" regularly instead.'
      : b.status === 'ok' ? `A daily copy is saved to the “${b.folderName}” folder (30 days kept). ${last}`
        : b.status === 'needs-permission' ? `Paused. Edge needs your OK to keep writing to “${b.folderName}”. Choose "Allow on every visit" so you aren't asked again.`
          : b.status === 'error' ? `The last backup failed: ${b.lastError}`
            : 'Pick a folder (for example Documents) for a daily copy of your data, in case Edge’s data is ever cleared.',
    action: !b.supported ? null
      : b.status === 'ok' ? [btn('Change folder', chooseBackup, 'secondary small'), ' ', btn('Stop', () => storage.stopBackups().then(renderSetup), 'secondary small')]
        : b.status === 'needs-permission' ? btn('Reconnect backups', reconnectBackup)
          : btn('Choose a backup folder', chooseBackup),
  });

  const installed = isInstalled();
  items.push({
    key: 'install', name: 'Installed as an app',
    ok: installed,
    detail: installed ? 'Running in its own window. Pin it to the taskbar so it is one click away.'
      : 'Gives Time Logger its own window and taskbar icon, and a badge when no timer is running. In Edge: ⋯ menu → Apps → Install this site as an app.',
    action: !installed && deferredInstall ? btn('Install', install) : null,
  });

  items.push({
    key: 'storage', name: 'Protected storage',
    ok: persisted === true,
    detail: persisted ? 'Edge will not clear this data to free up disk space.'
      : 'Edge may clear site data when the disk is nearly full. Installing as an app usually turns this protection on.',
  });

  items.push({
    key: 'pip', name: 'Mini timer window',
    ok: pip.supported,
    detail: pip.supported ? 'Use "Pop out timer" for a small timer that stays on top of other windows.' : 'Not available in this browser.',
  });

  items.push({
    key: 'sleep', name: 'Keep Time Logger awake', info: true,
    detail: 'Edge can put inactive tabs to sleep, which pauses reminders. In Edge Settings → System and performance, add this site under "Never put these sites to sleep".',
  });
  return items;
}

function renderSetup() {
  if (!engine.state) return;
  const items = setupItems();
  const statusOf = (it) => (it.info ? 'info' : it.ok ? 'ok' : it.warn ? 'warn' : 'todo');
  const icon = { ok: '✓', warn: '!', todo: '○', info: 'i' };
  fill($('setupChecks'), items.map((it) => h('div', { class: `check-item ${statusOf(it)}` },
    h('span', { class: 'check-icon' }, icon[statusOf(it)]),
    h('div', { class: 'check-text' }, h('div', { class: 'check-name' }, it.name), h('div', { class: 'muted' }, it.detail)),
    h('div', { class: 'check-action' }, it.action || null))));

  // Banner: a paused backup always shows; other missing essentials until dismissed.
  const backupPaused = storage.backup.status === 'needs-permission';
  const missing = items.filter((it) => it.essential && !it.ok && it.action && it.key !== 'backup' || (it.key === 'backup' && storage.backup.supported && storage.backup.status === 'off'));
  const dismissed = Number(safeLocal('setupDismissedUntil') || 0) > Date.now();
  const banner = $('setupBanner');
  if (backupPaused) {
    fill(banner, h('div', { class: 'card banner warn' },
      h('span', {}, 'Automatic backups are paused until you allow access to the backup folder again.'),
      h('button', { class: 'small', onclick: reconnectBackup }, 'Reconnect backups')));
  } else if (missing.length && !dismissed) {
    fill(banner, h('div', { class: 'card banner' },
      h('div', { class: 'banner-text' }, h('strong', {}, 'Finish setting up reminders. '),
        'Each takes one click, and Edge will ask you to confirm.'),
      missing.map((it) => it.action),
      h('button', {
        class: 'link', onclick: () => { safeLocal('setupDismissedUntil', String(Date.now() + 3 * 24 * T.HOUR)); renderSetup(); },
      }, 'Later')));
  } else {
    fill(banner);
  }
}

// --- Tab title, icon, and taskbar badge ----------------------------------------------

let chromeKey = '';

function renderChrome() {
  const r = running();
  const key = r ? 'on' : 'off';
  if (!r) document.title = 'Not timing · Time Logger';
  if (key === chromeKey) return;
  chromeKey = key;
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d');
  g.fillStyle = r ? '#16a34a' : '#dc2626';
  g.beginPath();
  g.arc(32, 32, 30, 0, Math.PI * 2);
  g.fill();
  g.strokeStyle = '#fff';
  g.lineWidth = 7;
  g.lineCap = 'round';
  g.beginPath();
  if (r) {
    g.moveTo(32, 13); g.lineTo(32, 32); g.lineTo(45, 39);
  } else {
    g.moveTo(22, 20); g.lineTo(22, 44); g.moveTo(42, 20); g.lineTo(42, 44);
  }
  g.stroke();
  $('favicon').href = c.toDataURL('image/png');
  if ('setAppBadge' in navigator) {
    (r ? navigator.clearAppBadge() : navigator.setAppBadge()).catch(() => {});
  }
}

// --- Backup download / restore ------------------------------------------------------

function onDownloadBackup() {
  storage.downloadFile(`timelog-backup-${T.dateKey(Date.now())}.json`, JSON.stringify(engine.state), 'application/json');
}

async function onRestoreFile(e) {
  const file = e.target.files[0];
  e.target.value = '';
  if (!file) return;
  let restored;
  try {
    restored = storage.parseBackup(await file.text());
  } catch (err) {
    toast(err.message, true);
    return;
  }
  const msg = `Replace everything in Time Logger with this backup?\n\n${restored.entries.length} entries and ${restored.matters.length} matters.\n\nYour current data will be downloaded as a backup file first.`;
  if (!confirm(msg)) return;
  onDownloadBackup();
  if (act('replaceState', { state: restored }) !== FAILED) {
    view.dayForm = null;
    view.matterEditId = null;
    renderNow(true);
    renderDay(true);
    toast('Backup restored.');
  }
}

// --- Away modal ---------------------------------------------------------------------

let awayKey = null;

function renderAway() {
  const a = state.pendingAway;
  const el = $('awayModal');
  if (!a) {
    el.hidden = true;
    el.replaceChildren();
    awayKey = null;
    return;
  }
  const key = `${a.entryId}:${a.start}:${a.end}`;
  if (key === awayKey) return;
  awayKey = key;
  const entry = state.entries.find((e) => e.id === a.entryId);
  const matterName = entry ? label(entry.matterId) : 'your matter';
  const choose = (action) => act('resolveAway', { action });
  const sel = matterSelect('');
  const desc = h('input', { type: 'text', placeholder: 'Description (optional)' });
  el.replaceChildren(h('div', { class: 'modal-card', role: 'dialog', 'aria-modal': 'true' },
    h('h2', {}, 'Welcome back'),
    h('p', {}, `You were away from ${clockWithDay(a.start)} to ${clockWithDay(a.end)} (${T.formatMinutes(a.end - a.start)}) while timing `,
      h('strong', {}, matterName), '.'),
    h('p', { class: 'muted' }, 'How should that time be recorded?'),
    h('div', { class: 'modal-actions' },
      h('button', { onclick: () => choose('discard') }, 'Remove the away time and keep timing'),
      h('button', { class: 'secondary', onclick: () => choose('discardStop') }, `Remove the away time and stop the timer at ${clock(a.start)}`),
      h('button', { class: 'secondary', onclick: () => choose('keep') }, 'Keep it. I was still working on this (call, meeting, reading)')),
    h('form', {
      class: 'assign',
      onsubmit: (e) => { e.preventDefault(); act('resolveAway', { action: 'assign', matterId: sel.value, description: desc.value }); },
    }, h('span', {}, 'Or log the away time to:'), sel, desc, h('button', { type: 'submit' }, 'Log it'))));
  el.hidden = false;
}

// --- Wiring -------------------------------------------------------------------------

function switchTab(tab) {
  view.tab = tab;
  for (const b of document.querySelectorAll('.tabs button')) b.classList.toggle('active', b.dataset.tab === tab);
  for (const s of document.querySelectorAll('.tab')) s.hidden = s.id !== `tab-${tab}`;
  if (tab === 'settings') fillSettings();
  renderTab(true);
}

function renderTab(force = false) {
  if (view.tab === 'day') renderDay(force);
  if (view.tab === 'matters') renderMatters(force);
  if (view.tab === 'export') renderExport();
}

function renderAll() {
  renderNow();
  renderMatterList();
  renderAway();
  renderSetup();
  renderChrome();
  renderPip();
  renderTab();
}

function changeDay(delta) {
  view.day = delta === 0 ? T.dateKey(Date.now()) : T.addDays(view.day, delta);
  view.dayForm = null;
  renderDay(true);
}

let ready = false;

function focusSearch() {
  $('search').focus();
  $('search').select();
}

function showBlocked() {
  fill($('blocked'), h('div', { class: 'modal-card' },
    h('h2', {}, 'Time Logger is already open'),
    h('p', {}, 'It is running in another tab or window. Only one copy can run the timer at a time, so that nothing gets overwritten.'),
    h('div', { class: 'modal-actions' },
      h('button', { onclick: () => takeOver({ onReleased: showReleased }).then(onReady) }, 'Use this window instead'))));
  $('blocked').hidden = false;
}

function showReleased() {
  ready = false;
  fill($('blocked'), h('div', { class: 'modal-card' },
    h('h2', {}, 'Time Logger moved to another window'),
    h('p', {}, 'You can close this tab. Your timer keeps running in the other window.'),
    h('div', { class: 'modal-actions' },
      h('button', { class: 'secondary', onclick: () => takeOver({ onReleased: showReleased }).then(onReady) }, 'Use this window instead'))));
  $('blocked').hidden = false;
}

function wireEvents() {
  $('search').addEventListener('input', () => { view.sel = 0; renderMatterList(); });
  $('search').addEventListener('keydown', onSearchKey);
  document.addEventListener('keydown', (e) => {
    const typing = /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement.tagName);
    if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
      focusSearch();
    }
  });
  for (const b of document.querySelectorAll('.tabs button')) b.addEventListener('click', () => switchTab(b.dataset.tab));
  $('prevDay').addEventListener('click', () => changeDay(-1));
  $('nextDay').addEventListener('click', () => changeDay(1));
  $('todayBtn').addEventListener('click', () => changeDay(0));
  $('addManual').addEventListener('click', () => openDayForm({ mode: 'new' }));
  $('matterForm').addEventListener('submit', onAddMatter);
  $('matterFilter').addEventListener('input', () => renderMatters(true));
  $('showArchived').addEventListener('change', () => renderMatters(true));
  for (const b of document.querySelectorAll('[data-range]')) b.addEventListener('click', () => setRange(b.dataset.range));
  $('expFrom').addEventListener('change', renderExport);
  $('expTo').addEventListener('change', renderExport);
  $('expCombine').addEventListener('change', renderExport);
  $('expSave').addEventListener('click', onExport);
  $('expItk').addEventListener('click', onCopyItk);
  $('itkLink').addEventListener('click', (e) => {
    e.preventDefault();
    toast('Drag this button onto your favorites bar, then click it while you are in iTimeKeep.');
  });
  $('itkCopyCode').addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(helperCode);
      toast('Helper copied. Paste it as the URL of a new favorite.');
    } catch {
      toast("Couldn't copy to the clipboard.", true);
    }
  });
  $('settingsForm').addEventListener('submit', onSaveSettings);
  $('downloadBackup').addEventListener('click', onDownloadBackup);
  $('restoreBackup').addEventListener('click', () => $('restoreFile').click());
  $('restoreFile').addEventListener('change', onRestoreFile);

  window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredInstall = e;
    renderSetup();
  });
  window.addEventListener('appinstalled', () => {
    deferredInstall = null;
    storage.requestPersistence().then((v) => { persisted = v; renderSetup(); });
  });
}

let intervalsStarted = false;

function onReady() {
  state = engine.state;
  ready = true;
  $('blocked').hidden = true;
  $('expCombine').checked = state.settings.combineOnExport;
  setRange('week');
  renderAll();
  renderNow(true);
  renderDay(true);
  storage.isPersisted().then((v) => { persisted = v; renderSetup(); });
  $('appVersion').textContent = `Time Logger version ${VERSION}`;
  setupItkHelper();
  if (intervalsStarted) return;
  intervalsStarted = true;
  setInterval(() => { if (ready) updateElapsed(); }, 1000);
  setInterval(() => {
    if (!ready) return;
    // Roll the day view over at midnight if it was showing "today".
    const today = T.dateKey(Date.now());
    if (renderAll.lastToday && renderAll.lastToday !== today && view.day === renderAll.lastToday) view.day = today;
    renderAll.lastToday = today;
    renderNow();
    if (view.tab === 'day') renderDay();
  }, 30 * 1000);
}

async function init() {
  wireEvents();
  subscribe((ev = {}) => {
    if (!ready) return;
    state = engine.state;
    renderAll();
    if (ev.focusSearch) focusSearch();
    if (ev.showDay) { view.day = T.dateKey(Date.now()); switchTab('day'); }
  });
  storage.backup.listeners.add(() => { if (ready) renderSetup(); });
  if ('serviceWorker' in navigator && window.isSecureContext) {
    navigator.serviceWorker.register('sw.js').catch(() => {});
  }
  if (await start({ onBlocked: showBlocked, onReleased: showReleased })) onReady();
}

init();
