// Node's fetch rejects 101, while Workers accept an upgraded WebSocket response.
const NativeResponse = globalThis.Response;
globalThis.Response = class WorkerResponse extends NativeResponse {
  constructor(body, init) {
    if (init?.status === 101 && init.webSocket && body == null) {
      super(null);
      Object.defineProperties(this, {status:{value:101}, ok:{value:false}, webSocket:{value:init.webSocket}});
    } else {
      super(body, init);
    }
  }
};
