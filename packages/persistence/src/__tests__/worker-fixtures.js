// In-memory Workers interfaces. Copy persisted values on both sides of storage.
function state(seed = {}) {
  const values = new Map(Object.entries(seed));
  const sockets = [];
  const storage = {
    get: jest.fn(async k =>
      Array.isArray(k)
        ? new Map(k.map(key => [key, structuredClone(values.get(key))]))
        : structuredClone(values.get(k))
    ),
    put: jest.fn(async (k, v) => {
      if (typeof k === 'string') values.set(k, structuredClone(v));
      else for (const [key, val] of Object.entries(k)) values.set(key, structuredClone(val));
    }),
    delete: jest.fn(async k => values.delete(k)),
    deleteAll: jest.fn(async () => values.clear()),
    list: jest.fn(
      async ({ prefix = '' } = {}) => structuredClone(new Map([...values].filter(([k]) => k.startsWith(prefix))))
    ),
    setAlarm: jest.fn(),
    deleteAlarm: jest.fn(),
    getAlarm: jest.fn(async () => null),
  };
  storage.transaction = async fn => fn(storage);
  return {
    values,
    storage,
    id: { toString: () => 't', name: 't' },
    blockConcurrencyWhile: fn => fn(),
    waitUntil: jest.fn(),
    acceptWebSocket: ws => sockets.push(ws),
    getWebSockets: () => sockets,
  };
}
function socket() {
  const events = new Map(),
    messages = [];
  let attachment;
  return {
    readyState: 1,
    accept: jest.fn(),
    close: jest.fn(),
    messages,
    send: jest.fn(raw => messages.push(JSON.parse(raw))),
    serializeAttachment: data => {
      attachment = structuredClone(data);
    },
    deserializeAttachment: () => structuredClone(attachment),
    addEventListener: (event, fn) => {
      events.set(event, fn);
    },
    emit: (event, data) => events.get(event)?.(data),
  };
}
function pair() {
  const server = socket();
  globalThis.WebSocketPair = class {
    constructor() {
      return [socket(), server];
    }
  };
  return server;
}
function request(path, body, method = body === undefined ? 'GET' : 'POST', headers = {}) {
  return new Request('https://example.test' + path, {
    method,
    headers: { 'Content-Type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}
const http =
  worker =>
  (...args) =>
    worker.fetch(request(...args));
module.exports = { state, socket, pair, request, http };
