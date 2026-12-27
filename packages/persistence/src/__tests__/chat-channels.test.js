const { ChatModeratorDurableObject: Chat } = require('../chat-moderator-do');
const { state, http, pair, socket } = require('./worker-fixtures');
beforeEach(() => jest.useFakeTimers());
afterEach(() => {
  jest.useRealTimers();
  delete globalThis.WebSocketPair;
});
const message = { channelId: 'one', playerId: 'a', username: 'Alice', message: 'hello' };
function room(s = state(), env = {}) {
  const chat = new Chat(s, env),
    call = http(chat);
  const open = async (playerId, headers = {}) => {
    const ws = pair();
    expect(
      (
        await call('/chat', undefined, 'GET', {
          Upgrade: 'websocket',
          ...(playerId ? { 'X-Player-ID': playerId, 'X-Username': playerId } : {}),
          ...headers,
        })
      ).status
    ).toBe(101);
    return ws;
  };
  const send = async (ws, type, data = {}) => {
    await chat.webSocketMessage(
      ws,
      JSON.stringify({ type, payload: { channelId: 'one', ...data } })
    );
    return ws.messages.at(-1);
  };
  return { chat, open, send, s, call };
}
test('channel membership, message ownership, edits, reports and deletion', async () => {
  const { chat, open, send, call, s } = room();
  const a = await open('a'),
    b = await open('b'),
    admin = await open(null, { 'X-Is-Admin': 'true', 'X-Roles': 'moderator, admin' });
  for (const ws of [a, b, admin]) await send(ws, 'join_channel');
  expect((await send(a, 'heartbeat')).type).toBe('heartbeat_ack');
  await send(b, 'leave_channel');
  const n = b.messages.length;
  await send(a, 'send_message', { message: 'hello' });
  expect(b.messages.length).toBe(n);
  const history = await send(a, 'get_history');
  expect(history.type).toBe('channel_history');
  const messageId = history.payload.messages[0].id;
  const edit = { messageId, newMessage: 'updated' };
  for (const change of [{ channelId: 'other' }, { messageId: 'missing' }, { newMessage: 'spam' }])
    expect((await send(a, 'edit_message', { ...edit, ...change })).type).toBe('error');
  expect((await send(b, 'edit_message', edit)).type).toBe('error');
  expect((await send(a, 'edit_message', edit)).type).toBe('message_edited');
  expect((await call('/chat/report', { messageId, reportedBy: 'b', reason: 'threat' })).ok).toBe(
    true
  );
  const remove = { messageId, channelId: 'one', deletedBy: 'a' };
  for (const change of [{ channelId: 'missing' }, { messageId: 'missing' }])
    expect((await call('/chat/delete', { ...remove, ...change })).status).toBe(404);
  expect((await call('/chat/delete', remove)).ok).toBe(true);
  expect((await send(a, 'edit_message', edit)).type).toBe('error');
  expect((await send(admin, 'get_history')).payload.messages).toHaveLength(1);
  expect((await send(a, 'get_history')).payload.messages).toHaveLength(0);
  await chat.webSocketMessage(a, '{');
  await send(a, 'unknown');
  await send(socket(), 'heartbeat');
  await chat.webSocketClose(a, 1000, 'closed');
  const restored = room(s);
  expect((await (await restored.call('/chat/history?includeDeleted=true')).json()).data.count).toBe(
    1
  );
});
test('rate limit details, expiry, moderator exemption and blocked edits', async () => {
  const { open, send, call } = room(state(), {
    CHAT_RATE_LIMIT_MESSAGES: '1',
    CHAT_RATE_LIMIT_WINDOW: '1000',
  });
  const a = await open('a'),
    mod = await open('m', { 'X-Roles': 'moderator' });
  await send(a, 'join_channel');
  await send(a, 'send_message', { message: 'hello' });
  expect((await send(a, 'send_message', { message: 'again' })).payload.rateLimitInfo.limit).toBe(1);
  expect((await call('/chat/send', message)).status).toBe(429);
  jest.advanceTimersByTime(1001);
  expect((await send(a, 'send_message', { message: 'scam' })).type).toBe('error');
  await send(mod, 'join_channel');
  for (let i = 0; i < 3; i++) await send(mod, 'send_message', { message: 'hi' });
  expect((await send(mod, 'get_history')).payload.messages).toHaveLength(4);
});
test('temporary and automatic mutes, channel rules, cleanup and date filters', async () => {
  const { call, open } = room();
  const a = await open('a');
  for (const path of ['send', 'mute', 'unmute', 'delete', 'report'])
    expect((await call('/chat/' + path)).status).toBe(405);
  expect((await call('/chat/config')).status).toBe(400);
  expect((await call('/missing')).status).toBe(404);
  const mute = { ...message, reason: 'test', mutedBy: 'mod' };
  await call('/chat/mute', mute);
  await call('/chat/mute', mute);
  expect((await call('/chat/send', message)).status).toBe(400);
  expect((await call('/chat/send', { ...message, channelId: 'two' })).ok).toBe(true);
  await call('/chat/unmute', mute);
  expect(a.messages.length).toBeGreaterThan(1);
  await call('/chat/mute', { ...mute, duration: 10 });
  jest.advanceTimersByTime(20);
  await call('/chat/config', { channelId: 'one', allowedLinks: false });
  expect((await call('/chat/send', { ...message, message: 'https://example.test' })).status).toBe(
    400
  );
  expect((await call('/chat/send', { ...message, message: 'HELLO' })).ok).toBe(true);
  for (let i = 0; i < 3; i++)
    expect((await call('/chat/send', { ...message, message: 'spam' })).status).toBe(400);
  expect((await call('/chat/send', message)).status).toBe(400);
  const history = async q => (await (await call('/chat/history' + q)).json()).data;
  expect((await history('?startTime=1&endTime=' + Date.now())).count).toBe(2);
  expect((await history('?channelId=missing')).count).toBe(0);
  jest.setSystemTime(Date.now() + 9 * 86400000);
  await jest.advanceTimersByTimeAsync(3600001);
  expect((await history('')).count).toBe(1);
});
