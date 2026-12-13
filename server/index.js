/**
 * Dance-analysis server + dance rooms + guests.
 *
 * Ingests raw PoseFrames from clients over WebSocket (binary frames in the
 * exact serialize format the app already uses), relays frames between the
 * members of a dance room, hears the tempo of the music each dancer plays
 * or hears (beat numbers only), brings AI dancers into a dancer's space
 * when there is music (and, only when RECORD_DIR is
 * set, records sessions into the dance library), and periodically forms
 * opinions:
 *
 *   → { type: 'welcome', id }                     on connect (+ keys: true where dance keys work, see keys.js and 'ai-key')
 *   → { type: 'rooms', rooms }                    lobby: open rooms to pick from
 *   → { type: 'joined', room, created, host }     after a join (host: you can play music)
 *   → { type: 'room', name, bpm, members, host, music, booth }   who's in your room; bpm: its music's
 *                                                 (0: none or not heard yet); members[].dancing:
 *                                                 their frames are arriving;
 *                                                 host = the host's id, music = { label } while playing,
 *                                                 booth: draw the host at the back while music plays
 *   → { type: 'rtc', from, data }                 WebRTC signalling for room music (host ↔ member)
 *   → { type: 'tempo', bpm, confidence }          the tempo of the music you dance to: the room's,
 *                                                 or alone, what you play (0: no music heard)
 *   → { type: 'guests', ai, library, target }     the AI dancers in your space
 *   → { type: 'schedule', bookings }              approved DJ sets (see schedule.js)
 *   → { type: 'booked', booking, token }          your request is in, waiting for approval
 *   → { type: 'mine', bookings }                  your own requests, with status
 *   → { type: 'cancelled', id }                   your booking was cancelled
 *   → { type: 'waiting', bookings }               admin only: requests to approve
 *   → { type: 'live-rooms', rooms }               admin only: open rooms, dancers, music
 *   → { type: 'stats', days, online }             admin only: daily visit totals (see stats.js)
 *
 * OBS streaming (whip.js): POST /whip on the same port takes a DJ's WebRTC
 * offer; the server then plays that audio to the room itself ('room'
 * messages carry music { label, live: true }, and 'rtc' offers come from
 * 'live:<room>'). The room's host can't play anything else meanwhile and
 * stopping from their phone ends the stream.
 *
 * Music channels (channels.js): standing rooms named after a channel id,
 * always listed in 'rooms' (with channel: true, title, bpm), with no host.
 * Their 'room' messages carry music { label, channel, bpm, src, start, sec,
 * next, credit, now }: the phones fetch src (GET /music/… on this port) and play it
 * from (their clock lined up with now) - start. The room's tempo is bpm.
 * credit = { title, artist, feat?, licence, licenceUrl, page }: the
 * now-playing strip under the buttons (issue #38).
 *   → { type: 'music-stopped' }                   host: an admin stopped your room's music
 * The hourly room (issue #37) is a public channel: listed for everyone
 * (with public: true and closes: ms), its music carries closes too, and at
 * the end of its hour everyone in it goes back to solo (the phone: to the
 * main menu, to pick another room):
 *   → { type: 'room-ended', reason: 'hour', title }
 *   → { type: 'room-ended' }                      an admin closed your room (you're solo now)
 *   → { type: 'error', error, for }               e.g. for: 'book' — why it was refused
 *
 *   ← { type: 'join', room, hostKey, bookingToken, tab }   enter a room (creates it; see Rooms);
 *                                                 tab: this browser tab's id, so a reconnect replaces
 *                                                 its old connection instead of leaving a ghost
 *   ← { type: 'leave' }                           back to solo
 *   ← { type: 'guests', ai, aspect, variation }   how many AI dancers I want (only with music)
 *   ← { type: 'room-music', on, label }           host: music to the room started/stopped
 *   ← { type: 'booth', on }                       host: share your booth (the DJ at the back) or not
 *   ← { type: 'room-credit', text }               host: what's playing, typed by the DJ (optional, #38);
 *                                                 rides along as music.credit = { text } while music plays
 *   ← { type: 'rtc', to, data }                   WebRTC signalling, relayed host ↔ member only
 *   ← { type: 'music', t0, hz, e }                onset envelope (beat numbers, never sound) of the
 *                                                 music this phone plays or hears: the room's, or
 *                                                 alone, its own (Play music without a room)
 *   ← { type: 'label', clickBpm }                 dance-lab ground truth
 *   ← { type: 'watch' }                           become a spectator (dance floor)
 *   ← { type: 'book', dj, start, minutes, setInfo, bio, link }   book a DJ set (/schedule)
 *   ← { type: 'cancel', id, token }               cancel one of your bookings
 *   ← { type: 'mine', tokens }                    follow your own bookings ({ id: token })
 *   ← { type: 'admin', key }                      sign in to approve bookings
 *   ← { type: 'invite', key }                     the invite link's key: see and join the private
 *                                                 resident rooms (otherwise hidden from rooms,
 *                                                 schedule and floor; joining them is refused)
 *   ← { type: 'approve' | 'reject', id }          admin: decide on a request
 *   ← { type: 'visit', page, ref, phone }         a page was opened (counted, nothing kept about who)
 *   ← { type: 'stats' }                           admin: send the visit totals again
 *   ← { type: 'stop-music', room }                admin: stop a room's music, no more until it closes
 *   ← { type: 'end-room', room }                  admin: send everyone in a room back to solo
 *
 * Guests. With music, "AI dancers" fill the empty seats in someone's space:
 * built from the dance library (library.js + aiDancer.js), a recorded
 * person retimed to the music's beat, as busy as you, with moves borrowed
 * from a similar dancer, streamed as PoseFrames under an `ai-<slot>-<id>`
 * dancer id. Without music the phone fills them with delayed-yous itself.
 *
 * Spectators (the big-screen dance floor, floor.html) send no frames; they
 * receive every dancer's frames as relay envelopes plus:
 *   → { type: 'floor', dancers, rooms }           everyone online + per-room tempo
 *
 * Text frames are JSON control messages. Binary frames are PoseFrames from
 * the client; binary frames to the client are relay envelopes
 * ([id][PoseFrame], see src/net/envelope.js) carrying other dancers' poses.
 */
import { createServer } from 'node:http';
import { WebSocketServer } from 'ws';
import { randomUUID, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { deserializePoseFrame, serializePoseFrame } from '../src/pose/poseFormat.js';
import { encodeEnvelope } from '../src/net/envelope.js';
import { Rooms } from './rooms.js';
import { Library } from './library.js';
import { AiDancer, CALM_ENERGY } from './aiDancer.js';
import { SessionRecorder } from './recorder.js';
import { Keys, EXPIRY_DAYS } from './keys.js';
import { StyleWindow, energyOf } from './style.js';
import { EnvelopeTempo } from './tempo.js';
import { Schedule } from './schedule.js';
import { Stats } from './stats.js';
import { WhipIngest } from './whip.js';
import { Channels } from './channels.js';
import { normalizeRoomName } from '../src/net/roomNames.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const MAX_GUESTS = 3;
const ACTIVE_MS = 6000;         // "dancing" = a frame arrived this recently
const ENDED_ROOM_MS = 60 * 60_000; // an ended room's name stays closed this long
const CLIP_TRIM_END_MS = 4000;  // Record button: cut off the end of each clip
const AI_TICK_MS = 33;          // AI dancers stream at ~30 fps
const AI_REFRESH_MS = 120_000;  // an AI dancer moves on to a fresh base clip this often
const MAX_BOOKINGS_PER_SESSION = 10;
const MAX_ADMIN_TRIES = 5;
const MAX_RTC_BYTES = 16_000; // one SDP or ICE candidate
const BEAT_MS = 4000;         // a phone's music envelope counts this long after its last batch
const HEARTBEAT_MS = 15_000;  // ping every connection; one that misses a whole round is dropped
const QUIET_MS = 3000;        // a rejoining tab replaces its old connection if that one went quiet

/**
 * A secret kept in server/data/, created on first start (deploy.sh leaves
 * data/ alone): the admin key that approves DJ bookings (ADMIN_KEY,
 * `deploy.sh admin` prints the link) and the invite key that shows the
 * private resident rooms (INVITE_KEY, `deploy.sh invite`).
 */
function loadAdminKey(file, log, env = 'ADMIN_KEY') {
  if (process.env[env]) return process.env[env];
  try { return readFileSync(file, 'utf8').trim(); } catch { /* first start */ }
  const key = randomBytes(18).toString('base64url');
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, `${key}\n`, { mode: 0o600 });
    log(`${env === 'ADMIN_KEY' ? 'admin' : 'invite'} key created in ${file}`);
  } catch (e) {
    log(`could not save ${file} (${e.message}) — ${env === 'ADMIN_KEY' ? 'booking approval is off' : 'the private rooms stay hidden'}`);
    return null;
  }
  return key;
}

export function startServer({
  port = 8901,
  scanIntervalMs = 2000,
  heartbeatMs = HEARTBEAT_MS,
  // Nothing a dancer does is kept by default (see /privacy/). RECORD_DIR=dir
  // records sessions (frames + tempo + what they chose to share) as library
  // material — for your own test sessions; the public server leaves it unset.
  recordDir = process.env.RECORD_DIR && process.env.RECORD_DIR !== '0' ? process.env.RECORD_DIR : null,
  // With recording on: false = a whole session is one recording, from
  // connecting to leaving (lab, harvest). true = nothing is recorded until
  // the dancer presses Record; each Record → Stop is one clip (dance-home.sh).
  recordButton = process.env.RECORD_BUTTON === '1',
  // Dance keys (keys.js): a dancer who agrees gets a key, and with it a
  // Record button; their clips are kept under the key, apart from the dance
  // library, until they delete them or 30 days pass without the key being
  // used. KEYS_DIR=0 turns it off (then nobody can record here).
  keysDir = process.env.KEYS_DIR === '0' ? null : (process.env.KEYS_DIR || join(HERE, 'data', 'keys')),
  // The dance library behind AI dancers: a Library, null = load the
  // default one (recordings, recordings_web, library/sessions), false = none.
  library = null,
  // DJ bookings (JSON file). SCHEDULE_FILE=0 keeps them in memory only.
  scheduleFile = process.env.SCHEDULE_FILE === '0' ? null : (process.env.SCHEDULE_FILE || join(HERE, 'data', 'schedule.json')),
  // Daily visit totals (stats.js). STATS_FILE=0 keeps them in memory only.
  statsFile = process.env.STATS_FILE === '0' ? null : (process.env.STATS_FILE || join(HERE, 'data', 'stats.json')),
  // OBS streaming (whip.js): UDP port range, and the public IP behind 1:1 NAT.
  whipPorts = process.env.WHIP_PORTS || '50000-50999',
  whipPublicIp = process.env.WHIP_PUBLIC_IP || null,
  // Home studio (dance-home.sh): a standing room with its own OBS stream
  // key. OBS streams into it whether or not anyone is there yet, and it has
  // no host, so every phone that joins hears the stream. { room, key } or null.
  home = process.env.HOME_ROOM && process.env.HOME_KEY ? { room: process.env.HOME_ROOM, key: process.env.HOME_KEY } : null,
  // Approves DJ bookings; null = read or create server/data/admin-key.
  adminKey = null,
  // Shows the private resident rooms (Free Mixter Mix, DJ Ilkins Mix): only
  // phones that sent it see them and may join; null = server/data/invite-key.
  inviteKey = null,
  // Music channels (channels.js): a folder with channels.json and the music;
  // MUSIC_DIR=0 (or a folder without channels.json) means no channels.
  musicDir = process.env.MUSIC_DIR === '0' ? null : (process.env.MUSIC_DIR || join(HERE, 'music')),
  log = console.log,
} = {}) {
  // One HTTP server: WebSocket upgrades for the app, plain HTTP for WHIP.
  const http = createServer((req, res) => { if (!whip.handle(req, res) && !channels.handle(req, res)) { res.writeHead(404); res.end(); } });
  const wss = new WebSocketServer({ server: http });
  http.listen(port);
  const sessions = new Map(); // id -> session (see connection handler)
  const rooms = new Rooms();
  const schedule = new Schedule(scheduleFile, { log });
  const stats = new Stats(statsFile, { log });
  const statsMsg = () => ({ type: 'stats', days: stats.recent(14), online: sessions.size });
  const theAdminKey = adminKey ?? loadAdminKey(join(HERE, 'data', 'admin-key'), log);
  const sameKey = (k, key) => {
    if (!key || typeof k !== 'string') return false;
    const a = Buffer.from(k);
    const b = Buffer.from(key);
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const isAdminKey = (k) => sameKey(k, theAdminKey);
  const theInviteKey = inviteKey ?? loadAdminKey(join(HERE, 'data', 'invite-key'), log, 'INVITE_KEY');
  // Private rooms: every resident's room name, playing or not. A session
  // sees and joins them only after sending the invite key (admins too).
  const isPrivate = (name) => channels.byId.has(name);
  const invited = (s) => s.invited || s.admin;
  const keys = keysDir ? new Keys(keysDir, { log }) : null;
  const purgeKeys = () => keys?.purge(new Set([...sessions.values()].map((x) => x.key).filter(Boolean)));
  purgeKeys();
  const keysTimer = setInterval(purgeKeys, 6 * 60 * 60 * 1000);
  keysTimer.unref?.();
  const lib = library === false ? null : (library ?? new Library({ log }).load());
  const now = () => performance.now();
  const homeRoom = home?.key ? normalizeRoomName(home.room) : null;
  const channels = new Channels(musicDir ?? '', { log });
  // Resident DJs: each channel with a daily slot is on the schedule every day.
  schedule.residents = (t) => channels.residentSets(t);
  // The hourly room's names can't be booked either.
  schedule.reservedName = (name) => (channels.hourlyById.has(name) ? channels.hourlyById.get(name).name : null);
  schedule.prune();

  const send = (s, msg) => {
    if (s.ws.readyState === s.ws.OPEN) s.ws.send(JSON.stringify(msg));
  };
  const sendFrame = (s, dancerId, buf) => {
    if (s.ws.readyState === s.ws.OPEN) s.ws.send(encodeEnvelope(dancerId, new Uint8Array(buf)), { binary: true });
  };

  const heard = (s) => {
    const st = s.beat.state;
    return now() - s.beatAt < BEAT_MS && st.bpm > 0 && st.confidence >= 0.3 ? st : null;
  };
  /**
   * The tempo of a room's music: every phone playing it (the host, each
   * listener) measures what it plays; the clearest reading wins.
   */
  const roomMusicBeat = (name) => {
    if (!name || !musicOf(name)) return null;
    // A channel knows its tempo: the track's BPM, no need to listen.
    if (channels.has(name)) return { bpm: musicOf(name).bpm, confidence: 1 };
    let best = null;
    for (const m of rooms.members(name)) {
      const st = heard(m);
      if (st && (!best || st.confidence > best.confidence)) best = st;
    }
    return best;
  };
  /**
   * The music this dancer dances to, if we can tell its tempo: in a room,
   * the room's; alone, whatever they play for themselves (Play music).
   * There is no tempo from movement: AI dancers follow the music, and
   * without music the guests are delayed-yous (on the phone).
   */
  const musicBeat = (s) => (s.room ? roomMusicBeat(s.room) : heard(s));
  const targetBpm = (s) => musicBeat(s)?.bpm ?? 0;
  const roomBpm = (name) => roomMusicBeat(name)?.bpm ?? 0;
  const dancing = (s) => !s.watching && s.lastFrameAt > 0 && now() - s.lastFrameAt < ACTIVE_MS;

  // Room host: the one member who can play music to the room. During a
  // booked set it is the DJ (whoever holds the booking's token); otherwise
  // the room's creator (see Rooms.createdBy).
  const isHost = (s, name = s.room) => {
    if (!name || s.room !== name) return false;
    if (name === homeRoom) return false; // the home studio's music comes from OBS only
    if (channels.has(name)) return false; // a channel plays by itself
    const dj = schedule.djToken(name);
    return dj ? s.bookingToken === dj : rooms.createdBy(s, name);
  };
  const hostOf = (name) => rooms.members(name).find((m) => isHost(m, name)) ?? null;
  const roomMusic = new Map(); // room name -> { label } while its host plays music
  const roomCredit = new Map(); // room name -> what the DJ says is playing (optional, #38)
  const musicOf = (name) => {
    if (channels.has(name)) return silenced.has(name) ? null : channels.music(name);
    const live = whip.liveIn(name);
    if (live) return live; // an OBS stream beats anything the host's phone plays
    const m = roomMusic.get(name);
    if (m && !hostOf(name)) { roomMusic.delete(name); roomCredit.delete(name); } // host left: the music stopped with them
    return roomMusic.get(name) ?? null;
  };
  // The room's music with the DJ's own now-playing line, if they typed one.
  const musicWithCredit = (name) => {
    const m = musicOf(name);
    const text = roomCredit.get(name);
    return m && !m.channel && text ? { ...m, credit: { text } } : m;
  };
  // Share your booth: while the host plays music, the others see them small
  // at the back of their room (src/avatar/booth.js). On unless the host
  // switched it off — in the ☰ menu, or when booking the set.
  const boothPref = new Map(); // room name -> what its host last chose
  const boothOf = (name) => boothPref.get(name) ?? (schedule.current(name)?.booth !== false);
  // DJs stream from OBS with a key: a booking token (the booked DJ) or the
  // host key of a room shared from a computer (shown in its music sheet).
  const whip = new WhipIngest({
    log,
    ports: whipPorts,
    publicIp: whipPublicIp,
    resolveKey: (key) => {
      if (homeRoom && key === home.key) return homeRoom;
      const booked = schedule.roomForToken(key);
      if (booked) return silenced.has(booked) ? null : booked;
      // A room's creator — unless a booked DJ has the room right now.
      for (const name of rooms.names) if (name !== homeRoom && !channels.has(name) && rooms.hostKeys.get(name) === key) return silenced.has(name) || schedule.djToken(name) ? null : name;
      return null;
    },
    send: (sid, msg) => { const s = sessions.get(sid); if (s) send(s, msg); },
    onStart: (name) => { roomMusic.delete(name); stats.count('music'); if (rooms.members(name).length) { broadcastRoom(name); broadcastLiveRooms(); } },
    onStop: (name) => { if (rooms.members(name).length) { broadcastRoom(name); broadcastLiveRooms(); } },
  });
  // Everyone in the room but its host listens to the live stream.
  const syncLive = (name) => whip.sync(name, rooms.members(name).filter((m) => !isHost(m, name)).map((m) => m.id));
  // Acting on reports (see /terms/): an admin can silence a room (no music
  // until it closes) or end it (everyone back to solo; the name stays
  // closed for ENDED_ROOM_MS so it can't simply be reopened).
  // The hourly room closes at the end of its hour: everyone in it back to
  // solo (the scan checks; see hourlyTick).
  let hourlyOn = channels.hourlyRoom();
  const hourlyTick = (t = Date.now()) => {
    const on = channels.hourlyRoom(t);
    if (on === hourlyOn) return;
    const old = hourlyOn;
    hourlyOn = on;
    const members = old ? rooms.members(old) : [];
    if (members.length) {
      const title = channels.hourlyById.get(old)?.name ?? old;
      for (const m of members) {
        rooms.leave(m);
        send(m, { type: 'room-ended', reason: 'hour', title });
      }
      log(`⏱ hourly room ${old} closed (${members.length} dancing), ${on} opens`);
    }
    if (old) silenced.delete(old);
    broadcastLobby();
  };
  const silenced = new Set();   // room names
  const endedRooms = new Map(); // room name -> closed until (ms)
  const roomClosed = (name) => (endedRooms.get(name) ?? 0) > Date.now();

  // Lobby: every open room with how many are dancing and its tempo, so the
  // start screen can list rooms to join. Sent to everyone on connect, on
  // every scan, and immediately when any room's membership changes.
  // Music channels are always listed, open or not: the hourly room for
  // everyone, the private ones (the residents') only for invited sessions.
  const lobby = (open = false) => ({
    type: 'rooms',
    rooms: [
      ...rooms.names
        .filter((name) => !channels.has(name) && (open || !isPrivate(name)))
        .map((name) => ({ name, dancers: rooms.members(name).length, bpm: roomBpm(name) }))
        .sort((a, b) => b.dancers - a.dancers || a.name.localeCompare(b.name)),
      ...channels.lobby().filter((c) => open || c.public)
        .map((c) => ({ ...c, channel: true, dancers: rooms.members(c.name).length, bpm: silenced.has(c.name) ? 0 : c.bpm })),
    ],
  });
  const lobbyFor = (s) => lobby(invited(s));
  const broadcastLobby = () => {
    const msgs = {};
    for (const s of sessions.values()) { const o = invited(s); send(s, (msgs[o] ??= lobby(o))); }
    broadcastFloor();
    broadcastLiveRooms();
  };

  // Admin: every open room with its dancers and music, to act on reports.
  const liveRooms = () => ({
    type: 'live-rooms',
    rooms: rooms.names.map((name) => ({
      name,
      dancers: rooms.members(name).length,
      music: musicOf(name)?.label ?? null,
      silenced: silenced.has(name),
      live: !!whip.liveIn(name),
    })),
  });
  const broadcastLiveRooms = () => {
    let msg = null;
    for (const s of sessions.values()) if (s.admin) send(s, (msg ??= liveRooms()));
  };

  // DJ schedule: everyone gets the list on connect and whenever it changes
  // (a booking, a cancellation, a set ending — checked on every scan).
  // Approved sets go to everyone; each DJ also follows their own requests
  // (any status), and signed-in admins get the queue waiting for approval.
  // The residents' daily sets are private: only invited sessions get them.
  const scheduleMsg = (open = false) => ({ type: 'schedule', bookings: schedule.list().filter((b) => open || !b.resident) });
  const scheduleFor = (s) => scheduleMsg(invited(s));
  const broadcastSchedule = () => {
    const msgs = {};
    let waiting = null;
    for (const s of sessions.values()) {
      const o = invited(s);
      send(s, (msgs[o] ??= scheduleMsg(o)));
      if (s.myBookings) send(s, { type: 'mine', bookings: schedule.mine(s.myBookings) });
      if (s.admin) send(s, (waiting ??= { type: 'waiting', bookings: schedule.waiting() }));
    }
  };

  // Dance floor: what a spectator screen shows — every dancer (with room)
  // and every room with its music's tempo. Sent to watchers with every
  // lobby update.
  const dancersOnline = () => [...sessions.values()].filter((s) => !s.watching);
  const floor = (open = false) => ({
    type: 'floor',
    dancers: dancersOnline().filter((d) => open || !isPrivate(d.room)).map((d) => ({ id: d.id, room: d.room })),
    rooms: rooms.names.filter((name) => open || !isPrivate(name)).map((name) => {
      const bpm = roomBpm(name);
      return { name, dancers: rooms.members(name).length, bpm };
    }),
  });
  const broadcastFloor = () => {
    const msgs = {};
    for (const s of sessions.values()) {
      if (s.watching) { const o = invited(s); send(s, (msgs[o] ??= floor(o))); }
    }
  };

  // Room opinion: membership, host, music and the music's tempo.
  // Sent on every scan and immediately when membership changes.
  const broadcastRoom = (name) => {
    const members = rooms.members(name);
    syncLive(name);
    if (!members.length) return;
    const bpm = roomBpm(name);
    const host = hostOf(name);
    const music = musicWithCredit(name);
    for (const s of members) {
      send(s, {
        type: 'room',
        name,
        bpm,
        host: host?.id ?? null,
        music,
        booth: boothOf(name),
        members: members.map((m) => ({ id: m.id, you: m === s, host: m === host, dancing: dancing(m) })),
      });
    }
  };

  // ---- Guests: who is dancing in this session's space ----
  const guestsMsg = (s) => ({
    type: 'guests',
    ai: s.ai.map((d) => d.info),
    library: lib ? { clips: lib.size } : null,
    target: { bpm: targetBpm(s), music: !!musicBeat(s) },
  });

  /** How busy an AI dancer should look: as busy as this dancer, calm until we know. */
  const wantEnergy = (s) => energyOf(s.style.vector) || CALM_ENERGY;
  /** A library clip for this dancer: the music's beat, their style, not one already on their floor. */
  const pickClip = (s, exclude) => {
    const desc = lib.pick({ bpm: targetBpm(s), energy: wantEnergy(s), style: s.style.vector, exclude });
    return desc ? { desc, frames: lib.frames(desc) } : null;
  };
  const inUse = (s) => new Set(s.ai.flatMap((d) => [d.info.base, d.info.moves]).filter(Boolean));

  /** Create/remove AI dancers to match what the session asked for. */
  const ensureAi = (s) => {
    if (!lib || !lib.size) { s.ai.length = 0; return; }
    while (s.ai.length > s.wants.ai) s.ai.pop();
    let tries = 0;
    while (s.ai.length < s.wants.ai && tries++ < 4) {
      const slot = s.ai.length + 1;
      const used = inUse(s);
      const base = pickClip(s, used);
      if (!base) break;
      used.add(base.desc.name);
      const moves = pickClip(s, used);
      const d = new AiDancer({
        id: `ai-${slot}-${s.id}`, slot, base, moves,
        targetBpm: targetBpm(s), wantEnergy: wantEnergy(s), aspect: s.aspect, variation: s.wants.variation, now: now(),
      });
      if (!d.base) continue; // unusable clip — try another
      s.ai.push(d);
      log(`✨ ${s.id} AI dancer ${slot}: ${base.desc.name} (${base.desc.bpm || '?'} bpm, ${base.desc.tag}) + moves of ${moves?.desc.name ?? '—'}`);
    }
  };

  /** Every so often an AI dancer moves on to another person's dance. */
  const refreshAi = (s) => {
    for (const d of s.ai) {
      if (now() - d.baseSince < AI_REFRESH_MS) continue;
      const used = inUse(s);
      const base = pickClip(s, used);
      if (base && d.setBase(base, now())) {
        used.add(base.desc.name);
        const moves = pickClip(s, used);
        if (moves) d.setMoves(moves);
        log(`✨ ${s.id} AI dancer ${d.slot} now dancing ${base.desc.name}`);
      }
    }
  };

  /** Close a dancer's recording; one long enough to be a dance joins the library. */
  const endRecording = (s) => {
    // A clip ends with the walk up to the phone to press Stop: cut it off.
    const clip = recordButton || s.recKeyed;
    const r = s.rec.close({ musicBpm: +s.beat.state.bpm.toFixed(1) }, { trimEndMs: clip ? CLIP_TRIM_END_MS : 0 });
    s.rec = null;
    if (s.recKeyed) {
      // A clip under a dance key stays with the key: it is not library
      // material for other people's AI dancers.
      s.recKeyed = false;
      log(`● ${s.id} keyed clip ${r.kept ? 'kept' : 'too short, not kept'} (${r.frames} frames)`);
      return r;
    }
    if (r.kept) {
      log(`● ${s.id} ${recordButton ? 'clip' : 'session'} kept for the library (${r.frames} frames)`);
      lib?.add(r.path);
    } else if (recordButton) log(`● ${s.id} clip too short, not kept (${r.frames} frames)`);
    return r;
  };

  wss.on('connection', (ws) => {
    const id = randomUUID().slice(0, 8);
    const s = {
      id, ws, room: null, watching: false,
      tab: null, alive: true, lastMsgAt: now(), // see the heartbeat and 'join'
      style: new StyleWindow(),
      beat: new EnvelopeTempo(), beatAt: 0, // the music this phone plays or hears (see 'music')
      lastFrameAt: 0, lastFrameT: 0, aspect: 9 / 16,
      wants: { ai: 0, variation: 0.5 },
      ai: [],              // AiDancer[]
      rec: recordDir && !recordButton ? new SessionRecorder(recordDir, { id }) : null,
      booked: 0,           // bookings made on this connection (rate limit)
      myBookings: null,    // { id: token } — this DJ's requests, followed for status
      admin: false, adminTries: 0,
      invited: false, inviteTries: 0, // sent the invite key: sees the private rooms
      key: null, keyTries: 0, keysMade: 0, recKeyed: false, // dance key (keys.js)
    };
    sessions.set(id, s);
    send(s, { type: 'welcome', id, ...(recordDir ? { recording: recordButton ? 'button' : true } : {}), ...(keys ? { keys: true } : {}) });
    send(s, lobbyFor(s));
    send(s, scheduleFor(s));
    log(`+ ${id} connected (${sessions.size} online)`);
    stats.online(sessions.size);
    broadcastFloor();

    ws.on('pong', () => { s.alive = true; });
    ws.on('message', (data, isBinary) => {
      s.alive = true;
      s.lastMsgAt = now();
      if (!isBinary) {
        let msg;
        try { msg = JSON.parse(data.toString()); } catch { return; }
        if (msg.type === 'rec') {
          // The Record button: one clip per Record → Stop. On a server
          // started with one (the home studio) clips go to the library; with
          // a dance key they go under the key.
          const home = recordDir && recordButton;
          if (!home && !s.key) return;
          if (msg.on && !s.rec) {
            if (!home) {
              if (keys.info(s.key)?.full) return void send(s, { type: 'rec', on: false, kept: false, full: true });
              keys.touch(s.key);
            }
            s.rec = new SessionRecorder(home ? recordDir : keys.clipDir(s.key), { id });
            s.recKeyed = !home;
            if (s.room) s.rec.label({ room: s.room });
            log(`● ${id} recording`);
            send(s, { type: 'rec', on: true });
          } else if (!msg.on && s.rec) {
            const r = endRecording(s);
            send(s, { type: 'rec', on: false, kept: r.kept, frames: r.frames, seconds: r.seconds });
          }
        } else if (msg.type === 'ai-key') {
          // Dance keys: { create } → a new key; { key } → use it; { key,
          // forget } → delete it and all its clips. Answers: { type:
          // 'ai-key', ok, key?, clips, seconds, expiresAt } or { forgotten }.
          if (!keys) return;
          const about = (kid) => { const i = keys.info(kid); return { clips: i.clips, seconds: i.seconds, expiresAt: i.expiresAt, days: EXPIRY_DAYS }; };
          if (msg.create) {
            if (s.keysMade >= 2) return void send(s, { type: 'ai-key', ok: false, reason: 'limit' });
            const made = keys.create();
            if (!made) return void send(s, { type: 'ai-key', ok: false, reason: 'limit' });
            s.keysMade++;
            s.key = made.id;
            return void send(s, { type: 'ai-key', ok: true, created: true, key: made.key, ...about(made.id) });
          }
          if (++s.keyTries > 20) return void send(s, { type: 'ai-key', ok: false, reason: 'limit' });
          const kid = keys.find(msg.key);
          if (!kid) return void send(s, { type: 'ai-key', ok: false, reason: 'unknown' });
          if (msg.forget) {
            // Anyone connected with this key stops recording and loses it.
            for (const o of sessions.values()) {
              if (o.key !== kid) continue;
              if (o.rec && o.recKeyed) { endRecording(o); send(o, { type: 'rec', on: false, kept: false }); }
              o.key = null;
            }
            keys.remove(kid);
            log('🔑 a dance key was deleted by its owner');
            return void send(s, { type: 'ai-key', forgotten: true });
          }
          keys.touch(kid);
          s.key = kid;
          send(s, { type: 'ai-key', ok: true, ...about(kid) });
        } else if (msg.type === 'label') {
          // Metronome BPM from ?click=…, kept with the frames as ground truth.
          if (msg.clickBpm > 0) s.rec?.label({ clickBpm: msg.clickBpm });
        } else if (msg.type === 'join') {
          const before = s.room;
          const str = (v) => (typeof v === 'string' && v ? v.slice(0, 64) : null);
          s.hostKey = str(msg.hostKey);
          // A phone that reconnects (screen sleep, network blip) joins again
          // from a new connection while the old one may never close: drop
          // that one now, or it stays in the room as a ghost. Only if it went
          // quiet — a duplicated tab carries the same id and is still dancing.
          s.tab = str(msg.tab);
          if (s.tab) {
            for (const o of sessions.values()) {
              if (o !== s && o.tab === s.tab && now() - o.lastMsgAt > QUIET_MS) {
                log(`- ${o.id} replaced by ${id} (same tab, reconnected)`);
                o.ws.terminate();
              }
            }
          }
          s.bookingToken = str(msg.bookingToken);
          if (isPrivate(normalizeRoomName(msg.room)) && !invited(s)) {
            return send(s, { type: 'error', for: 'join', error: 'That room is private. Ask for an invite link.' });
          }
          if (channels.reserved(normalizeRoomName(msg.room))) {
            const on = channels.hourlyAt();
            return send(s, { type: 'error', for: 'join', error: `That room isn’t open this hour. Now playing: ${on.c.name}.` });
          }
          if (roomClosed(normalizeRoomName(msg.room))) {
            return send(s, { type: 'error', for: 'join', error: 'That room was closed. Try another one.' });
          }
          const res = rooms.join(s, msg.room);
          if (!res) return send(s, { type: 'error', error: 'bad room name' });
          if (res.created) boothPref.delete(res.name);
          send(s, { type: 'joined', room: res.name, created: res.created, host: isHost(s) });
          if (res.created || before !== res.name) stats.count(res.created ? 'shared' : 'joined');
          log(`> ${id} ${res.created ? 'opened' : 'joined'} room ${res.name} (${rooms.members(res.name).length} dancing)`);
          s.rec?.label({ room: res.name });
          if (before && before !== res.name) broadcastRoom(before);
          broadcastRoom(res.name);
          if (res.created || before !== res.name) broadcastLobby();
        } else if (msg.type === 'room-music') {
          if (!isHost(s)) return;
          if (msg.on && silenced.has(s.room)) return send(s, { type: 'music-stopped' });
          if (whip.liveIn(s.room)) {
            // While OBS streams, the host's phone only has a stop button.
            if (!msg.on) whip.end(s.room, 'host stopped it');
            return;
          }
          if (msg.on && !roomMusic.has(s.room)) stats.count('music');
          if (msg.on) roomMusic.set(s.room, { label: String(msg.label ?? '').slice(0, 80) });
          else { roomMusic.delete(s.room); roomCredit.delete(s.room); }
          log(`♪ ${id} ${msg.on ? `plays music to room ${s.room}` : `stopped the music in room ${s.room}`}`);
          broadcastRoom(s.room);
          broadcastLiveRooms();
        } else if (msg.type === 'room-credit') {
          if (!isHost(s) || channels.has(s.room)) return;
          const text = String(msg.text ?? '').replace(/\s+/g, ' ').trim().slice(0, 140);
          if (text) roomCredit.set(s.room, text);
          else roomCredit.delete(s.room);
          broadcastRoom(s.room);
        } else if (msg.type === 'booth') {
          if (!isHost(s)) return;
          boothPref.set(s.room, !!msg.on);
          log(`♪ ${id} ${msg.on ? 'shares' : 'stopped sharing'} their booth in room ${s.room}`);
          broadcastRoom(s.room);
        } else if (msg.type === 'rtc') {
          if (JSON.stringify(msg.data ?? null).length > MAX_RTC_BYTES) return;
          // To the live stream: the server itself is the other end.
          if (typeof msg.to === 'string' && msg.to === `live:${s.room}`) return void whip.onSignal(s.room, id, msg.data);
          // Signalling for room music: only between a room's host and its members (not while OBS streams).
          if (whip.liveIn(s.room)) return;
          const to = sessions.get(String(msg.to));
          if (!to || !s.room || to.room !== s.room || !(isHost(s) || isHost(to)) || silenced.has(s.room)) return;
          send(to, { type: 'rtc', from: id, data: msg.data });
        } else if (msg.type === 'leave') {
          const wasHost = isHost(s);
          const left = rooms.leave(s);
          if (left && wasHost) roomMusic.delete(left);
          if (left) { log(`< ${id} left room ${left}`); broadcastRoom(left); broadcastLobby(); }
        } else if (msg.type === 'watch') {
          // Spectator: leaves any room, is not a dancer, sees everyone.
          const left = rooms.leave(s);
          s.watching = true;
          log(`* ${id} is watching the dance floor`);
          if (left) { broadcastRoom(left); broadcastLobby(); } else broadcastFloor();
        } else if (msg.type === 'book') {
          if (s.booked >= MAX_BOOKINGS_PER_SESSION) return send(s, { type: 'error', for: 'book', error: 'That’s a lot of bookings — reload the page to book more.' });
          const res = schedule.book(msg);
          if (res.error) return send(s, { type: 'error', for: 'book', error: res.error });
          s.booked++;
          stats.count('booked');
          (s.myBookings ??= {})[res.booking.id] = res.token;
          log(`♫ ${id} asked for ${res.booking.dj} (${res.booking.room}) at ${new Date(res.booking.start).toISOString()} for ${res.booking.minutes} min — waiting for approval`);
          send(s, { type: 'booked', booking: res.booking, token: res.token });
          broadcastSchedule();
        } else if (msg.type === 'mine') {
          s.myBookings = msg.tokens && typeof msg.tokens === 'object' ? { ...msg.tokens } : null;
          send(s, { type: 'mine', bookings: schedule.mine(s.myBookings) });
        } else if (msg.type === 'invite') {
          if (s.inviteTries >= MAX_ADMIN_TRIES) return;
          if (!sameKey(msg.key, theInviteKey)) {
            s.inviteTries++;
            return send(s, { type: 'error', for: 'invite', error: 'That invite link isn’t right.' });
          }
          if (!s.invited) {
            s.invited = true;
            log(`✉ ${id} came with the invite link`);
          }
          send(s, lobbyFor(s));
          send(s, scheduleFor(s));
          if (s.watching) send(s, floor(true));
        } else if (msg.type === 'admin') {
          if (s.adminTries >= MAX_ADMIN_TRIES) return;
          if (!isAdminKey(msg.key)) {
            s.adminTries++;
            log(`! ${id} wrong admin key`);
            return send(s, { type: 'error', for: 'admin', error: 'That admin key isn’t right.' });
          }
          s.admin = true;
          log(`♛ ${id} signed in as admin`);
          send(s, lobbyFor(s)); // admins see the private rooms too
          send(s, scheduleFor(s));
          send(s, { type: 'waiting', bookings: schedule.waiting() });
          send(s, liveRooms());
          send(s, statsMsg());
        } else if (msg.type === 'approve' || msg.type === 'reject') {
          if (!s.admin) return;
          const bid = String(msg.id);
          if (msg.type === 'approve') {
            const res = schedule.approve(bid);
            if (res.error) return send(s, { type: 'error', for: 'approve', error: res.error });
            log(`♫ ${id} approved ${res.booking.dj} (${res.booking.room})`);
          } else if (schedule.reject(bid)) {
            log(`♫ ${id} rejected booking ${bid}`);
          }
          broadcastSchedule();
        } else if (msg.type === 'stop-music' || msg.type === 'end-room') {
          if (!s.admin) return;
          const name = String(msg.room ?? '');
          const members = rooms.members(name);
          if (!members.length) return broadcastLiveRooms();
          if (msg.type === 'stop-music') {
            silenced.add(name);
            roomMusic.delete(name);
            whip.end(name, 'stopped by an admin');
            const host = hostOf(name);
            if (host) send(host, { type: 'music-stopped' });
            log(`♛ ${id} stopped the music in room ${name}`);
            broadcastRoom(name);
          } else {
            endedRooms.set(name, Date.now() + ENDED_ROOM_MS);
            roomMusic.delete(name);
            whip.end(name, 'room ended by an admin');
            for (const m of members) {
              rooms.leave(m);
              send(m, { type: 'room-ended' });
            }
            silenced.delete(name);
            log(`♛ ${id} ended room ${name} (${members.length} dancing)`);
          }
          broadcastLobby();
        } else if (msg.type === 'cancel') {
          if (!schedule.cancel(String(msg.id), String(msg.token))) return send(s, { type: 'error', for: 'cancel', error: 'That booking is already gone.' });
          log(`♫ ${id} cancelled booking ${msg.id}`);
          if (s.myBookings) delete s.myBookings[msg.id];
          send(s, { type: 'cancelled', id: msg.id });
          broadcastSchedule();
        } else if (msg.type === 'guests') {
          const n = (v) => Math.max(0, Math.min(MAX_GUESTS, Math.round(Number(v) || 0)));
          s.wants.ai = n(msg.ai);
          if (msg.variation !== undefined) s.wants.variation = Math.max(0, Math.min(1, Number(msg.variation) || 0));
          if (msg.aspect > 0) { s.aspect = msg.aspect; s.style.aspect = msg.aspect; }
          ensureAi(s);
          send(s, guestsMsg(s));
          log(`~ ${id} wants ${s.wants.ai} AI dancers`);
        } else if (msg.type === 'visit') {
          if (s.visited) return; // once per page load
          s.visited = true;
          stats.visit({ page: msg.page, ref: typeof msg.ref === 'string' ? msg.ref : '', phone: !!msg.phone });
        } else if (msg.type === 'stats') {
          if (s.admin) send(s, statsMsg());
        } else if (msg.type === 'music') {
          if (now() - s.beatAt > BEAT_MS) s.beat.reset(); // a new song, a new room
          s.beat.push(msg);
          s.beatAt = now();
          s.rec?.music(msg);
        }
        return;
      }
      if (s.watching) return; // spectators don't dance
      const buf = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
      const frame = deserializePoseFrame(buf);
      if (!s.lastFrameAt) stats.count('danced');
      s.lastFrameAt = now();
      s.lastFrameT = frame.t;
      s.rec?.frame(frame);
      s.style.push(frame);

      // Relay to everyone who has this dancer on their floor: room-mates
      // and spectators.
      const peers = rooms.peersOf(s);
      for (const w of sessions.values()) if (w.watching) peers.push(w);
      if (peers.length) {
        const env = encodeEnvelope(s.id, new Uint8Array(buf));
        for (const p of peers) {
          if (p.ws.readyState === p.ws.OPEN) p.ws.send(env, { binary: true });
        }
      }
    });
    ws.on('close', () => {
      if (isHost(s)) roomMusic.delete(s.room);
      const left = rooms.leave(s);
      sessions.delete(id);
      if (s.rec) endRecording(s);
      log(`- ${id} disconnected${left ? ` (was in room ${left})` : ''} (${sessions.size} online)`);
      if (left) { broadcastRoom(left); broadcastLobby(); } else broadcastFloor();
    });
  });

  // Heartbeat: browsers answer pings by themselves. A connection that
  // didn't answer (or send anything) for a whole round is gone — a phone
  // that lost its network — and is dropped so it leaves its room.
  const heartbeat = setInterval(() => {
    for (const s of sessions.values()) {
      if (!s.alive) { log(`- ${s.id} stopped answering`); s.ws.terminate(); continue; }
      s.alive = false;
      try { s.ws.ping(); } catch { /* closing anyway */ }
    }
  }, heartbeatMs);

  // AI dancers: stream each one's pose to its host at ~30 fps.
  const aiTimer = setInterval(() => {
    const t = now();
    for (const s of sessions.values()) {
      if (!s.ai.length) continue;
      const bpm = targetBpm(s);
      const energy = wantEnergy(s);
      for (const d of s.ai) {
        d.setTarget({ bpm, energy, aspect: s.aspect, variation: s.wants.variation });
        const f = d.frame(t);
        if (f) sendFrame(s, d.id, serializePoseFrame(f));
      }
    }
  }, AI_TICK_MS);

  // Opinion scan: each dancer's music tempo, rooms, AI dancers.
  const timer = setInterval(() => {
    for (const s of dancersOnline()) {
      const m = musicBeat(s) ?? { bpm: 0, confidence: 0 };
      send(s, { type: 'tempo', bpm: m.bpm, confidence: m.confidence });
      if (dancing(s)) s.rec?.tempo({ t: s.lastFrameT, musicBpm: m.bpm, musicConfidence: m.confidence });
    }
    hourlyTick();
    broadcastLobby();
    if (schedule.prune()) broadcastSchedule();
    for (const name of silenced) if (!rooms.members(name).length) silenced.delete(name);
    for (const name of boothPref.keys()) if (!rooms.members(name).length) boothPref.delete(name);
    for (const [name, until] of endedRooms) if (until <= Date.now()) endedRooms.delete(name);
    stats.save();
    for (const s of sessions.values()) {
      if (!s.wants.ai) continue;
      refreshAi(s);
      send(s, guestsMsg(s));
    }

    for (const name of rooms.names) broadcastRoom(name);
  }, scanIntervalMs);

  const close = () => {
    stats.save(Date.now(), true);
    whip.close();
    http.close();
    clearInterval(timer);
    clearInterval(heartbeat);
    clearInterval(aiTimer);
    clearInterval(keysTimer);
    for (const s of sessions.values()) s.ws.terminate();
    wss.close();
  };
  wss.on('close', () => { clearInterval(timer); clearInterval(aiTimer); clearInterval(heartbeat); });

  return { wss, http, whip, sessions, rooms, schedule, stats, library: lib, close, hourlyTick, get port() { return wss.address().port; } };
}

// Run directly: node index.js [port]
if (import.meta.url === `file://${process.argv[1]}`) {
  const server = startServer({ port: Number(process.argv[2]) || 8901 });
  server.wss.on('listening', () => {
    console.log(`dance server listening on ws://0.0.0.0:${server.port}`);
    if (server.library) console.log(`library: ${server.library.size} clips — ${server.library.tags.slice(0, 6).map(([t, n]) => `${t} ${n}`).join(', ')}…`);
  });
  // systemd restarts (deploys) send SIGTERM: write the visit totals first.
  for (const sig of ['SIGTERM', 'SIGINT']) process.on(sig, () => { server.stats.save(Date.now(), true); process.exit(0); });
}
