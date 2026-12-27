import { MetricsCollector } from '../monitoring/metrics'

describe('MetricsCollector with expiring KV storage', () => {
  const data = new Map<string,string>()
  const kv = {
    put: jest.fn<Promise<void>, [string, string, KVNamespacePutOptions]>(async (key, value) => { data.set(key, value) }),
    get: async (key:string,type?:string) => type === 'json' ? JSON.parse(data.get(key) ?? 'null') : data.get(key) ?? null,
    list: async ({prefix}:{prefix:string}) => ({
      keys:[...data.keys()].filter(name=>name.startsWith(prefix)).map(name=>({name}))
    })
  }
  const collector = new MetricsCollector({} as D1Database, kv as unknown as KVNamespace)
  const path = '/api/test'
  const timestamp = Date.UTC(2025,0,1,12,0,10)
  const request = (url=path, at=timestamp) => collector.recordRequest({path:url,timestamp:at,method:'GET'})
  const error = (statusCode=500) => collector.recordError({path,timestamp:timestamp+statusCode,statusCode})
  const limit = (clientId:string,limited:boolean) => collector.recordRateLimit({path,timestamp,clientId,limited})
  const health = (instanceId:string,healthy:boolean) => collector.recordDurableObjectHealth({
    objectName:'Table',instanceId,healthy,responseTime:5,timestamp
  })
  beforeEach(()=>{jest.useFakeTimers({now:timestamp});data.clear();kv.put.mockClear()})
  afterEach(()=>{jest.useRealTimers()})
  it('writes the request with its method and timestamp', async()=>{
    await request()
    expect(await kv.get('request:'+path+':'+timestamp,'json')).toEqual({path,timestamp,method:'GET'})
  })
  it('aggregates counts per path',async()=>{
    await request();await request();await request('/other')
    expect(await collector.getAggregatedRequests()).toEqual({[path]:2,'/other':1})
  })
  it('normalizes requests per minute and excludes old buckets',async()=>{
    await request();await request(path,timestamp-120000)
    expect(await collector.getRequestRate('1m')).toBe(1)
    expect(await collector.getRequestRate('5m')).toBeCloseTo(0.4)
  })
  it('stores a response sample',async()=>{
    await collector.recordResponseTime(5,path)
    expect(await kv.get('response_time:'+path+':'+timestamp,'json')).toMatchObject({path,responseTime:5,slow:false})
  })
  it('calculates sorted percentiles',async()=>{
    for(let i=100;i>0;i--) await collector.recordResponseTime(i,path)
    expect(await collector.getResponseTimePercentiles(path)).toEqual({p50:51,p95:96,p99:100})
  })
  it('returns only requests over threshold',async()=>{
    await collector.recordResponseTime(5,path);await collector.recordResponseTime(500,'/slow')
    expect(await collector.getSlowRequests(100)).toEqual([{path:'/slow',responseTime:500}])
  })
  it('stores error details',async()=>{
    await error()
    expect(await kv.get('error:'+path+':'+(timestamp+500),'json')).toMatchObject({statusCode:500,path})
  })
  it('uses the correct error denominator per route',async()=>{
    await request();await request('/other');await error()
    expect(await collector.getErrorRate()).toBe(.5)
    expect(await collector.getErrorRate(path)).toBe(1)
  })
  it('distinguishes client and server errors',async()=>{
    await error(401);await error(503)
    expect(await collector.getErrorsByType()).toEqual({client_error:1,server_error:1})
  })
  it('persists a throttle event',async()=>{
    await limit('a',true)
    expect(await kv.get('rate_limit:a:'+timestamp,'json')).toMatchObject({limited:true})
  })
  it('reports rate limits by client',async()=>{
    await limit('a',true);await limit('b',false)
    expect(await collector.getRateLimitStats()).toEqual({limitRate:.5,topLimitedClients:['a']})
  })
  it('records object health',async()=>{
    await health('a',true)
    expect(await kv.get('do_health:Table:a:'+timestamp,'json')).toMatchObject({healthy:true})
  })
  it('summarizes object health',async()=>{
    await health('a',true);await health('b',false)
    expect((await collector.getDurableObjectHealthSummary()).Table).toEqual({healthyCount:1,unhealthyCount:1,healthRate:.5})
  })
  it('summarizes across routes',async()=>{
    await request();await collector.recordResponseTime(40,path);await collector.recordResponseTime(60,'/other')
    expect(await collector.getMetricsSummary()).toMatchObject({requestsPerMinute:1,averageResponseTime:50,errorRate:0,p95ResponseTime:60,p99ResponseTime:60})
  })
  it('sets positive TTLs on every metric and leaves expiry to KV',async()=>{
    await request();await limit('a',true);await error();await health('a',true);await collector.recordResponseTime(25,path)
    await collector.cleanupOldMetrics()
    expect(kv.put.mock.calls.length).toBeGreaterThan(6)
    for(const [, ,options] of kv.put.mock.calls) expect(options.expirationTtl).toBeGreaterThan(0)
  })
})
