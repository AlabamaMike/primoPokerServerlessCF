import { z } from 'zod';
import { OpenAPIGenerator, createApiResponseSchema, createPaginatedResponseSchema } from './generator';
import { 
  EarnSchema, RefundSchema, RedeemSchema, EntryTicketSchema, SeasonSchema, TournamentTemplateSchema, GroupSchema, GroupInviteSchema, GroupReplySchema, NightSchema, CompetitionSchema, GameRevisionSchema, MoveNightSchema,
  CreatePlayerNoteSchema,
  PlayerSchema, 
  TableConfigSchema,
  GameStateSchema,
  PlayerAction,
  GamePhase,
  PlayerStatus,
  WorkerEnvironment
} from '@primo-poker/shared';
import { 
  DepositRequestSchema, 
  WithdrawRequestSchema, 
  TransferRequestSchema,
  TransactionQuerySchema 
} from '../validation/wallet-schemas';

/**
 * Generate the complete OpenAPI specification for the Primo Poker API
 */
export function generateOpenAPISpec(): string {
  const generator = new OpenAPIGenerator(
    {
      title: 'Primo Poker API',
      version: '1.0.0',
      description: 'Professional serverless poker platform API built on Cloudflare Workers',
      contact: {
        name: 'Primo Poker Support',
        email: 'support@primopoker.com',
        url: 'https://primopoker.com'
      },
      license: {
        name: 'MIT',
        url: 'https://opensource.org/licenses/MIT'
      }
    },
    [
      {
        url: 'https://primo-poker-server.alabamamike.workers.dev',
        description: 'Production server'
      },
      {
        url: 'http://localhost:8787',
        description: 'Local development server'
      }
    ]
  );

  // Register common schemas
  generator.registerSchema('Player', PlayerSchema);
  generator.registerSchema('TableConfig', TableConfigSchema);
  generator.registerSchema('GameState', GameStateSchema);
  generator.registerSchema('PlayerAction', z.nativeEnum(PlayerAction));
  
  // Authentication endpoints
  generator.addEndpoint('/api/auth/register', 'post', {
    operationId: 'register',
    summary: 'Register a new user',
    description: 'Create a new user account. ATTRIBUTION_INVALID identifies referralCode or campaignCode in error.field when one field can be identified.',
    tags: ['Authentication'],
    security: false,
    requestBody: {
      schema: z.object({
        referralCode:z.string().regex(/^[a-f0-9]{20}$/i).optional().describe('Personal attribution only. Include campaignCode for rewards.'),
        campaignCode:z.string().regex(/^[a-z0-9][a-z0-9_-]{3,23}$/i).optional().describe('Active campaign. Unavailable codes return 400 ATTRIBUTION_INVALID.'),
        inviteCode:z.string().nullable().optional().describe('Required in invite mode (32 lowercase hex characters). Open registration ignores missing and unavailable codes. Only a valid code is redeemed.'),
        username: z.string().min(3).max(20).regex(/^[a-zA-Z0-9_-]+$/),
        email: z.string().email(),
        password: z.string().min(8).max(128).describe('Use uppercase, lowercase, a digit and a supported special character. Same policy as password reset.')
      }),
      description: 'User registration data'
    },
    responses: {
      '200': {
        description: 'Registration successful',
        schema: createApiResponseSchema(z.object({
          user: z.object({
            id: z.string(),
            username: z.string(),
            createdAt: z.string().datetime(),
            email: z.string(),
            chipCount: z.number()
          }),
          tokens: z.object({
            accessToken: z.string(),
            refreshToken: z.string(),
            expiresIn: z.number()
          }),
          message: z.string()
        }))
      },
      '403': {description:'INVITE_REQUIRED, INVITE_INVALID or REGISTRATION_CLOSED'},
      '503': {description:'MAINTENANCE'},
      '400': {
        description: 'Invalid request data',
        schema: createApiResponseSchema(z.never())
      },
      '409': {
        description: 'User already exists, REGISTRATION_LIMIT or STATUS_CHANGED',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  generator.addEndpoint('/api/auth/login', 'post', {
    operationId: 'login',
    summary: 'Login user',
    description: 'Authenticate with username and password',
    tags: ['Authentication'],
    security: false,
    requestBody: {
      schema: z.object({
        username: z.string(),
        password: z.string()
      }),
      description: 'Login credentials'
    },
    responses: {
      '200': {
        description: 'Login successful',
        schema: createApiResponseSchema(z.object({
          user: PlayerSchema,
          tokens: z.object({
            accessToken: z.string(),
            refreshToken: z.string(),
            expiresIn: z.number()
          }),
          message: z.string()
        }))
      },
      '401': {
        description: 'Invalid credentials',
        schema: createApiResponseSchema(z.never())
      },
      '403': {description:'ACCOUNT_RESTRICTED after password proof. See error.restriction and error.appealPath.'}
    }
  });

  generator.addEndpoint('/api/auth/refresh', 'post', {
    operationId: 'refreshToken',
    summary: 'Refresh access token',
    description: 'Get a new access token using a refresh token',
    tags: ['Authentication'],
    security: false,
    requestBody: {
      schema: z.object({
        refreshToken: z.string()
      }),
      description: 'Refresh token'
    },
    responses: {
      '200': {
        description: 'Token refreshed successfully',
        schema: createApiResponseSchema(z.object({
          accessToken: z.string(),
          refreshToken: z.string(),
          expiresIn: z.number()
        }))
      },
      '401': {
        description: 'Invalid refresh token',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  generator.addEndpoint('/api/auth/logout', 'post', {
    operationId: 'logout',
    summary: 'Logout user',
    description: 'Invalidate the current session',
    tags: ['Authentication'],
    responses: {
      '200': {
        description: 'Logout successful',
        schema: createApiResponseSchema(z.object({
          message: z.string()
        }))
      }
    }
  });

  // Player endpoints
  generator.addEndpoint('/api/players/me', 'get', {
    operationId: 'getProfile',
    summary: 'Get current player profile',
    description: 'Retrieve the authenticated player\'s profile information',
    tags: ['Players'],
    responses: {
      '200': {
        description: 'Player profile',
        schema: createApiResponseSchema(PlayerSchema)
      },
      '404': {
        description: 'Player not found',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  generator.addEndpoint('/api/players/me', 'put', {
    operationId: 'updateProfile',
    summary: 'Update player profile',
    description: 'Update the authenticated player\'s profile information',
    tags: ['Players'],
    requestBody: {
      schema: z.object({
        username: z.string().min(3).max(20).regex(/^[a-zA-Z0-9_-]+$/).optional(),
        email: z.string().email().optional()
      }),
      description: 'Profile update data'
    },
    responses: {
      '200': {
        description: 'Profile updated successfully',
        schema: createApiResponseSchema(PlayerSchema)
      }
    }
  });

  // Table endpoints
  generator.addEndpoint('/api/tables', 'get', {
    operationId: 'getTables',
    summary: 'List all tables',
    description: 'Get a list of all available poker tables',
    tags: ['Tables'],
    security: false,
    parameters: [
      {
        name: 'tableId',
        in: 'query',
        schema: z.string(),
        description: 'Filter by specific table ID',
        required: false
      }
    ],
    responses: {
      '200': {
        description: 'List of tables',
        schema: createApiResponseSchema(z.array(z.object({
          id: z.string(),
          name: z.string(),
          gameType: z.string(),
          stakes: z.object({
            smallBlind: z.number(),
            bigBlind: z.number()
          }),
          playerCount: z.number(),
          maxPlayers: z.number(),
          isActive: z.boolean()
        })))
      }
    }
  });

  const visibleTableConfig = TableConfigSchema.omit({password:true}).extend({requiresPassword:z.boolean()});
  generator.addEndpoint('/api/tables', 'post', {
    operationId: 'createTable',
    summary: 'Create a new table',
    description: 'Create a new poker table with specified configuration',
    tags: ['Tables'],
    requestBody: {
      schema: TableConfigSchema.omit({ id: true }).extend({clubId:z.string().uuid().optional()}),
      description: 'Table configuration'
    },
    responses: {
      '200': {
        description: 'Table created successfully',
        schema: createApiResponseSchema(z.object({
          tableId: z.string(),
          config: visibleTableConfig,
          isActive: z.boolean(),
          playerCount: z.number()
        }))
      },
      '400': {
        description: 'Invalid table configuration. INVALID_CLUB_INPUT identifies field clubId.',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  generator.addEndpoint('/api/tables/{tableId}', 'get', {
    operationId: 'getTable',
    summary: 'Get table details',
    description: 'Use config.requiresPassword for password prompts. Private membership games use clubId or communityId.',
    tags: ['Tables'],
    security: false,
    parameters: [
      {
        name: 'tableId',
        in: 'path',
        schema: z.string(),
        description: 'Table ID'
      },
      { name: 'table', in: 'query', schema: z.number().int().min(1).max(4).optional(),
        description: 'Tournament table number, starting at one' }
    ],
    responses: {
      '200': {
        description: 'Table details',
        schema: createApiResponseSchema(z.object({
          tableId: z.string(),
          config: visibleTableConfig,
          gameState: GameStateSchema.optional(),
          players: z.array(PlayerSchema),
          isActive: z.boolean()
        }))
      },
      '404': {
        description: 'Table not found',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  generator.addEndpoint('/api/tables/{tableId}/join', 'post', {
    operationId: 'joinTable',
    summary: 'Join a table',
    description: 'Join a poker table with optional buy-in',
    tags: ['Tables'],
    parameters: [
      {
        name: 'tableId',
        in: 'path',
        schema: z.string(),
        description: 'Table ID'
      }
    ],
    requestBody: {
      schema: z.object({
        buyIn: z.number().optional(),
        password: z.string().optional()
      }),
      description: 'Join table parameters'
    },
    responses: {
      '200': {
        description: 'Successfully joined table',
        schema: createApiResponseSchema(z.object({
          seatNumber: z.number(),
          chipCount: z.number()
        }))
      },
      '400': {
        description: 'Unable to join table',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  generator.addEndpoint('/api/tables/{tableId}/leave', 'post', {
    operationId: 'leaveTable',
    summary: 'Leave a table',
    description: 'Leave the current poker table',
    tags: ['Tables'],
    parameters: [
      {
        name: 'tableId',
        in: 'path',
        schema: z.string(),
        description: 'Table ID'
      }
    ],
    responses: {
      '200': {
        description: 'Successfully left table',
        schema: createApiResponseSchema(z.object({
          message: z.string()
        }))
      }
    }
  });

  generator.addEndpoint('/api/tables/{tableId}/action', 'post', {
    operationId: 'performAction',
    summary: 'Perform game action',
    description: 'Perform a game action at the table (fold, call, raise, etc.)',
    tags: ['Tables', 'Game'],
    parameters: [
      {
        name: 'tableId',
        in: 'path',
        schema: z.string(),
        description: 'Table ID'
      }
    ],
    requestBody: {
      schema: z.object({
        action: z.enum(['fold', 'check', 'call', 'bet', 'raise', 'all-in']),
        amount: z.number().optional()
      }),
      description: 'Player action'
    },
    responses: {
      '200': {
        description: 'Action performed successfully',
        schema: createApiResponseSchema(z.object({
          success: z.boolean(),
          gameState: GameStateSchema
        }))
      },
      '400': {
        description: 'Invalid action',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  // Wallet endpoints
  generator.addEndpoint('/api/wallet/balance', 'get', {
    operationId: 'getBalance',
    summary: 'Get wallet balance',
    description: 'Get the current wallet balance',
    tags: ['Wallet'],
    responses: {
      '200': {
        description: 'Wallet balance',
        schema: createApiResponseSchema(z.object({
          balance: z.number(),
          pending: z.number()
        }))
      }
    }
  });

  generator.addEndpoint('/api/wallet/deposit', 'post', {
    operationId: 'deposit',
    summary: 'Deposit funds',
    description: 'Deposit funds into the wallet',
    tags: ['Wallet'],
    requestBody: {
      schema: DepositRequestSchema,
      description: 'Deposit details'
    },
    responses: {
      '200': {
        description: 'Deposit successful',
        schema: createApiResponseSchema(z.object({
          success: z.boolean(),
          newBalance: z.number(),
          transactionId: z.string()
        }))
      }
    }
  });

  generator.addEndpoint('/api/wallet/withdraw', 'post', {
    operationId: 'withdraw',
    summary: 'Withdraw funds',
    description: 'Withdraw funds from the wallet',
    tags: ['Wallet'],
    requestBody: {
      schema: WithdrawRequestSchema,
      description: 'Withdrawal details'
    },
    responses: {
      '200': {
        description: 'Withdrawal successful',
        schema: createApiResponseSchema(z.object({
          success: z.boolean(),
          newBalance: z.number(),
          transactionId: z.string()
        }))
      }
    }
  });

  generator.addEndpoint('/api/wallet/transactions', 'get', {
    operationId: 'getTransactions',
    summary: 'Get transaction history',
    description: 'Get wallet transaction history with pagination',
    tags: ['Wallet'],
    parameters: [
      {
        name: 'limit',
        in: 'query',
        schema: z.number().min(1).max(100),
        description: 'Number of transactions to return',
        required: false
      },
      {
        name: 'cursor',
        in: 'query',
        schema: z.string(),
        description: 'Pagination cursor',
        required: false
      }
    ],
    responses: {
      '200': {
        description: 'Transaction history',
        schema: createApiResponseSchema(z.object({
          transactions: z.array(z.object({
            id: z.string(),
            type: z.enum(['deposit', 'withdraw', 'buy_in', 'cash_out', 'transfer']),
            amount: z.number(),
            createdAt: z.string(),
            status: z.string()
          })),
          next_cursor: z.string().optional()
        }))
      }
    }
  });

  // Game endpoints
  generator.addEndpoint('/api/games/{gameId}', 'get', {
    operationId: 'getGame',
    summary: 'Get game details',
    description: 'Get detailed information about a specific game',
    tags: ['Games'],
    parameters: [
      {
        name: 'gameId',
        in: 'path',
        schema: z.string(),
        description: 'Game ID'
      }
    ],
    responses: {
      '200': {
        description: 'Game details',
        schema: createApiResponseSchema(GameStateSchema)
      },
      '404': {
        description: 'Game not found',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  // Health endpoint
  generator.addEndpoint('/api/health', 'get', {
    operationId: 'healthCheck',
    summary: 'Health check',
    description: 'Check the health status of the API',
    tags: ['System'],
    security: false,
    responses: {
      '200': {
        description: 'Service is healthy',
        schema: createApiResponseSchema(z.object({
          status: z.enum(['healthy', 'degraded', 'unhealthy']),
          version: z.string(),
          uptime: z.number(),
          checks: z.object({
            database: z.object({
              status: z.enum(['healthy', 'unhealthy']),
              latency: z.number()
            }),
            kvStore: z.object({
              status: z.enum(['healthy', 'unhealthy']),
              latency: z.number()
            })
          })
        }))
      },
      '503': {
        description: 'Service is unhealthy',
        schema: createApiResponseSchema(z.never())
      }
    }
  });

  const query = (name: string, schema: z.ZodSchema = z.string()) =>
    ({name, in: 'query' as const, schema, required: false});
  const param = (name: string) => ({name, in: 'path' as const, schema: z.string()});
  const ok = (description: string, data: z.ZodSchema) => ({
    200: {description, schema: createApiResponseSchema(data)}
  });
  const award=z.object({campaignCode:z.string(),status:z.enum(['pending','paid']),amount:z.number(),
    transactionId:z.string().nullable(),paidAt:z.number().nullable()});
  const promoErrors={400:{description:'Invalid input'},401:{description:'Player login required'},
    403:{description:'VERIFICATION_REQUIRED'},409:{description:'REWARD_UNAVAILABLE or PLAY_REQUIRED'},
    429:{description:'Qualification read budget reached'},503:{description:'AWARD_PENDING, maintenance, financial freeze or unavailable'}};
  generator.addEndpoint('/api/economy','get',{operationId:'rewardEconomy',summary:'Read the points balance, marketplace, ticket inventory, premium term and history',
    tags:['Economy'],responses:{200:{description:'Private play-only account and offers'},401:{description:'Authentication required'}}});
  for(const [action,schema] of Object.entries({earn:EarnSchema,redeem:RedeemSchema,refund:RefundSchema})){
    generator.addEndpoint('/api/economy/'+action,'post',{operationId:'economy_'+action,summary:'Reward points · '+action,tags:['Economy'],
      description:'No real-money checkout. Replay a claim by reward ID or an order operation with the original UUID.',
      requestBody:{schema},responses:{200:{description:'Original receipt including balance and order ID when applicable'},
        400:{description:'INVALID_ECONOMY_INPUT'},409:{description:action==='earn'?'REWARD_INVALID or REWARD_LOCKED':'Unavailable, changed price, duplicate or paused'},
        429:{description:'Observe Retry-After'},503:{description:'Retry with original input'}}});
  }
  generator.addEndpoint('/api/referrals','get',{operationId:'referrals',summary:'Personal links, campaigns, qualifying play and rewards',tags:['Account'],
    description:'Resolve links against the player web origin. Send the codes with registration. A personal code alone tracks referrals without granting chips.',
    responses:{...promoErrors,...ok('Private referral dashboard',z.object({
      referralCode:z.string().nullable(),link:z.string().nullable(),
      stats:z.object({signups:z.number(),conversions:z.number(),earned:z.number()}),
      conditions:z.object({hands:z.number(),opponents:z.number(),window:z.number()}),
      enrollment:z.object({campaignCode:z.string().nullable(),referred:z.boolean(),verified:z.boolean(),
        progress:z.object({hands:z.number(),opponents:z.number(),qualified:z.boolean()}).nullable()}).nullable(),
      award:award.nullable(),campaigns:z.array(z.object({code:z.string(),title:z.string(),starts:z.number(),ends:z.number(),
        welcome:z.number(),bonus:z.number(),perSponsor:z.number(),referralLimitReached:z.boolean(),link:z.string()}))
    }))}});
  for(const route of ['code','claim'] as const)generator.addEndpoint('/api/referrals/'+route,'post',{
    operationId:route==='code'?'issueReferralCode':'claimCampaignReward',tags:['Account'],
    summary:route==='code'?'Issue or retrieve a personal code after verification':'Claim once after verification and qualifying play',
    description:'Send {}. Safe to repeat. Award amounts and recipients are determined by the server.',
    requestBody:{schema:z.object({}).strict()},responses:{...promoErrors,...ok('Receipt',route==='code'?
      z.object({referralCode:z.string(),link:z.string()}):award)}
  });
  const seasonKey=z.string().regex(/^\d{4}-Q[1-4]$/);
  const rankedSeason=z.object({id:seasonKey,startsAt:z.number(),scoringStartsAt:z.number(),endsAt:z.number(),locksAt:z.number(),state:z.enum(['active','settling','final'])});
  const ladder=z.enum(['cash','tournament']);
  const tier=z.enum(['bronze','silver','gold','platinum','diamond']);
  const rankErrors={400:{description:'INVALID_RANKING_INPUT'},401:{description:'Player login required'},
    404:{description:'SEASON_NOT_FOUND'},429:{description:'RATE_LIMIT_EXCEEDED with Retry-After'},503:{description:'Service unavailable'}};
  const rankParams=[query('season',seasonKey),query('ladder',ladder)];
  const qualified=z.object({playerId:z.string(),displayName:z.string(),rank:z.number(),rating:z.number(),games:z.number(),tier});
  const model=z.object({required:z.number(),prior:z.number()});
  generator.addEndpoint('/api/rankings/seasons','get',{
    operationId:'rankingSeasons',tags:['Rankings'],summary:'UTC quarters and scoring rules, newest first',
    responses:{...ok('Season catalog',z.object({serverTime:z.number(),seasons:z.array(rankedSeason),rules:z.object({
      version:z.number(),baseline:z.number(),requiredOpponents:z.number(),cash:model.extend({capBB:z.number()}),
      tournament:model,tiers:z.array(z.object({name:tier,minimum:z.number()}))
    })})),...rankErrors}
  });
  generator.addEndpoint('/api/rankings','get',{
    operationId:'seasonRankings',tags:['Rankings'],summary:'Qualified, opted-in public standings. Defaults to the current cash ladder.',
    parameters:[...rankParams,query('limit',z.number().int().min(1).max(50)),query('offset',z.number().int().nonnegative())],
    responses:{...ok('Standings',z.object({season:rankedSeason,ladder,entries:z.array(qualified),
      pagination:z.object({total:z.number(),limit:z.number(),offset:z.number(),nextOffset:z.number().nullable()})})),...rankErrors}
  });
  generator.addEndpoint('/api/rankings/me','get',{
    operationId:'mySeasonRanking',tags:['Rankings'],summary:'Private rating, progress, history and championship result',parameters:rankParams,
    responses:{...ok('Personal ranking',z.object({season:rankedSeason,ladder,rank:z.number().nullable(),
      rating:z.number(),tier:tier.nullable(),games:z.number(),qualified:z.boolean(),remainingGames:z.number(),
      remainingOpponents:z.number(),recentRatings:z.array(z.number()),optedIn:z.boolean(),publicProfile:z.boolean(),
      finalRank:z.number().nullable(),champion:z.boolean()})),...rankErrors}
  });
  const rankingVisibility=z.object({season:seasonKey,visible:z.boolean()});
  generator.addEndpoint('/api/rankings/visibility','post',{
    operationId:'setSeasonVisibility',tags:['Rankings'],summary:'Opt into both ladders for the current season or hide a retained season',
    requestBody:{schema:rankingVisibility},responses:{...ok('Publication preference',rankingVisibility),...rankErrors,
      409:{description:'PUBLIC_PROFILE_REQUIRED or SEASON_CLOSED'}}
  });
  const engagementPrefs=z.object({weeklyGoalDays:z.number().int().min(1).max(7).nullable(),weeklyRecap:z.boolean()});
  const activityPeriod=z.object({startsAt:z.number(),endsAt:z.number(),activeDays:z.number(),hands:z.number()});
  const engagementBoard=z.object({
    serverTime:z.number(),lastHandAt:z.number().nullable(),
    calendar:z.array(z.object({startsAt:z.number(),hands:z.number()})).length(28),
    currentWeek:activityPeriod,previousWeek:activityPeriod,recent:activityPeriod,
    streak:z.object({currentDays:z.number(),bestDays:z.number()}),
    goal:z.object({days:z.number(),remaining:z.number(),met:z.boolean()}).nullable(),
    preferences:engagementPrefs.extend({nextRecapAt:z.number().nullable()}),
    suggestion:z.enum(['explore_tables','review_history','review_challenges','view_goal','set_goal'])
  });
  const engagementErrors={400:{description:'INVALID_ENGAGEMENT_INPUT'},401:{description:'Sign-in required'},
    429:{description:'RATE_LIMIT_EXCEEDED with Retry-After'}};
  generator.addEndpoint('/api/engagement','get',{
    operationId:'getEngagement',tags:['Engagement'],summary:'Private 28-day activity, Monday UTC weeks, streak and personal goal',
    responses:{...ok('Current engagement board',engagementBoard),...engagementErrors}
  });
  generator.addEndpoint('/api/engagement/preferences','post',{
    operationId:'saveEngagementPreferences',tags:['Engagement'],summary:'Replace personal goal and weekly inbox opt-in. Null clears the goal.',
    requestBody:{schema:engagementPrefs},responses:{...ok('Updated engagement board',engagementBoard),...engagementErrors}
  });
  generator.addEndpoint('/api/engagement/recap','post',{
    operationId:'saveActivityRecap',tags:['Engagement'],summary:'Save a seven-date recap to your inbox once per UTC week',
    requestBody:{schema:z.object({})},responses:{...ok('Saved recap',activityPeriod.extend({automatic:z.boolean()})),
      ...engagementErrors,409:{description:'NO_RECENT_ACTIVITY or RECAP_DISABLED'}}
  });
  const matchChip=z.number().int().min(1).max(1000000);
  const matchTerms=z.object({
    gameType:z.enum(['texas_holdem','omaha']),bettingStructure:z.enum(['no_limit','pot_limit']),
    smallBlind:matchChip,bigBlind:matchChip,maxPlayers:z.number().int().min(2).max(10),
    buyIn:matchChip,autoConsolidate:z.boolean()
  });
  const matchSeat=z.object({id:z.string().uuid(),tableId:z.string().uuid(),sourceTableId:z.string().uuid().nullable(),
    createdAt:z.number(),state:z.enum(['seated','pending','failed','unknown','cancelled']),
    buyIn:z.number().optional(),seatIndex:z.number().optional(),code:z.string().optional(),message:z.string().optional(),status:z.number().optional()});
  const matchState=z.object({consolidation:z.object({tableId:z.string().uuid(),enabled:z.boolean().nullable()}).optional(),preferences:matchTerms,serverTime:z.number(),lastMatch:matchSeat.nullable(),
    ticket:z.object({ticketId:z.string().uuid(),tableId:z.string().uuid().nullable(),state:z.enum(['scheduled','waiting','offered']),
      startsAt:z.number(),expiresAt:z.number(),position:z.number().nullable(),preferences:matchTerms}).nullable()});
  const matchErrors={400:{description:'INVALID_MATCH_INPUT or rejected buy-in'},401:{description:'Sign-in required'},
    404:{description:'NO_MATCH'},409:{description:'MATCH_CONFLICT, MATCH_PENDING, SEAT_HELD, PLAYER_CAPACITY or QUEUE_FULL'},
    429:{description:'RATE_LIMIT_EXCEEDED with Retry-After'},503:{description:'MAINTENANCE, FINANCIAL_FREEZE or service unavailable'}};
  generator.addEndpoint('/api/matchmaking','get',{
    parameters:[query('tableId',z.string().uuid())],operationId:'getMatchmaking',tags:['Matchmaking'],summary:'Read saved cash preferences, current ticket and last seat receipt',
    description:'currentSeat reads your public cash seat at tableId or the last match destination. lastMatch is a historical receipt.',
    responses:{...ok('Private player matchmaking state',matchState.extend({
      currentSeat:z.object({tableId:z.string().uuid(),state:z.enum(['seated','awaiting_arrival','disconnected','absent','unknown']),
        seatIndex:z.number().int().nullable(),expiresAt:z.number().nullable()}).nullable()
    })),...matchErrors}
  });
  const matchActions:[string,string,string,z.ZodSchema,z.ZodSchema][]=[
    ['preferences','saveMatchPreferences','Patch saved cash preferences',matchTerms.partial(),matchState],
    ['quick-seat','quickSeat','Join an occupied compatible public cash table. Replay the same UUID and body on retry.',
      z.object({idempotencyKey:z.string().uuid(),preferences:matchTerms.partial().optional()}),matchSeat],
    ['queue','queueCashGame','Join a FIFO table waitlist or request an immediate or scheduled game. Times are Unix milliseconds.',
      z.object({tableId:z.string().uuid().optional(),startsAt:z.number().int().optional(),preferences:matchTerms.partial().optional()}),matchState],
    ['accept','acceptSeat','Fund an offered seat once using its ticket UUID',z.object({ticketId:z.string().uuid()}),matchSeat],
    ['cancel','cancelSeat','Cancel a scheduled, waiting or offered ticket',z.object({ticketId:z.string().uuid()}),matchState],
    ['consolidation','setConsolidation','Allow or stop automatic consolidation for an existing public cash seat',
      z.object({tableId:z.string().uuid(),enabled:z.boolean()}),z.object({tableId:z.string().uuid(),enabled:z.boolean()})]
  ];
  for(const [path,operationId,summary,schema,result] of matchActions)
    generator.addEndpoint('/api/matchmaking/'+path,'post',{operationId,summary,tags:['Matchmaking'],
      requestBody:{schema},responses:{...ok('Matchmaking request processed',result),...matchErrors}});
  generator.addEndpoint('/api/cases/hand-dispute','post',{
    operationId:'disputeHand', summary:'Request staff review of a dealt hand',tags:['Account'],
    description:'Use the commitment saved before acting. Never send private cards. Shares replay and case limits. Follow up through /api/cases/{id}.',
    requestBody:{schema:z.object({gameId:z.string().uuid(),commitment:z.string().regex(/^[a-f0-9]{64}$/).optional(),
      message:z.string().min(3).max(1200)}).strict()},
    responses:{...ok('Case opened',z.object({id:z.string().uuid(),revision:z.number(),state:z.literal('open')})),
      400:{description:'INVALID_DISPUTE'},401:{description:'Authentication required'},404:{description:'HAND_NOT_FOUND'},
      429:{description:'Replay or case limit reached'},503:{description:'History unavailable'}}
  });
  generator.addEndpoint('/api/feedback','post',{
    operationId:'submitFeedback',summary:'Submit feedback or a bug to support',tags:['Account'],
    description:'Authenticated. Shares the daily case limit. Do not send secrets or private cards. Follow up through /api/cases/{id}.',
    requestBody:{schema:z.object({
      category:z.enum(['bug','idea','experience']),area:z.enum(['lobby','table','tournament','club','wallet','account','other']),
      rating:z.number().int().min(1).max(5).optional(),subject:z.string().min(3).max(100),message:z.string().min(1).max(2000)
    }).strict()},
    responses:{...ok('Support case opened',z.object({id:z.string().uuid(),revision:z.number(),state:z.literal('open')})),
      400:{description:'INVALID_FEEDBACK with field'},401:{description:'Authentication required'},429:{description:'DAILY_CASE_LIMIT with Retry-After'}}
  });
  const launch=z.object({
    registration:z.enum(['open','closed','invite']),revision:z.number(),serverTime:z.number(),
    financialFreeze:z.boolean(),features:z.object({tournaments:z.boolean(),chat:z.boolean(),deposits:z.boolean(),transfers:z.boolean(),newTables:z.boolean()}),
    maintenance:z.object({start:z.number(),end:z.number(),message:z.string(),active:z.boolean(),secondsUntilStart:z.number(),secondsUntilEnd:z.number()}).nullable()
  });
  generator.addEndpoint('/api/status','get',{
    operationId:'serviceStatus',summary:'Public launch policy and maintenance countdown',security:false,tags:['Operations'],
    description:'Times are Unix milliseconds. Public settings also arrive in service_status socket frames. MAINTENANCE and FINANCIAL_FREEZE return 503, FEATURE_DISABLED returns 403 and PLAYER_CAPACITY returns 409.',
    responses:ok('Public settings without cohort grants',launch)
  });
  generator.addEndpoint('/api/players/me/status','get',{
    operationId:'playerStatus',summary:'Effective feature flags including invitation grants',tags:['Operations'],
    responses:ok('Personalized flags. Maintenance and financial suspension take precedence.',launch)
  });
  const tableId = z.string().uuid();
  generator.addEndpoint('/api/wallet', 'get', {
    operationId: 'getWallet', summary: 'Read the current wallet', tags: ['Wallet'],
    responses: {
      ...ok('Wallet', z.object({wallet:z.object({balance:z.number(), currency:z.string()})})),
      429: {description: 'Read limit exceeded. Wait for Retry-After before retrying.'}
    }
  });
  generator.addEndpoint('/api/wallet/buyin', 'post', {
    operationId: 'buyIn', summary: 'Join a table and reserve chips', tags:['Wallet'],
    requestBody:{schema:z.object({tableId, amount:z.number().int().positive(), password:z.string().optional()})},
    responses:{200:{description:'Seat funded'}, 409:{description:'Seat unavailable or already funded'}}
  });
  generator.addEndpoint('/api/wallet/cashout', 'post', {
    operationId: 'cashOut', summary: 'Leave and settle the server-calculated stack', tags:['Wallet'],
    requestBody:{schema:z.object({tableId})}, responses:{200:{description:'Settled or pending hand completion'}}
  });
  generator.addEndpoint('/api/wallet/transfer', 'post', {
    operationId:'transfer', summary:'Transfer chips to another player', tags:['Wallet'],
    requestBody:{schema:TransferRequestSchema}, responses:{200:{description:'Transfer completed'}}
  });
  const badge = z.object({id:z.string(),name:z.string(),description:z.string(),metric:z.string(),
    target:z.number(),rarity:z.enum(['common','rare','epic','legendary'])});
  const achievement = badge.extend({current:z.number(),remaining:z.number(),
    unlocked:z.boolean(),unlockedAt:z.number().nullable(),imported:z.boolean()});
  const featured = z.object({featuredBadgeIds:z.array(z.string()).max(3)});
  const totals = z.object({cashHands:z.number(),cashWins:z.number(),tournamentsPlayed:z.number(),
    tournamentsPaid:z.number(),tournamentsWon:z.number(),leagueEvents:z.number(),leagueWins:z.number(),seasonTitles:z.number()});
  const objective=z.object({id:z.string(),period:z.enum(['daily','weekly','seasonal']),name:z.string(),
    description:z.string(),metric:z.string(),target:z.number(),rewardId:z.string(),startsAt:z.number(),endsAt:z.number()});
  const cosmetic=z.object({id:z.string(),name:z.string(),slot:z.enum(['title','frame']),colors:z.array(z.string()).optional()});
  const milestone=z.object({stars:z.number(),rewardId:z.string()});
  const outfit=z.object({title:z.string().nullable(),frame:z.string().nullable()});
  const equipped=z.object({equippedCosmetics:outfit});
  generator.addEndpoint('/api/challenges','get',{
    operationId:'challengeCatalog',summary:'Current challenge periods, cosmetic definitions and permanent star milestones',
    description:'UTC days, Monday weeks and calendar quarters. End timestamps are exclusive. Rewards have no chip value.',
    tags:['Progression'],security:false,
    responses:{...ok('Challenge catalog',z.object({version:z.number(),objectives:z.array(objective),
      cosmetics:z.array(cosmetic),milestones:z.array(milestone)})),400:{description:'INVALID_CHALLENGE_QUERY. No filters supported.'}}
  });
  generator.addEndpoint('/api/players/me/challenges','get',{
    operationId:'playerChallenges',summary:'Private progress and automatically earned cosmetics',tags:['Progression'],
    description:'Each objective earns one permanent star per period. Unlocked cosmetics survive resets and profile deletion.',
    responses:{...ok('Current objectives and permanent collection',z.object({version:z.number(),stars:z.number(),
      nextMilestone:milestone.nullable(),inventory:z.array(z.object({id:z.string(),unlockedAt:z.number()})),
      objectives:z.array(objective.extend({current:z.number(),remaining:z.number(),completedAt:z.number().nullable()}))})),
      400:{description:'INVALID_CHALLENGE_QUERY. No filters supported.'},401:{description:'Player authentication required'},503:{description:'PROGRESSION_UNAVAILABLE'}}
  });
  generator.addEndpoint('/api/profiles/me/cosmetics','put',{
    operationId:'equipCosmetics',summary:'Replace both profile slots with earned cosmetic IDs or null to clear',tags:['Progression'],
    requestBody:{schema:outfit},responses:{...ok('Equipped cosmetics',equipped),
      400:{description:'INVALID_COSMETICS with field'},401:{description:'Player authentication required'},
      404:{description:'PROFILE_NOT_FOUND. Create a profile first.'},409:{description:'Locked cosmetic'},503:{description:'Service unavailable'}}
  });
  generator.addEndpoint('/api/achievements','get',{
    operationId:'achievementCatalog',summary:'Badge definitions, level rules and XP weights',tags:['Progression'],security:false,
    responses:ok('Catalog',z.object({version:z.number(),maxFeatured:z.number(),levelStep:z.number(),
      xp:totals.omit({leagueEvents:true,leagueWins:true,seasonTitles:true}),achievements:z.array(badge)}))
  });
  generator.addEndpoint('/api/players/me/progression','get',{
    operationId:'playerProgress',summary:'Private XP, level, totals, badges and next milestones',tags:['Progression'],
    responses:ok('Account progression',z.object({version:z.number(),xp:z.number(),level:z.number(),levelStartXp:z.number(),
      nextLevelXp:z.number(),xpToNextLevel:z.number(),totals,unlockedCount:z.number(),
      achievements:z.array(achievement),milestones:z.array(achievement)}))
  });
  generator.addEndpoint('/api/profiles/me/badges','put',{
    operationId:'selectBadges',summary:'Replace up to three featured badges in order. Send an empty list to clear.',tags:['Progression'],
    requestBody:{schema:z.object({badgeIds:z.array(z.string()).max(3)})},responses:{...ok('Selection',featured),
      400:{description:'Invalid selection'},404:{description:'PROFILE_NOT_FOUND. Create a profile first.'},409:{description:'Unowned badge'}}
  });
  generator.addEndpoint('/api/profiles/{id}/achievements','get',{
    operationId:'featuredAchievements',summary:'Only the badges featured on a public profile',security:false,
    parameters:[param('id')],tags:['Progression'],responses:{...ok('Featured badges',z.array(badge)),404:{description:'PROFILE_NOT_FOUND for missing or private profiles'}}
  });
  generator.addEndpoint('/api/profiles/me/achievements','get',{
    operationId:'myAchievements',summary:'All unlocked badges',tags:['Progression'],responses:ok('Earned badges',z.array(achievement))
  });
  generator.addEndpoint('/api/profiles/me/achievement-progress','get',{
    operationId:'myAchievementProgress',summary:'All badges with ISO unlock times',tags:['Progression'],
    responses:ok('Achievement progress',z.array(achievement.extend({achievementId:z.string(),category:z.string(),
      unlockedAt:z.string().nullable()})))
  });
  const profile = z.object({displayName:z.string(), bio:z.string().optional(), isPublic:z.boolean(),
    countryCode:z.string().optional(),avatarUrl:z.string().optional()});
  generator.addEndpoint('/api/profiles/{id}','get',{
    operationId:'readPublicSocialProfile',summary:'Public profile with selected badges and cosmetics',tags:['Profiles'],
    parameters:[param('id')],security:false,responses:{...ok('Public profile',profile.merge(featured).merge(equipped)),
      404:{description:'PROFILE_NOT_FOUND for missing or private profiles'}}
  });
  generator.addEndpoint('/api/profiles/me','get',{
    operationId:'getMySocialProfile',summary:'Get my social profile',tags:['Profiles'],
    responses:ok('Current profile',profile.merge(featured).merge(equipped))
  });
  generator.addEndpoint('/api/profiles/me','put',{
    operationId:'updateMySocialProfile',summary:'Edit my social profile',tags:['Profiles'],
    description:'Use an assigned uppercase ISO country code and an HTTP(S) avatar URL. Send null or an empty string to clear either.',
    requestBody:{schema:profile.partial().extend({countryCode:z.string().nullable().optional(),avatarUrl:z.string().nullable().optional()})}, responses:ok('Updated profile',profile.merge(featured).merge(equipped))
  });
  generator.addEndpoint('/api/profiles/me','delete',{
    operationId:'deleteMySocialProfile',summary:'Delete my social profile',tags:['Profiles'],
    responses:{200:{description:'Profile deleted'}}
  });
  const socialPaging = {
    parameters:[query('limit',z.number().int().min(1).max(100)),query('offset',z.number().int().min(0))],
    description:'Omit both parameters for the full list. Offset alone selects up to 50. Invalid or repeated pagination returns INVALID_PAGINATION.',
  };
  const paginationError={400:{description:'INVALID_PAGINATION'}};
  const friends = z.array(z.object({userId:z.string(),username:z.string(),isOnline:z.boolean()}));
  generator.addEndpoint('/api/friends','get',{
    operationId:'getFriends',summary:'List friends with live table presence',tags:['Friends'],
    ...socialPaging,responses:{...ok('Accepted friends',z.object({friends})),...paginationError}
  });
  for (const sent of [false,true]) {
    generator.addEndpoint('/api/friends/requests' + (sent ? '/sent' : ''),'get',{
      operationId:sent ? 'sentRequests':'incomingRequests',tags:['Friends'],
      summary:sent ? 'List outgoing requests':'List incoming requests',
      ...socialPaging,responses:{...ok('Pending requests',z.object({requests:friends})),...paginationError}
    });
  }
  generator.addEndpoint('/api/friends/request','post',{
    operationId:'requestFriendship',summary:'Send a friend request',tags:['Friends'],
    requestBody:{schema:z.object({receiverId:z.string().uuid()})},
    responses:{201:{description:'Request sent'}}
  });
  for (const action of ['accept','decline','reject']) {
    generator.addEndpoint('/api/friends/{requestId}/'+action,'post',{
      operationId:action+'FriendRequest',summary:'Respond to a friend request',tags:['Friends'],
      parameters:[param('requestId')], responses:{200:{description:'Request processed'}}
    });
  }
  generator.addEndpoint('/api/friends/{friendId}','delete',{
    operationId:'removeFriend',summary:'Remove a friend or withdraw your pending request by friendship ID',tags:['Friends'],
    parameters:[param('friendId')],responses:{200:{description:'Removed'},404:{description:'No friendship'}}
  });
  generator.addEndpoint('/api/lobby/tables','get',{
    operationId:'discoverTables',summary:'Find public cash tables',tags:['Lobby'],security:false,
    parameters:[query('gameType'),query('minStakes',z.number()),query('hasSeats',z.boolean()),query('occupiedOnly',z.boolean()),
      query('search'),query('page',z.number()),query('limit',z.number()),query('offset',z.number())],
    responses:ok('Public tables',z.object({tables:z.array(z.object({id:tableId,name:z.string(),bettingStructure:z.string().nullable()}))}))
  });
  generator.addEndpoint('/api/players/search','get',{
    operationId:'searchPlayers',summary:'Find usernames and public display names',tags:['Players'],
    parameters:[{...query('q',z.string().min(1).max(64)),required:true},query('limit',z.number().min(1).max(50))],
    responses:{200:{description:'Matching players, excluding blocked accounts'}}
  });
  generator.addEndpoint('/api/blocks','get',{
    operationId:'listBlocks',summary:'List blocked players',...socialPaging,responses:{...paginationError,200:{description:'Blocked players'}}
  });
  generator.addEndpoint('/api/blocks','post',{
    operationId:'blockPlayer',summary:'Block a player',requestBody:{schema:z.object({blockedId:z.string().uuid()})},
    responses:{200:{description:'Player blocked'}}
  });
  generator.addEndpoint('/api/blocks/{playerId}','delete',{
    operationId:'unblockPlayer',summary:'Unblock by player ID',parameters:[param('playerId')],
    responses:{200:{description:'Player unblocked'},404:{description:'Block not found'}}
  });
  generator.addEndpoint('/api/notes','get',{
    operationId:'getNotes',summary:'List my private player notes',responses:{200:{description:'Private notes'}}
  });
  generator.addEndpoint('/api/notes','post',{
    operationId:'addNote',summary:'Save a private note of 1 to 1,000 characters',
    requestBody:{schema:CreatePlayerNoteSchema},responses:{201:{description:'Note saved'},400:{description:'Invalid note or subject'}}
  });
  generator.addEndpoint('/api/notes/{subjectId}','put',{
    operationId:'editNote',summary:'Edit a private note of 1 to 1,000 characters',
    parameters:[param('subjectId')],requestBody:{schema:CreatePlayerNoteSchema.pick({note:true})},
    responses:{200:{description:'Note updated'}}
  });
  const rates = 'winRate and bigBlindsPer100 are net big blinds per 100 hands (BB/100). ' +
    'Negative values represent losses. handsWonPercent is 100 times handsWon divided by handsPlayed.';
  const periods = [query('period'),query('gameType'),query('startDate'),query('endDate')];
  const fraction=z.number().nullable();
  const aggression={
    bets:z.number(),raises:z.number(),calls:z.number(),folds:z.number(),checks:z.number(),
    aggressionFactor:fraction,aggressionFrequency:fraction
  };
  const metrics={
    ...aggression,handsPlayed:z.number(),trackedHands:z.number(),handsWon:z.number(),
    handsWonPercent:fraction,netChips:z.number(),netBigBlinds:z.number(),bigBlindsPer100:fraction,
    vpipHands:z.number(),vpip:fraction,pfrHands:z.number(),pfr:fraction,
    flopsSeen:z.number(),showdowns:z.number(),showdownWins:z.number(),
    wentToShowdown:fraction,wonAtShowdown:fraction
  };
  const statisticsLimit = {
    description:'RATE_LIMIT_EXCEEDED. Thirty reads per rolling minute across basic and advanced statistics, including invalid filters. The public leaderboard has a separate IP budget.',
    headers:{'Retry-After':{description:'Seconds before retrying',schema:{type:'integer' as const}}},
    schema:z.object({success:z.boolean(),error:z.object({code:z.enum(['RATE_LIMIT_EXCEEDED']),message:z.string(),retryAfter:z.number()})})
  };
  const advancedFilters={
    format:z.enum(['cash','tournament']),gameType:z.enum(['all','texas_holdem','omaha']),
    scope:z.enum(['standard','club','all']),interval:z.enum(['day','week','month']),
    startDate:z.string(),endDate:z.string()
  };
  generator.addEndpoint('/api/players/me/statistics/advanced','get',{
    operationId:'myAdvancedStatistics',summary:'Read my private poker metrics by position, street and UTC period',
    tags:['Statistics'],
    description:'Defaults to 30 UTC dates including today, cash, both variants, non-club games and daily buckets. '+
      'Use days (1–90) or startDate and optional endDate (inclusive YYYY-MM-DD in the most recent 90 UTC dates). '+
      'Weekly buckets begin Monday. Tournament chips exclude entry fees and prizes. VPIP and PFR are percentages of tracked hands. '+
      'Postflop aggression factor is bets plus raises divided by calls. Frequency is the percent of bets, raises, calls and folds that were bets or raises. '+
      'All percentages use 0–100. Undefined rates are null. Truncated hands count only toward settlement metrics. Positions follow BTN, BTN/SB, SB, BB, UTG, numbered UTG offsets, LJ, HJ, CO, Unknown. Only observed positions appear.',
    parameters:[...Object.entries(advancedFilters).map(([name,schema])=>query(name,schema)),query('days',z.number().int().min(1).max(90))],
    responses:{
      ...ok('Private statistics',z.object({...advancedFilters,version:z.number(),summary:z.object(metrics),
        positions:z.array(z.object({position:z.string(),...metrics})),
        streets:z.array(z.object({street:z.enum(['flop','turn','river']),...aggression})),
        trends:z.array(z.object({startDate:z.string(),endDate:z.string(),...metrics,cumulativeNetChips:z.number(),cumulativeNetBigBlinds:z.number()}))
      })),
      202:{description:'Large history still preparing. Repeat the same GET after Retry-After seconds.',schema:createApiResponseSchema(z.object({status:z.enum(['preparing'])}))},
      400:{description:'INVALID_STATISTICS_QUERY with field for invalid dates, ranges, duplicate or unsupported filters'},401:{description:'Player login required'},
      429:statisticsLimit,503:{description:'Statistics temporarily unavailable'}
    }
  });
  generator.addEndpoint('/api/players/{id}/statistics','get',{
    operationId:'playerStatistics',summary:'Read statistics for me or a player ID',tags:['Statistics'],
    description:rates, parameters:[param('id'),...periods],
    responses:{...ok('Player statistics',z.object({playerId:z.string(),statistics:z.array(z.object({
      handsPlayed:z.number(),handsWon:z.number(),winnings:z.number()
    }))})),403:{description:'Profile is private'},429:statisticsLimit}
  });
  generator.addEndpoint('/api/leaderboards','get',{
    operationId:'leaderboards',summary:'Rank public players',tags:['Statistics'],security:false,
    description:rates, parameters:[...periods,query('limit',z.number()),query('offset',z.number()),query('sortOrder'),query('sortBy')],
    responses:{200:{description:'Ranked players and pagination'},400:{description:'INVALID_QUERY'},429:statisticsLimit}
  });
  const clubProfile = z.object({name:z.string().min(3).max(50),description:z.string().max(500).optional()});
  for (const section of ['', '/groups/{id}', '/games/{id}']) {
    generator.addEndpoint('/api/community'+section,'get',{
      operationId:'communityRead'+section.replace(/[^a-z]/g,''),tags:['Community'],
      summary:section?'Read a private group or game':'List friend groups, invitations, poker nights and club competitions',
      parameters:section?[param('id')]:[query('offset',z.number().int().min(0).max(100000))],
      responses:{200:{description:'Authorized community data'},404:{description:'Community item unavailable'}}
    });
  }
  for(const [section,schema] of Object.entries({
    groups:GroupSchema,nights:NightSchema,competitions:CompetitionSchema,
    'groups/{id}/invite':GroupInviteSchema,'groups/{id}/accept':GroupReplySchema,
    'groups/{id}/decline':GroupReplySchema,'groups/{id}/revoke':GroupReplySchema,
    'groups/{id}/leave':GroupReplySchema,'groups/{id}/archive':z.object({}),
    'games/{id}/approve':GameRevisionSchema,'games/{id}/decline':GameRevisionSchema,
    'games/{id}/cancel':GameRevisionSchema,'games/{id}/move':MoveNightSchema,'games/{id}/open':z.object({})
  })){
    generator.addEndpoint('/api/community/'+section,'post',{
      operationId:'communityWrite'+section.replace(/[^a-z]/g,''),tags:['Community'],
      summary:'Community '+section.replace('/{id}/',' '),parameters:section.includes('{id}')?[param('id')]:[],
      requestBody:{schema},responses:{200:{description:'Community action accepted'},400:{description:'Invalid fields'},
        403:{description:'Insufficient permissions'},404:{description:'Unavailable'},409:{description:'Refresh before retrying'}}
    });
  }
  const clubPlayer = z.object({playerId:z.string().uuid()});
  const clubText = z.object({message:z.string().min(3).max(1000)});
  const clubActions = {
    update:clubProfile,invite:clubPlayer,approve:clubPlayer,reject:clubPlayer,remove:clubPlayer,
    ban:clubPlayer,unban:clubPlayer,transfer:clubPlayer,announce:clubText,report:clubText,
    role:clubPlayer.extend({role:z.enum(['manager','moderator','member'])}),
    ...Object.fromEntries(['archive','rotate-code','accept','decline','leave'].map(action=>[action,z.object({})]))
  };
  for(const section of ['', '/{id}', '/{id}/lobby','/{id}/members','/{id}/leaderboard']){
    generator.addEndpoint('/api/clubs'+section,'get',{
      operationId:'readClubs'+section.replace(/[^a-z]/g,''),summary:section?'Read members-only club information':'List your clubs, requests and invitations',
      tags:['Clubs'],parameters:section?[param('id')]:[],responses:{200:{description:'Club data'},404:{description:'Club unavailable'}}
    });
  }
  for(const [action,schema] of Object.entries({create:clubProfile,join:z.object({code:z.string().uuid()}),...clubActions})){
    const suffix=action==='create'?'':action==='join'?'/join':'/{id}/'+action;
    generator.addEndpoint('/api/clubs'+suffix,'post',{
      operationId:action+'Club',summary:action==='join'?'Request membership with a join code':'Club action '+action,
      tags:['Clubs'],parameters:suffix.includes('{id}')?[param('id')]:[],requestBody:{schema},
      responses:{200:{description:'Club action accepted'},403:{description:'Insufficient role'},409:{description:'Refresh club before retrying'}}
    });
  }
  for (const section of ['templates','seasons','seasons/{seasonId}','seasons/{seasonId}/calendar','seasons/{seasonId}/standings']) {
    generator.addEndpoint('/api/clubs/{id}/'+section,'get',{
      operationId:'leagueRead'+section.replace(/[^a-z]/gi,''), summary:'Read club '+section, tags:['Leagues'],
      parameters:[param('id'),...(section.includes('{seasonId}')?[param('seasonId')]:[]),
        ...(section==='seasons'?[query('offset',z.number().int().min(0))]:[])],
      responses:{200:{description:'Member-only league information'},404:{description:'Club or season unavailable'}}
    });
  }
  for (const action of ['templates','seasons','pause','resume','sync','finalize','archive']) {
    const creation=action==='templates'||action==='seasons';
    generator.addEndpoint('/api/clubs/{id}/'+(creation?'':'seasons/{seasonId}/')+action,'post',{
      operationId:'leagueWrite'+action,summary:'Club manager action '+action,tags:['Leagues'],
      parameters:creation?[param('id')]:[param('id'),param('seasonId')],
      requestBody:{schema:action==='templates'?TournamentTemplateSchema:action==='seasons'?SeasonSchema:z.object({})},
      responses:{200:{description:'League action committed'},400:{description:'INVALID_LEAGUE_INPUT with field'},403:{description:'Club manager required'},
        409:action==='templates'?{description:'TEMPLATE_CONFLICT'}:{
          description:'SEASON_CONFLICT. Only active and paused seasons reserve dates.',
          schema:z.object({success:z.boolean(),error:z.object({code:z.enum(['SEASON_CONFLICT']),message:z.string(),
            reason:z.enum(['TEMPLATE_MISSING','NAME_TAKEN','OVERLAP','SEASON_LIMIT','INVALID_TRANSITION','OPEN_GAMES','STATE_CHANGED'])})})}}
    });
  }
  generator.addEndpoint('/api/tables/{id}/close','post',{
    operationId:'closeClubTable',summary:'Close an empty club cash table as owner or manager',
    parameters:[param('id')],responses:{200:{description:'Table closed',schema:createApiResponseSchema(z.object({closed:z.boolean()}))},403:{description:'Club manager required'},404:{description:'Unavailable room'},409:{description:'Only an empty cash room without pending transfers can close'}}
  });
  const paging = [query('limit', z.number().int().min(1).max(50)), query('offset', z.number().int().min(0))];
  generator.addEndpoint('/api/tournaments','get',{
    operationId:'listTournaments',summary:'List public scheduled and on-demand tournaments',security:false,
    parameters:[...paging, query('status')],responses:{200:{description:'Tournament list and pagination'}}
  });
  generator.addEndpoint('/api/tournaments','post',{
    operationId:'createTournament',summary:'Create an on-demand or scheduled event with up to four tables',
    requestBody:{schema:z.object({clubId:z.string().uuid().optional(),name:z.string().min(1).max(50),buyIn:z.number().int().min(10).max(50000),
      maxPlayers:z.number().int().min(2).max(36).optional(),seatsPerTable:z.number().int().min(3).max(9).optional(),
      minPlayers:z.number().int().min(2).max(36).optional(),startsAt:z.string().datetime({offset:true}).optional(),
      prizePercentages:z.array(z.number().int().min(1).max(100)).min(1).max(36).optional(),
      handsPerLevel:z.number().int().min(1).max(100).optional(),
      gameType:z.enum(['texas_holdem','omaha']).optional(),bettingStructure:z.enum(['no_limit','pot_limit']).optional(),
      bigBlind:z.number().int().min(2).optional(),timeBank:z.number().int().min(5).max(120).optional()})},
    responses:{200:{description:'Registering tournament with tableId'},400:{description:'Invalid settings. INVALID_CLUB_INPUT identifies field clubId.'}}
  });
  generator.addEndpoint('/api/tournaments/{id}','get',{
    operationId:'getTournament',summary:'Read tournament status, seats, blinds and winner',security:false,
    parameters:[param('id')],responses:{200:{description:'Current tournament with creatorUsername, registrationOpen and waitlistOpen'}}
  });
  generator.addEndpoint('/api/tournaments/{id}/registrations','get',{
    operationId:'getRegistrations',summary:'View entries and your position on the waitlist',
    parameters:[param('id')],responses:{200:{description:'Tournament, registration and queue status'}}
  });
  for (const operation of ['register','unregister','cancel','waitlist','pause','resume','remove','start']) {
    generator.addEndpoint('/api/tournaments/{id}/'+operation,'post',{
      operationId:operation+'Tournament',summary:operation+' during registration',parameters:[param('id')],
      ...(operation==='register'?{requestBody:{schema:EntryTicketSchema,required:false},description:'Optional ticketId for a public 100-chip tournament. No chip fallback. Invalid UUIDs return 400 INVALID_ENTRY. Ticket conflicts return 409 STORE_PAUSED, TICKET_INELIGIBLE or TICKET_UNAVAILABLE.'}:{}),
      ...(operation === 'remove' ? {requestBody:{schema:z.object({playerId:z.string().uuid()})}} : {}),
      responses:{200:{description:'Updated tournament'},403:{description:'TOURNAMENT_FORBIDDEN for public events or CLUB_FORBIDDEN for club games'},409:{description:'Registration conflict'}}
    });
  }
  generator.addEndpoint('/api/players/me/hands','get',{
    operationId:'myHands',summary:'My completed hands from the last 90 days',
    parameters:[...paging,query('format',z.enum(['cash','tournament'])),query('gameType',z.enum(['texas_holdem','omaha'])),query('tableId')],
    responses:{200:{description:'Newest first with actions, board, showdown and payouts'}}
  });
  const replayCard=z.object({rank:z.string(),suit:z.string()});
  const boardCards=z.array(replayCard);
  const replayAward=z.object({playerId:z.string(),amount:z.number()});
  const replayErrors={
    400:{description:'INVALID_REPLAY_QUERY for a malformed game ID or query. INVALID_DECISION for a non-manual or absent decision.'},
    401:{description:'Player authentication required'},
    404:{description:'HAND_NOT_FOUND. No retained, completed hand for this participant. Counts toward the shared analysis limit.'},
    429:{description:'RATE_LIMIT_EXCEEDED. Replay and equity share 30 lookups per player in a rolling 60 seconds, including 404s. See Retry-After.'},
    503:{description:'Analysis unavailable'}
  };
  const decisionFields={phase:z.string(),board:boardCards,opponents:z.number(),callPrice:fraction};
  generator.addEndpoint('/api/games/{gameId}/replay','get',{
    operationId:'handReplay',summary:'Replay a completed hand from your seat',parameters:[param('gameId')],
    description:'Private 90-day replay. Use decisions for manual action indices. Reveal settlement only after playback. Older seats may lack username, seat or openingStack. Missing blindPosts, derived pots, prices and stacks can be null. Apply refunds separately from pot awards.',
    responses:{...replayErrors,...ok('Private hand replay',z.object({
      fairness:z.object({protocol:z.literal('primo.deal.v1'),commitment:z.string(),
        digests:z.array(z.string()),openings:z.array(z.object({index:z.number(),salt:z.string()}))})
        .nullable().describe('Verify against dealCommitment captured at game_started. Null on older or unavailable deals.'),
      gameId:z.string(),tableId:z.string(),tableName:z.string().optional(),format:z.string(),gameType:z.string(),
      completedAt:z.number(),handNumber:z.number(),tableNumber:z.number().optional(),round:z.number().optional(),
      dealerId:z.string(),smallBlindId:z.string(),bigBlindId:z.string(),smallBlind:z.number(),bigBlind:z.number(),
      blindPosts:z.array(replayAward.extend({type:z.string()})).nullable(),
      seats:z.array(z.object({id:z.string(),username:z.string().optional(),seat:z.number().optional(),openingStack:z.number().optional()})),
      hero:z.object({playerId:z.string(),cards:boardCards,source:z.enum(['private','showdown','unavailable']),netChips:z.number()}),
      truncated:z.boolean(),decisions:z.array(z.number()),
      actions:z.array(z.object({...decisionFields,index:z.number(),playerId:z.string(),action:z.string(),own:z.boolean(),
        automatic:z.boolean(),raised:z.boolean(),chips:z.number(),toCall:fraction,callCost:fraction,
        stackBefore:fraction,stackAfter:fraction,potBefore:fraction,potAfter:fraction})),
      settlement:z.object({communityCards:boardCards,pot:z.number(),
        players:z.array(z.object({id:z.string(),paid:z.number(),award:z.number()})),
        showdown:z.array(z.object({playerId:z.string(),cards:boardCards})),
        winners:z.array(replayAward),refunds:z.array(replayAward),
        pots:z.array(z.object({amount:z.number(),eligible:z.array(z.string()),awards:z.array(replayAward).optional()}))})
    }))}
  });
  generator.addEndpoint('/api/games/{gameId}/equity','get',{
    operationId:'decisionEquity',summary:'Estimate showdown equity at one of your recorded decisions',
    description:'Expected fractional share against uniform random live hands. Only heads-up Hold’em river is exact. No future information or actual opponent holdings enter the calculation.',
    parameters:[param('gameId'),{...query('decision',z.number().int().min(0).max(127)),required:true}],
    responses:{...replayErrors,422:{description:'CARDS_UNAVAILABLE for a hand without known personal cards'},
      ...ok('Decision analysis',z.object({...decisionFields,gameId:z.string(),decision:z.number(),trials:z.number(),
        method:z.enum(['exact','monte_carlo']),model:z.enum(['uniform_random']),
        wins:z.number(),ties:z.number(),losses:z.number(),equity:z.number().min(0).max(1)}))}
  });
  generator.addEndpoint('/api/games/{gameId}/history','get',{
    operationId:'handHistory',description:'Read data.history[0]. Malformed IDs return 400. Valid unknown, expired and inaccessible IDs return 404.',summary:'Read one completed hand as a participant',parameters:[param('gameId')],
    responses:{200:{description:'Hand history'},404:{description:'Not found or not a participant'}}
  });
  for(const [path,method,operationId,summary] of [
    ['','get','readInbox','List notifications with limit, before and unread count'],
    ['/read','post','markInboxRead','Mark own items read by ids or through a known ID'],
    ['/preferences','get','notificationPreferences','Read in-app and quiet settings'],
    ['/preferences','post','saveNotificationPreferences','Update in-app and quiet settings'],
    ['/invite','post','inviteFriend','Invite an accepted friend to a public table'],
    ['/watch','get','listWatches','List active one-shot seat watches with tableId and expiresAt'],
    ['/watch','post','watchSeat','Watch a full public table for a free seat'],
  ] as const)generator.addEndpoint('/api/notifications'+path,method,{
    operationId,summary,responses:{200:{description:'Authenticated player notification data'},401:{description:'Sign in required'}}
  })
  generator.addEndpoint('/api/monitoring/summary','get',{
    operationId:'monitoringSummary',summary:'Aggregate traffic and tournament health',security:false,
    responses:{200:{description:'Aggregate operational metrics'},503:{description:'Directory unavailable'}}
  });
  return generator.toJSON();
}

/**
 * Generate OpenAPI specification as YAML
 */
export function generateOpenAPIYaml(): string {
  const generator = new OpenAPIGenerator(
    {
      title: 'Primo Poker API',
      version: '1.0.0',
      description: 'Professional serverless poker platform API'
    }
  );
  
  // Add all endpoints (same as above)
  // ... (code would be identical to above)
  
  return generator.toYAML();
}