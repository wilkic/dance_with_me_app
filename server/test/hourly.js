/**
 * The hourly room (issue #37): one music channel per clock hour, public
 * (no invite), listed with when it closes; outside its hour a name is
 * reserved (no joining, no booking); at the end of the hour everyone in it
 * is sent back with room-ended (reason 'hour').
 */
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WebSocket } from 'ws';
import { startServer } from '../index.js';
import { Channels } from '../channels.js';

let failed = 0;
const test = async (label, fn) => {
  try { await fn(); console.log(`PASS  ${label}`); } catch (e) { failed++; console.log(`FAIL  ${label}\n      ${e.stack}`); }
};

const EPOCH = Date.UTC(2026, 0, 1);
const H = 3_600_000;
const dir = mkdtempSync(join(tmpdir(), 'dwm-hourly-'));
mkdirSync(join(dir, 'x'));
const tracks = (n, sec, bpm) => Array.from({ length: n }, (_, i) => ({ file: `x/${bpm}-${i}.opus`, sec, bpm }));
writeFileSync(join(dir, 'channels.json'), JSON.stringify({
  channels: [
    { id: 'resident', name: 'Resident', seconds: 60, tracks: tracks(1, 60, 100), daily: { at: '10:00', minutes: 60, tz: 'UTC' } },
  ],
  hourly: [
    { id: 'slow-hour', name: 'Slow Hour', seconds: 5400, tracks: tracks(3, 1800, 90) },
    { id: 'fast-hour', name: 'Fast Hour', seconds: 3600, tracks: tracks(3, 1200, 128) },
  ],
}));

await test('one channel per clock hour, in list order, round and round', () => {
  const ch = new Channels(dir);
  assert.equal(ch.hourlyRoom(EPOCH), 'slow-hour');
  assert.equal(ch.hourlyRoom(EPOCH + H - 1), 'slow-hour');
  assert.equal(ch.hourlyRoom(EPOCH + H), 'fast-hour');
  assert.equal(ch.hourlyRoom(EPOCH + 2 * H), 'slow-hour');
  assert.equal(ch.has('slow-hour', EPOCH + 10), true);
  assert.equal(ch.has('fast-hour', EPOCH + 10), false);
  assert.equal(ch.reserved('fast-hour', EPOCH + 10), true);
  assert.equal(ch.reserved('slow-hour', EPOCH + 10), false);
  assert.equal(ch.reserved('anything-else', EPOCH + 10), false);
  assert.equal(ch.byId.has('slow-hour'), false); // not one of the (private) residents
});

await test('its music starts on the hour, carries on further each time round, and says when it closes', () => {
  const ch = new Channels(dir);
  const first = ch.at('slow-hour', EPOCH + 60_000);
  assert.deepEqual([first.track.file, first.start, first.closes], ['x/90-0.opus', EPOCH, EPOCH + H]);
  const again = ch.at('slow-hour', EPOCH + 2 * H + 60_000); // round 1: two half-hour tracks on
  assert.deepEqual([again.track.file, again.start], ['x/90-2.opus', EPOCH + 2 * H]);
  assert.equal(ch.at('fast-hour', EPOCH + 60_000), null); // not its hour
  const m = ch.music('fast-hour', EPOCH + H + 5000);
  assert.deepEqual([m.label, m.channel, m.bpm, m.closes], ['Fast Hour', 'fast-hour', 128, EPOCH + 2 * H]);
  const lobby = ch.lobby(EPOCH + H + 5000);
  assert.deepEqual(lobby[0], { name: 'fast-hour', title: 'Fast Hour', bpm: 128, public: true, closes: EPOCH + 2 * H });
});

const server = startServer({ port: 0, scanIntervalMs: 60_000, library: false, recordDir: null, scheduleFile: null, statsFile: null, keysDir: null, adminKey: 'k', inviteKey: 'inv', musicDir: dir, log: () => {} });
await new Promise((r) => server.wss.on('listening', r));
const open = () => new Promise((resolve) => {
  const ws = new WebSocket(`ws://127.0.0.1:${server.port}`);
  const c = { ws, inbox: [], waiters: [] };
  ws.on('message', (d) => {
    c.inbox.push(JSON.parse(d.toString()));
    for (const w of c.waiters.splice(0)) w();
  });
  ws.on('open', () => resolve(c));
});
const next = async (c, pred, ms = 2000) => {
  const until = Date.now() + ms;
  for (;;) {
    const i = c.inbox.findIndex(pred);
    if (i >= 0) return c.inbox.splice(i, 1)[0];
    if (Date.now() > until) throw new Error(`timed out waiting (${pred})`);
    await new Promise((r) => { c.waiters.push(r); setTimeout(r, 50); });
  }
};
const sendTo = (c, msg) => c.ws.send(JSON.stringify(msg));
const ch = new Channels(dir);
const on = ch.hourlyRoom();
const off = on === 'slow-hour' ? 'fast-hour' : 'slow-hour';

await test('without an invite: the hourly room is listed (and not the resident), with when it closes', async () => {
  const a = await open();
  const lobby = await next(a, (m) => m.type === 'rooms');
  const chans = lobby.rooms.filter((r) => r.channel);
  assert.deepEqual(chans.map((r) => [r.name, r.public, r.dancers]), [[on, true, 0]]);
  assert.equal(chans[0].closes, ch.hourlyAt().end);
  a.ws.close();
});

await test('anyone can join it: its music, nobody hosts; the other names are closed this hour', async () => {
  const a = await open();
  sendTo(a, { type: 'join', room: on, hostKey: 'key-a' });
  assert.equal((await next(a, (m) => m.type === 'joined')).host, false);
  const room = await next(a, (m) => m.type === 'room');
  assert.deepEqual([room.host, room.music.channel, room.music.closes], [null, on, ch.hourlyAt().end]);
  sendTo(a, { type: 'join', room: off });
  assert.match((await next(a, (m) => m.type === 'error' && m.for === 'join')).error, /isn’t open this hour/);
  a.ws.close();
});

await test('an hourly room name can’t be booked as a DJ room', () => {
  const r = server.schedule.book({ dj: off, start: Date.now() + 2 * H, minutes: 60, setInfo: 'x', bio: 'y' });
  assert.match(r.error ?? '', /hourly music room/);
});

await test('at the end of the hour: everyone in it gets room-ended (hour) and the room is gone', async () => {
  const a = await open();
  const b = await open();
  sendTo(a, { type: 'join', room: on });
  sendTo(b, { type: 'join', room: on });
  await next(a, (m) => m.type === 'joined');
  await next(b, (m) => m.type === 'joined');
  server.hourlyTick(ch.hourlyAt().end + 500);
  const ended = await next(a, (m) => m.type === 'room-ended');
  assert.deepEqual(ended, { type: 'room-ended', reason: 'hour', title: ch.hourlyAt().c.name });
  assert.equal((await next(b, (m) => m.type === 'room-ended')).reason, 'hour');
  assert.equal(server.rooms.members(on).length, 0);
  a.ws.close();
  b.ws.close();
});

server.close();
if (failed) { console.log(`${failed} failed`); process.exit(1); }
console.log('all passed');
