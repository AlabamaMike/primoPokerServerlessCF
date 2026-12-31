import {dispatchStaff} from './staff-alerts';
import {sweepEconomy} from "./economy";
import { boundedBody } from './request-limit';
import { rehearsalURL, scratchRequest } from './restore-rehearsal';
import { runCalendar } from './league-scheduler';
import { LobbyDirectory } from './notification-hub'
import {weeklyRecaps} from './engagement';
import { lobby } from './inbox'
import { reminders } from './mail';
import { retryPromotions } from './acquisition'
import { playerSafety } from './player-safety'
import { loginLimit } from './auth-limit'
import { capture } from './operations'
import { WorkerEntrypoint } from 'cloudflare:workers'
import { admin } from './admin'
// Version: 1.0.3 - Request size limits and input sanitization
import { PokerAPIRoutes, WebSocketManager, RNGApiHandler, createRNGApiRouter, RNG_API_ROUTES, CacheHeadersMiddleware, CacheableRequest } from '@primo-poker/api';
import {
  TableDurableObject,
  GameTableDurableObject,
  SecureRNGDurableObject,
  RateLimitDurableObject,
  CacheDO,
  WalletManagerDurableObject as WalletBase
} from '@primo-poker/persistence';
import { ProfileDurableObject, StatisticsAggregator } from '@primo-poker/profiles';
import { logger, LogLevel, errorReporter, ErrorReporter } from '@primo-poker/core';
import { StatsPeriod } from '@primo-poker/shared';

// Export Durable Objects for Cloudflare Workers
export {
  TableDurableObject,
  GameTableDurableObject,
  SecureRNGDurableObject,
  RateLimitDurableObject,
  ProfileDurableObject,
  CacheDO,
  LobbyDirectory
};

export class WalletManagerDurableObject extends WalletBase {
  constructor(private readonly ctx: DurableObjectState, private readonly bindings: Env) {
    super(ctx, bindings);
  }
  override fetch(req: Request) {
    if (req.url === rehearsalURL)
      return scratchRequest(req, this.ctx, this.bindings.ENVIRONMENT, this.bindings.WALLET_DO, 'wallet');
    return super.fetch(req);
  }
}

// Environment interface
interface Env {
  EMAIL?: SendEmail;
  DB: D1Database;
  SESSION_STORE: KVNamespace;
  METRICS_NAMESPACE: KVNamespace; // For metrics storage
  HAND_HISTORY_BUCKET: R2Bucket;
  AUDIT_BUCKET: R2Bucket; // For RNG audit logs
  AVATAR_BUCKET: R2Bucket; // For player avatars
  TABLE_OBJECTS: DurableObjectNamespace;
  LOBBY_COORDINATOR: DurableObjectNamespace;
  GAME_TABLES: DurableObjectNamespace; // Our new GameTable Durable Objects
  SECURE_RNG_DO: DurableObjectNamespace; // SecureRNG Durable Objects
  RATE_LIMIT_DO: DurableObjectNamespace; // Rate Limiting Durable Objects
  GAME_TABLE_DO: DurableObjectNamespace; // For permission checks
  PROFILE_DO: DurableObjectNamespace; // Profile Durable Objects
  CACHE_DO: DurableObjectNamespace; // Distributed Cache Durable Objects
  WALLET_DO: DurableObjectNamespace; // WalletManagerDurableObject instances
  TOURNAMENT_QUEUE: Queue;
  ANALYTICS: AnalyticsEngineDataset;
  
  // Secrets
  JWT_SECRET: string;
  WALLET_HMAC_SECRET: string;
  DATABASE_ENCRYPTION_KEY: string;
  ANTHROPIC_API_KEY?: string;
  
  // Environment variables
  ENVIRONMENT: string;
  NODE_ENV?: string;
  ALLOWED_ORIGINS?: string;
  MAX_AVATAR_SIZE?: string;
  CDN_BASE_URL?: string;
}

// Initialize API routes and WebSocket manager
let apiRoutes: PokerAPIRoutes;
let wsManager: WebSocketManager;
let rngApiRouter: ReturnType<typeof createRNGApiRouter>;

// Only the console Worker's service binding can invoke this named entrypoint.
export class StaffService extends WorkerEntrypoint<Env> {
  fetch(request: Request) {
    return admin(request, this.env)
  }
}

export default {
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    // Configure logging based on environment
    const logLevel = env.ENVIRONMENT === 'production' ? LogLevel.INFO : LogLevel.DEBUG;
    logger.setLogLevel(logLevel);
    
    // Configure error reporting (getInstance will handle options properly)
    ErrorReporter.getInstance({
      analyticsEndpoint: env.ANALYTICS,
      kvNamespace: env.SESSION_STORE as any, // Using SESSION_STORE for error storage
      environment: env.ENVIRONMENT,
      samplingRate: env.ENVIRONMENT === 'production' ? 0.1 : 1.0, // 10% sampling in production
    });
    
    // Initialize services
    if (!apiRoutes) {
      apiRoutes = new PokerAPIRoutes();
    }
    
    if (!wsManager) {
      wsManager = new WebSocketManager(env.JWT_SECRET);
    }
    
    if (!rngApiRouter) {
      rngApiRouter = createRNGApiRouter(env);
    }

    try {
      const url = new URL(request.url);
      
      if (/^\/(?:api\/)?admin(?:\/|$)|^\/api\/wallet\/(?:stats|warm-cache)(?:\/|$)/i.test(url.pathname)) {
        return Response.json({ success: false, error: { code: '404', message: 'Not found' } }, { status: 404 })
      }
      // Handle WebSocket upgrade requests
      if (request.headers.get('Upgrade') === 'websocket') {
        return handleWebSocketUpgrade(request, env);
      }

      if (request.method==='POST' && /^\/api\/auth\/login\/?$/i.test(url.pathname)) {
        const limited = await loginLimit(request,env.DB,false)
        if (limited) return limited
      }
      // Handle API routes
      if (url.pathname.startsWith('/api/')) {
        if (request.body || request.headers.has('Content-Length')) {
          const limited = await boundedBody(request);
          if (!limited) return Response.json({
            success: false, error: {code:'PAYLOAD_TOO_LARGE', message:'Request payload too large'},
            timestamp: new Date().toISOString()
          }, {status:413, headers:{'Cache-Control':'private, no-store','Access-Control-Allow-Origin':'*'}});
          request = limited;
        }

        // Check if it's an RNG API route
        for (const [path, operation] of Object.entries(RNG_API_ROUTES)) {
          if (url.pathname === path) {
            return await rngApiRouter.handleRequest(request, operation);
          }
        }
        
        // Handle other API routes
        const extendedRequest = new Request(request.url, {
          method: request.method,
          headers: request.headers,
          body: request.body,
        });
        
        // Attach environment to the request object
        (extendedRequest as any).env = env;
        (extendedRequest as any).ctx = ctx;
        
        // Get response from API routes
        const response = /^\/api\/(clubs|notifications|rankings|economy|community|referrals|engagement|matchmaking|feedback|cases|account)(\/|$)/.test(url.pathname)
          ? await playerSafety(extendedRequest,env,ctx).catch(()=>Response.json({success:false,error:{code:'503',message:'Service unavailable'}},{status:503}))
          : await apiRoutes.getRouter().handle(extendedRequest, env, ctx);
        
        // Keep live occupancy, friendships and changes to profile visibility out of caches.
        if (response.status !== 101 && /^\/api\/(status|clubs|notifications|rankings|economy|community|referrals|engagement|matchmaking|account|feedback|cases|challenges|achievements|auth|health|tables|lobby|profiles|friends|wallet|players|leaderboards|notes|blocks|games|tournaments|monitoring)(\/|$)/.test(url.pathname)) {
          const live = new Response(response.body, response);
          live.headers.set('X-Content-Type-Options','nosniff');
          live.headers.set('Referrer-Policy','no-referrer');
          live.headers.set('Cache-Control', 'private, no-store');
          live.headers.set('Access-Control-Allow-Origin', '*');
          live.headers.set('Access-Control-Expose-Headers', 'Retry-After, X-RateLimit-Remaining, X-RateLimit-Reset');
          return live;
        }

        // Apply cache headers based on route and authentication
        const cachedResponse = await CacheHeadersMiddleware.middleware()(extendedRequest as CacheableRequest, response);
        
        // Apply ETag middleware for cacheable responses
        const finalResponse = await CacheHeadersMiddleware.etagMiddleware()(extendedRequest as CacheableRequest, cachedResponse);
        
        return finalResponse;
      }

      // Handle static content or SPA routing
      if (url.pathname === '/' || url.pathname.startsWith('/app/')) {
        const htmlResponse = new Response(getIndexHTML(), {
          headers: { 'Content-Type': 'text/html' },
        });
        
        // Apply cache headers for static HTML
        return CacheHeadersMiddleware.setCacheHeaders(htmlResponse, 'cache', { ttl: 3600, edge: true }, request.url);
      }

      // 404 for other routes
      return new Response('Not Found', { status: 404 });

    } catch (error) {
      // Never export a player token, request URL or headers with telemetry.
      logger.critical('Worker request failed', new Error('Worker request failed'), { method:request.method });
      return new Response('Internal Server Error', { status: 500 });
    }
  },

  // Queue handler for tournament processing
  async queue(batch: MessageBatch<any>, env: Env): Promise<void> {
    for (const message of batch.messages) {
      try {
        await processTournamentMessage(message.body, env);
        message.ack();
      } catch (error) {
        logger.error('Queue processing error', error, { 
          messageId: message.id,
        });
        await errorReporter.report(error, {
          queue: 'tournament',
          messageId: message.id,
        });
        message.retry();
      }
    }
  },

  // Scheduled event handler for cleanup and maintenance
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    switch (event.cron) {
      case '7 * * * *':
        ctx.waitUntil(capture(env));
        ctx.waitUntil(lobby(env).fetch('https://internal/rankings/close',{method:'POST'}).then(r=>{
          if(!r.ok)throw Error('Ranking rollover unavailable')
        }));
        break;
      case '*/10 * * * *':
        ctx.waitUntil(lobby(env).fetch('https://internal/staff/integrity', {
          method: 'POST', body: JSON.stringify({ mode: 'scheduled' })
        }).then(response => {
          if (!response.ok) throw Error('Integrity scan unavailable');
        }));
        ctx.waitUntil(dispatchStaff(env));
        ctx.waitUntil(retryPromotions(env));
        ctx.waitUntil(sweepEconomy(env));
        ctx.waitUntil(runCalendar(env));
        ctx.waitUntil(reminders(env));
        ctx.waitUntil(weeklyRecaps(env));
        break;
      case '*/15 * * * *': // Every 15 minutes
        ctx.waitUntil(cleanupStaleConnections(env));
        break;
      case '0 */6 * * *': // Every 6 hours
        ctx.waitUntil(cleanupOldHandHistory(env));
        break;
      case '0 2 * * *': // Daily at 2 AM
        ctx.waitUntil(runDailyMaintenance(env));
        break;
      case '0 * * * *': // Every hour
        ctx.waitUntil(runHourlyStatisticsAggregation(env));
        break;
      case '0 3 * * *': // Daily at 3 AM
        ctx.waitUntil(runDailyStatisticsAggregation(env));
        break;
      case '0 4 * * 1': // Weekly on Monday at 4 AM
        ctx.waitUntil(runWeeklyStatisticsAggregation(env));
        break;
      case '0 5 1 * *': // Monthly on the 1st at 5 AM
        ctx.waitUntil(runMonthlyStatisticsAggregation(env));
        break;
    }
  },
};

// Browser JS cannot read an HTTP failure during upgrade. The opt-in
// transport closes immediately without registering a session or seat.
function refused(status:number,code:string,message:string,browser:boolean,protocol?:string) {
  const retryAfter=status===429?10:undefined
  if(!browser)return new Response(message,{status,headers:retryAfter?{'Retry-After':String(retryAfter)}:{}})
  const pair=new WebSocketPair()
  pair[1].accept()
  pair[1].send(JSON.stringify({type:'error',payload:{code,error:message,retryAfter}}))
  pair[1].close(status===429?4008:status===401?4001:4000,code)
  return new Response(null,{status:101,webSocket:pair[0],headers:protocol?{'Sec-WebSocket-Protocol':protocol}:{}})
}

// WebSocket upgrade handler
async function handleWebSocketUpgrade(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  const browser=url.searchParams.get('browser')==='1'
  if (url.pathname === '/api/notifications/socket') {
    const [protocol, access] = (request.headers.get('Sec-WebSocket-Protocol') ?? '').split(',').map(s=>s.trim())
    const negotiated=protocol==='primo.notifications.v1'?protocol:undefined
    if(!negotiated||!access||access.length>4096)return refused(401,'INVALID_PROTOCOL','Notification protocol and token required',browser,negotiated)
    const auth = new (await import('@primo-poker/security')).AuthenticationManager(env.JWT_SECRET, env.DB)
    const {valid,payload}=await auth.verifyAccessToken(access)
    if(!valid||!payload?.exp)return refused(401,'AUTH_REQUIRED','Sign in again',browser,protocol)
    const headers=new Headers(request.headers)
    for(const key of ['Cookie','Authorization']) headers.delete(key)
    headers.set('Sec-WebSocket-Protocol', negotiated)
    headers.set('X-Player-ID',payload.userId)
    headers.set('X-Session-ID',payload.sessionId)
    headers.set('X-Expires',String(payload.exp*1000))
    const response=await lobby(env).fetch('https://internal/inbox/socket',{headers})
    if(response.status===429)return refused(429,'CONNECTION_LIMIT','Too many notification connections',browser,protocol)
    if(response.status===401)return refused(401,'AUTH_REQUIRED','Sign in again',browser,protocol)
    return response
  }
  const token = url.searchParams.get('token') || undefined;
  const tableId = url.searchParams.get('tableId') || undefined;

  if (!token || token.length > 4096 || !tableId || !/^[a-zA-Z0-9_-]{1,96}$/.test(tableId) ||
      ['lobby','undefined','null'].includes(tableId)) return new Response('Invalid connection parameters',{status:400})
  try {
    const auth = new (await import('@primo-poker/security')).AuthenticationManager(env.JWT_SECRET, env.DB)
    const {valid,payload}=await auth.verifyAccessToken(token)
    if(!valid || !payload) return refused(401,'AUTH_REQUIRED','Authentication failed',browser)
    const headers = new Headers(request.headers)
    headers.delete('Cookie')
    headers.delete('Authorization')
    headers.set('X-Player-ID',payload.userId)
    headers.set('X-Username',payload.username)
    const board=url.searchParams.get('table') ?? '1'
    if(!/^[1-4]$/.test(board))return refused(400,'INVALID_TABLE_NUMBER','Invalid table number',browser)
    headers.set('X-Spectator-Table',board)
    headers.set('X-Browser-Close',url.searchParams.get('browser')==='1'?'1':'0')
    headers.set('X-Table-ID',tableId)
    headers.set('X-Session-ID',payload.sessionId)
    headers.set('X-Roles','player')
    const table=env.GAME_TABLES.get(env.GAME_TABLES.idFromName(tableId))
    const response=await table.fetch('https://internal/socket',{headers})
    if(browser && response.status===404)return refused(404,'TABLE_UNAVAILABLE','Table unavailable',true)
    if(browser && response.status===409 && response.headers.get('X-Poker-Error')==='TOURNAMENT_CLOSED')
      return refused(409,'TOURNAMENT_CLOSED','Tournament closed',true)
    if(response.status===400 && response.headers.get('X-Poker-Error')==='INVALID_TABLE_NUMBER')
      return refused(400,'INVALID_TABLE_NUMBER','Invalid table number',browser)
    return response
  } catch {
    return new Response('Socket temporarily unavailable',{status:503})
  }
}

async function processTournamentMessage(message: any, env: Env): Promise<void> {
  switch (message.type) {
    case 'start_tournament':
      await startTournament(message.tournamentId, env);
      break;
    case 'advance_blinds':
      await advanceBlinds(message.tournamentId, env);
      break;
    case 'eliminate_player':
      await eliminatePlayer(message.tournamentId, message.playerId, env);
      break;
    case 'finish_tournament':
      await finishTournament(message.tournamentId, env);
      break;
  }
}

async function startTournament(tournamentId: string, env: Env): Promise<void> {
  // Implementation for starting tournament
  logger.info('Starting tournament', { tournamentId });
}

async function advanceBlinds(tournamentId: string, env: Env): Promise<void> {
  // Implementation for advancing blind levels
  logger.info('Advancing blinds for tournament', { tournamentId });
}

async function eliminatePlayer(tournamentId: string, playerId: string, env: Env): Promise<void> {
  // Implementation for player elimination
  logger.info('Eliminating player from tournament', { playerId, tournamentId });
}

async function finishTournament(tournamentId: string, env: Env): Promise<void> {
  // Implementation for finishing tournament
  logger.info('Finishing tournament', { tournamentId });
}

// Maintenance functions
async function cleanupStaleConnections(env: Env): Promise<void> {
  if (wsManager) {
    wsManager.cleanup();
  }
  
  // Log cleanup metrics
  if (env.ANALYTICS) {
    env.ANALYTICS.writeDataPoint({
      blobs: ['cleanup', 'stale_connections'],
      doubles: [Date.now()],
      indexes: [env.ENVIRONMENT],
    });
  }
}

async function cleanupOldHandHistory(env: Env): Promise<void> {
  // Clean up hand history older than 30 days
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);
  
  try {
    const objects = await env.HAND_HISTORY_BUCKET.list({
      prefix: 'hand-history/',
    });

    for (const object of objects.objects) {
      if (object.uploaded && object.uploaded < thirtyDaysAgo) {
        await env.HAND_HISTORY_BUCKET.delete(object.key);
      }
    }
  } catch (error) {
    logger.error('Hand history cleanup error', error as Error);
  }
}

async function runDailyMaintenance(env: Env): Promise<void> {
  // Run database maintenance
  try {
    await env.DB.prepare(`
      DELETE FROM games 
      WHERE created_at < datetime('now', '-7 days')
      AND phase = 'finished'
    `).run();

    await env.DB.prepare(`
      DELETE FROM sessions 
      WHERE expires_at < datetime('now')
    `).run();

    // Log maintenance completion
    if (env.ANALYTICS) {
      env.ANALYTICS.writeDataPoint({
        blobs: ['maintenance', 'daily_cleanup'],
        doubles: [Date.now()],
        indexes: [env.ENVIRONMENT],
      });
    }
  } catch (error) {
    logger.error('Daily maintenance error', error as Error);
  }
}

// Statistics aggregation functions
async function runHourlyStatisticsAggregation(env: Env): Promise<void> {
  try {
    logger.info('Starting hourly statistics aggregation');
    const aggregator = new StatisticsAggregator(env.DB, env.METRICS_NAMESPACE);
    
    // Run incremental updates for recent activity
    await aggregator.runAggregation(StatsPeriod.DAILY);
    
    // Log completion
    if (env.ANALYTICS) {
      env.ANALYTICS.writeDataPoint({
        blobs: ['statistics', 'hourly_aggregation'],
        doubles: [Date.now()],
        indexes: [env.ENVIRONMENT],
      });
    }
  } catch (error) {
    logger.error('Hourly statistics aggregation error', error as Error);
    await errorReporter.report(error, {
      job: 'hourly_statistics_aggregation',
      environment: env.ENVIRONMENT,
    });
  }
}

async function runDailyStatisticsAggregation(env: Env): Promise<void> {
  try {
    logger.info('Starting daily statistics aggregation');
    const aggregator = new StatisticsAggregator(env.DB, env.METRICS_NAMESPACE);
    
    // Run daily aggregation
    await aggregator.runAggregation(StatsPeriod.DAILY);
    
    // Also update weekly stats for the current week
    await aggregator.runAggregation(StatsPeriod.WEEKLY);
    
    // Log completion
    if (env.ANALYTICS) {
      env.ANALYTICS.writeDataPoint({
        blobs: ['statistics', 'daily_aggregation'],
        doubles: [Date.now()],
        indexes: [env.ENVIRONMENT],
      });
    }
  } catch (error) {
    logger.error('Daily statistics aggregation error', error as Error);
    await errorReporter.report(error, {
      job: 'daily_statistics_aggregation',
      environment: env.ENVIRONMENT,
    });
  }
}

async function runWeeklyStatisticsAggregation(env: Env): Promise<void> {
  try {
    logger.info('Starting weekly statistics aggregation');
    const aggregator = new StatisticsAggregator(env.DB, env.METRICS_NAMESPACE);
    
    // Run weekly aggregation
    await aggregator.runAggregation(StatsPeriod.WEEKLY);
    
    // Also update monthly stats for the current month
    await aggregator.runAggregation(StatsPeriod.MONTHLY);
    
    // Log completion
    if (env.ANALYTICS) {
      env.ANALYTICS.writeDataPoint({
        blobs: ['statistics', 'weekly_aggregation'],
        doubles: [Date.now()],
        indexes: [env.ENVIRONMENT],
      });
    }
  } catch (error) {
    logger.error('Weekly statistics aggregation error', error as Error);
    await errorReporter.report(error, {
      job: 'weekly_statistics_aggregation',
      environment: env.ENVIRONMENT,
    });
  }
}

async function runMonthlyStatisticsAggregation(env: Env): Promise<void> {
  try {
    logger.info('Starting monthly statistics aggregation');
    const aggregator = new StatisticsAggregator(env.DB, env.METRICS_NAMESPACE);
    
    // Run monthly aggregation
    await aggregator.runAggregation(StatsPeriod.MONTHLY);
    
    // Also update yearly and all-time stats
    await aggregator.runAggregation(StatsPeriod.YEARLY);
    await aggregator.runAggregation(StatsPeriod.ALL_TIME);
    
    // Log completion
    if (env.ANALYTICS) {
      env.ANALYTICS.writeDataPoint({
        blobs: ['statistics', 'monthly_aggregation'],
        doubles: [Date.now()],
        indexes: [env.ENVIRONMENT],
      });
    }
  } catch (error) {
    logger.error('Monthly statistics aggregation error', error as Error);
    await errorReporter.report(error, {
      job: 'monthly_statistics_aggregation',
      environment: env.ENVIRONMENT,
    });
  }
}

// Basic HTML for the poker client
function getIndexHTML(): string {
  return `
<!DOCTYPE html>
<html lang="en">
<head>
    <meta charset="UTF-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <title>Primo Poker</title>
    <style>
        body {
            font-family: 'Segoe UI', Tahoma, Geneva, Verdana, sans-serif;
            margin: 0;
            padding: 20px;
            background: linear-gradient(135deg, #1e3c72 0%, #2a5298 100%);
            color: white;
            min-height: 100vh;
        }
        .container {
            max-width: 1200px;
            margin: 0 auto;
        }
        .header {
            text-align: center;
            margin-bottom: 40px;
        }
        .header h1 {
            font-size: 3rem;
            margin: 0;
            text-shadow: 2px 2px 4px rgba(0,0,0,0.3);
        }
        .header p {
            font-size: 1.2rem;
            opacity: 0.9;
        }
        .features {
            display: grid;
            grid-template-columns: repeat(auto-fit, minmax(300px, 1fr));
            gap: 30px;
            margin-bottom: 40px;
        }
        .feature {
            background: rgba(255,255,255,0.1);
            padding: 30px;
            border-radius: 15px;
            backdrop-filter: blur(10px);
            border: 1px solid rgba(255,255,255,0.2);
        }
        .feature h3 {
            margin-top: 0;
            font-size: 1.5rem;
        }
        .cta {
            text-align: center;
            margin-top: 40px;
        }
        .btn {
            display: inline-block;
            padding: 15px 30px;
            background: #ff6b6b;
            color: white;
            text-decoration: none;
            border-radius: 50px;
            font-weight: bold;
            font-size: 1.1rem;
            transition: transform 0.2s, box-shadow 0.2s;
        }
        .btn:hover {
            transform: translateY(-2px);
            box-shadow: 0 10px 20px rgba(0,0,0,0.3);
        }
    </style>
</head>
<body>
    <div class="container">
        <div class="header">
            <h1>🃏 Primo Poker</h1>
            <p>Professional Serverless Poker Platform</p>
        </div>
        
        <div class="features">
            <div class="feature">
                <h3>🎮 Multiple Game Types</h3>
                <p>Texas Hold'em, Omaha, Seven Card Stud with various betting structures and tournament formats.</p>
            </div>
            <div class="feature">
                <h3>🔒 Provably Fair</h3>
                <p>Cryptographically secure shuffling using Web Crypto API with SHA-256 commitments, verifiable randomness, and complete audit trails.</p>
            </div>
            <div class="feature">
                <h3>⚡ Real-time Play</h3>
                <p>WebSocket-powered live gameplay with instant updates and responsive controls.</p>
            </div>
            <div class="feature">
                <h3>🏆 Tournaments</h3>
                <p>Multi-table tournaments, sit-and-go games, and heads-up matches with automated management.</p>
            </div>
            <div class="feature">
                <h3>☁️ Cloudflare Powered</h3>
                <p>Built on Cloudflare's edge infrastructure for global performance and reliability.</p>
            </div>
            <div class="feature">
                <h3>📊 Advanced Analytics</h3>
                <p>Detailed statistics, hand analysis, and performance tracking for serious players.</p>
            </div>
        </div>
        
        <div class="cta">
            <a href="/app" class="btn">Enter Poker Room</a>
        </div>
    </div>

    <script>
        // Basic WebSocket connection test
        console.log('Primo Poker - Serverless Poker Platform');
        console.log('API Health Check:', '/api/health');
        
        // Test API connection
        fetch('/api/health')
            .then(response => response.json())
            .then(data => console.log('API Status:', data))
            .catch(error => console.error('API Error:', error));
    </script>
</body>
</html>
  `.trim();
}
