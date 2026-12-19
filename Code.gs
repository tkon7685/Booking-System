// Booking API. Paste into Extensions > Apps Script in your Google Sheet.
//
// Required sheets (exact names, headers in row 1):
//   Settings: key | value
//   Names:    name            (one name per row from row 2 down, in column A)
//   Votes:    voterId | name | parent | status | at | lateCancel | lateSeats | paid
//             (older sheets may also have a "seats" column; it is ignored)
//   Archive:  archivedAt | data
//
// Script properties (Project Settings > Script properties):
//   ADMIN_KEY   your organiser key (a long secret phrase)
//
// After pasting, choose installTriggers in the function list and click Run once.
// It sets a check every 5 minutes that archives the current poll once its time has passed.

const CONFIG = {
  DEFAULT_LIMIT: 10,   // maximum queue places (each person and each +1 takes one)
  MAX_PLUS_ONES: 5,
  MAX_NAME_LENGTH: 40
};
const LATE_MS = 48 * 3600 * 1000;

function doGet() {
  return json({ ok: true, message: 'Booking API is running' });
}

function doPost(e) {
  let out;
  const lock = LockService.getScriptLock();
  try {
    lock.waitLock(20000);
    try {
      out = route(JSON.parse(e.postData.contents));
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    out = { error: String(err.message || err) };
  }
  return json(out);
}

function route(req) {
  const isAdmin = checkAdmin(req.adminKey);
  const voter = String(req.voterId || '');
  switch (req.action) {
    case 'state':
      return state(voter, isAdmin);
    case 'setSelf':
      requireVoter(voter);
      return setSelf(req, voter);
    case 'addPlus':
      requireVoter(voter);
      return addPlus(voter);
    case 'removePlus':
      requireVoter(voter);
      return removePlus(req, voter);
    case 'saveEvent':
      requireAdmin(isAdmin);
      return saveEvent(req);
    case 'saveAmount':
      requireAdmin(isAdmin);
      return saveAmount(req);
    case 'setPaid':
      requireAdmin(isAdmin);
      upsert('Votes', 'voterId', String(req.target), { paid: !!req.paid });
      return { ok: true };
    case 'setArchivePaid':
      requireAdmin(isAdmin);
      return setArchivePaid(req);
    case 'adminRemove':
      requireAdmin(isAdmin);
      upsert('Votes', 'voterId', String(req.target), { status: 'out' });
      return { ok: true };
    case 'adminRename':
      requireAdmin(isAdmin);
      return adminRename(req);
    case 'nextWeekPoll':
      requireAdmin(isAdmin);
      return nextWeekPoll();
    case 'newPoll':
      requireAdmin(isAdmin);
      return newPoll();
    default:
      throw new Error('Unknown action');
  }
}

function checkAdmin(key) {
  const real = PropertiesService.getScriptProperties().getProperty('ADMIN_KEY');
  return !!real && String(key || '') === real;
}

// Every queue entry (a person or a +1) takes one place, in the order it was added.
// The first N going entries are confirmed; the rest are on the waitlist.
function layout(limit, votes) {
  const going = votes.filter(v => v.status === 'going').sort((a, b) => a.at - b.at);
  return { confirmed: going.slice(0, limit), waitlist: going.slice(limit), used: Math.min(limit, going.length) };
}

// "Name +1" for guests, the plain name for people.
function labelOf(v) {
  return v.parent ? `${v.name || 'Someone'} +1` : (v.name || 'Someone');
}

function slotOf(voterId) {
  return parseInt(String(voterId).split('-p').pop(), 10);
}

function state(voter, isAdmin) {
  const ev = getEvent();
  const N = limitOf(ev);
  const votes = rows('Votes');
  const lay = layout(N, votes);
  const mine = votes.find(v => String(v.voterId) === voter);
  const myRows = votes.filter(v => String(v.voterId) === voter || String(v.parent) === voter);
  const myPlus = votes.filter(v => String(v.parent) === voter && v.status === 'going');
  const confIds = new Set(lay.confirmed.map(v => String(v.voterId)));

  // Other people's IDs are never sent to the page; only the organiser gets them.
  const pub = v => ({
    name: labelOf(v),
    guest: !!v.parent,
    you: String(v.voterId) === voter || String(v.parent) === voter
  });

  const out = {
    me: { admin: isAdmin },
    event: ev,
    names: getNames(),
    limit: N,
    used: lay.used,
    confirmed: lay.confirmed.map(pub),
    waitlist: lay.waitlist.map(pub),
    owes: myRows.some(v => isTrue(v.lateCancel) && !isTrue(v.paid)),
    mine: mine && mine.status ? {
      status: mine.status,
      name: mine.name || '',
      confirmed: confIds.has(String(mine.voterId)) && mine.status === 'going',
      plusOnes: myPlus.length
    } : null,
    myPlus: myPlus.map(v => ({ slot: slotOf(v.voterId), confirmed: confIds.has(String(v.voterId)) }))
  };

  if (isAdmin) {
    out.onList = [
      ...lay.confirmed.map(v => ({ id: String(v.voterId), name: labelOf(v), where: 'Attending' })),
      ...lay.waitlist.map(v => ({ id: String(v.voterId), name: labelOf(v), where: 'Waitlist' }))
    ];
    out.payers = votes
      .filter(v => confIds.has(String(v.voterId)) || isTrue(v.lateCancel))
      .map(v => ({
        id: String(v.voterId),
        name: labelOf(v),
        why: confIds.has(String(v.voterId)) ? 'Attending' : 'Late cancel',
        paid: isTrue(v.paid)
      }));
    out.archive = rows('Archive').map(r => ({ row: r._row, archivedAt: r.archivedAt, data: safeParse(r.data) })).reverse();
  }
  return out;
}

// Joining or leaving yourself. Your +1s are not affected by this.
// A name is chosen once and locked. If the group list has names, the name must be on it,
// and nobody else can already be using it.
function setSelf(req, voter) {
  const ev = getEvent();
  const votes = rows('Votes');
  const mine = votes.find(v => String(v.voterId) === voter);

  if (req.going) {
    const keepPlace = mine && mine.status === 'going';
    let name = mine && mine.name ? mine.name : '';
    if (!name) {
      const typed = String(req.name || '').trim().slice(0, CONFIG.MAX_NAME_LENGTH);
      const names = getNames();
      if (names.length) {
        name = names.find(n => n.toLowerCase() === typed.toLowerCase()) || '';
        if (!name) throw new Error('Pick your name from the suggestions.');
        const taken = votes.some(v => v.status === 'going' && !v.parent && String(v.voterId) !== voter &&
          String(v.name).toLowerCase() === name.toLowerCase());
        if (taken) throw new Error('That name has already joined.');
      } else {
        name = typed;
      }
      if (!name) throw new Error('Type your name first.');
    }
    upsert('Votes', 'voterId', voter, {
      voterId: voter,
      name: name,
      parent: '',
      status: 'going',
      at: keepPlace ? mine.at : Date.now(),
      lateCancel: mine ? isTrue(mine.lateCancel) : false,
      paid: mine ? isTrue(mine.paid) : false
    });
  } else if (mine && mine.status === 'going') {
    cancelRows([mine], votes, ev);
  }
  return { ok: true };
}

// Adds one +1 to the end of the queue. It takes the first free +1 slot.
function addPlus(voter) {
  const votes = rows('Votes');
  const mine = votes.find(v => String(v.voterId) === voter);
  if (!mine || mine.status !== 'going') throw new Error('Join the list yourself before adding a +1.');
  const active = votes.filter(v => String(v.parent) === voter && v.status === 'going');
  if (active.length >= CONFIG.MAX_PLUS_ONES) throw new Error('You have already added the maximum number of +1s.');

  let slot = 1;
  while (slot <= CONFIG.MAX_PLUS_ONES && votes.some(v => String(v.voterId) === voter + '-p' + slot && v.status === 'going')) slot++;
  const gid = voter + '-p' + slot;
  const g = votes.find(v => String(v.voterId) === gid);
  upsert('Votes', 'voterId', gid, {
    voterId: gid,
    name: mine.name,
    parent: voter,
    status: 'going',
    at: Date.now(),
    lateCancel: g ? isTrue(g.lateCancel) : false,
    paid: g ? isTrue(g.paid) : false
  });
  return { ok: true };
}

// Removes one +1. Only that entry leaves the queue; you and your other +1s keep their places.
function removePlus(req, voter) {
  const votes = rows('Votes');
  const gid = voter + '-p' + parseInt(req.slot, 10);
  const g = votes.find(v => String(v.voterId) === gid && v.status === 'going');
  if (g) cancelRows([g], votes, getEvent());
  return { ok: true };
}

// Marks queue entries as out. A late cancel is a confirmed place removed within 48 hours
// while nobody is on the waitlist to take it.
function cancelRows(list, votes, ev) {
  const lay = layout(limitOf(ev), votes);
  const start = ev && ev.startsAt ? new Date(ev.startsAt).getTime() : NaN;
  const soon = start > Date.now() && start - Date.now() < LATE_MS;
  list.forEach(r => {
    const wasIn = lay.confirmed.some(c => String(c.voterId) === String(r.voterId));
    const late = wasIn && lay.waitlist.length === 0 && soon;
    upsert('Votes', 'voterId', String(r.voterId), {
      status: 'out',
      lateCancel: isTrue(r.lateCancel) || late
    });
  });
}

// Organiser renames a person. Their +1s are renamed too. If a +1 is chosen, its owner is renamed.
function adminRename(req) {
  const name = String(req.name || '').trim().slice(0, CONFIG.MAX_NAME_LENGTH);
  if (!name) throw new Error('Type a name first.');
  const votes = rows('Votes');
  const target = String(req.target);
  const ownerId = (votes.find(v => String(v.voterId) === target) || {}).parent || target;
  votes
    .filter(v => String(v.voterId) === ownerId || String(v.parent) === ownerId)
    .forEach(v => upsert('Votes', 'voterId', String(v.voterId), { name: name }));
  return { ok: true };
}

// Saves how much each person owes for this week's session. It is kept with the poll when archived.
function saveAmount(req) {
  const ev = getEvent();
  if (!ev) throw new Error('Set up the session first.');
  const amount = String(req.amount || '').trim().slice(0, 20);
  upsert('Settings', 'key', 'event', { key: 'event', value: JSON.stringify(Object.assign({}, ev, { amount: amount })) });
  return { ok: true };
}

// Saves the session details (title, date and time, location and maximum attendance).
function saveEvent(req) {
  const old = getEvent() || {};
  const ev = {
    title: req.title || 'Session',
    startsAt: req.startsAt || '',
    location: req.location || '',
    limit: Math.max(1, parseInt(req.limit, 10) || CONFIG.DEFAULT_LIMIT),
    amount: old.amount || ''
  };
  upsert('Settings', 'key', 'event', { key: 'event', value: JSON.stringify(ev) });
  return { ok: true };
}

// Saves the current poll to Archive, then clears the votes. The session details are kept.
function newPoll() {
  const ev = getEvent();
  const votes = rows('Votes');
  if (ev || votes.some(v => v.status)) archiveCurrentPoll(ev || {});
  if (ev) upsert('Settings', 'key', 'event', { key: 'event', value: JSON.stringify(Object.assign({}, ev, { startsAt: '' })) });
  return { ok: true };
}

// Archives the current poll, then releases the same session one week later (same day and time).
function nextWeekPoll() {
  const ev = getEvent();
  if (!ev || !ev.startsAt) throw new Error('Set a date and time for this poll first.');
  const start = new Date(ev.startsAt);
  if (isNaN(start.getTime())) throw new Error('The date for this poll is not valid.');
  const next = addOneWeekSameTime(start);
  upsert('Settings', 'key', 'event', { key: 'event', value: JSON.stringify(Object.assign({}, ev, { startsAt: next.toISOString() })) });
  return { ok: true, startsAt: next.toISOString() };
}

// Exactly one week later, at the same local clock time (corrected for daylight saving changes).
function addOneWeekSameTime(date) {
  const tz = Session.getScriptTimeZone();
  const next = new Date(date.getTime() + 7 * 24 * 3600 * 1000);
  const diff = offsetMinutes(next, tz) - offsetMinutes(date, tz);
  return new Date(next.getTime() - diff * 60000);
}

function offsetMinutes(date, tz) {
  const z = Utilities.formatDate(date, tz, 'Z'); // for example +1100
  const sign = z.charAt(0) === '-' ? -1 : 1;
  return sign * (parseInt(z.substr(1, 2), 10) * 60 + parseInt(z.substr(3, 2), 10));
}

// Saves the people and payments of the current poll to Archive, then clears its votes.
function archiveCurrentPoll(ev) {
  const votes = rows('Votes');
  const lay = layout(limitOf(ev), votes);
  const confIds = new Set(lay.confirmed.map(v => String(v.voterId)));
  const people = votes
    .filter(v => confIds.has(String(v.voterId)) || isTrue(v.lateCancel))
    .map(v => ({
      name: labelOf(v),
      why: confIds.has(String(v.voterId)) ? 'Attending' : 'Late cancel',
      paid: isTrue(v.paid)
    }));
  sheet('Archive').appendRow([
    new Date().toISOString(),
    JSON.stringify({
      event: ev,
      people: people,
      waitlist: lay.waitlist.map(v => ({ name: labelOf(v) }))
    })
  ]);
  const s = sheet('Votes');
  const last = s.getLastRow();
  if (last > 1) s.getRange(2, 1, last - 1, s.getLastColumn()).clearContent();
}

// Runs every 5 minutes. When the current poll's time has passed, it is archived and its votes are cleared.
function autoRollover() {
  const ev = getEvent();
  if (!ev || !ev.startsAt) return;
  const start = new Date(ev.startsAt);
  if (isNaN(start.getTime()) || start.getTime() > Date.now()) return;
  archiveCurrentPoll(ev);
  upsert('Settings', 'key', 'event', { key: 'event', value: JSON.stringify(Object.assign({}, ev, { startsAt: '' })) });
}

// Ticks or unticks one person as paid in a past poll. The row number comes from the page.
function setArchivePaid(req) {
  const row = parseInt(req.row, 10);
  const index = parseInt(req.index, 10);
  const s = sheet('Archive');
  if (!(row > 1) || row > s.getLastRow()) throw new Error('That past poll was not found.');
  const d = safeParse(s.getRange(row, 2).getValue());
  if (!d || !Array.isArray(d.people) || !d.people[index]) throw new Error('That person was not found in the past poll.');
  d.people[index].paid = !!req.paid;
  s.getRange(row, 2).setValue(JSON.stringify(d));
  return { ok: true };
}

// Run once from the Apps Script editor: choose installTriggers in the function list, then click Run.
// It removes the old weekly timer (if any) and sets the 5-minute check that archives a finished poll.
function installTriggers() {
  ScriptApp.getProjectTriggers().forEach(t => {
    const f = t.getHandlerFunction();
    if (f === 'autoRollover' || f === 'weeklyDraft') ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger('autoRollover').timeBased().everyMinutes(5).create();
}

// ---------- names ----------

// Reads column A of the Names tab from row 2 down, so the header text does not matter.
function getNames() {
  try {
    const s = sheet('Names');
    const last = s.getLastRow();
    if (last < 2) return [];
    return s.getRange(2, 1, last - 1, 1).getValues().map(r => String(r[0]).trim()).filter(Boolean);
  } catch (e) {
    return [];
  }
}

// ---------- helpers ----------

function getEvent() {
  const r = rows('Settings').find(x => x.key === 'event');
  return r ? safeParse(r.value) : null;
}

function limitOf(ev) {
  return ev && Number(ev.limit) > 0 ? Number(ev.limit) : CONFIG.DEFAULT_LIMIT;
}

function sheet(name) {
  const s = SpreadsheetApp.getActive().getSheetByName(name);
  if (!s) throw new Error('Missing sheet: ' + name);
  return s;
}

function rows(name) {
  const data = sheet(name).getDataRange().getValues();
  const h = data.shift();
  return data.map((r, i) => {
    const o = { _row: i + 2 };
    h.forEach((k, j) => { o[k] = r[j]; });
    return o;
  });
}

// Updates the row whose keyField matches key, or adds one. Only fields in patch change.
function upsert(name, keyField, key, patch) {
  const s = sheet(name);
  const data = s.getDataRange().getValues();
  const h = data[0];
  const ki = h.indexOf(keyField);
  let r = -1;
  for (let i = 1; i < data.length; i++) {
    if (String(data[i][ki]) === String(key)) { r = i + 1; break; }
  }
  const current = r > 0 ? data[r - 1] : h.map(() => '');
  const row = h.map((k, j) => Object.prototype.hasOwnProperty.call(patch, k) ? patch[k] : current[j]);
  if (r > 0) s.getRange(r, 1, 1, h.length).setValues([row]);
  else s.appendRow(row);
}

function isTrue(x) {
  return x === true || String(x).toUpperCase() === 'TRUE';
}

function safeParse(s) {
  try { return JSON.parse(s); } catch (e) { return null; }
}

function requireAdmin(isAdmin) {
  if (!isAdmin) throw new Error('Organiser key not recognised.');
}

function requireVoter(voter) {
  if (!voter) throw new Error('Your browser needs to reload before you can vote.');
}

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
