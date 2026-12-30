import { createStatisticsRoutes } from '../../routes/statistics'
import { PokerAPIRoutes } from '../../routes'

describe('Statistics HTTP API', () => {
  const me = crypto.randomUUID()
  const other = crypto.randomUUID()
  const hidden = crypto.randomUUID()
  const profiles = [
    { playerId: me, displayName: 'Me', isPublic: true },
    { playerId: other, displayName: 'Other', isPublic: true },
    { playerId: hidden, displayName: 'Hidden', isPublic: false },
  ]
  const scores = profiles.map(({playerId}, i) => ({ playerId, winnings: 10 + i, handsPlayed: 2 }))
  const namespace = (fetch: jest.Mock) => ({ get: () => ({ fetch }), idFromName: String })
  const readScores = jest.fn()
  const env = {
    PROFILE_DO: namespace(jest.fn(async () => Response.json(profiles))),
    LOBBY_COORDINATOR: namespace(jest.fn(async (url,init) => url.endsWith('/statistics-limit') ? new Response(null,{status:204}) : readScores(url,init)))
  }
  beforeEach(() => {
    readScores.mockReset().mockImplementation(async (_, init) => {
      const {player} = JSON.parse(init.body)
      return Response.json(scores.filter(row => !player || row.playerId === player))
    })
  })
  const player = (id: string) => '/players/' + id + '/statistics'
  async function get(path: string, user: { userId: string; roles?: string[] } | null = {userId: me}) {
    const req = Object.assign(new Request('https://test/api' + path), {user, env})
    const response = await createStatisticsRoutes().handle(req, env)
    return {status: response.status, ...await response.json()}
  }
  it.each([me, 'me', other])('reads own or public statistics for %s', async id => {
    const target = id === 'me' ? me : id
    expect(await get(player(id))).toMatchObject({ status: 200, data: {
      playerId: target, statistics: [{playerId: target, handsPlayed: 2}]
    }})
  })
  it('restricts private statistics before looking up scores', async () => {
    expect((await get(player(hidden))).status).toBe(403)
    expect(readScores).not.toHaveBeenCalled()
  })
  it('allows an admin to read private statistics', async () => {
    expect((await get(player(hidden), {userId: me, roles:['admin']})).data.playerId).toBe(hidden)
  })
  it('returns zeros before the first hand', async () => {
    readScores.mockResolvedValueOnce(Response.json([]))
    expect((await get(player(me))).data.statistics[0]).toMatchObject({handsPlayed:0, winnings:0})
  })
  it('passes inclusive UTC day bounds', async () => {
    const result = await get(player(me) + '?period=daily&gameType=cash&startDate=1970-01-02&endDate=1970-01-03')
    expect(result.data).toMatchObject({period:'daily', gameType:'cash'})
    expect(JSON.parse(readScores.mock.calls[0][1].body)).toEqual({start:1,end:2,player:me,gameType:'cash'})
  })
  it.each([player('invalid'), '/leaderboards?limit=0', '/leaderboards?offset=-1',
    '/leaderboards?period=bad', '/leaderboards?startDate=2025-01-02&endDate=2025-01-01'])('rejects %s', async path => {
    expect((await get(path)).status).toBe(400)
  })
  it('ranks only visible profiles on the anonymous leaderboard', async () => {
    const data = (await get('/leaderboards?limit=1', null)).data
    expect(data.leaderboard).toMatchObject([{playerId: other, rank:1, value:11}])
    expect(data.pagination).toEqual({total:2, hasMore:true, nextOffset:1})
  })
  it('applies ordering before pagination', async () => {
    const data = (await get('/leaderboards?sortOrder=asc&offset=1')).data
    expect(data.leaderboard).toMatchObject([{playerId:other, rank:2}])
    expect(data.pagination.nextOffset).toBeNull()
  })
  it('filters requested players by visibility', async () => {
    const result = await get('/leaderboards?playerIds=' + [me, hidden].join(','))
    expect(result.data.leaderboard).toMatchObject([{playerId: me}])
  })
  it('reports unavailable scores', async () => {
    readScores.mockResolvedValueOnce(new Response(null, {status:500}))
    expect((await get('/leaderboards')).status).toBe(503)
  })
  it.each(['', 'Basic invalid'])('requires valid authentication on player routes (%s)', async authorization => {
    const req = Object.assign(new Request('https://test/api' + player(me), {headers:{authorization}}), {env})
    expect((await new PokerAPIRoutes().getRouter().handle(req,env)).status).toBe(401)
  })
})
