// Booking API with Facebook sign-in. Paste into Extensions > Apps Script in your Google Sheet.
//
// Required sheets (exact names, headers in row 1). Format fbId columns as Plain text first.
//   Settings: key | value
//   Members:  fbId | name | approved
//   Votes:    voterId | name | parent | status | at | lateCancel | lateSeats | paid
//   Archive:  archivedAt | data
//
// Script properties (Project Settings > Script properties > Add property):
//   ADMIN_FB_ID   your Facebook user ID (the page shows it to you when you log in)
//   FB_APP_ID     your Facebook App ID (recommended)
//   FB_APP_SECRET your Facebook App Secret (recommended; keep it private)

const CONFIG = {
  DEFAULT_LIMIT: 10,   // maximum queue places (each person and each +1 takes one)
  MAX_PLUS_ONES: 5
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
      const req = JSON.parse(e.postData.contents);
      out = route(req, verifyFacebook(req.token));
    } finally {
      lock.releaseLock();
    }
  } catch (err) {
    out = { error: String(err.message || err) };
  }
  return json(out);
}

// Checks the Facebook login. If FB_APP_ID and FB_APP_SECRET are set, also checks the login was made for this app.
function verifyFacebook(token) {
  if (!token) throw new Error('Please log in with Facebook.');
  const r = UrlFetchApp.fetch(
    'https://graph.facebook.com/me?fields=id,name&access_token=' + encodeURIComponent(token),
    { muteHttpExceptions: true }
  );
  const d = JSON.parse(r.getContentText());
  if (!d.id) throw new Error('Facebook sign-in expired. Please log in again.');

  const props = PropertiesService.getScriptProperties();
  const appId = props.getProperty('FB_APP_ID');
  const secret = props.getProperty('FB_APP_SECRET');
  if (appId && secret) {
    const dt = JSON.parse(UrlFetchApp.fetch(
      'https://graph.facebook.com/debug_token?input_token=' + encodeURIComponent(token) +
      '&access_token=' + encodeURIComponent(appId + '|' + secret),
      { muteHttpExceptions: true }
    ).getContentText());
    if (!dt.data || !dt.data.is_valid || String(dt.data.app_id) !== String(appId)) {
      throw new Error('This Facebook login is not for this booking app.');
    }
  }
  return { id: String(d.id), name: d.name || 'Someone' };
}

function route(req, fb) {
  const isAdmin = fb.id === PropertiesService.getScriptProperties().getProperty('ADMIN_FB_ID');
  const member = getMember(fb.id, fb.name, isAdmin);
  const voter = fb.id;
  const approved = isTrue(member.approved);
  switch (req.action) {
    case 'state':
      return state(voter, member, isAdmin, fb);
    case 'setSelf':
      requireApproved(approved);
      return setSelf(req, voter, member);
    case 'addPlus':
      requireApproved(approved);
      return addPlus(voter, member);
    case 'removePlus':
      requireApproved(approved);
      return removePlus(req, voter);
    case 'saveEvent':
      requireAdmin(isAdmin);
      return saveEvent(req);
    case 'setPaid':
      requireAdmin(isAdmin);
      upsert('Votes', 'voterId', String(req.target), { paid: !!req.paid });
      return { ok: true };
    case 'adminRemove':
      requireAdmin(isAdmin);
      upsert('Votes', 'voterId', String(req.target), { status: 'out' });
      return { ok: true };
    case 'approve': {
      requireAdmin(isAdmin);
      const patch = { approved: !!req.approved };
      if (req.name) patch.name = String(req.name).trim().slice(0, 40);
      upsert('Members', 'fbId', String(req.target), patch);
      return { ok: true };
    }
    case 'newPoll':
      requireAdmin(isAdmin);
      return newPoll();
    default:
      throw new Error('Unknown action');
  }
}

// Returns the member row. The first login creates a pending row for the organiser to approve.
function getMember(id, name, isAdmin) {
  const found = rows('Members').find(r => String(r.fbId) === id);
  if (found) {
    if (isAdmin && !isTrue(found.approved)) upsert('Members', 'fbId', id, { approved: true });
    return Object.assign({}, found, { approved: isAdmin || isTrue(found.approved) });
  }
  upsert('Members', 'fbId', id, { fbId: id, name: name, approved: isAdmin });
  return { fbId: id, name: name, approved: isAdmin };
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

function state(voter, member, isAdmin, fb) {
  const ev = getEvent();
  const N = limitOf(ev);
  const me = { id: voter, name: member.name || fb.name, approved: isTrue(member.approved), admin: isAdmin };

  if (!me.approved) {
    return { me: me, event: ev ? { title: ev.title, startsAt: ev.startsAt } : null, limit: N };
  }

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
    me: me,
    event: ev,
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
    out.members = rows('Members').map(m => ({ id: String(m.fbId), name: m.name || '', approved: isTrue(m.approved) }));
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
    out.archive = rows('Archive').map(r => ({ archivedAt: r.archivedAt, data: safeParse(r.data) })).reverse();
  }
  return out;
}

// Joining or leaving yourself. Your +1s are not affected by this.
function setSelf(req, voter, member) {
  const votes = rows('Votes');
  const mine = votes.find(v => String(v.voterId) === voter);
  if (req.going) {
    const keepPlace = mine && mine.status === 'going';
    upsert('Votes', 'voterId', voter, {
      voterId: voter,
      name: member.name,
      parent: '',
      status: 'going',
      at: keepPlace ? mine.at : Date.now(),
      lateCancel: mine ? isTrue(mine.lateCancel) : false,
      paid: mine ? isTrue(mine.paid) : false
    });
  } else if (mine && mine.status === 'going') {
    cancelRows([mine], votes, getEvent());
  }
  return { ok: true };
}

// Adds one +1 to the end of the queue. It takes the first free +1 slot.
function addPlus(voter, member) {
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
    name: member.name,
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
  const g = votes.find(v => String(v.voterId) === gid && String(v.parent) === voter && v.status === 'going');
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

function saveEvent(req) {
  const ev = {
    title: req.title || 'Session',
    startsAt: req.startsAt || '',
    location: req.location || '',
    limit: Math.max(1, parseInt(req.limit, 10) || CONFIG.DEFAULT_LIMIT)
  };
  upsert('Settings', 'key', 'event', { key: 'event', value: JSON.stringify(ev) });
  return { ok: true };
}

// Saves the current poll to Archive, then clears the votes. Members and their approval stay.
function newPoll() {
  const ev = getEvent();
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
  if (ev || votes.some(v => v.status)) {
    sheet('Archive').appendRow([
      new Date().toISOString(),
      JSON.stringify({
        event: ev,
        people: people,
        waitlist: lay.waitlist.map(v => ({ name: labelOf(v) }))
      })
    ]);
  }
  const s = sheet('Votes');
  const last = s.getLastRow();
  if (last > 1) s.getRange(2, 1, last - 1, s.getLastColumn()).clearContent();
  if (ev) upsert('Settings', 'key', 'event', { key: 'event', value: JSON.stringify(Object.assign({}, ev, { startsAt: '' })) });
  return { ok: true };
}

// ---------- helpers ----------

function slotOf(voterId) {
  return parseInt(String(voterId).split('-p').pop(), 10);
}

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
  if (!isAdmin) throw new Error('Organiser only.');
}

function requireApproved(approved) {
  if (!approved) throw new Error('The organiser still needs to approve you.');
}

function json(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}
