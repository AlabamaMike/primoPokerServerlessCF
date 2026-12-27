import { ChatEnhancedWebSocketManager } from '../websocket-chat-enhanced'

class TestChat extends ChatEnhancedWebSocketManager {
  attach(send: (value: string) => void, roles: string[]) {
    this.connections.set('socket', {
      ws: { readyState: WebSocket.OPEN, send } as unknown as WebSocket,
      playerId: 'alice', username: 'Alice', tableId: 'table1',
      isAuthenticated: true, lastActivity: new Date(), roles
    })
  }
}

it.each(['player', 'moderator', 'admin'])('forwards only trusted %s roles and returns retry metadata', async role => {
  const rateLimitInfo = { limit: 5, remaining: 0, retryAfter: 10, resetAt: Date.now() + 10000 }
  const fetch = jest.fn(async (_url: string, _options: RequestInit) =>
    Response.json({ error: 'Rate limit exceeded', rateLimitInfo }, { status: 429 }))
  const chat = new TestChat({
    JWT_SECRET: 'chat-cooldown-test-key-at-least-32-bytes',
    DB: {} as any,
    CHAT_MODERATOR: { idFromName: () => 'table1', get: () => ({ fetch }) } as any
  })
  const send = jest.fn()
  chat.attach(send, [role])
  await chat.handleChatSpecificMessage('socket', JSON.stringify({
    type: 'chat', payload: { message: 'hello', roles: ['admin'], playerId: 'mallory' }
  }))
  expect(fetch).toHaveBeenCalledTimes(1)
  const request = fetch.mock.calls[0]![1]
  expect(new Headers(request.headers).get('X-Roles')).toBe(role === 'player' ? '' : role)
  expect(JSON.parse(String(request.body))).toMatchObject({ playerId: 'alice', message: 'hello' })
  expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({
    type: 'error', payload: { message: 'Rate limit exceeded', rateLimitInfo }
  })
})
