/**
 * Selector channels (issue #34): standing rooms that always have music.
 *
 * Each channel is a playlist of Creative Commons tracks around one tempo
 * (made by tools/music/publish.mjs, copied here by `deploy.sh music`):
 *   <dir>/channels.json   { channels: [{ id, name, bpm, seconds, tracks: [{ file, sec, bpm }],
 *                                        daily?: { at, minutes, tz }, set?: { tracks }, setOnly? }] }
 *   <dir>/<file>          the Opus files, served at /music/<file>
 *   <dir>/credits.html    who made what, served at /music/credits.html
 *
 * A channel never stops and never starts: what plays is worked out from the
 * clock (the playlist loops from EPOCH), so everyone who joins hears the
 * same moment of the same track. A resident with a daily slot plays its
 * set during the slot instead, from the start of a track (the first, or
 * where yesterday's slot stopped when the set is longer than the slot)
 * (cut off at the end; phones switch with the next 'room' message). A
 * `setOnly` resident plays only during its set; outside it, its name is an
 * ordinary room (anyone can open it and host). Nothing runs while nobody listens: the
 * phones in the room fetch the audio themselves, and the server only says
 * which file and where in it. The room's tempo is the track's known BPM.
 *
 * The hourly room (issue #37): channels.json's `hourly` list
 *   [{ id, name, story, seconds, tracks }]
 * takes turns, one per clock hour (from EPOCH, in list order), as a public
 * room anyone can join. At the end of its hour the room closes (index.js
 * sends its dancers back to solo) and the next one opens; outside its hour
 * a name is reserved, not an ordinary room. Each time a channel comes round
 * it carries on about an hour further into its playlist.
 */
import { readFileSync, statSync, createReadStream, existsSync } from 'node:fs';
import { join, normalize, extname, sep } from 'node:path';

const EPOCH = Date.UTC(2026, 0, 1);
const HOUR_MS = 3_600_000;
const TYPES = { '.opus': 'audio/ogg', '.ogg': 'audio/ogg', '.html': 'text/html; charset=utf-8', '.json': 'application/json' };

export class Channels {
  /** dir: where channels.json and the music are; missing → no channels. */
  constructor(dir, { log = () => {} } = {}) {
    this.dir = dir;
    this.list = [];
    this.hourly = [];
    try {
      const file = join(dir, 'channels.json');
      if (existsSync(file)) {
        const conf = JSON.parse(readFileSync(file, 'utf8'));
        this.hourly = (conf.hourly ?? [])
          .filter((c) => c.tracks?.length)
          .map((c) => ({ ...c, ms: c.tracks.reduce((a, t) => a + t.sec * 1000, 0) }))
          .filter((c) => c.ms > 0);
        this.list = (conf.channels ?? [])
          .filter((c) => c.tracks?.length && c.seconds > 0)
          .map((c) => ({
            ...c,
            ms: c.tracks.reduce((a, t) => a + t.sec * 1000, 0),
            setMs: c.set?.tracks?.length ? c.set.tracks.reduce((a, t) => a + t.sec * 1000, 0) : 0,
          }));
      }
    } catch (e) { log(`channels: can't read ${dir}/channels.json (${e.message})`); }
    this.byId = new Map(this.list.map((c) => [c.id, c])); // the residents
    this.hourlyById = new Map(this.hourly.map((c) => [c.id, c]));
    if (this.list.length) log(`channels: ${this.list.map((c) => `${c.id} (${c.tracks.length})`).join(', ')}`);
    if (this.hourly.length) log(`hourly room: ${this.hourly.map((c) => `${c.id} (${c.tracks.length})`).join(', ')}`);
  }

  /**
   * The hourly room on at time t: { c, start, end, round } (round: how
   * many times this channel came round before), or null without any.
   */
  hourlyAt(t = Date.now()) {
    const n = this.hourly.length;
    if (!n) return null;
    const h = Math.floor((t - EPOCH) / HOUR_MS);
    const start = EPOCH + h * HOUR_MS;
    return { c: this.hourly[((h % n) + n) % n], start, end: start + HOUR_MS, round: Math.floor(h / n) };
  }

  /** The hourly room's name at time t, or null. */
  hourlyRoom(t = Date.now()) {
    return this.hourlyAt(t)?.c.id ?? null;
  }

  /** Is `id` an hourly room's name that isn't on at time t (so no one may open it)? */
  reserved(id, t = Date.now()) {
    return this.hourlyById.has(id) && this.hourlyRoom(t) !== id;
  }

  /**
   * Is `id` a music room at time t? A `setOnly` resident is one only during
   * its daily set; the rest of the day its name is an ordinary room.
   */
  has(id, t = Date.now()) {
    if (this.hourlyById.has(id)) return this.hourlyRoom(t) === id;
    const c = this.byId.get(id);
    return !!c && (!c.setOnly || this.slotAt(c, t) != null);
  }

  /**
   * What channel `id` plays at time t (ms): { track, start, end, next } with
   * start/end as wall-clock ms, or null for an unknown channel.
   */
  at(id, t = Date.now()) {
    if (this.hourlyById.has(id)) {
      const on = this.hourlyAt(t);
      if (on.c.id !== id) return null;
      // Each time round, start about an hour further into the playlist.
      const list = on.c.tracks;
      const step = Math.max(1, Math.round(HOUR_MS / (on.c.ms / list.length)));
      const i = ((on.round * step) % list.length + list.length) % list.length;
      return { ...playing([...list.slice(i), ...list.slice(0, i)], on.c.ms, on.start, t), closes: on.end };
    }
    const c = this.byId.get(id);
    if (!c) return null;
    const slot = c.setMs ? this.slotAt(c, t) : null;
    const [tracks, ms, from] = slot != null ? [this.setFor(c, slot), c.setMs, slot] : [c.tracks, c.ms, EPOCH];
    return { ...playing(tracks, ms, from, t), set: slot != null };
  }

  /**
   * The set's tracks for the slot that starts at `slot`. A set longer than
   * its slot carries on each day where the day before stopped (whole
   * tracks: about a slot's worth further on), so every track comes round;
   * a shorter one plays from the top.
   */
  setFor(c, slot) {
    const list = c.set.tracks;
    const slotMs = c.daily.minutes * 60_000;
    if (c.setMs <= slotMs) return list;
    const step = Math.max(1, Math.round(slotMs / (c.setMs / list.length)));
    const day = Math.floor((slot - EPOCH) / 86_400_000);
    const i = ((day * step) % list.length + list.length) % list.length;
    return [...list.slice(i), ...list.slice(0, i)];
  }

  /** When channel c's daily set that's on at time t started (ms), or null. */
  slotAt(c, t) {
    for (const { start } of slots(c.daily, t, 2)) if (start <= t && t < start + c.daily.minutes * 60_000) return start;
    return null;
  }

  /**
   * The room's music, as the 'room' message carries it: the channel's name,
   * what to play, from where, and the track's credit for the now-playing
   * strip (issue #38: here we know the track, and CC BY asks for credit).
   */
  music(id, t = Date.now()) {
    const c = this.byId.get(id) ?? this.hourlyById.get(id);
    const now = this.at(id, t);
    if (!c || !now) return null;
    return {
      ...(now.closes ? { closes: now.closes } : {}), // the hourly room: when it closes
      label: c.name,
      channel: id,
      bpm: now.track.bpm,
      src: `/music/${now.track.file}`,
      start: now.start,
      sec: now.track.sec,
      next: `/music/${now.next.file}`,
      ...(now.track.title ? { credit: credit(now.track) } : {}),
      now: t, // the server's clock, so phones can line up with it
    };
  }

  /**
   * For the lobby: the hourly room (public: true, closes: ms) first, then
   * every resident playing now, with its name and tempo.
   */
  lobby(t = Date.now()) {
    const on = this.hourlyAt(t);
    return [
      ...(on ? [{ name: on.c.id, title: on.c.name, bpm: this.at(on.c.id, t).track.bpm, public: true, closes: on.end }] : []),
      ...this.list.filter((c) => this.has(c.id, t)).map((c) => ({ name: c.id, title: c.name, bpm: this.at(c.id, t).track.bpm })),
    ];
  }

  /**
   * Resident DJ sets: each channel with a `daily` slot ({ at: 'HH:MM',
   * minutes, tz }) gets an approved booking every day, made here rather
   * than at /schedule. The room plays the whole day; the set is the time
   * it's on the schedule. → the next `count` sets that haven't ended,
   * shaped like a booking (src/net/schedule.js), soonest first.
   */
  residentSets(now = Date.now(), count = 2) {
    const out = [];
    for (const c of this.list) {
      const d = c.daily;
      const sets = [];
      for (const { start, date } of slots(d, now, count + 2)) {
        if (sets.length >= count || start + d.minutes * 60_000 <= now) continue;
        sets.push({
          id: `${c.id}-${date}`, status: 'approved', resident: true, daily: true,
          dj: c.name, room: c.id, start, minutes: d.minutes,
          setInfo: c.setInfo ?? c.story ?? '', bio: c.bio ?? '', link: '', booth: false,
        });
      }
      out.push(...sets);
    }
    return out.sort((a, b) => a.start - b.start);
  }

  /**
   * GET/HEAD /music/<file>: the audio (with Range, so phones can start in
   * the middle) and the credits page. True if handled.
   */
  handle(req, res) {
    const url = new URL(req.url, 'http://x');
    if (!url.pathname.startsWith('/music/')) return false;
    const cors = { 'Access-Control-Allow-Origin': '*', 'Access-Control-Expose-Headers': 'Content-Length, Content-Range, Accept-Ranges' };
    if (req.method === 'OPTIONS') { res.writeHead(204, { ...cors, 'Access-Control-Allow-Headers': 'Range' }); res.end(); return true; }
    if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405, cors); res.end(); return true; }
    let rel;
    try { rel = decodeURIComponent(url.pathname.slice('/music/'.length)); } catch { rel = ''; }
    const file = normalize(join(this.dir, rel));
    const type = TYPES[extname(file).toLowerCase()];
    // Only music and the credits page, only inside the music folder.
    if (!rel || !type || rel === 'channels.json' || !file.startsWith(normalize(this.dir) + sep) || !existsSync(file)) {
      res.writeHead(404, cors); res.end(); return true;
    }
    const size = statSync(file).size;
    const head = { ...cors, 'Content-Type': type, 'Accept-Ranges': 'bytes', 'Cache-Control': 'public, max-age=86400' };
    const m = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range ?? '');
    if (m && (m[1] || m[2])) {
      let a = m[1] ? Number(m[1]) : size - Number(m[2]);
      let b = m[1] && m[2] ? Number(m[2]) : size - 1;
      a = Math.max(0, a); b = Math.min(size - 1, b);
      if (a > b) { res.writeHead(416, { ...head, 'Content-Range': `bytes */${size}` }); res.end(); return true; }
      res.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${b}/${size}`, 'Content-Length': b - a + 1 });
      if (req.method === 'HEAD') res.end(); else createReadStream(file, { start: a, end: b }).pipe(res);
      return true;
    }
    res.writeHead(200, { ...head, 'Content-Length': size });
    if (req.method === 'HEAD') res.end(); else createReadStream(file).pipe(res);
    return true;
  }
}

/** A track's credit: title, artist, featuring, licence and its ccMixter page. */
function credit(t) {
  const c = { title: t.title, artist: t.artist ?? '' };
  for (const k of ['feat', 'licence', 'licenceUrl', 'page']) if (t[k]) c[k] = t[k];
  return c;
}

/**
 * A looping playlist (tracks, ms long in all) that started at `from`: the
 * track playing at time t → { track, start, end, next } (wall-clock ms).
 */
function playing(tracks, ms, from, t) {
  let start = t - ((t - from) % ms + ms) % ms;
  for (let i = 0; ; i++) {
    const track = tracks[i % tracks.length];
    const end = start + track.sec * 1000;
    if (end > t) return { track, start, end, next: tracks[(i + 1) % tracks.length] };
    start = end;
  }
}

/**
 * A daily slot's starts, from yesterday's (it may still run past midnight):
 * n of them, as [{ start (ms), date ('YYYY-MM-DD' in its time zone) }].
 * Nothing for a missing or broken slot.
 */
function slots(daily, now, n) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(daily?.at ?? '');
  if (!m || !(daily.minutes > 0)) return [];
  const tz = daily.tz || 'UTC';
  const today = localDate(now, tz);
  return Array.from({ length: n }, (_, i) => {
    const d = today.d - 1 + i;
    return {
      start: zonedMs(today.y, today.mo, d, Number(m[1]), Number(m[2]), tz),
      date: new Date(Date.UTC(today.y, today.mo - 1, d)).toISOString().slice(0, 10),
    };
  });
}

/** The calendar date at time t in time zone tz → { y, mo, d }. */
function localDate(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: 'numeric', day: 'numeric' })
    .formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]));
  return { y: p.year, mo: p.month, d: p.day };
}

/** How far tz is ahead of UTC at time t, in ms. */
function offsetMs(t, tz) {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-US', { timeZone: tz, hourCycle: 'h23', year: 'numeric', month: 'numeric', day: 'numeric', hour: 'numeric', minute: 'numeric', second: 'numeric' })
    .formatToParts(new Date(t)).map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(t / 1000) * 1000;
}

/** Wall-clock y-mo-d h:mi in tz → ms since the epoch (days may overflow, like Date.UTC). */
function zonedMs(y, mo, d, h, mi, tz) {
  const guess = Date.UTC(y, mo - 1, d, h, mi);
  const first = guess - offsetMs(guess, tz);
  return guess - offsetMs(first, tz); // again, in case the offset changes in between (summer time)
}
