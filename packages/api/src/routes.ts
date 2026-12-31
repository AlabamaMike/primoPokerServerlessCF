import { EntryTicketSchema } from '@primo-poker/shared';
import { signupAttribution, disconnectSessions, launchDigest, readLaunch, launchError } from '@primo-poker/persistence';
import { fillMissingNames, type EventNames } from './activity-names';
import { z } from 'zod';
import { directory } from './routes/player-directory';
import { IRequest, Router } from 'itty-router';
import { 
  ApiResponse, 
  TableConfigSchema,
  TournamentTemplateSchema,
  RandomUtils,
  PlayerStatus,
  PlayerWallet,
  WorkerEnvironment
} from '@primo-poker/shared';
import { TableManager, logger, LogLevel } from '@primo-poker/core';
import { AuthenticationManager, TokenPayload, PasswordManager, PasswordSchema, UsernameSchema, EmailSchema } from '@primo-poker/security';
import { D1PlayerRepository, D1GameRepository, WalletManager } from '@primo-poker/persistence';
import { HealthChecker } from './routes/health';
import { LobbyTablesRoute } from './routes/lobby/tables';
import { friendRoutes } from './routes/friends';
import { playerNotesRoutes } from './routes/player-notes';
import { profileRoutes } from './routes/profiles';
import { statisticsRoutes } from './routes/statistics';
import { metricsRoutes } from './routes/metrics';
import { walletRoutes } from './routes/wallet-routes';
import { 
  DepositRequestSchema, 
  WithdrawRequestSchema, 
  TransferRequestSchema,
  TransactionQuerySchema,
  validateRequestBody,
  validateQueryParams
} from './validation/wallet-schemas';
import { replay, type CompletedHand } from './hand-replay';
import { equity } from './equity';
import { openCards, dealReceipt } from '@primo-poker/persistence';
import { IdempotencyManager } from './middleware/idempotency';
import { openAPIRoute } from './routes/openapi';

// Extended request interface with authentication
interface AuthenticatedRequest extends IRequest {
  user?: TokenPayload;
  env?: WorkerEnv;
}

type WorkerEnv = WorkerEnvironment;

export class PokerAPIRoutes {
  private router: any; // Using any to avoid itty-router type issues
  private tableManager: TableManager;
  private authManager: AuthenticationManager;
  private walletManager: WalletManager;
  private idempotencyManager: IdempotencyManager;

  constructor() {
    this.router = Router();
    this.tableManager = new TableManager();
    this.authManager = new AuthenticationManager(''); // Will be set from env
    this.walletManager = new WalletManager();
    this.idempotencyManager = new IdempotencyManager();
    
    this.setupRoutes();
  }

  private setupRoutes(): void {
    this.router.options('/api/*', this.handleOptionsRequest.bind(this));
    // Authentication routes
    this.router.get('/api/status', async (req:AuthenticatedRequest) =>
      this.successResponse((await readLaunch(req.env!.DB)).status));
    this.router.get('/api/players/me/status',this.authenticateRequest.bind(this),async(req:AuthenticatedRequest) =>
      this.successResponse((await readLaunch(req.env!.DB,req.user!.userId)).status));
    this.router.post('/api/auth/register', this.handleRegister.bind(this));
    this.router.post('/api/auth/login', this.handleLogin.bind(this));
    this.router.post('/api/auth/refresh', this.handleRefreshToken.bind(this));
    this.router.post('/api/auth/logout', this.authenticateRequest.bind(this), this.handleLogout.bind(this));

    // Player routes
    this.router.get('/api/players/me', this.authenticateRequest.bind(this), this.handleGetProfile.bind(this));
    this.router.put('/api/players/me', this.authenticateRequest.bind(this), this.handleUpdateProfile.bind(this));

    // Enhanced Wallet routes - mount the sub-router with authentication
    this.router.all('/api/wallet', this.authenticateRequest.bind(this), walletRoutes.getRouter().handle);
    this.router.all('/api/wallet/*', this.authenticateRequest.bind(this), walletRoutes.getRouter().handle);

    // Table routes
    const optionalPlayer = async (req:AuthenticatedRequest) => {
      if(req.headers.get('Authorization'))return this.authenticateRequest(req);
    };
    this.router.post('/api/tables/:tableId/close',this.authenticateRequest.bind(this),async(req:AuthenticatedRequest)=>{
      const ns=req.env?.GAME_TABLES;
      if(!ns||!req.user)return this.errorResponse('Authentication required',401);
      const response=await ns.get(ns.idFromName(req.params!.tableId!)).fetch('https://internal/close',{
        method:'POST',headers:{'X-Player-ID':req.user.userId}
      });
      const data=await response.json<{error?:string}>();
      return response.ok?this.successResponse(data):this.errorResponse(data.error??'Close failed',response.status);
    });
    this.router.get('/api/tables', optionalPlayer, this.handleGetTables.bind(this));
    this.router.post('/api/tables', this.authenticateRequest.bind(this), this.handleCreateTable.bind(this));
    this.router.get('/api/tables/:tableId', optionalPlayer, this.handleGetTable.bind(this));
    this.router.get('/api/tables/:tableId/seats', optionalPlayer, this.handleGetTableSeats.bind(this));
    this.router.post('/api/tables/:tableId/join', this.authenticateRequest.bind(this), this.handleJoinTable.bind(this));
    this.router.post('/api/tables/:tableId/leave', this.authenticateRequest.bind(this), this.handleLeaveTable.bind(this));
    this.router.post('/api/tables/:tableId/action', this.authenticateRequest.bind(this), this.handlePlayerAction.bind(this));

    // Game routes
    this.router.get('/api/games/:gameId', this.authenticateRequest.bind(this), this.handleGetGame.bind(this));
    for (const kind of ['replay','equity'] as const)
      this.router.get('/api/games/:gameId/' + kind, this.authenticateRequest.bind(this),
        (req:AuthenticatedRequest) => this.analyzeHand(req,kind));
    this.router.get('/api/games/:gameId/history', this.authenticateRequest.bind(this), this.handleGetGameHistory.bind(this));

    this.router.get('/api/players/me/hands', this.authenticateRequest.bind(this), this.handleGetGameHistory.bind(this));
    this.router.get('/api/monitoring/summary', (req: AuthenticatedRequest) => this.readActivity(req, 'monitor'));

    // Scheduled and on-demand events. Only trusted identity headers reach the table.
    this.router.get('/api/tournaments', (req: AuthenticatedRequest) => this.readActivity(req, 'events'));
    this.router.get('/api/tournaments/:tournamentId', optionalPlayer, (req: AuthenticatedRequest) => this.tournament(req));
    this.router.post('/api/tournaments', this.authenticateRequest.bind(this), (req: AuthenticatedRequest) => this.tournament(req));
    this.router.get('/api/tournaments/:tournamentId/registrations', this.authenticateRequest.bind(this),
      (req: AuthenticatedRequest) => this.tournament(req, 'registrations'));
    for (const operation of ['register','unregister','cancel','waitlist','pause','resume','remove','start']) {
      this.router.post('/api/tournaments/:tournamentId/' + operation, this.authenticateRequest.bind(this),
        (req: AuthenticatedRequest) => this.tournament(req, operation));
    }

    // Lobby routes
    this.router.get('/api/lobby/tables', this.handleGetLobbyTables.bind(this));

    // Health check
    this.router.get('/api/health', this.handleHealthCheck.bind(this));

    const auth = this.authenticateRequest.bind(this);
    for (const path of ['/api/players/search', '/api/friends/search', '/api/blocks', '/api/friends/blocked']) {
      this.router.get(path, auth, directory);
    }
    for (const path of ['/api/players/:playerId/block', '/api/blocks/:playerId', '/api/friends/block/:playerId']) {
      this.router.post(path, auth, directory);
      this.router.delete(path, auth, directory);
    }
    this.router.post('/api/blocks', auth, directory);
    this.router.post('/api/friends/block', auth, directory);

    // Friend routes - mount the sub-router
    this.router.all('/api/friends/*', this.authenticateRequest.bind(this), friendRoutes.handle);

    // Player notes routes - mount the sub-router
    this.router.all('/api/notes/*', auth, playerNotesRoutes.handle);

    // Profile routes - mount the sub-router
    this.router.get('/api/challenges', profileRoutes.handle);
    this.router.get('/api/players/me/challenges', profileRoutes.handle);
    this.router.get('/api/achievements', profileRoutes.handle);
    this.router.get('/api/players/me/progression', profileRoutes.handle);
    this.router.all('/api/profiles/*', profileRoutes.handle);

    this.router.get('/api/players/me/statistics/advanced', this.authenticateRequest.bind(this), statisticsRoutes.handle);
    // Public statistics routes - mount the sub-router
    this.router.all('/api/players/:playerId/statistics', this.authenticateRequest.bind(this), statisticsRoutes.handle);
    this.router.all('/api/leaderboards', statisticsRoutes.handle);

    // Performance metrics routes
    this.router.all('/api/metrics/*', metricsRoutes.handle);

    // OpenAPI documentation routes
    this.router.get('/api/openapi.json', openAPIRoute.handleGetOpenAPIJson.bind(openAPIRoute));
    this.router.get('/api/docs', openAPIRoute.handleGetSwaggerUI.bind(openAPIRoute));
    this.router.get('/api/redoc', openAPIRoute.handleGetReDoc.bind(openAPIRoute));

    // Catch all
    this.router.all('*', this.handleNotFound.bind(this));
  }

  getRouter(): ReturnType<typeof Router> {
    return this.router;
  }

  // Authentication middleware
  private async authenticateRequest(request: AuthenticatedRequest): Promise<Response | void> {
    const authHeader = request.headers.get('Authorization');
    if (!authHeader?.startsWith('Bearer ')) {
      return this.errorResponse('Missing or invalid authorization header', 401);
    }

    const token = authHeader.slice(7);
    
    // Initialize auth manager with secret from env
    if (request.env?.JWT_SECRET) {
      this.authManager = new AuthenticationManager(request.env.JWT_SECRET, request.env.DB, request.headers.get('user-agent') ?? '');
    }

    const result = await this.authManager.verifyAccessToken(token);
    if (!result.valid) {
      return this.errorResponse(result.error || 'Invalid token', 401);
    }

    if (result.payload) {
      request.user = result.payload;
    }
  }

  // Authentication handlers
  private async handleRegister(request: AuthenticatedRequest): Promise<Response> {
    const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
    logger.setContext({ correlationId, operation: 'register' });
    
    logger.info('Register request received', { method: request.method, url: request.url });
    try {
      const body = await request.json() as { username: string; email: string; password: string; campaignCode?:string; referralCode?:string; inviteCode?:string };
      const name = UsernameSchema.safeParse(body?.username);
      const email = EmailSchema.safeParse(body?.email);
      if (!name.success) return this.errorResponse(name.error.issues[0]!.message, 400);
      if (!email.success) return this.errorResponse('Invalid email format', 400);
      body.email = email.data;

      // Validate password strength
      const password = PasswordSchema.safeParse(body.password);
      if (!password.success) return Response.json({success:false,error:{code:'PASSWORD_POLICY',field:'password',
        message:password.error.issues[0]!.message}}, {status:400});

      // Check if user already exists
      if (request.env?.DB) {
        const db=request.env.DB;
        const {policy,status}=await readLaunch(db);
        const blocked=launchError(status);
        if(blocked)return this.errorResponse(blocked.message,blocked.status,blocked.code);
        if(policy.registration==='closed')return this.errorResponse('Registration is closed',403,'REGISTRATION_CLOSED');
        if(policy.registration==='invite'&&!body.inviteCode)return this.errorResponse('Invitation required',403,'INVITE_REQUIRED');
        const validFormat = typeof body.inviteCode==='string' && /^[a-f0-9]{32}$/.test(body.inviteCode);
        if((body.inviteCode!=null && typeof body.inviteCode!=='string') || (policy.registration==='invite' && !validFormat))
          return this.errorResponse('Invalid or unavailable invitation',403,'INVITE_INVALID');
        const digest=validFormat?await launchDigest(body.inviteCode!):null;
        const attribution=await signupAttribution(db,body);
        const invalidAttribution=(field?:string)=>this.errorResponse('Invalid or unavailable acquisition code',400,'ATTRIBUTION_INVALID',field);
        if('invalid' in attribution)return invalidAttribution(attribution.field);
        // Hash the password
        const { hash: passwordHash, salt: passwordSalt } = await PasswordManager.hashPassword(body.password);

        // Create player using a direct database insert to include password fields
        const playerId = RandomUtils.generateUUID();
        const now = new Date().toISOString();
        
        // D1 serializes the conditional insert and redemption as one transaction.
        // Check the policy version again after the password hash.
        const gate=`SELECT CASE
          WHEN COALESCE((SELECT MAX(revision) FROM launch_revisions),0)<>? THEN 'STATUS_CHANGED'
          WHEN ? IS NOT NULL AND unixepoch()*1000>=? AND unixepoch()*1000<? THEN 'MAINTENANCE'
          WHEN ? IS NOT NULL AND (SELECT COUNT(*) FROM players WHERE created_at>=date('now'))>=? THEN 'REGISTRATION_LIMIT'
          WHEN ? IS NOT NULL AND NOT EXISTS(SELECT 1 FROM launch_invites i WHERE digest=?
            AND revoked IS NULL AND expires>? AND (SELECT COUNT(*) FROM launch_redemptions WHERE invite=i.id)<max_uses)
            THEN 'INVITE_INVALID' ${attribution.gate} ELSE 'OK' END decision`;
        const m=policy.maintenance, checkedAt=Date.now();
        const params=[status.revision,m?.start??null,m?.start??null,m?.end??null,
          policy.registrationsPerDay,policy.registrationsPerDay,policy.registration==='invite'?digest:null,digest,checkedAt,...attribution.values(checkedAt)];
        const stmt = db.prepare(`
          INSERT INTO players (id, username, email, password_hash, password_salt, chip_count, status, is_dealer, time_bank, created_at, updated_at)
          SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
          WHERE NOT EXISTS (
            SELECT 1 FROM players WHERE username = ? COLLATE NOCASE
            UNION ALL SELECT 1 FROM players WHERE email = ? COLLATE NOCASE
          ) AND (${gate})='OK'
        `);

        const insert = stmt.bind(
          playerId,
          body.username,
          body.email,
          passwordHash,
          passwordSalt,
          10000,
          PlayerStatus.ACTIVE,
          false,
          30000,
          now,
          now,
          body.username,
          body.email,...params
        );
        const [decision,inserted]=await db.batch([db.prepare(gate).bind(...params),insert,...attribution.write(playerId,checkedAt),
          ...(digest?[db.prepare(`INSERT INTO launch_redemptions(player,invite,redeemed)
          SELECT ?,i.id,? FROM launch_invites i WHERE i.digest=? AND EXISTS(SELECT 1 FROM players WHERE id=?)
            AND i.revoked IS NULL AND i.expires>? AND (SELECT COUNT(*) FROM launch_redemptions WHERE invite=i.id)<i.max_uses`)
            .bind(playerId,checkedAt,digest,playerId,checkedAt)]:[])]);
        const code=String((decision!.results[0] as {decision:string}).decision);
        if(code==='CAMPAIGN_INVALID')return invalidAttribution('campaignCode');
        if(code==='REFERRAL_INVALID')return invalidAttribution('referralCode');
        if(code==='ATTRIBUTION_INVALID')return invalidAttribution();
        if(code==='STATUS_CHANGED')return this.errorResponse('Refresh service status and retry',409,code);
        if(code==='MAINTENANCE')return this.errorResponse('Maintenance in progress',503,code);
        if(code==='REGISTRATION_LIMIT')return this.errorResponse('Daily registration limit reached',409,code);
        if(code!=='OK')return this.errorResponse('Invalid or unavailable invitation',403,code);
        if (!inserted!.meta.changes) return this.errorResponse('Username or email already exists', 409);

        // Initialize auth manager and generate tokens for the new user
        if (request.env?.JWT_SECRET) {
          this.authManager = new AuthenticationManager(request.env.JWT_SECRET, request.env.DB, request.headers.get('user-agent') ?? '');
        }

        // Generate tokens for the new user
        const tokens = await this.authManager.createTokensForUser({
          userId: playerId,
          username: body.username,
          email: body.email,
          roles: ['player'],
        });

        logger.info('User registration successful', { 
          userId: playerId, 
          username: body.username,
          email: body.email 
        });

        return this.successResponse({
          user: {
            id: playerId,
            username: body.username,
            email: body.email,
            chipCount: 10000,
            createdAt: now,
          },
          tokens: tokens,
          message: 'Registration successful'
        });
      }

      logger.error('Database not available during registration');
      return this.errorResponse('Database not available', 500);
    } catch (error) {
      logger.error('Registration error', error, { correlationId });
      if (error instanceof SyntaxError) return this.errorResponse('Invalid request body', 400);
      return this.errorResponse('Registration failed', 500);
    } finally {
      logger.clearContext();
    }
  }

  private async handleLogin(request: AuthenticatedRequest): Promise<Response> {
    const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
    logger.setContext({ correlationId, operation: 'login' });
    
    try {
      const body = await request.json() as { username: string; password: string };
      
      if (!body.username || !body.password) {
        logger.warn('Login failed - missing credentials');
        return this.errorResponse('Username and password required', 400);
      }

      logger.info('Login attempt', { username: body.username });

      // Initialize auth manager
      if (request.env?.JWT_SECRET) {
        this.authManager = new AuthenticationManager(request.env.JWT_SECRET, request.env.DB, request.headers.get('user-agent') ?? '');
      }

      const result = await this.authManager.authenticate({
        username: body.username,
        password: body.password,
      }, request.env?.DB);

      if (result.restriction) return Response.json({success:false,error:{
        code:'ACCOUNT_RESTRICTED',message:'Account restricted',restriction:result.restriction,appealPath:'/api/account/appeal'
      }}, {status:403,headers:{'Cache-Control':'private, no-store'}});
      if (!result.success) {
        logger.warn('Login failed - invalid credentials', { username: body.username });
        return this.errorResponse('Invalid username or password', 401);
      }

      logger.info('Login successful', { 
        userId: result.user?.id,
        username: body.username 
      });

      return this.successResponse({
        user: result.user,
        tokens: result.tokens,
        message: 'Login successful'
      });
    } catch (error) {
      logger.error('Login error', error, { correlationId });
      return this.errorResponse('Invalid request body', 400);
    } finally {
      logger.clearContext();
    }
  }

  private async handleRefreshToken(request: AuthenticatedRequest): Promise<Response> {
    try {
      const body = await request.json() as { refreshToken: string };
      
      if (!body.refreshToken) {
        return this.errorResponse('Refresh token required', 400);
      }

      if (request.env?.JWT_SECRET) {
        this.authManager = new AuthenticationManager(request.env.JWT_SECRET, request.env.DB, request.headers.get('user-agent') ?? '');
      }

      const result = await this.authManager.refreshTokens(body.refreshToken);

      if (!result.success) {
        return this.errorResponse(result.error || 'Token refresh failed', 401);
      }

      return this.successResponse(result.tokens);
    } catch (error) {
      return this.errorResponse('Invalid request body', 400);
    }
  }

  private async handleLogout(request: AuthenticatedRequest): Promise<Response> {
    if (!request.user) {
      return this.errorResponse('Not authenticated', 401);
    }

    await this.authManager.revokeSession(request.user.userId, request.user.sessionId);
    await disconnectSessions(request.env?.LOBBY_COORDINATOR, request.user.userId, [request.user.sessionId]);
    return this.successResponse({ message: 'Logged out successfully' });
  }

  // Player handlers
  private async handleGetProfile(request: AuthenticatedRequest): Promise<Response> {
    if (!request.user || !request.env) {
      return this.errorResponse('Not authenticated', 401);
    }

    try {
      const playerRepo = new D1PlayerRepository(request.env.DB);
      const player = await playerRepo.findById(request.user.userId);

      if (!player) {
        return this.errorResponse('Player not found', 404);
      }

      const wallet = await walletRoutes.spendable(request.env, request.user.userId);
      return this.successResponse({ ...player, chipCount: wallet });
    } catch (error) {
      return this.errorResponse('Failed to fetch profile', 500);
    }
  }

  private async handleUpdateProfile(request: AuthenticatedRequest): Promise<Response> {
    if (!request.user || !request.env) {
      return this.errorResponse('Not authenticated', 401);
    }

    try {
      const body = await request.json() as Record<string, unknown>;
      if (!body || typeof body !== 'object' || Array.isArray(body) ||
          !Object.keys(body).length || Object.keys(body).some(k => k !== 'username' && k !== 'email'))
        return this.errorResponse('Expected username or email', 400);
      const name = UsernameSchema.optional().safeParse(body.username);
      const email = EmailSchema.optional().safeParse(body.email);
      if (!name.success) return this.errorResponse(name.error.issues[0]!.message, 400);
      if (!email.success) return this.errorResponse('Invalid email format', 400);

      // The comparison and write must share one D1 statement to avoid races.
      const id = request.user.userId;
      const db = request.env.DB;
      const changed = await db.prepare(
        'UPDATE players SET username=COALESCE(?,username), email=COALESCE(?,email), updated_at=? ' +
        'WHERE id=? AND NOT EXISTS (SELECT 1 FROM players WHERE id<>? AND username=? COLLATE NOCASE ' +
        'UNION ALL SELECT 1 FROM players WHERE id<>? AND email=? COLLATE NOCASE)'
      ).bind(name.data ?? null, email.data ?? null, new Date().toISOString(), id, id,
        name.data ?? null, id, email.data ?? null).run();
      const player = await new D1PlayerRepository(db).findById(id);
      if (!player) return this.errorResponse('Player not found', 404);
      if (!changed.meta.changes) return this.errorResponse('Username or email already exists', 409);
      return this.successResponse({...player, chipCount: await walletRoutes.spendable(request.env, id)});
    } catch (error) {
      if (error instanceof SyntaxError) return this.errorResponse('Invalid request body', 400);
      return this.errorResponse('Failed to update profile', 500);
    }
  }

  // Table handlers
  private async handleGetTables(request: AuthenticatedRequest): Promise<Response> {
    try {
      const knownTableId = request.query?.tableId;
      if (!knownTableId) {
        const response = await this.handleGetLobbyTables(request);
        if (!response.ok) return response;
        const { data } = await response.json<{ data: import('./routes/lobby/tables').LobbyTablesResponse }>();
        return this.successResponse(data.tables.map(({ seats, stakes, ...table }) => ({
          ...table, stakes: { smallBlind: stakes.smallBlind, bigBlind: stakes.bigBlind },
          playerCount: seats.occupied, maxPlayers: seats.total
        })));
      }
      const tables = [];
      if (knownTableId && request.env?.GAME_TABLES) {
        try {
          const durableObjectId = request.env.GAME_TABLES.idFromName(knownTableId as string);
          const gameTable = request.env.GAME_TABLES.get(durableObjectId);
          
          const stateResponse = await gameTable.fetch(`http://internal/state`, {
            method: 'GET',headers:{'X-Player-ID':request.user?.userId??''},
          });
          
          if (stateResponse.ok) {
            const tableState = await stateResponse.json() as any;
            tables.push({
              id: tableState.tableId,
              name: tableState.config.name,
              gameType: tableState.config.gameType,
              stakes: {
                smallBlind: tableState.config.smallBlind,
                bigBlind: tableState.config.bigBlind,
              },
              playerCount: tableState.playerCount,
              maxPlayers: tableState.config.maxPlayers,
              isActive: tableState.isActive,
            });
          }
        } catch (error) {
          logger.error('Error fetching table state', error);
        }
      }
      
      return this.successResponse(tables);
    } catch (error) {
      return this.errorResponse('Failed to fetch tables', 500);
    }
  }

  private async handleCreateTable(request: AuthenticatedRequest): Promise<Response> {
    const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
    logger.setContext({ 
      correlationId, 
      operation: 'createTable',
      userId: request.user?.userId,
      username: request.user?.username 
    });
    
    logger.info('Create table request received');
    
    if (!request.user) {
      logger.error('Create table failed - user not authenticated');
      return this.errorResponse('Not authenticated', 401);
    }

    if (!request.env?.GAME_TABLES) {
      logger.error('GAME_TABLES namespace not available');
      return this.errorResponse('Server configuration error', 500);
    }

    let config: any;
    try {
      logger.debug('Parsing request body');
      const body = await request.json() as Record<string, any>;

      
      // Validate table configuration
      config = {
        ...body,
        id: RandomUtils.generateUUID(),
      };
      
      logger.info('Creating table', { tableId: config.id });


      const configResult = TableConfigSchema.safeParse(config);

      if (!configResult.success) {
        logger.error('Table config validation failed', configResult.error.format());
        return this.errorResponse('Invalid table configuration', 400);
      }
      logger.debug('Config validation passed');

      // Create table using Durable Object
      const tableId = config.id;
      logger.debug('Creating Durable Object for table', { tableId });
      
      const durableObjectId = request.env.GAME_TABLES.idFromName(tableId);
      const gameTable = request.env.GAME_TABLES.get(durableObjectId);
      
      // Send create request to Durable Object
      if(body.clubId!==undefined && !z.string().uuid().safeParse(body.clubId).success)return this.errorResponse('Invalid club',400,'INVALID_CLUB_INPUT','clubId');
      const requestPayload = { config: configResult.data, clubId:body.clubId };
      logger.debug('Sending create request to Durable Object', { tableId });
      
      const createResponse = await gameTable.fetch(`http://internal/create`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Creator-ID': request.user.userId,
          'X-Creator-Username': request.user.username,
        },
        body: JSON.stringify(requestPayload),
      });
      
      logger.debug('Durable Object response received', { status: createResponse.status });

      if (!createResponse.ok) {
        const rejected=await createResponse.json<{error?:string;code?:string}>().catch(()=>null);
        const error=rejected?.error;
        logger.error('Durable Object returned error', { status: createResponse.status, error });
        return this.errorResponse(error || 'Failed to create table', createResponse.status,rejected?.code);
      }

      const tableData = await createResponse.json() as any;
      logger.info('Table created successfully', { tableId, tableData });
      
      const finalResponse = {
        tableId: tableId,
        ...tableData,
      };
      
      return this.successResponse(finalResponse);
    } catch (error: any) {
      logger.critical('Critical error in handleCreateTable', error, {
        correlationId,
        tableId: config?.id,
        errorDetails: JSON.stringify(error, Object.getOwnPropertyNames(error))
      });
      
      return this.errorResponse(`Failed to create table: ${error?.message || 'Unknown error'}`, 500);
    } finally {
      logger.clearContext();
    }
  }

  private async handleGetTable(request: AuthenticatedRequest): Promise<Response> {
    const tableId = request.params?.tableId;
    if (!tableId) {
      return this.errorResponse('Table ID required', 400);
    }

    if (!request.env?.GAME_TABLES) {
      return this.errorResponse('Server configuration error', 500);
    }

    try {
      const durableObjectId = request.env.GAME_TABLES.idFromName(tableId);
      const gameTable = request.env.GAME_TABLES.get(durableObjectId);
      
      const board = new URL(request.url).searchParams.get('table');
      const stateResponse = await gameTable.fetch('http://internal/state' + (board === null ? '' : '?table=' + encodeURIComponent(board)), {
        method: 'GET',headers:{'X-Player-ID':request.user?.userId??''},
      });
      
      if (!stateResponse.ok) {
        return this.errorResponse('Table not found', 404);
      }

      const tableState = await stateResponse.json();
      return this.successResponse(tableState);
    } catch (error) {
      logger.error('Get table error', error);
      return this.errorResponse('Failed to fetch table', 500);
    }
  }

  private async handleJoinTable(request: AuthenticatedRequest): Promise<Response> {
    const tableId = request.params?.tableId;
    const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
    
    logger.setContext({ 
      correlationId, 
      operation: 'joinTable',
      tableId: tableId || '',
      userId: request.user?.userId || '',
      username: request.user?.username || ''
    });

    if (!tableId || !request.user) {
      logger.warn('Join table failed - missing required parameters');
      return this.errorResponse('Table ID and authentication required', 400);
    }

    if (!request.env?.GAME_TABLES) {
      logger.error('GAME_TABLES namespace not available');
      return this.errorResponse('Server configuration error', 500);
    }

    try {
      logger.info('Join table request', { tableId, playerId: request.user.userId });
      const body = await request.json() as { buyIn?: number; password?: string };
      
      // Get the table's durable object
      const durableObjectId = request.env.GAME_TABLES.idFromName(tableId);
      const gameTable = request.env.GAME_TABLES.get(durableObjectId);

      // Send join request to Durable Object
      const joinResponse = await gameTable.fetch(`http://internal/join`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Player-ID': request.user.userId,
          'X-Username': request.user.username,
        },
        body: JSON.stringify({
          playerId: request.user.userId,
          buyIn: body.buyIn ?? 100, // Default buy-in
          password: body.password,
        }),
      });

      if (!joinResponse.ok) {
        const rejected=await joinResponse.json<{error?:string;code?:string}>().catch(()=>null);
        const error=rejected?.error;
        logger.warn('Join table failed', { tableId, error, status: joinResponse.status });
        return this.errorResponse(error || 'Failed to join table', joinResponse.status,rejected?.code);
      }

      const result = await joinResponse.json();
      logger.info('Player joined table successfully', { tableId, playerId: request.user.userId });
      return this.successResponse(result);
    } catch (error) {
      logger.error('Join table error', error, { correlationId, tableId });
      return this.errorResponse('Failed to join table', 500);
    } finally {
      logger.clearContext();
    }
  }

  private async handleLeaveTable(request: AuthenticatedRequest): Promise<Response> {
    const tableId = request.params?.tableId;
    if (!tableId || !request.user) {
      return this.errorResponse('Table ID and authentication required', 400);
    }
    
    if (!request.env?.GAME_TABLES) {
      return this.errorResponse('Server configuration error', 500);
    }

    try {
      // Get the table's durable object
      const durableObjectId = request.env.GAME_TABLES.idFromName(tableId);
      const gameTable = request.env.GAME_TABLES.get(durableObjectId);
      
      // Send leave request to Durable Object
      const leaveResponse = await gameTable.fetch(`http://internal/leave`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Player-ID': request.user.userId,
        },
      });
      
      if (!leaveResponse.ok) {
        const error = await leaveResponse.json() as any;
        return this.errorResponse(error.error || 'Failed to leave table', leaveResponse.status);
      }
      
      const result = await leaveResponse.json();
      return this.successResponse(result);
    } catch (error) {
      logger.error('Leave table error', error);
      return this.errorResponse('Failed to leave table', 500);
    }
  }

  private async handlePlayerAction(request: AuthenticatedRequest): Promise<Response> {
    const tableId = request.params?.tableId;
    if (!tableId || !request.user) {
      return this.errorResponse('Table ID and authentication required', 400);
    }

    try {
      const body = await request.json() as { action: string; amount?: number };
      
      // Get the table's durable object
      if (!request.env?.GAME_TABLES) {
        return this.errorResponse('Service unavailable', 503);
      }

      const durableObjectId = request.env.GAME_TABLES.idFromName(tableId);
      const gameTable = request.env.GAME_TABLES.get(durableObjectId);
      
      const response = await gameTable.fetch(`https://table-object/action`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Player-ID': request.user.userId },
        body: JSON.stringify({
          action: body.action,
          amount: body.amount,
        }),
      });
      const result = await response.json();

      return new Response(JSON.stringify(result), {
        status: response.status,
        headers: { 'Content-Type': 'application/json' },
      });
    } catch (error) {
      return this.errorResponse('Failed to process action', 500);
    }
  }

  // Game handlers
  private async handleGetGame(request: AuthenticatedRequest): Promise<Response> {
    const gameId = request.params?.gameId;
    if (!gameId || !request.user || !request.env) {
      return this.errorResponse('Game ID and authentication required', 400);
    }

    try {
      const gameRepo = new D1GameRepository(request.env.DB);
      const game = await gameRepo.findById(gameId);

      if (!game) {
        return this.errorResponse('Game not found', 404);
      }

      return this.successResponse(game);
    } catch (error) {
      return this.errorResponse('Failed to fetch game', 500);
    }
  }

  private async analyzeHand(req: AuthenticatedRequest, kind: 'replay' | 'equity') {
    const player = req.user?.userId;
    if (!player) return this.errorResponse('Authentication required', 401);
    const game = req.params?.gameId;
    const query = new URL(req.url).searchParams;
    const decision = query.get('decision');
    if (!game || !z.string().uuid().safeParse(game).success)
      return this.errorResponse('Invalid game ID', 400, 'INVALID_REPLAY_QUERY', 'gameId');
    let count = 0;
    query.forEach(() => count++);
    if (kind === 'replay' ? count : count !== 1 || !decision || !/^(0|[1-9]\d{0,2})$/.test(decision))
      return this.errorResponse('Invalid replay query', 400, 'INVALID_REPLAY_QUERY');
    try {
      const lobby = req.env!.LOBBY_COORDINATOR;
      const res = await lobby.get(lobby.idFromName('main-lobby')).fetch('https://internal/replay', {
        method: 'POST', body: JSON.stringify({player, game})
      });
      if (res.status === 429) return res;
      if (res.status === 404) return this.errorResponse('Hand not found', 404, 'HAND_NOT_FOUND');
      if (!res.ok) throw Error('Directory unavailable');
      const {hand, envelope, digests} = await res.json<{hand:CompletedHand; envelope?:string; digests?:string}>();
      await fillMissingNames(req.env?.DB,[hand]);
      const key = req.env?.DATABASE_ENCRYPTION_KEY;
      const data = replay(hand, player, envelope && key ? await openCards(key,game,player,envelope) : null);
      if (kind === 'replay') {
        const fairness = key && hand.dealCommitment && digests && data.hero.source==='private'
          ? await dealReceipt(key, hand.dealCommitment, JSON.parse(digests), data) : null;
        return this.successResponse({...data, fairness});
      }
      const frame = data.actions[Number(decision)];
      if (!frame?.own)
        return this.errorResponse('Select one of your decisions', 400, 'INVALID_DECISION', 'decision');
      if (!data.hero.cards.length)
        return this.errorResponse('Your cards are unavailable for this hand', 422, 'CARDS_UNAVAILABLE');
      return this.successResponse({gameId:game,decision:frame.index,phase:frame.phase,
        board:frame.board,callPrice:frame.callPrice,
        ...equity(data.hero.cards,frame.board,frame.opponents)});
    } catch {
      return this.errorResponse('Hand analysis unavailable', 503);
    }
  }

  private async handleGetGameHistory(request: AuthenticatedRequest): Promise<Response> {
    if (!request.user) return this.errorResponse('Authentication required', 401);
    return this.readActivity(request, 'history');
  }

  private async readActivity(req: AuthenticatedRequest, kind: 'events' | 'history' | 'monitor') {
    const lobby = req.env?.LOBBY_COORDINATOR;
    if (!lobby) return this.errorResponse('Activity unavailable', 503);
    const params = new URL(req.url).searchParams;
    const game = req.params?.gameId;
    const limit = Number(params.get('limit') ?? 20);
    const offset = Number(params.get('offset') ?? 0);
    const status = params.get('status');
    const format=params.get('format'),gameType=params.get('gameType'),tableId=params.get('tableId');
    const invalid=(field:string)=>this.errorResponse('Invalid activity query',400,'INVALID_ACTIVITY_QUERY',field)
    if(kind==='history'){
      const fields:string[]=[]
      params.forEach((_,key)=>{
        if(!['limit','offset','format','gameType','tableId'].includes(key)||params.getAll(key).length!==1) fields.push(key)
      })
      if(fields[0]!==undefined)return invalid(fields[0].slice(0,64))
      if(format!==null && !['cash','tournament'].includes(format))return invalid('format')
      if(gameType!==null && !['texas_holdem','omaha'].includes(gameType))return invalid('gameType')
      if(tableId!==null && !/^[a-zA-Z0-9_-]{1,96}$/.test(tableId))return invalid('tableId')
    }
    if(!Number.isSafeInteger(limit)||limit<1||limit>50)return invalid('limit')
    if(!Number.isSafeInteger(offset)||offset<0||offset>1000000)return invalid('offset')
    if(game&&!z.string().uuid().safeParse(game).success)return invalid('gameId')
    if(status!==null&&!['registering','running','completed','cancelled','settling'].includes(status))return invalid('status')
    try {
      const response = await lobby.get(lobby.idFromName('main-lobby')).fetch('https://internal/' + kind, {
        method: 'POST',
        body: JSON.stringify({ player: req.user?.userId, game, limit, offset, status,format,gameType,tableId })
      });
      if (!response.ok) throw Error('Directory unavailable');
      const data = await response.json<{ history?: {players?: {id:string;username?:string}[]}[]; tournaments?:EventNames[] }>();
      await fillMissingNames(req.env?.DB, data.history, data.tournaments);
      if (game && !data.history?.length) return this.errorResponse('Hand not found', 404);
      return this.successResponse(data);
    } catch {
      return this.errorResponse('Activity unavailable', 503);
    }
  }

  private async tournament(req: AuthenticatedRequest, operation?: string) {
    const tables = req.env?.GAME_TABLES;
    if (!tables) return this.errorResponse('Tables unavailable', 503);
    let id = req.params?.tournamentId;
    const creating = req.method === 'POST' && !operation;
    if (req.method === 'POST' && !req.user) return this.errorResponse('Authentication required', 401);
    let body = '{}';
    if (creating) {
      const result = TournamentTemplateSchema.extend({
        clubId:z.string().uuid().optional(),startsAt:z.string().datetime({offset:true}).optional()
      }).strict().safeParse(await req.json().catch(() => null));
      if (!result.success && result.error.issues.some(issue=>issue.path[0]==='clubId'))
        return this.errorResponse('Invalid club',400,'INVALID_CLUB_INPUT','clubId');
      if (!result.success || result.data.bigBlind > result.data.buyIn)
        return this.errorResponse('Invalid tournament settings', 400);
      const { clubId,buyIn, handsPerLevel, maxPlayers, seatsPerTable, minPlayers, startsAt, prizePercentages, ...settings } = result.data;
      id = crypto.randomUUID();
      const config = TableConfigSchema.parse({
        ...settings, maxPlayers: Math.min(maxPlayers, seatsPerTable), id, gameFormat: 'tournament', minBuyIn: buyIn, maxBuyIn: buyIn,
        smallBlind: Math.floor(settings.bigBlind / 2)
      });
      body = JSON.stringify({
        clubId, config: { ...config, maxPlayers }, handsPerLevel,
        settings: { seatsPerTable, minPlayers, prizePercentages, startsAt: startsAt && Date.parse(startsAt) }
      });
    } else if (operation === 'remove') {
      const target = z.object({playerId:z.string().uuid()}).strict().safeParse(await req.json().catch(() => null));
      if (!target.success) return this.errorResponse('Invalid registration', 400);
      body = JSON.stringify(target.data);
    }
    if (!id || !z.string().uuid().safeParse(id).success) return this.errorResponse('Invalid tournament ID', 400);
    const path = creating ? 'create-tournament' : operation ? 'tournament/' + operation : 'tournament';
    const headers = new Headers();
    if(operation==='register'&&req.body){
      const entry=EntryTicketSchema.safeParse(await req.json().catch(()=>null));
      if(!entry.success)return this.errorResponse('Invalid tournament entry',400,'INVALID_ENTRY');
      if(entry.data.ticketId)headers.set('X-Entry-Ticket',entry.data.ticketId);
    }
    if (req.user) {
      headers.set('X-Player-ID', req.user.userId);
      headers.set('X-Username', req.user.username);
      headers.set('X-Creator-ID', req.user.userId);
    }
    try {
      const res = await tables.get(tables.idFromName(id)).fetch('https://internal/' + path, {
        method: 'POST', headers, body,
      });
      const data = await res.json<EventNames & { code?:string;error?: string | { message?: string } }>();
      if (!res.ok) return this.errorResponse(
        (typeof data.error === 'string' ? data.error : data.error?.message) || 'Tournament operation rejected', res.status,data.code);
      await fillMissingNames(req.env?.DB, [], [data]);
      return this.successResponse(data);
    } catch {
      return this.errorResponse('Tournament temporarily unavailable. Check the table before retrying.', 503);
    }
  }

  // Lobby handlers
  private async handleGetLobbyTables(request: AuthenticatedRequest): Promise<Response> {
    const lobbyRoute = new LobbyTablesRoute(request.env as WorkerEnv);
    return lobbyRoute.handleGetTables(request);
  }

  // Health check
  private async handleHealthCheck(request: AuthenticatedRequest): Promise<Response> {
    try {
      if (!request.env) {
        return this.errorResponse('Environment not available', 500);
      }

      const healthChecker = new HealthChecker(request.env);
      const healthResult = await healthChecker.performHealthCheck();
      
      // Return appropriate status code based on health status
      const statusCode = healthResult.status === 'healthy' ? 200 : 
                        healthResult.status === 'degraded' ? 200 : 503;
      
      return new Response(JSON.stringify({
        success: true,
        data: healthResult,
        timestamp: new Date().toISOString(),
      }), {
        status: statusCode,
        headers: { 
          'Content-Type': 'application/json',
          ...this.getCorsHeaders(),
        },
      });
    } catch (error) {
      logger.error('Health check error', error);
      return this.errorResponse('Health check failed', 500);
    }
  }

  // CORS preflight handler
  private async handleOptionsRequest(request: AuthenticatedRequest): Promise<Response> {
    logger.debug('OPTIONS request received', { url: request.url });
    return new Response(null, {
      status: 204,
      headers: this.getCorsHeaders(),
    });
  }

  // 404 handler
  private async handleNotFound(request: AuthenticatedRequest): Promise<Response> {
    return this.errorResponse('Endpoint not found', 404);
  }

  // Utility methods
  private getCorsHeaders(): Record<string, string> {
    return {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key, X-Idempotency-Key, X-Correlation-ID',
      'Access-Control-Max-Age': '86400',
    };
  }

  private successResponse<T>(data: T): Response {
    const response: ApiResponse<T> = {
      success: true,
      data,
      timestamp: new Date().toISOString(),
    };

    return new Response(JSON.stringify(response), {
      headers: { 
        'Content-Type': 'application/json',
        ...this.getCorsHeaders(),
      },
    });
  }

  // Wallet handlers
  private async handleGetWallet(request: AuthenticatedRequest): Promise<Response> {
    try {
      if (!request.user?.userId) {
        return this.errorResponse('User not authenticated', 401);
      }

      const wallet = await this.walletManager.getWallet(request.user.userId);
      return this.successResponse(wallet);
    } catch (error) {
      logger.error('Get wallet error', error);
      return this.errorResponse('Failed to get wallet information', 500);
    }
  }

  private async handleGetBalance(request: AuthenticatedRequest): Promise<Response> {
    try {
      if (!request.user?.userId) {
        return this.errorResponse('User not authenticated', 401);
      }

      const wallet = await this.walletManager.getWallet(request.user.userId);
      return this.successResponse({
        balance: wallet.balance - wallet.frozen,
        pending: wallet.frozen
      });
    } catch (error) {
      logger.error('Get balance error', error);
      return this.errorResponse('Failed to get balance information', 500);
    }
  }

  private async handleDeposit(request: AuthenticatedRequest): Promise<Response> {
    try {
      if (!request.user?.userId) {
        return this.errorResponse('User not authenticated', 401);
      }

      const body = await request.json();
      const validation = validateRequestBody(DepositRequestSchema, body);
      
      if (!validation.success) {
        return this.errorResponse(validation.error, 400);
      }

      const result = await this.walletManager.deposit(
        request.user.userId, 
        validation.data.amount, 
        validation.data.method
      );

      if (!result.success) {
        return this.errorResponse(result.error || 'Deposit failed', 400);
      }

      return this.successResponse({
        success: true,
        newBalance: result.newBalance,
        transactionId: result.transactionId
      });
    } catch (error) {
      logger.error('Deposit error', error);
      return this.errorResponse('Failed to process deposit', 500);
    }
  }

  private async handleWithdraw(request: AuthenticatedRequest): Promise<Response> {
    try {
      if (!request.user?.userId) {
        return this.errorResponse('User not authenticated', 401);
      }

      const body = await request.json();
      const validation = validateRequestBody(WithdrawRequestSchema, body);
      
      if (!validation.success) {
        return this.errorResponse(validation.error, 400);
      }

      const result = await this.walletManager.withdraw(
        request.user.userId,
        validation.data.amount,
        validation.data.method
      );

      if (!result.success) {
        return this.errorResponse(result.error || 'Withdrawal failed', 400);
      }

      return this.successResponse({
        success: true,
        newBalance: result.newBalance,
        transactionId: result.transactionId
      });
    } catch (error) {
      logger.error('Withdraw error', error);
      return this.errorResponse('Failed to process withdrawal', 500);
    }
  }

  private async handleTransfer(request: AuthenticatedRequest): Promise<Response> {
    try {
      if (!request.user?.userId) {
        return this.errorResponse('User not authenticated', 401);
      }

      const body = await request.json();
      const validation = validateRequestBody(TransferRequestSchema, body);
      
      if (!validation.success) {
        return this.errorResponse(validation.error, 400);
      }

      const result = await this.walletManager.transfer(
        request.user.userId,
        validation.data.toPlayerId,
        validation.data.amount
      );

      if (!result.success) {
        return this.errorResponse(result.error || 'Transfer failed', 400);
      }

      return this.successResponse({
        success: true,
        newBalance: result.newBalance,
        transferredAmount: result.transferredAmount,
        transactionId: result.transactionId
      });
    } catch (error) {
      logger.error('Transfer error', error);
      return this.errorResponse('Failed to process transfer', 500);
    }
  }

  private async handleGetTransactions(request: AuthenticatedRequest): Promise<Response> {
    try {
      if (!request.user?.userId) {
        return this.errorResponse('User not authenticated', 401);
      }

      const url = new URL(request.url);
      const validation = validateQueryParams(TransactionQuerySchema, url.searchParams);
      
      if (!validation.success) {
        return this.errorResponse(validation.error, 400);
      }

      const { limit = 20, cursor } = validation.data;
      
      const result = await this.walletManager.getTransactionHistory(request.user.userId, limit, cursor);
      return this.successResponse({
        transactions: result.transactions,
        next_cursor: result.nextCursor
      });
    } catch (error) {
      logger.error('Get transactions error', error);
      return this.errorResponse('Failed to get transaction history', 500);
    }
  }

  private async handleGetTableSeats(request: AuthenticatedRequest): Promise<Response> {
    try {
      const tableId = request.params?.tableId;
      if (!tableId) {
        return this.errorResponse('Table ID is required', 400);
      }

      const response=await this.handleGetTable(request);
      if(!response.ok)return response;
      const {data}=await response.json<{data:{config:{maxPlayers:number};players:{position:number;id:string;username:string;chips:number;status:string}[]}}>();
      const seats=Array.from({length:data.config.maxPlayers},(_,i)=>{
        const p=data.players.find(x=>x.position===i);
        return {seatNumber:i+1,isOccupied:!!p,playerId:p?.id,playerName:p?.username,chipCount:p?.chips,isActive:p?.status==='active'};
      });
      const availableSeats = seats
        .filter(seat => !seat.isOccupied)
        .map(seat => seat.seatNumber);

      return this.successResponse({
        tableId,
        maxSeats: seats.length,
        seats,
        availableSeats
      });
    } catch (error) {
      logger.error('Get table seats error', error);
      return this.errorResponse('Failed to get table seat information', 500);
    }
  }

  private errorResponse(message: string, status: number = 500,code=String(status),field?:string): Response {
    const response = {
      success: false,
      error: {
        code,field,
        message,
      },
      timestamp: new Date().toISOString(),
    };

    return new Response(JSON.stringify(response), {
      status,
      headers: { 
        'Content-Type': 'application/json',
        ...this.getCorsHeaders(),
      },
    });
  }
}
