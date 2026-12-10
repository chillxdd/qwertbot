'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { createDiscordBotService } = require('../services/discordBot');

function fixture(t) {
  const sockets = []; const events = [];
  class Socket {
    constructor(url) { this.url = url; this.readyState = 1; this.listeners = {}; this.sent = []; this.closed = false; sockets.push(this); }
    addEventListener(name, handler) { this.listeners[name] = handler; }
    send(value) { this.sent.push(JSON.parse(value)); }
    close(code = 1000, reason = '') { this.closed = true; this.readyState = 3; this.listeners.close?.({ code, reason }); }
    packet(value) { this.listeners.message?.({ data: JSON.stringify(value) }); }
    hello() { this.listeners.open?.(); this.packet({ op: 10, d: { heartbeat_interval: 45000 } }); }
    ready() { this.packet({ op: 0, t: 'READY', s: 1, d: { session_id: 'mock-session',
      resume_gateway_url: 'wss://gateway.discord.gg', user: { id: '111111111111111111', username: 'QwertBot' } } }); }
  }
  const bot = createDiscordBotService({ token: 'mock-bot-token', WebSocketImpl: Socket, random: () => 0.5 });
  bot.onGuildEvent((event) => events.push(event));
  t.after(() => { bot.stopPresence(); bot.setMemberTracking(false); });
  return { bot, sockets, events };
}

test('normal presence requests no member intents and enabling tracking identifies a fresh session with GUILDS + GUILD_MEMBERS', (t) => {
  const f = fixture(t); f.bot.startPresence();
  const first = f.sockets[0]; first.hello(); first.ready();
  assert.equal(first.sent.find((packet) => packet.op === 2).d.intents, 0);
  f.bot.setMemberTracking(true);
  assert.equal(first.closed, true); assert.equal(f.sockets.length, 2);
  const next = f.sockets[1]; next.hello(); next.ready();
  assert.equal(next.sent.find((packet) => packet.op === 2).d.intents, 3);
  assert.ok(!next.sent.some((packet) => packet.op === 6));
  assert.equal(f.bot.status().memberTracking, true);
});

test('member monitoring remains connected when ordinary presence lifecycle stops', (t) => {
  const f = fixture(t); f.bot.setMemberTracking(true);
  const socket = f.sockets[0]; socket.hello(); socket.ready();
  assert.equal(f.bot.status().presenceDesired, false);
  f.bot.stopPresence(); assert.equal(socket.closed, false); assert.equal(f.bot.status().online, true);
  f.bot.setMemberTracking(false); assert.equal(socket.closed, true); assert.equal(f.bot.status().online, false);
});

test('only member and guild hints are dispatched, including unavailable guilds, with no chat event ingestion', (t) => {
  const f = fixture(t); f.bot.setMemberTracking(true); const socket = f.sockets[0]; socket.hello(); socket.ready();
  for (const type of ['GUILD_MEMBER_ADD', 'GUILD_MEMBER_UPDATE', 'GUILD_MEMBER_REMOVE', 'GUILD_CREATE', 'GUILD_DELETE',
    'GUILD_ROLE_CREATE', 'GUILD_ROLE_UPDATE', 'GUILD_ROLE_DELETE']) {
    socket.packet({ op: 0, t: type, s: 2, d: { guild_id: '111111111111111111', unavailable: true, user: { id: '222222222222222222' } } });
  }
  socket.packet({ op: 0, t: 'MESSAGE_CREATE', s: 3, d: { content: 'not consumed' } });
  assert.equal(f.events.length, 9); assert.equal(f.events[0].type, 'READY');
  assert.equal(f.events.find((event) => event.type === 'GUILD_DELETE').data.unavailable, true);
  assert.ok(f.events.every((event) => event.receivedAt instanceof Date));
});

test('stale sockets cannot deliver membership hints or overwrite new connection status', (t) => {
  const f = fixture(t); f.bot.setMemberTracking(true); const old = f.sockets[0]; old.hello(); old.ready();
  f.bot.setMemberTracking(true, { retry: true }); const current = f.sockets[1]; current.hello(); current.ready();
  const before = f.events.length;
  old.packet({ op: 0, t: 'GUILD_MEMBER_REMOVE', d: { user: { id: '222222222222222222' } } });
  old.listeners.error?.({ message: 'stale error' }); old.listeners.close?.({ code: 4014, reason: 'stale close' });
  assert.equal(f.events.length, before); assert.equal(f.bot.status().online, true); assert.equal(f.bot.status().lastError, '');
});

test('disabling member tracking returns presence to intents zero and suppresses further member hints', (t) => {
  const f = fixture(t); f.bot.startPresence(); f.bot.setMemberTracking(true); f.sockets[1].hello(); f.sockets[1].ready();
  f.bot.setMemberTracking(false); const current = f.sockets[2]; current.hello(); current.ready();
  assert.equal(current.sent.find((packet) => packet.op === 2).d.intents, 0);
  const count = f.events.length;
  current.packet({ op: 0, t: 'GUILD_MEMBER_REMOVE', d: { user: { id: '222222222222222222' } } });
  assert.equal(f.events.length, count);
});

test('missing privileged member intent reports a useful fatal status and can be explicitly retried', (t) => {
  const f = fixture(t); f.bot.setMemberTracking(true); const first = f.sockets[0]; first.hello();
  first.close(4014, 'disallowed intents');
  assert.equal(f.bot.status().gatewayState, 'ERROR'); assert.match(f.bot.status().lastError, /Server Members Intent/);
  assert.equal(f.sockets.length, 1);
  f.bot.setMemberTracking(true, { retry: true }); assert.equal(f.sockets.length, 2);
  const next = f.sockets[1]; next.hello(); next.ready(); assert.equal(f.bot.status().online, true);
});

test('listener failures and removal do not prevent reconciliation hints for other subscribers', async (t) => {
  const f = fixture(t); const remove = f.bot.onGuildEvent(() => { throw new Error('listener failed'); });
  f.bot.onGuildEvent(async () => { throw new Error('async listener failed'); });
  f.bot.setMemberTracking(true); const socket = f.sockets[0]; socket.hello(); socket.ready();
  remove(); socket.packet({ op: 0, t: 'RESUMED', s: 3, d: {} });
  await Promise.resolve();
  assert.deepEqual(f.events.map((event) => event.type), ['READY', 'RESUMED']);
  assert.equal(f.bot.status().online, true);
});
