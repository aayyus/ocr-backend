/**
 * Daily limits, so a handful of people cannot use up what the free services
 * allow: Google's requests per day, and the 5 GB a month this server may send
 * out (every photo passed on to Google counts towards that).
 *
 * A day here is Google's day. Its counts start again at midnight Pacific
 * time, so ours do too, and one clock explains every "used up" message.
 *
 * Counts are kept in memory and copied to the database as they change, so a
 * restart does not hand everyone a fresh allowance.
 */

const ZONE = 'America/Los_Angeles';
const clock = new Intl.DateTimeFormat('en-US', {
  timeZone: ZONE,
  hourCycle: 'h23',
  year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
});
const at = ms => Object.fromEntries(clock.formatToParts(new Date(ms)).map(p => [p.type, p.value]));

/** The day on Google's clock, as 'YYYY-MM-DD'. */
function today(now = Date.now()) {
  const p = at(now);
  return `${p.year}-${p.month}-${p.day}`;
}

/** When the next day starts, in milliseconds. */
function nextReset(now = Date.now()) {
  const p = at(now);
  let t = now - (now % 1000) + (86400 - (Number(p.hour) * 3600 + Number(p.minute) * 60 + Number(p.second))) * 1000;
  // The two days a year the clocks change are 23 or 25 hours long.
  const hour = Number(at(t).hour);
  if (hour === 23) t += 3600000;
  else if (hour === 1) t -= 3600000;
  return t;
}

/** A limit from the environment. Unset or unreadable means the default; 0 means none allowed. */
function setting(name, fallback) {
  const raw = process.env[name];
  const n = raw === undefined || String(raw).trim() === '' ? NaN : Number(raw);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

// each: one person in a day. all: everyone together. Sized for five people.
const LIMITS = {
  photo: { each: setting('PHOTOS_PER_PERSON', 10), all: setting('PHOTOS_PER_DAY', 50) },
  voice: { each: setting('VOICE_PER_PERSON', 30), all: setting('VOICE_PER_DAY', 150) },
  question: { each: setting('QUESTIONS_PER_PERSON', 20), all: setting('QUESTIONS_PER_DAY', 100) },
};
// Counted for everyone together only.
const SHARED = {
  // Google Vision is free for 1,000 pages a month, then charged.
  vision: setting('VISION_PER_DAY', 30),
  // So are Google's place searches, for the Nearby screen.
  places: setting('PLACES_PER_DAY', 30),
};
// 140 MB a day is 4.3 GB in the longest month, which leaves room for
// everything else the server sends.
const DATA_BYTES = setting('DATA_MB_PER_DAY', 140) * 1024 * 1024;
// Sorting a photo and then reading it are two uploads of one photo.
const UPLOADS_PER_PHOTO = 3;
const EVERYONE = '*';

let day = today();
const used = new Map(); // "kind|who" -> count today
const seen = new Map(); // "who|photo id" -> uploads of that photo so far
let db = null;
let warned = 0;
let loaded;
const whenLoaded = new Promise(resolve => { loaded = resolve; });
const started = Date.now();
/** Resolves once today's saved counts have been read. Gives up `ms` after the server started, so a database that stays down never slows a request later on. */
const ready = ms => Promise.race([whenLoaded, new Promise(resolve => setTimeout(resolve, Math.max(0, started + ms - Date.now())).unref())]);
let failing = false;

function roll() {
  const now = today();
  if (now === day) return;
  day = now;
  used.clear();
  seen.clear();
}

const count = (kind, who) => used.get(`${kind}|${who}`) || 0;

function save(kind, who, lower) {
  if (!db) return;
  // The whole count each time: a write that was lost is made good by the next one.
  // Only a give-back may lower what is saved.
  db.execute(
    `INSERT INTO usage_counts (day, who, kind, used) VALUES (?, ?, ?, ?) ON DUPLICATE KEY UPDATE used = ${lower ? 'VALUES(used)' : 'GREATEST(used, VALUES(used))'}`,
    [day, who, kind, count(kind, who)]
  ).then(() => { failing = false; }).catch(err => {
    failing = true;
    // Counting carries on in memory; only a restart would forget it.
    if (Date.now() - warned < 10 * 60 * 1000) return;
    warned = Date.now();
    console.warn('Usage counts are not being saved:', err.code || err.message);
  });
}

function add(kind, who, n) {
  used.set(`${kind}|${who}`, count(kind, who) + n);
  save(kind, who, n < 0);
}

/**
 * Count one photo, voice command or question against the day, for this
 * person and for everyone. Resolves {ok: true}, or {ok: false, kind, scope,
 * max, resetsAt} when a limit is reached, where scope says whose: 'you' or
 * 'everyone'. `id` names a photo, so a second upload of it is not counted.
 */
function take(kind, who, id) {
  roll();
  const limit = LIMITS[kind];
  const photo = id ? `${who}|${id}` : null;
  const uploads = photo ? seen.get(photo) : 0;
  if (uploads && uploads < UPLOADS_PER_PHOTO) {
    seen.set(photo, uploads + 1);
    return { ok: true };
  }
  const refuse = (scope, max) => ({ ok: false, kind, scope, max, resetsAt: nextReset() });
  if (count(kind, who) >= limit.each) return refuse('you', limit.each);
  if (count(kind, EVERYONE) >= limit.all) return refuse('everyone', limit.all);
  // A question is a few kilobytes; photos and voice clips are what fill the day's data.
  if (kind !== 'question' && count('bytes', EVERYONE) >= DATA_BYTES) return refuse('everyone', limit.all);
  add(kind, who, 1);
  add(kind, EVERYONE, 1);
  if (photo) {
    if (seen.size > 5000) seen.clear();
    seen.set(photo, 1);
  }
  return { ok: true, counted: true };
}

/** Undo one take(): the request was answered without Google being asked. */
function giveBack(kind, who, id) {
  roll();
  if (count(kind, who) < 1 || count(kind, EVERYONE) < 1) return; // the day changed in between
  add(kind, who, -1);
  add(kind, EVERYONE, -1);
  if (id) seen.delete(`${who}|${id}`);
}

/** Count one use of something only the whole group has a limit on. False when the day's are gone. */
function spend(kind) {
  roll();
  if (count(kind, EVERYONE) >= SHARED[kind]) return false;
  add(kind, EVERYONE, 1);
  return true;
}

/** A count with no limit of its own here (requests a model has had today), saved and loaded like the rest. */
function tally(kind, who) {
  roll();
  add(kind, who, 1);
}
function tallied(kind, who) {
  roll();
  return count(kind, who);
}

// A device backup can be 900 KB and the app downloads it before every save. Megabytes of
// those replies one account, and all accounts, may be sent in a day.
const BACKUP_BYTES = { each: setting('BACKUP_MB_PER_PERSON', 5) * 1024 * 1024, all: setting('BACKUP_MB_PER_DAY', 15) * 1024 * 1024 };
/** Count a backup download. False when the day's amount is already sent. */
function download(who, bytes) {
  roll();
  if (count('backup', who) >= BACKUP_BYTES.each || count('backup', EVERYONE) >= BACKUP_BYTES.all) return false;
  add('backup', who, bytes);
  add('backup', EVERYONE, bytes);
  return true;
}

/** Count bytes sent on to Google. */
function sent(bytes) {
  roll();
  add('bytes', EVERYONE, bytes);
}

/**
 * Start saving counts to the database, and pick up what was counted today
 * before a restart. Safe to call again: only the first call does anything.
 */
async function attach(pool) {
  if (db) return;
  roll();
  const [rows] = await pool.execute('SELECT who, kind, used FROM usage_counts WHERE day = ?', [day]);
  if (db) return;
  db = pool;
  const sinceStart = new Map(used);
  for (const row of rows) {
    const key = `${row.kind}|${row.who}`;
    used.set(key, Number(row.used) + (sinceStart.get(key) || 0));
  }
  // What was counted before the database was ready has not been saved yet.
  for (const [key, n] of sinceStart) {
    const cut = key.indexOf('|');
    save(key.slice(0, cut), key.slice(cut + 1));
  }
  loaded();
  pool.execute('DELETE FROM usage_counts WHERE day < ?', [today(Date.now() - 40 * 86400000)]).catch(() => {});
}

/** Today's totals for everyone, for the health check. No names. */
function status() {
  roll();
  const of = kind => ({ used: count(kind, EVERYONE), max: LIMITS[kind].all, each: LIMITS[kind].each });
  return {
    resetsAt: new Date(nextReset()).toISOString(),
    photos: of('photo'),
    voice: of('voice'),
    questions: of('question'),
    dataMB: { used: Math.round(count('bytes', EVERYONE) / 1048576), max: Math.round(DATA_BYTES / 1048576) },
    saved: Boolean(db) && !failing,
  };
}

module.exports = { take, giveBack, spend, sent, tally, tallied, download, attach, ready, status, today, nextReset, LIMITS };
