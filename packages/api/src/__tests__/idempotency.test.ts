import { WalletRoutes } from '../routes/wallet-routes'
import { WalletManagerDurableObject } from '../../../persistence/src/wallet-manager-do'

function walletFixture() {
  const store = new Map<string, unknown>()
  let pending = Promise.resolve()
  const state = {
    blockConcurrencyWhile<T>(fn: () => Promise<T>) {
      const result = pending.then(fn)
      pending = result.then(() => {}, () => {})
      return result
    },
    storage: {
      get: async (key: string) => structuredClone(store.get(key)),
      async list({prefix = '', startAfter = '', limit = 1000} = {}) {
        const keys = [...store.keys()].filter(k => k.startsWith(prefix) && k > startAfter).sort()
        return new Map(keys.slice(0, limit).map(k => [k, structuredClone(store.get(k))]))
      },
      async put(key: string | Record<string, unknown>, value?: unknown) {
        const entries = typeof key === 'string' ? {[key]:value} : key
        for (const [k,v] of Object.entries(entries)) store.set(k, structuredClone(v))
      }
    }
  }
  const user = {userId: crypto.randomUUID(), username:'player'}
  const table = jest.fn<Promise<Response>, [string, RequestInit]>().mockResolvedValue(Response.json({ success: true }))
  const kv = new Map<string,string>()
  const env = {
    WALLET_HMAC_SECRET: 'test-local-wallet-signing',
    WALLET_DO: {idFromName: String, get: () => wallet},
    GAME_TABLES: {idFromName: String, get: () => ({fetch: table})},
    DB: {prepare: (sql:string) => ({bind: (id: string) => ({first: async () => sql.includes('launch_revisions') ? null : {id}})})},
    KV: {
      get: async (key: string, type: string) => type === 'json' ? JSON.parse(kv.get(key) ?? 'null') : kv.get(key),
      put: async (key: string, value: string) => kv.set(key,value),
      delete: async (key: string) => kv.delete(key)
    }
  }
  const wallet = new WalletManagerDurableObject(state as unknown as DurableObjectState, env)
  const router = new WalletRoutes().getRouter()
  async function post(body: Record<string,unknown>, route = 'deposit', headers = {}) {
    const request = Object.assign(new Request('https://test/api/wallet/' + route, {
      method:'POST', headers:{'Content-Type':'application/json',...headers}, body: JSON.stringify(body)
    }), {env,user})
    const result = await router.handle(request,env)
    return {status:result.status, ...await result.json()}
  }
  return {post, user, table, store}
}

describe('Wallet idempotency', () => {
  beforeEach(()=>jest.useFakeTimers({now:new Date(2026,0,1,12)}))
  afterEach(()=>jest.useRealTimers())
  it('leaves the wallet intact when a nighttime withdrawal needs review',async()=>{
    jest.setSystemTime(new Date(2026,0,1,3))
    const {post}=walletFixture()
    await post(deposit)
    expect(await post(keyed,'withdraw')).toMatchObject({status:400,error:{message:'Transaction requires review'}})
    jest.setSystemTime(new Date(2026,0,1,12))
    expect((await post({...keyed,idempotencyKey:'daytime'},'withdraw')).status).toBe(200)
  })
  const deposit = {amount:100, method:'bank'}
  const keyed = {...deposit, idempotencyKey:'payment-1'}
  it('accepts an unkeyed deposit', async () => {
    expect(await walletFixture().post(deposit)).toMatchObject({status:200,success:true})
  })
  it('replays the durable receipt', async () => {
    const {post} = walletFixture()
    const first = await post(keyed)
    expect(first.status).toBe(200)
    expect(await post(keyed)).toEqual(first)
  })
  it.each(['Idempotency-Key','X-Idempotency-Key'])('supports %s', async header => {
    const {post} = walletFixture()
    const result = await post(deposit,'deposit',{[header]:keyed.idempotencyKey})
    expect(result.status).toBe(200)
    expect(await post(keyed)).toEqual(result)
  })
  it('rejects conflicting keys', async () => {
    expect((await walletFixture().post(keyed,'deposit',{'Idempotency-Key':'different'})).status).toBe(400)
  })
  it('binds the receipt to the amount and method', async () => {
    const {post} = walletFixture()
    await post(keyed)
    expect((await post({...keyed, amount:101})).status).toBe(409)
    expect((await post({...keyed, method:'credit_card'})).status).toBe(409)
  })
  it('does not reserve keys on validation errors', async () => {
    const {post} = walletFixture()
    expect((await post({...keyed, amount:0.5})).status).toBe(400)
    expect((await post(keyed)).status).toBe(200)
  })
  it('serializes duplicate deposits and stores one receipt', async () => {
    const {post,store} = walletFixture()
    const responses = await Promise.all([post(keyed),post(keyed)])
    expect(responses[0].status).toBe(200)
    expect(responses[1]).toEqual(responses[0])
    expect([...store.keys()].filter(key => key.startsWith('deposit:'))).toHaveLength(1)
  })
  it.each(['withdraw','transfer'])('deduplicates %s through KV', async route => {
    const {post} = walletFixture()
    expect((await post(deposit)).status).toBe(200)
    const body = {...keyed, toPlayerId:crypto.randomUUID()}
    const first = await post(body,route)
    expect(first.status).toBe(200)
    expect((await post(body,route)).data).toEqual(first.data)
  })
  it.each(['buyin','cashout'])('delegates %s to the authoritative table', async route => {
    const {post,table,user} = walletFixture()
    const body = {...keyed,tableId:crypto.randomUUID(),chipAmount:99999}
    expect((await post(body,route)).status).toBe(200)
    const [url,init] = table.mock.calls[0]
    expect(url).toBe('http://internal/' + (route === 'buyin' ? 'join':'leave'))
    expect(init.headers).toMatchObject({'X-Player-ID':user.userId})
    expect(JSON.parse(String(init.body))).toEqual(route === 'buyin' ? {buyIn:100} : {})
  })
})
