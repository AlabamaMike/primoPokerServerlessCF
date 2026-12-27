import { Context, Next } from 'hono'
import { AuthUser } from './auth'

export const requireRole = (requiredRoles: string[]) => {
  return async (c: Context, next: Next) => {
    const user = c.get('user') as AuthUser | undefined
    
    if (!user) {
      return c.json({ error: 'Unauthorized' }, 401)
    }
    
    const userRoles = user.roles || []
    const hasRequiredRole = requiredRoles.some(role => userRoles.includes(role))
    
    if (!hasRequiredRole) {
      return c.json({ 
        error: 'Forbidden', 
        message: 'Insufficient permissions to access this resource' 
      }, 403)
    }
    
    await next()
  }
}

// itty-router handlers receive a request, while Hono middleware receives a context.
export function requireAdmin(request: { user?: { roles?: string[] } }) {
  if (!request.user) return Response.json({ error: 'Unauthorized' }, { status: 401 })
  if (!request.user.roles?.some(role => role === 'admin' || role === 'superadmin')) {
    return Response.json({ error: 'Forbidden' }, { status: 403 })
  }
}