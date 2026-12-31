import {containment,observeWallet,releaseWallet} from './wallet-containment'
import {Economy,type EconomyCommand} from './economy'
import { WalletStorage, emptyWalletState } from './wallet-storage'
import {inspectLedger} from './safety'
import { recordFlow, chipReport, type ChipFlows } from './operations'
/**
 * WalletManager Durable Object - Phase 2
 * 
 * Handles atomic wallet transactions, balance management, and transaction history.
 * Ensures financial integrity with transactional storage operations.
 */

import { 
  PlayerWallet, 
  createWebSocketMessage,
  WebSocketMessage 
} from '@primo-poker/shared'
import { logger } from '@primo-poker/core'
import { MetricsCollector, DurableObjectHealthMetric } from './monitoring/metrics'
import { 
  walletInitializeSchema, 
  walletDepositSchema, 
  walletWithdrawSchema, 
  walletTransferSchema,
  validateRequestBody 
} from './validation'
import { WalletSecurityManager, SecurityConfig, SecurityContext, AuditLogFilters } from './wallet-security'

export interface TableFunds {
  ticketId?:string
  cancelEntry?:boolean
  kind: 'reserve' | 'settle'
  tableName?: string
  tournament?: boolean
  playerId: string
  tableId: string
  holdId: string
  amount: number
}

export interface WalletTransaction {
  id: string
  playerId: string
  type: 'buy_in' | 'cash_out' | 'win' | 'loss' | 'deposit' | 'withdrawal' | 'transfer' | 'refund' | 'adjustment' | 'rake'
  amount: number
  balance: number // Spendable chips after new transactions
  totalBalance?: number
  frozenAmount?: number
  tableName?: string
  tournament?: boolean
  tableId?: string
  handId?: string
  relatedPlayerId?: string // For transfers
  timestamp: number
  description: string
  metadata?: Record<string, any>
}

export interface WalletManagerState {
  chipFlows?: ChipFlows
  wallets: Map<string, PlayerWallet>
  transactions: Map<string, WalletTransaction[]> // playerId -> transactions
  dailyLimits: Map<string, DailyLimit>
  frozenAmounts: Map<string, FrozenAmount[]> // playerId -> frozen amounts
  idempotencyKeys: Map<string, IdempotencyRecord> // key -> record
  rakeStatistics: Map<string, RakeStatistics> // period -> stats
  createdAt: number
  lastUpdated: number
  totalTransactions: number
}

export interface DailyLimit {
  playerId: string
  date: string // YYYY-MM-DD
  deposits: number
  withdrawals: number
  buyIns: number
}

export interface FrozenAmount {
  id: string
  playerId: string
  amount: number
  tableId: string
  frozenAt: number
  reason: string
}

export interface TransferRequest {
  fromPlayerId: string
  toPlayerId: string
  amount: number
  description: string
}

export interface TransactionFilter {
  playerId?: string
  type?: WalletTransaction['type']
  tableId?: string
  startDate?: number
  endDate?: number
  limit?: number
}

export interface IdempotencyRecord {
  key: string
  response: any
  statusCode: number
  timestamp: number
}

export interface RakeStatistics {
  period: string
  totalRake: number
  handCount: number
  lastUpdated: number
}

export interface RakeCollectionRequest {
  tableId: string
  handId: string
  potAmount: number
  rakePercentage: number
  maxRake: number
  winnerPlayerId?: string
  winners?: Array<{ playerId: string; share: number }>
}

// Configuration interface
export interface WalletManagerConfig {
  defaultInitialBalance: number
  maxTransactionsPerPlayer: number
  dailyDepositLimit: number
  dailyWithdrawalLimit: number
  dailyBuyinLimit: number
  minTransferAmount: number
  maxTransferAmount: number
  lockTimeoutMs: number
  idempotencyKeyTTLMs: number
}

// Default configuration
const DEFAULT_CONFIG: WalletManagerConfig = {
  defaultInitialBalance: 10000,
  maxTransactionsPerPlayer: 1000,
  dailyDepositLimit: 50000,
  dailyWithdrawalLimit: 25000,
  dailyBuyinLimit: 100000,
  minTransferAmount: 1,
  maxTransferAmount: 100000,
  lockTimeoutMs: 30000, // 30 seconds
  idempotencyKeyTTLMs: 24 * 60 * 60 * 1000 // 24 hours
}

export class WalletManagerDurableObject {
  private state: WalletManagerState
  private durableObjectState: DurableObjectState
  private env: any
  private initialized: boolean = false
  private readonly ledger: WalletStorage
  private metrics?: MetricsCollector
  private transactionLocks: Map<string, Promise<void>> = new Map()
  private config: WalletManagerConfig & { largeAmountThreshold?: number }
  private securityManager: WalletSecurityManager

  constructor(state: DurableObjectState, env: any) {
    this.durableObjectState = state
    this.env = env
    
    // Initialize configuration (can be overridden via env)
    this.config = {
      ...DEFAULT_CONFIG,
      ...(env.WALLET_CONFIG || {}),
      largeAmountThreshold: env.TRANSACTION_APPROVAL_CONFIG?.largeAmountThreshold || 5000
    }
    
    // Initialize security manager
    const securityConfig: SecurityConfig = {
      hmacSecret: env.WALLET_HMAC_SECRET || (() => {
        throw new Error('WALLET_HMAC_SECRET environment variable is required for security')
      })(),
      signatureExpiryMs: 5 * 60 * 1000, // 5 minutes
      rateLimitConfig: env.RATE_LIMIT_CONFIG || {
        windowMs: 60000,
        maxRequests: 10,
        maxWalletReads: 60,
        maxDepositsPerWindow: 3,
        maxWithdrawalsPerWindow: 2,
        maxTransfersPerWindow: 5
      },
      fraudDetectionConfig: env.FRAUD_DETECTION_CONFIG || {
        unusualAmountThreshold: 10000,
        rapidTransactionCount: 5,
        rapidTransactionWindowMs: 300000,
        suspiciousPatterns: {
          multipleFailedAttempts: 3,
          unusualGeoLocationChange: true,
          nightTimeThreshold: { start: 2, end: 6 }
        }
      },
      transactionApprovalConfig: env.TRANSACTION_APPROVAL_CONFIG || {
        largeAmountThreshold: 5000,
        requiresApproval: true,
        approvalTimeoutMs: 3600000
      }
    }
    
    this.securityManager = new WalletSecurityManager(securityConfig)
    
    this.state = emptyWalletState()
    this.ledger = new WalletStorage(state.storage, env.WALLET_CONFIG?.incremental !== false)

    // Initialize metrics if available
    if (env.DB && env.KV) {
      this.metrics = new MetricsCollector(env.DB, env.KV)
    }
  }

  /**
   * Create a success response
   */
  private createSuccessResponse(data: any, status: number = 200): Response {
    return new Response(JSON.stringify({
      success: true,
      data
    }), {
      status,
      headers: { 'Content-Type': 'application/json' }
    })
  }

  /**
   * Create an error response
   */
  private createErrorResponse(error: string, status: number = 400): Response {
    return new Response(JSON.stringify({
      success: false,
      error
    }), {
      status,
      headers: { 'Content-Type': 'application/json' }
    })
  }

  /**
   * Handle HTTP requests
   */
  async fetch(request: Request): Promise<Response> {
    return this.durableObjectState.blockConcurrencyWhile(() => this.dispatch(request))
  }

  private async dispatch(request: Request): Promise<Response> {
    const startTime = Date.now()
    
    try {
      await this.initializeState()
      
      const url = new URL(request.url)
      const path = url.pathname
      
      // Extract security context
      const securityContext: SecurityContext = {
        playerId: '', // Will be set from request body/params
        ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
        ...(request.headers.get('CF-IPCountry') && { country: request.headers.get('CF-IPCountry')! }),
        ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! }),
        timestamp: Date.now()
      }
      
      // Check if this endpoint requires signature
      if (this.securityManager.requiresSignature(path, request.method)) {
        const verifyResult = await this.securityManager.verifySignature(request)
        if (!verifyResult.valid) {
          // Record security event
          this.securityManager.recordSecurityEvent(
            'invalid_signature',
            'high',
            securityContext,
            { error: verifyResult.error }
          )
          
          return new Response(JSON.stringify({
            success: false,
            error: verifyResult.error
          }), {
            status: 401,
            headers: { 'Content-Type': 'application/json' }
          })
        }
      }

      if (['/wallet/deposit','/wallet/withdraw','/wallet/transfer','/wallet/approve-transaction','/wallet/admin/bulk-approve','/wallet/collect-rake'].includes(path)
          && (await containment(this.durableObjectState.storage)).incident) return this.heldResponse()
      let response: Response
      switch (path) {
        case '/wallet/economy': {
          if(request.method!=='POST')return this.createErrorResponse('POST required',405)
          const cmd=await request.json<EconomyCommand>()
          if('player' in cmd && cmd.action!=='grant'){
            const limit=this.securityManager.checkRateLimit(cmd.player,cmd.action==='account'?'/economy/read':'/economy/change')
            if(!limit.allowed)return Response.json({success:false,error:{code:'RATE_LIMITED',message:'Retry later'}},
              {status:429,headers:{'Retry-After':String(limit.retryAfter)}})
          }
          if(['redeem','grant','earn'].includes(cmd.action) && (await containment(this.durableObjectState.storage)).incident)
            return Response.json({success:false,error:{code:'WALLET_CONTAINED',message:'Wallet safety hold'}},{status:409})
          return await new Economy(this.durableObjectState.storage).dispatch(cmd)
        }
        case '/wallet/promotions':
          if (request.method !== 'POST') return this.createErrorResponse('POST required',405)
          return await this.promotion(request)
        case '/wallet/staff':
          if (request.method !== 'POST') return this.createErrorResponse('POST required', 405)
          return await this.staffWallet(request)
        case '/wallet/spendable': {
          const id = url.searchParams.get('playerId')
          if (!id) return this.createErrorResponse('Player ID required')
          // Viewing a profile must not mint chips or rewrite the wallet ledger.
          const balance = this.state.wallets.get(id)?.balance ?? this.config.defaultInitialBalance
          return Response.json({balance: balance - this.calculateFrozenAmount(id)})
        }
        case '/wallet':
          response = await this.handleGetWallet(request)
          break
        case '/wallet/initialize':
          response = await this.handleInitializeWallet(request)
          break
        case '/wallet/legacy-release': {
          if(request.method !== 'POST') return this.createErrorResponse('POST required',405)
          const {playerId,tableId}=await request.json<{playerId:string,tableId:string}>()
          const wallet=this.state.wallets.get(playerId)
          const holds=this.state.frozenAmounts.get(playerId) || []
          const legacy=holds.filter(h=>h.tableId===tableId && h.reason==='buy_in')
          if(!wallet || !legacy.length) return this.createErrorResponse('No legacy hold',409)
          // Older holds were independent of table stacks. Unfreeze only the
          // original chips. No wallet balance adjustment or new seat credit.
          const amount=legacy.reduce((sum,h)=>sum+h.amount,0)
          this.state.frozenAmounts.set(playerId,holds.filter(h=>!legacy.includes(h)))
          await this.recordTransaction({id:crypto.randomUUID(),playerId,tableId,type:'refund',
            balance:wallet.balance,amount,timestamp:Date.now(),description:'Legacy buy-in released'})
          await this.saveState()
          return this.createSuccessResponse({cashedOut:amount})
        }
        case '/wallet/table-funds':
          if (request.method !== 'POST') return this.createErrorResponse('Method not allowed', 405)
          response = await this.tableFunds(request)
          break
        case '/wallet/process-winnings':
          response = await this.handleProcessWinnings(request)
          break
        case '/wallet/deposit':
          response = await this.handleDeposit(request)
          break
        case '/wallet/withdraw':
          response = await this.handleWithdraw(request)
          break
        case '/wallet/transfer':
          response = await this.handleTransfer(request)
          break
        case '/wallet/transactions':
          response = await this.handleGetTransactions(request)
          break
        case '/wallet/stats':
          response = await this.handleGetStats(request)
          break
        case '/wallet/rollback-buy-in':
          response = await this.handleRollbackBuyIn(request)
          break
        case '/wallet/rollback-hand':
          response = await this.handleRollbackHand(request)
          break
        case '/wallet/collect-rake':
          response = await this.handleCollectRake(request)
          break
        case '/wallet/rake-stats':
          response = await this.handleRakeStats(request)
          break
        case '/health':
          response = await this.handleHealthCheck(request)
          break
        case '/wallet/approve-transaction':
          response = await this.handleApproveTransaction(request)
          break
        case '/wallet/approval-status':
          response = await this.handleApprovalStatus(request)
          break
        case '/wallet/audit-logs':
          response = await this.handleGetAuditLogs(request)
          break
        case '/wallet/security-logs':
          response = await this.handleGetSecurityLogs(request)
          break
        case '/wallet/admin/pending-transactions':
          response = await this.handleGetPendingTransactions(request)
          break
        case '/wallet/admin/risk-score':
          response = await this.handleGetRiskScore(request)
          break
        case '/wallet/admin/bulk-approve':
          response = await this.handleBulkApprove(request)
          break
        case '/wallet/admin/analytics':
          response = await this.handleGetAnalytics(request)
          break
        case '/wallet/admin/search-transactions':
          response = await this.handleSearchTransactions(request)
          break
        default:
          response = new Response('Not Found', { status: 404 })
      }

      // Record metrics
      if (this.metrics) {
        const responseTime = Date.now() - startTime
        await this.metrics.recordResponseTime(responseTime, path)
      }

      return response
    } catch (error) {
      this.initialized = false
      logger.error('WalletManager error:', error as Error)
      return this.createErrorResponse(
        error instanceof Error ? error.message : 'Unknown error',
        500
      )
    }
  }

  /**
   * Initialize state from storage
   */
  private async initializeState(): Promise<void> {
    if (this.initialized) return

    this.state = await this.ledger.load()
    this.initialized = true
  }

  /**
   * Execute a transaction with locking to prevent race conditions
   */
  private async executeWithLock<T>(playerId: string, operation: () => Promise<T>): Promise<T> {
    const previous = this.transactionLocks.get(playerId)
    const result = Promise.resolve(previous).then(operation)
    // Always release the queue after a failure, while preserving the caller's error.
    const tail = result.then(() => undefined, () => undefined)
    this.transactionLocks.set(playerId, tail)
    const timeout = setTimeout(() => {
      // Never unlock a running operation. A concurrent write could lose funds.
      logger.warn('Wallet operation exceeded lock timeout', { playerId })
    }, this.config.lockTimeoutMs)

    try {
      return await result
    } finally {
      clearTimeout(timeout)
      if (this.transactionLocks.get(playerId) === tail) {
        this.transactionLocks.delete(playerId)
      }
    }
  }

  private async saveState(extra: Record<string, unknown> = {}): Promise<void> {
    try {
      await this.ledger.commit(this.state, extra)
    } catch (error) {
      this.initialized = false
      throw error
    }
  }

  /**
   * Get wallet information
   */
  private async handleGetWallet(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const playerId = url.searchParams.get('playerId')

    if (!playerId) {
      return this.createErrorResponse('Player ID required')
    }

    // Check rate limit
    const rateLimitResult = this.securityManager.checkRateLimit(playerId, url.pathname)
    if (!rateLimitResult.allowed) {
      return new Response(JSON.stringify({
        success: false,
        error: 'Rate limit exceeded. Please try again later.',
        retryAfter: rateLimitResult.retryAfter
      }), {
        status: 429,
        headers: { 
          'Content-Type': 'application/json',
          'Retry-After': String(rateLimitResult.retryAfter || 60)
        }
      })
    }

    const wallet = await this.getOrCreateWallet(playerId)
    const frozenAmount = this.calculateFrozenAmount(playerId)
    const availableBalance = wallet.balance - frozenAmount
    
    // Record audit log
    this.securityManager.recordAuditLog({
      playerId,
      action: 'get_wallet',
      success: true,
      ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
      ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! })
    })

    return this.createSuccessResponse({
      wallet: { ...wallet, frozen: frozenAmount },
      availableBalance,
      frozenAmount
    })
  }

  /**
   * Initialize a new wallet
   */
  private async handleInitializeWallet(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await validateRequestBody(request, walletInitializeSchema)
      const { playerId, initialBalance = this.config.defaultInitialBalance } = body

      if (this.state.wallets.has(playerId)) {
        return this.createErrorResponse('Wallet already exists')
      }

      const wallet = await this.createWallet(playerId, initialBalance)

      this.securityManager.recordAuditLog({playerId, action:'initialize', amount:wallet.balance, success:true})
      return this.createSuccessResponse({ wallet })
    } catch (error) {
      return new Response(JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Invalid request'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      })
    }
  }

  /**
   * Check and handle idempotency
   */
  private async checkIdempotency(request: Request): Promise<Response | null> {
    const idempotencyKey = request.headers.get('Idempotency-Key')
    if (!idempotencyKey) return null

    const record = this.state.idempotencyKeys.get(idempotencyKey)
    if (record) {
      // Return cached response
      const response = new Response(JSON.stringify(record.response), {
        status: record.statusCode,
        headers: { 
          'Content-Type': 'application/json',
          'X-Idempotent-Replayed': 'true'
        }
      })
      return response
    }

    return null
  }

  /**
   * Store idempotent response
   */
  private async storeIdempotentResponse(
    request: Request, 
    response: Response
  ): Promise<void> {
    const idempotencyKey = request.headers.get('Idempotency-Key')
    if (!idempotencyKey) return

    const responseBody = await response.clone().json()
    const record: IdempotencyRecord = {
      key: idempotencyKey,
      response: responseBody,
      statusCode: response.status,
      timestamp: Date.now()
    }

    this.state.idempotencyKeys.set(idempotencyKey, record)

    // Clean up old idempotency keys
    const cutoff = Date.now() - this.config.idempotencyKeyTTLMs
    for (const [key, rec] of this.state.idempotencyKeys) {
      if (rec.timestamp < cutoff) {
        this.state.idempotencyKeys.delete(key)
      }
    }
  }

  // Only internal, signed requests reach this handler. No reason, staff identity
  // or audit metadata is exposed through a player's public transaction history.
  // Signed internal service only. The player ID is a permanent, single-use
  // acquisition key across campaigns, independent of the history retention cap.
  private async promotion(request:Request) {
    type Totals={count:number;welcome:number;bonus:number}
    const storage=this.durableObjectState.storage
    const body=await request.json<{action:string;codes?:string[];player:string;sponsor:string|null;
      campaign:string;welcome:number;bonus:number}>()
    const valid=(code:string)=>typeof code==='string'&&/^[A-Z0-9][A-Z0-9_-]{3,23}$/.test(code)
    const totalKey=(code:string)=>'promotion-total:'+code
    if(body.action==='totals'&&Array.isArray(body.codes)&&body.codes.length<=50&&body.codes.every(valid)){
      const totals=body.codes.length?await storage.get<Totals>(body.codes.map(totalKey)):new Map<string,Totals>()
      return this.createSuccessResponse(Object.fromEntries(body.codes.map(code=>
        [code,totals.get(totalKey(code))??{count:0,welcome:0,bonus:0}])))
    }
    const {player,sponsor,campaign,welcome,bonus}=body
    const uuid=(v:string)=>typeof v==='string'&&/^[a-f0-9-]{36}$/i.test(v)
    if(body.action!=='award'||!uuid(player)||!valid(campaign)||player===sponsor||
      (sponsor!==null&&!uuid(sponsor))||(!sponsor&&bonus!==0)||
      !Number.isSafeInteger(welcome)||welcome<1||welcome>2000||
      !Number.isSafeInteger(bonus)||bonus<0||bonus>2000)
      return this.createErrorResponse('Invalid award',400)
    const key='promotion:'+player
    const fingerprint=JSON.stringify([player,sponsor,campaign,welcome,bonus])
    const previous=await storage.get<{fingerprint:string;data:object}>(key)
    if(previous)return previous.fingerprint===fingerprint?this.createSuccessResponse(previous.data):
      this.createErrorResponse('Award mismatch',409)
    if((await containment(storage)).incident)return this.heldResponse()
    const totals=await storage.get<Totals>(totalKey(campaign))??{count:0,welcome:0,bonus:0}
    // Initialize any missing wallets before changing either balance.
    const recipient=await this.getOrCreateWallet(player)
    const inviter=sponsor&&bonus?await this.getOrCreateWallet(sponsor):null
    if(!Number.isSafeInteger(recipient.balance+welcome)||(inviter&&!Number.isSafeInteger(inviter.balance+bonus)))
      return this.createErrorResponse('Invalid balance',409)
    const paid=Date.now()
    const credit=async(wallet:PlayerWallet,amount:number,kind:string)=>{
      const id=crypto.randomUUID()
      wallet.balance+=amount
      wallet.lastUpdated=new Date(paid)
      await this.recordTransaction({id,playerId:wallet.playerId,type:'adjustment',amount,
        balance:wallet.balance,timestamp:paid,description:kind+' reward · '+campaign})
      return id
    }
    const welcomeTx=await credit(recipient,welcome,'Welcome')
    const bonusTx=inviter?await credit(inviter,bonus,'Referral'):null
    const data={welcomeTx,bonusTx,paid}
    await this.saveState({[key]:{fingerprint,data},[totalKey(campaign)]:{
      count:totals.count+1,welcome:totals.welcome+welcome,bonus:totals.bonus+bonus}})
    return this.createSuccessResponse(data)
  }

  private heldResponse(){
    return Response.json({success:false,error:'Wallet safety hold',code:'WALLET_CONTAINED'},{status:409})
  }

  private async staffWallet(request: Request) {
    const { playerId, actor, action, amount, transactionId, id } = await request.json<{
      playerId: string; actor: string; action: string; amount?: number; transactionId?: string; id: string
    }>()
    if (action === 'checkpoint' && actor && id && !playerId)
      return this.createSuccessResponse({ bookmark:await this.durableObjectState.storage.getCurrentBookmark() })
    const store=this.durableObjectState.storage
    if(action==='guard'&&actor&&id&&!playerId)return this.createSuccessResponse(await containment(store))
    if ((action === 'reconcile'||action==='release-guard') && actor && id && !playerId){
      const evidence={...chipReport(this.state),history:inspectLedger(this.state,this.config.maxTransactionsPerPlayer).counts}
      if(action==='release-guard'){
        if(!transactionId||!await releaseWallet(store,evidence,transactionId,actor,id))
          return this.createErrorResponse('Incident changed or reconciliation still failing',409)
        return this.createSuccessResponse({released:transactionId})
      }
      const guard=actor==='scheduled-reconciliation'?await observeWallet(store,evidence,id,Date.now()):await containment(store)
      return this.createSuccessResponse({...evidence,guard})
    }
    if(action==='reviewLedger'&&actor&&id)
      return this.createSuccessResponse(inspectLedger(this.state,this.config.maxTransactionsPerPlayer,playerId))
    if (!playerId || !actor || !id || actor === playerId) return this.createErrorResponse('Invalid target', 400)
    const key = 'staff:' + id
    const frozen = this.calculateFrozenAmount(playerId)
    const transactions = this.state.transactions.get(playerId) ?? []
    if (action === 'wallet') {
      const balance = this.state.wallets.get(playerId)?.balance ?? this.config.defaultInitialBalance
      return this.createSuccessResponse({
        balance, frozen, available: balance - frozen,
        transactions: transactions.slice(-100).reverse().map(({id,type,amount,balance,timestamp}) =>
          ({id,type,amount,balance,timestamp})),
      })
    }
    const fingerprint = JSON.stringify([actor,playerId,action,amount,transactionId])
    const storage = this.durableObjectState.storage
    const previous = await storage.get<{fingerprint:string; data?:object; error?:string; status?:number}>(key)
    if (previous) {
      if (previous.fingerprint !== fingerprint) return this.createErrorResponse('Operation mismatch',409)
      return previous.error ? this.createErrorResponse(previous.error,previous.status) : this.createSuccessResponse(previous.data)
    }
    // A later deposit must not change the result of a rejected debit on replay.
    const reject = async (error:string,status:number) => {
      await storage.put(key,{fingerprint,error,status})
      return this.createErrorResponse(error,status)
    }
    const wallet = await this.getOrCreateWallet(playerId)
    let delta = amount
    const extra: Record<string, unknown> = {}
    if (action === 'refund') {
      const original = transactions.find(t => t.id === transactionId && t.type === 'withdrawal')
      if (!original || original.amount >= 0) return reject('Withdrawal not found',404)
      const refund = 'refunded:' + playerId + ':' + original.id
      if (await storage.get(refund)) return reject('Already refunded',409)
      delta = -original.amount
      extra[refund] = id
    } else if (action !== 'adjust' || !delta || Math.abs(delta) > 50000) {
      return reject('Invalid adjustment',400)
    }
    if (!Number.isSafeInteger(delta) || !Number.isSafeInteger(wallet.balance + delta))
      return reject('Invalid amount',400)
    if (wallet.balance + delta < frozen) return reject('Insufficient available balance',409)
    wallet.balance += delta
    wallet.lastUpdated = new Date()
    const data = { id, playerId, amount: delta, balance: wallet.balance, transactionId: crypto.randomUUID() }
    await this.recordTransaction({
      id: data.transactionId, playerId, type: action === 'refund' ? 'refund' : 'adjustment',
      amount: delta, balance: wallet.balance, timestamp: Date.now(),
      description: action === 'refund' ? 'Withdrawal reversed' : 'Balance correction',
    })
    // The balance, transaction, original withdrawal marker and replay receipt
    // are one storage write, including if the caller loses the response.
    await this.saveState({ ...extra, [key]: {fingerprint, data} })
    return this.createSuccessResponse(data)
  }

  // The table journals an operation before calling us. Commit its receipt and
  // the wallet together so a lost response or object restart is safe to retry.
  private async tableFunds(request: Request): Promise<Response> {
    if (request.method !== 'POST') return this.createErrorResponse('POST required', 405)
    const { kind, playerId, tableId, holdId, amount, tableName, tournament,ticketId,cancelEntry } = await request.json<TableFunds>()
    if (!playerId || !tableId || !holdId || !['reserve','settle'].includes(kind) ||
        !Number.isSafeInteger(amount) || amount < 0 || (kind === 'reserve' && amount === 0)) {
      return this.createErrorResponse('Invalid table operation')
    }
    const receiptKey = 'seat:' + holdId
    const receipt = await this.durableObjectState.storage.get<TableFunds>(receiptKey)
    if (receipt && (receipt.playerId !== playerId || receipt.tableId !== tableId)) {
      return this.createErrorResponse('Seat mismatch', 409)
    }
    if (receipt?.kind === kind) {
      return receipt.amount === amount && (kind==='reserve'?receipt.ticketId===ticketId:!!receipt.cancelEntry===!!cancelEntry) ? this.createSuccessResponse({ amount }) :
        this.createErrorResponse('Operation mismatch',409)
    }
    if(kind==='reserve'&&(await containment(this.durableObjectState.storage)).incident)return this.heldResponse()
    const holds = this.state.frozenAmounts.get(playerId) ?? []
    const wallet = await this.getOrCreateWallet(playerId)
    const now = Date.now()
    const sponsored=kind==='reserve'?ticketId:receipt?.ticketId
    let economyWrites:Record<string,unknown>={}
    if(sponsored){
      const fee=kind==='reserve'?amount:receipt!.amount
      if(!tournament||fee!==100||(cancelEntry&&fee!==amount))
        return this.createErrorResponse('Ticket requires a matching tournament',409)
      const changes=await new Economy(this.durableObjectState.storage,now).ticket({
        action:kind==='reserve'?'hold':cancelEntry?'release':'use',player:playerId,orderId:sponsored,hold:holdId,amount:fee})
      if(changes==='STORE_PAUSED')return Response.json({success:false,error:'Point redemption is paused',code:changes},{status:409})
      if(!changes)return Response.json({success:false,error:'Ticket unavailable',code:'TICKET_UNAVAILABLE'},{status:409})
      economyWrites=changes
    }
    const funding=async(delta:number)=>{
      wallet.balance+=delta
      await this.recordTransaction({id:crypto.randomUUID(),playerId,tableId,type:'adjustment',amount:delta,
        timestamp:now,balance:wallet.balance,tournament:true,
        description:(delta>0?'Tournament ticket applied':'Tournament ticket returned')+' · '+(tableName||tableId)})
    }
    if (kind === 'reserve') {
      if (receipt || holds.some(h => h.tableId === tableId && h.reason === 'seat')) {
        return this.createErrorResponse('Seat already funded or closed',409)
      }
      if (!sponsored && wallet.balance - this.calculateFrozenAmount(playerId) < amount) {
        return this.createErrorResponse('Insufficient available balance')
      }
      if (!await this.checkDailyLimit(playerId,'buyIns',amount)) {
        return this.createErrorResponse('Daily buy-in limit exceeded')
      }
      await this.updateDailyLimit(playerId,'buyIns',amount)
      if(sponsored)await funding(amount)
      holds.push({ id: holdId, playerId, tableId, frozenAt: now, reason: 'seat', amount })
    } else {
      const index = holds.findIndex(h => h.id === holdId && h.tableId === tableId && h.reason === 'seat')
      if (index < 0 || receipt?.kind !== 'reserve' || receipt.amount !== holds[index]!.amount) {
        return this.createErrorResponse('No matching seat hold',409)
      }
      wallet.balance += amount - holds[index]!.amount
      holds.splice(index,1)
    }
    this.state.frozenAmounts.set(playerId,holds)
    wallet.lastUpdated = new Date(now)
    await this.recordTransaction({
      id: crypto.randomUUID(), playerId, tableId, type: kind === 'reserve' ? 'buy_in' : 'cash_out',
      amount: kind === 'reserve' ? -amount : amount, timestamp: now, balance: wallet.balance,
      ...(tableName && {tableName}), tournament: !!tournament,
      metadata: { frozenAmountId: holdId },
      description: (tournament ? (kind === 'reserve' ? 'Tournament entry' : 'Tournament settlement')
        : (kind === 'reserve' ? 'Table buy-in' : 'Table cash-out')) + ' · ' + (tableName || tableId)
    })
    if(sponsored&&kind==='settle'&&cancelEntry)await funding(-amount)
    await this.saveState({ ...economyWrites,[receiptKey]: { kind, playerId, tableId, holdId, amount,
      ...(sponsored?{ticketId:sponsored}:{}),...(cancelEntry?{cancelEntry}:{} ) } })
    return this.createSuccessResponse({ amount })
  }

  /**
   * Process winnings from a hand
   */
  private async handleProcessWinnings(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    const body = await request.json() as { 
      winners: Array<{ playerId: string; amount: number }>;
      losers: Array<{ playerId: string; amount: number }>;
      tableId: string;
      handId: string;
    }

    try {
      // Use atomic transaction for all operations
      const timestamp = Date.now()
      
      // Validate all losers have sufficient balance first
      for (const loser of body.losers) {
        const wallet = await this.getOrCreateWallet(loser.playerId)
        if (wallet.balance < loser.amount) {
          return new Response(JSON.stringify({
            success: false,
            error: `Insufficient balance for player ${loser.playerId}`
          }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          })
        }
      }
      
      // Process winners and losers in parallel batches
      const [winnerTransactions, loserTransactions] = await Promise.all([
        // Process winners
        Promise.all(body.winners.map(async (winner) => {
          const wallet = await this.getOrCreateWallet(winner.playerId)
          wallet.balance += winner.amount
          wallet.lastUpdated = new Date()

          const transaction: WalletTransaction = {
            id: crypto.randomUUID(),
            playerId: winner.playerId,
            type: 'win',
            amount: winner.amount,
            balance: wallet.balance,
            tableId: body.tableId,
            handId: body.handId,
            timestamp,
            description: `Won ${winner.amount} in hand ${body.handId}`
          }

          await this.recordTransaction(transaction)
          return transaction
        })),
        
        // Process losers
        Promise.all(body.losers.map(async (loser) => {
          const wallet = await this.getOrCreateWallet(loser.playerId)
          wallet.balance -= loser.amount
          wallet.lastUpdated = new Date()

          const transaction: WalletTransaction = {
            id: crypto.randomUUID(),
            playerId: loser.playerId,
            type: 'loss',
            amount: -loser.amount,
            balance: wallet.balance,
            tableId: body.tableId,
            handId: body.handId,
            timestamp,
            description: `Lost ${loser.amount} in hand ${body.handId}`
          }

          await this.recordTransaction(transaction)
          return transaction
        }))
      ])

      const transactions = [...winnerTransactions, ...loserTransactions]
      await this.saveState()

      return new Response(JSON.stringify({
        success: true,
        data: { 
          transactionCount: transactions.length,
          transactions: transactions.map(t => ({ id: t.id, playerId: t.playerId, amount: t.amount }))
        }
      }), {
        headers: { 'Content-Type': 'application/json' }
      })
    } catch (error) {
      logger.error('Error processing winnings:', error as Error)
      return new Response(JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Failed to process winnings'
      }), {
        status: 500,
        headers: { 'Content-Type': 'application/json' }
      })
    }
  }

  /**
   * Handle deposit
   */
  private async handleDeposit(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const { playerId, amount, method, idempotencyKey, description = 'Deposit' } =
        await validateRequestBody(request, walletDepositSchema)
      // The key and the ledger entry commit together in the serialized wallet object.
      const key = idempotencyKey && 'deposit:' + JSON.stringify([playerId, idempotencyKey])
      const fingerprint = JSON.stringify([amount, method, description])
      if (key) {
        const receipt = await this.durableObjectState.storage.get<{fingerprint:string, data:unknown}>(key)
        if (receipt) return receipt.fingerprint === fingerprint
          ? Response.json({success:true, data:receipt.data})
          : Response.json({success:false, error:{code:'409',message:'Idempotency key already used'}}, {status:409})
      }

      // Check rate limit
      const rateLimitResult = this.securityManager.checkRateLimit(playerId, '/wallet/deposit')
      if (!rateLimitResult.allowed) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Rate limit exceeded. Please try again later.',
          retryAfter: rateLimitResult.retryAfter
        }), {
          status: 429,
          headers: { 
            'Content-Type': 'application/json',
            'Retry-After': String(rateLimitResult.retryAfter || 60)
          }
        })
      }

      // Check daily limits
      if (!await this.checkDailyLimit(playerId, 'deposits', amount)) {
        return new Response(JSON.stringify({
          success: false,
          error: {code:'DAILY_DEPOSIT_LIMIT',message:'Daily deposit limit exceeded',limit:this.config.dailyDepositLimit,resetAt:(Math.floor(Date.now()/86400000)+1)*86400000}
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      const wallet = await this.getOrCreateWallet(playerId)
      wallet.balance += amount
      wallet.lastUpdated = new Date()

      const transactionId = crypto.randomUUID()
      await this.recordTransaction({
        id: transactionId,
        playerId,
        type: 'deposit',
        amount,
        balance: wallet.balance,
        timestamp: Date.now(),
        description
      })

      await this.updateDailyLimit(playerId, 'deposits', amount)
      const data = {success:true, newBalance:wallet.balance, depositAmount:amount, transactionId}
      await this.saveState(key ? { [key]: {fingerprint, data} } : {})

      // Record successful transaction
      const country = request.headers.get('CF-IPCountry')
      if (country) this.securityManager.recordLocation(playerId, country)
      this.securityManager.recordTransaction(playerId, amount, 'deposit')
      this.securityManager.recordAuditLog({
        playerId,
        action: 'deposit',
        amount,
        success: true,
        ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
        ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! })
      })

      return Response.json({success:true, data})
    } catch (error) {
      return new Response(JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Invalid request'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      })
    }
  }

  /**
   * Handle withdrawal
   */
  private async handleWithdraw(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const { playerId, amount, description = 'Withdrawal' } = await validateRequestBody(request, walletWithdrawSchema)

      const wallet = this.state.wallets.get(playerId)
      // Check if player is blocked
      if (this.securityManager.isPlayerBlocked(playerId)) {
        this.securityManager.recordAuditLog({
          playerId,
          action: 'withdraw_failed',
          amount,
          success: false,
          error: 'Player temporarily blocked due to multiple failed attempts',
          ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
          ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! })
        })
        
        return new Response(JSON.stringify({
          success: false,
          error: 'Account temporarily blocked due to security concerns',
          fraudReason: 'multiple failed attempts'
        }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (!wallet) {
        this.securityManager.recordFailedAttempt(playerId)
        this.securityManager.recordAuditLog({
          playerId,
          action: 'withdraw_failed',
          amount,
          success: false,
          error: 'Wallet not found',
          ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
          ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! })
        })
        
        return new Response(JSON.stringify({
          success: false,
          error: 'Wallet not found'
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      const availableBalance = wallet.balance - this.calculateFrozenAmount(playerId)
      if (availableBalance < amount) {
        this.securityManager.recordFailedAttempt(playerId)
        this.securityManager.recordAuditLog({
          playerId,
          action: 'withdraw_failed',
          amount,
          success: false,
          error: 'Insufficient available balance',
          ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
          ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! })
        })
        
        return new Response(JSON.stringify({
          success: false,
          error: 'Insufficient available balance'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      // Check daily limits
      if (!await this.checkDailyLimit(playerId, 'withdrawals', amount)) {
        this.securityManager.recordAuditLog({
          playerId,
          action: 'withdraw_failed',
          amount,
          success: false,
          error: 'Daily withdrawal limit exceeded',
          ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
          ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! })
        })
        
        return new Response(JSON.stringify({
          success: false,
          error: 'Daily withdrawal limit exceeded'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      // Check rate limit
      const rateLimitResult = this.securityManager.checkRateLimit(playerId, '/wallet/withdraw')
      if (!rateLimitResult.allowed) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Rate limit exceeded. Please try again later.',
          retryAfter: rateLimitResult.retryAfter
        }), {
          status: 429,
          headers: { 
            'Content-Type': 'application/json',
            'Retry-After': String(rateLimitResult.retryAfter || 60)
          }
        })
      }

      // Fraud detection
      const securityContext: SecurityContext = {
        playerId,
        ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
        ...(request.headers.get('CF-IPCountry') && { country: request.headers.get('CF-IPCountry')! }),
        ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! }),
        timestamp: Date.now()
      }
      
      const fraudCheck = await this.securityManager.detectFraud(playerId, 'withdrawal', amount, securityContext)
      if (fraudCheck.suspicious) {
        this.securityManager.recordSecurityEvent(
          'suspicious_withdrawal',
          'high',
          securityContext,
          { amount, reasons: fraudCheck.reasons }
        )
        
        return new Response(JSON.stringify({
          success: false,
          error: 'Transaction requires review',
          fraudReason: fraudCheck.reasons.join(', ')
        }), {
          status: 403,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      // Check if approval is required for large amounts
      if (this.config.largeAmountThreshold && amount > this.config.largeAmountThreshold) {
        const approval = this.securityManager.createPendingApproval(
          playerId,
          'withdrawal',
          amount,
          description
        )
        
        this.securityManager.recordAuditLog({
          playerId,
          action: 'withdraw_pending_approval',
          amount,
          success: true,
          metadata: { approvalId: approval.approvalId },
          ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
          ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! })
        })
        
        return new Response(JSON.stringify({
          success: true,
          status: 'pending_approval',
          approvalId: approval.approvalId,
          message: `Large withdrawal of $${amount} requires approval`,
          expiresAt: approval.expiresAt
        }), {
          status: 202,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      // Clear failed attempts on successful validation
      this.securityManager.clearFailedAttempts(playerId)

      wallet.balance -= amount
      wallet.lastUpdated = new Date()

      await this.recordTransaction({
        id: crypto.randomUUID(),
        playerId,
        type: 'withdrawal',
        amount: -amount,
        balance: wallet.balance,
        timestamp: Date.now(),
        description
      })

      await this.updateDailyLimit(playerId, 'withdrawals', amount)
      await this.saveState()

      // Record successful transaction
      this.securityManager.recordTransaction(playerId, amount, 'withdrawal')
      this.securityManager.recordAuditLog({
        playerId,
        action: 'withdraw',
        amount,
        success: true,
        ...(request.headers.get('CF-Connecting-IP') && { ipAddress: request.headers.get('CF-Connecting-IP')! }),
        ...(request.headers.get('User-Agent') && { userAgent: request.headers.get('User-Agent')! })
      })

      return new Response(JSON.stringify({
        success: true,
        data: {
          newBalance: wallet.balance,
          withdrawalAmount: amount
        }
      }), {
        headers: { 'Content-Type': 'application/json' }
      })
    } catch (error) {
      return new Response(JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Invalid request'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      })
    }
  }

  /**
   * Handle player-to-player transfer
   */
  private async handleTransfer(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    // Check idempotency
    const cachedResponse = await this.checkIdempotency(request)
    if (cachedResponse) return cachedResponse

    try {
      const transfer = await validateRequestBody(request, walletTransferSchema)

      // Additional validation for transfer limits
      if (transfer.amount < this.config.minTransferAmount || 
          transfer.amount > this.config.maxTransferAmount) {
        return new Response(JSON.stringify({
          success: false,
          error: `Transfer amount must be between ${this.config.minTransferAmount} and ${this.config.maxTransferAmount}`
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      if (transfer.fromPlayerId === transfer.toPlayerId) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Cannot transfer to yourself'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      // Lock both accounts in a consistent order to prevent deadlocks
      const playerIds = [transfer.fromPlayerId, transfer.toPlayerId].sort()
      const [firstId, secondId] = playerIds as [string, string]
      
      return this.executeWithLock(firstId, async () => {
        return this.executeWithLock(secondId, async () => {
        const fromWallet = this.state.wallets.get(transfer.fromPlayerId)
        if (!fromWallet) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Sender wallet not found'
          }), {
            status: 404,
            headers: { 'Content-Type': 'application/json' }
          })
        }

        const availableBalance = fromWallet.balance - this.calculateFrozenAmount(transfer.fromPlayerId)
        if (availableBalance < transfer.amount) {
          return new Response(JSON.stringify({
            success: false,
            error: 'Insufficient available balance'
          }), {
            status: 400,
            headers: { 'Content-Type': 'application/json' }
          })
        }

        const toWallet = await this.getOrCreateWallet(transfer.toPlayerId)

        // Perform atomic transfer
        fromWallet.balance -= transfer.amount
        fromWallet.lastUpdated = new Date()
        toWallet.balance += transfer.amount
        toWallet.lastUpdated = new Date()

        // Record both transactions
        const timestamp = Date.now()
        const transactionId = crypto.randomUUID()

        await this.recordTransaction({
          id: `${transactionId}_from`,
          playerId: transfer.fromPlayerId,
          type: 'transfer',
          amount: -transfer.amount,
          balance: fromWallet.balance,
          relatedPlayerId: transfer.toPlayerId,
          timestamp,
          description: transfer.description || `Transfer to ${transfer.toPlayerId}`,
          metadata: { transferId: transactionId, direction: 'outgoing' }
        })

        await this.recordTransaction({
          id: `${transactionId}_to`,
          playerId: transfer.toPlayerId,
          type: 'transfer',
          amount: transfer.amount,
          balance: toWallet.balance,
          relatedPlayerId: transfer.fromPlayerId,
          timestamp,
          description: transfer.description || `Transfer from ${transfer.fromPlayerId}`,
          metadata: { transferId: transactionId, direction: 'incoming' }
        })

        const response = new Response(JSON.stringify({
          success: true,
          data: {
            transferId: transactionId,
            fromBalance: fromWallet.balance,
            toBalance: toWallet.balance
          }
        }), {
          headers: { 'Content-Type': 'application/json' }
        })

        // Include the replay response in the same commit as both transfer legs.
        await this.storeIdempotentResponse(request, response)
        await this.saveState()

        return response
      })
    })
    } catch (error) {
      return new Response(JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Invalid request'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      })
    }
  }

  /**
   * Get transaction history
   */
  private async handleGetTransactions(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const playerId = url.searchParams.get('playerId')
    const type = url.searchParams.get('type')
    const tableId = url.searchParams.get('tableId')
    const startDateStr = url.searchParams.get('startDate')
    const endDateStr = url.searchParams.get('endDate')

    const filter: TransactionFilter = {
      ...(playerId && { playerId }),
      ...(type && { type: type as any }),
      ...(tableId && { tableId }),
      ...(startDateStr && { startDate: parseInt(startDateStr) }),
      ...(endDateStr && { endDate: parseInt(endDateStr) }),
      limit: url.searchParams.get('limit') ? parseInt(url.searchParams.get('limit')!) : 50
    }

    const transactions = this.getFilteredTransactions(filter)

    return new Response(JSON.stringify({
      success: true,
      data: {
        transactions,
        count: transactions.length
      }
    }), {
      headers: { 'Content-Type': 'application/json' }
    })
  }

  /**
   * Get wallet statistics
   */
  private async handleGetStats(request: Request): Promise<Response> {
    const wallets = Array.from(this.state.wallets.values())
    const allTransactions = Array.from(this.state.transactions.values()).flat()

    const stats = {
      totalWallets: wallets.length,
      totalBalance: wallets.reduce((sum, w) => sum + w.balance, 0),
      totalFrozen: Array.from(this.state.frozenAmounts.values())
        .flat()
        .reduce((sum, f) => sum + f.amount, 0),
      totalTransactions: this.state.totalTransactions,
      transactionsByType: this.groupTransactionsByType(allTransactions),
      averageWalletBalance: wallets.length > 0 ? 
        wallets.reduce((sum, w) => sum + w.balance, 0) / wallets.length : 0,
      activeWallets: wallets.filter(w => {
        const transactions = this.state.transactions.get(w.playerId) || []
        return transactions.some(t => t.timestamp > Date.now() - 24 * 60 * 60 * 1000)
      }).length
    }

    return new Response(JSON.stringify({
      success: true,
      data: stats
    }), {
      headers: { 'Content-Type': 'application/json' }
    })
  }

  /**
   * Health check endpoint
   */
  private async handleHealthCheck(request: Request): Promise<Response> {
    const startTime = Date.now()

    const healthInfo = {
      healthy: true,
      instanceId: 'wallet-manager-' + crypto.randomUUID(),
      uptime: Date.now() - this.state.createdAt,
      timestamp: new Date().toISOString(),
      walletCount: this.state.wallets.size,
      totalTransactions: this.state.totalTransactions,
      frozenAmounts: Array.from(this.state.frozenAmounts.values()).flat().length,
      memoryUsage: (globalThis as any).performance?.memory ? {
        used: (globalThis as any).performance.memory.usedJSHeapSize,
        total: (globalThis as any).performance.memory.totalJSHeapSize,
        limit: (globalThis as any).performance.memory.jsHeapSizeLimit,
        usagePercent: ((globalThis as any).performance.memory.usedJSHeapSize / (globalThis as any).performance.memory.jsHeapSizeLimit) * 100,
      } : undefined
    }

    // Record health metric
    if (this.metrics) {
      const metric: DurableObjectHealthMetric = {
        objectName: 'WalletManager',
        instanceId: healthInfo.instanceId,
        healthy: true,
        responseTime: Date.now() - startTime,
        timestamp: Date.now()
      }
      await this.metrics.recordDurableObjectHealth(metric)
    }

    return new Response(JSON.stringify(healthInfo), {
      headers: { 'Content-Type': 'application/json' }
    })
  }

  /**
   * Get or create a wallet
   */
  private async getOrCreateWallet(playerId: string): Promise<PlayerWallet> {
    let wallet = this.state.wallets.get(playerId)
    
    if (!wallet) {
      wallet = await this.createWallet(playerId)
    }
    
    return wallet
  }

  /**
   * Create a new wallet
   */
  private async createWallet(playerId: string, initialBalance: number = this.config.defaultInitialBalance): Promise<PlayerWallet> {
    const wallet: PlayerWallet = {
      playerId,
      balance: initialBalance,
      currency: 'CHIPS',
      frozen: 0, // Calculated dynamically
      lastUpdated: new Date()
    }

    this.state.wallets.set(playerId, wallet)
    this.state.transactions.set(playerId, [])

    // Record initial deposit
    await this.recordTransaction({
      id: crypto.randomUUID(),
      playerId,
      type: 'deposit',
      amount: initialBalance,
      balance: initialBalance,
      timestamp: Date.now(),
      metadata:{issuance:true},
      description: 'Initial wallet balance'
    })

    await this.saveState()
    
    return wallet
  }

  /**
   * Record a transaction
   */
  private async recordTransaction(transaction: WalletTransaction): Promise<void> {
    this.ledger.changed(transaction.playerId)
    const playerTransactions = this.state.transactions.get(transaction.playerId) || []
    // The signed ledger amount moves spendable chips. Keep the gross and
    // reserved amounts separately so concurrent holds are visible.
    const frozenAmount = this.calculateFrozenAmount(transaction.playerId)
    playerTransactions.push({...transaction, totalBalance:transaction.balance, frozenAmount,
      balance:transaction.balance-frozenAmount})

    // Limit transaction history - remove oldest transactions
    if (playerTransactions.length > this.config.maxTransactionsPerPlayer) {
      playerTransactions.splice(0, playerTransactions.length - this.config.maxTransactionsPerPlayer)
    }

    this.state.transactions.set(transaction.playerId, playerTransactions)
    this.state.totalTransactions++
    recordFlow(this.state.chipFlows ??= {},transaction)

    logger.info('Recorded transaction', {
      id: transaction.id,
      playerId: transaction.playerId,
      type: transaction.type,
      amount: transaction.amount
    })
  }

  /**
   * Calculate frozen amount for a player
   */
  private calculateFrozenAmount(playerId: string): number {
    const frozenAmounts = this.state.frozenAmounts.get(playerId) || []
    return frozenAmounts.reduce((sum, f) => sum + f.amount, 0)
  }

  /**
   * Check daily limit
   */
  private async checkDailyLimit(playerId: string, limitType: 'deposits' | 'withdrawals' | 'buyIns', amount: number): Promise<boolean> {
    const todayParts = new Date().toISOString().split('T')
    const today = todayParts[0] || new Date().toISOString().substring(0, 10)
    const limitKey = `${playerId}_${today}`
    
    let dailyLimit = this.state.dailyLimits.get(limitKey)
    if (!dailyLimit) {
      dailyLimit = {
        playerId,
        date: today,
        deposits: 0,
        withdrawals: 0,
        buyIns: 0
      }
      this.state.dailyLimits.set(limitKey, dailyLimit)
    }

    const currentAmount = dailyLimit[limitType]
    const limits = {
      deposits: this.config.dailyDepositLimit,
      withdrawals: this.config.dailyWithdrawalLimit,
      buyIns: this.config.dailyBuyinLimit
    }

    return currentAmount + amount <= limits[limitType]
  }

  /**
   * Update daily limit
   */
  private async updateDailyLimit(playerId: string, limitType: 'deposits' | 'withdrawals' | 'buyIns', amount: number): Promise<void> {
    const todayParts = new Date().toISOString().split('T')
    const today = todayParts[0] || new Date().toISOString().substring(0, 10)
    const limitKey = `${playerId}_${today}`
    
    const dailyLimit = this.state.dailyLimits.get(limitKey)
    if (dailyLimit) {
      dailyLimit[limitType] += amount
    }
  }

  /**
   * Get filtered transactions
   */
  private getFilteredTransactions(filter: TransactionFilter): WalletTransaction[] {
    let transactions: WalletTransaction[] = []

    if (filter.playerId) {
      transactions = this.state.transactions.get(filter.playerId) || []
    } else {
      transactions = Array.from(this.state.transactions.values()).flat()
    }

    // Apply filters
    if (filter.type) {
      transactions = transactions.filter(t => t.type === filter.type)
    }

    if (filter.tableId) {
      transactions = transactions.filter(t => t.tableId === filter.tableId)
    }

    if (filter.startDate) {
      transactions = transactions.filter(t => t.timestamp >= filter.startDate!)
    }

    if (filter.endDate) {
      transactions = transactions.filter(t => t.timestamp <= filter.endDate!)
    }

    // Sort by timestamp descending (newest first)
    // Stable sort preserves the newest ledger entry first for same-ms operations.
    transactions = transactions.slice().reverse().sort((a, b) => b.timestamp - a.timestamp)

    // Apply limit
    if (filter.limit) {
      transactions = transactions.slice(0, filter.limit)
    }

    return transactions
  }

  /**
   * Group transactions by type
   */
  private groupTransactionsByType(transactions: WalletTransaction[]): Record<string, number> {
    const groups: Record<string, number> = {}
    
    for (const transaction of transactions) {
      groups[transaction.type] = (groups[transaction.type] || 0) + 1
    }
    
    return groups
  }

  /**
   * Handle buy-in rollback
   */
  private async handleRollbackBuyIn(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await request.json() as {
        playerId: string
        tableId: string
        amount: number
        reason: string
      }

      const wallet = this.state.wallets.get(body.playerId)
      if (!wallet) {
        return new Response(JSON.stringify({
          success: false,
          error: 'Wallet not found'
        }), {
          status: 404,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      // Find and remove frozen amount for this table
      const playerFrozenAmounts = this.state.frozenAmounts.get(body.playerId) || []
      const frozenIndex = playerFrozenAmounts.findIndex(f => f.tableId === body.tableId)
      
      if (frozenIndex === -1) {
        return new Response(JSON.stringify({
          success: false,
          error: 'No frozen amount found for this table'
        }), {
          status: 400,
          headers: { 'Content-Type': 'application/json' }
        })
      }

      const frozen = playerFrozenAmounts[frozenIndex]
      playerFrozenAmounts.splice(frozenIndex, 1)

      // Record refund transaction
      await this.recordTransaction({
        id: crypto.randomUUID(),
        playerId: body.playerId,
        type: 'refund',
        amount: frozen?.amount || body.amount,
        balance: wallet.balance,
        tableId: body.tableId,
        timestamp: Date.now(),
        description: `Refund: ${body.reason}`,
        metadata: { 
          reason: body.reason,
          originalFrozenAmountId: frozen?.id
        }
      })

      await this.saveState()

      return new Response(JSON.stringify({
        success: true,
        data: {
          refundAmount: frozen?.amount || body.amount,
          newBalance: wallet.balance,
          reason: body.reason
        }
      }), {
        headers: { 'Content-Type': 'application/json' }
      })
    } catch (error) {
      return new Response(JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Invalid request'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      })
    }
  }

  /**
   * Handle hand rollback
   */
  private async handleRollbackHand(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await request.json() as {
        tableId: string
        handId: string
        players: Array<{ playerId: string; refundAmount: number }>
        reason: string
      }

      const transactions = []

      for (const player of body.players) {
        const wallet = await this.getOrCreateWallet(player.playerId)
        wallet.balance += player.refundAmount
        wallet.lastUpdated = new Date()

        const transaction: WalletTransaction = {
          id: crypto.randomUUID(),
          playerId: player.playerId,
          type: 'refund',
          amount: player.refundAmount,
          balance: wallet.balance,
          tableId: body.tableId,
          handId: body.handId,
          timestamp: Date.now(),
          description: `Hand rollback: ${body.reason}`,
          metadata: { 
            reason: body.reason,
            handId: body.handId
          }
        }

        await this.recordTransaction(transaction)
        transactions.push(transaction)
      }

      await this.saveState()

      return new Response(JSON.stringify({
        success: true,
        data: {
          transactionCount: transactions.length,
          totalRefunded: body.players.reduce((sum, p) => sum + p.refundAmount, 0),
          reason: body.reason
        }
      }), {
        headers: { 'Content-Type': 'application/json' }
      })
    } catch (error) {
      return new Response(JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Invalid request'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      })
    }
  }

  /**
   * Handle rake collection
   */
  private async handleCollectRake(request: Request): Promise<Response> {
    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await request.json() as RakeCollectionRequest

      // Calculate rake amount
      let rakeAmount = Math.floor(body.potAmount * body.rakePercentage / 100)
      rakeAmount = Math.min(rakeAmount, body.maxRake)

      const netPot = body.potAmount - rakeAmount

      // Process house rake
      // Only create house wallet from rake collection (trusted endpoint)
      let houseWallet = this.state.wallets.get('house')
      if (!houseWallet) {
        houseWallet = await this.createWallet('house', 0)
      }
      houseWallet.balance += rakeAmount
      houseWallet.lastUpdated = new Date()

      await this.recordTransaction({
        id: crypto.randomUUID(),
        playerId: 'house',
        type: 'rake',
        amount: rakeAmount,
        balance: houseWallet.balance,
        tableId: body.tableId,
        handId: body.handId,
        timestamp: Date.now(),
        description: `Rake collection from hand ${body.handId}`
      })

      // Update rake statistics
      const period = this.getCurrentPeriod('daily')
      let stats = this.state.rakeStatistics.get(period)
      if (!stats) {
        stats = {
          period,
          totalRake: 0,
          handCount: 0,
          lastUpdated: Date.now()
        }
      }
      stats.totalRake += rakeAmount
      stats.handCount++
      stats.lastUpdated = Date.now()
      this.state.rakeStatistics.set(period, stats)

      // Process winner payouts
      const payouts = []
      
      if (body.winnerPlayerId) {
        // Single winner
        const winnerWallet = await this.getOrCreateWallet(body.winnerPlayerId)
        winnerWallet.balance += netPot
        winnerWallet.lastUpdated = new Date()

        await this.recordTransaction({
          id: crypto.randomUUID(),
          playerId: body.winnerPlayerId,
          type: 'win',
          amount: netPot,
          balance: winnerWallet.balance,
          tableId: body.tableId,
          handId: body.handId,
          timestamp: Date.now(),
          description: `Won pot of ${body.potAmount} (after ${rakeAmount} rake)`
        })

        payouts.push({ playerId: body.winnerPlayerId, amount: netPot })
      } else if (body.winners && body.winners.length > 0) {
        // Multiple winners
        for (const winner of body.winners) {
          const winAmount = Math.floor(netPot * winner.share)
          const winnerWallet = await this.getOrCreateWallet(winner.playerId)
          winnerWallet.balance += winAmount
          winnerWallet.lastUpdated = new Date()

          await this.recordTransaction({
            id: crypto.randomUUID(),
            playerId: winner.playerId,
            type: 'win',
            amount: winAmount,
            balance: winnerWallet.balance,
            tableId: body.tableId,
            handId: body.handId,
            timestamp: Date.now(),
            description: `Won ${winner.share * 100}% of pot (${winAmount} after rake)`
          })

          payouts.push({ playerId: winner.playerId, amount: winAmount })
        }
      }

      await this.saveState()

      return new Response(JSON.stringify({
        success: true,
        data: {
          rakeAmount,
          winnerPayout: body.winnerPlayerId ? netPot : undefined,
          payouts: payouts.length > 1 ? payouts : undefined
        }
      }), {
        headers: { 'Content-Type': 'application/json' }
      })
    } catch (error) {
      return new Response(JSON.stringify({
        success: false,
        error: error instanceof Error ? error.message : 'Invalid request'
      }), {
        status: 400,
        headers: { 'Content-Type': 'application/json' }
      })
    }
  }

  /**
   * Get rake statistics
   */
  private async handleRakeStats(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const period = url.searchParams.get('period') || 'daily'

    const currentPeriod = this.getCurrentPeriod(period)
    const stats = this.state.rakeStatistics.get(currentPeriod)

    if (!stats) {
      return new Response(JSON.stringify({
        success: true,
        data: {
          period: currentPeriod,
          totalRake: 0,
          handCount: 0,
          averageRake: 0
        }
      }), {
        headers: { 'Content-Type': 'application/json' }
      })
    }

    return new Response(JSON.stringify({
      success: true,
      data: {
        ...stats,
        averageRake: stats.handCount > 0 ? stats.totalRake / stats.handCount : 0
      }
    }), {
      headers: { 'Content-Type': 'application/json' }
    })
  }

  /**
   * Get current period for statistics
   */
  private getCurrentPeriod(type: string): string {
    const now = new Date()
    switch (type) {
      case 'daily':
        return now.toISOString().split('T')[0] || now.toISOString().substring(0, 10)
      case 'monthly':
        return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`
      case 'yearly':
        return String(now.getFullYear())
      default:
        return now.toISOString().split('T')[0] || now.toISOString().substring(0, 10)
    }
  }

  /**
   * Cleanup old data periodically
   */
  private async cleanupOldData(): Promise<void> {
    const cutoffDate = new Date()
    cutoffDate.setDate(cutoffDate.getDate() - 7) // Keep 7 days of daily limits
    const cutoffParts = cutoffDate.toISOString().split('T')
    const cutoffString = cutoffParts[0] || cutoffDate.toISOString().substring(0, 10)

    // Clean up old daily limits
    for (const [key, limit] of this.state.dailyLimits) {
      if (limit && limit.date < cutoffString) {
        this.state.dailyLimits.delete(key)
      }
    }
  }

  /**
   * Verify admin token
   */
  private verifyAdminToken(request: Request): boolean {
    const adminToken = request.headers.get('X-Admin-Token')
    const configuredToken = this.env.WALLET_ADMIN_TOKEN
    
    if (!configuredToken) {
      logger.error('WALLET_ADMIN_TOKEN not configured')
      return false
    }
    
    // Use timing-safe comparison to prevent timing attacks
    if (!adminToken || adminToken.length !== configuredToken.length) {
      return false
    }
    
    // Use constant-time comparison to prevent timing attacks
    const encoder = new TextEncoder()
    const a = encoder.encode(adminToken)
    const b = encoder.encode(configuredToken)
    
    if (a.length !== b.length) return false
    
    let result = 0
    for (let i = 0; i < a.length; i++) {
      result |= a[i]! ^ b[i]!
    }
    return result === 0
  }

  /**
   * Handle approve transaction request
   */
  private async handleApproveTransaction(request: Request): Promise<Response> {
    if (!this.verifyAdminToken(request)) {
      return new Response('Unauthorized', { status: 401 })
    }

    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await request.json() as {
        approvalId: string
        approved: boolean
        adminId: string
        reason: string
      }

      const approval = this.securityManager.processApproval(
        body.approvalId,
        body.approved,
        body.adminId,
        body.reason
      )

      if (!approval) {
        return this.createErrorResponse('Approval not found or already processed')
      }

      // If approved, process the transaction
      if (approval.status === 'approved' && approval.type === 'withdrawal') {
        const wallet = this.state.wallets.get(approval.playerId)
        if (wallet && wallet.balance >= approval.amount) {
          wallet.balance -= approval.amount
          wallet.lastUpdated = new Date()

          await this.recordTransaction({
            id: crypto.randomUUID(),
            playerId: approval.playerId,
            type: 'withdrawal',
            amount: -approval.amount,
            balance: wallet.balance,
            timestamp: Date.now(),
            description: approval.description,
            metadata: { approvalId: approval.approvalId, approvedBy: body.adminId }
          })

          await this.saveState()
        }
      }

      return this.createSuccessResponse({
        transaction: {
          ...approval,
          status: approval.status,
          rejectionReason: body.approved ? undefined : body.reason
        }
      })
    } catch (error) {
      return this.createErrorResponse('Invalid request', 400)
    }
  }

  /**
   * Handle approval status check
   */
  private async handleApprovalStatus(request: Request): Promise<Response> {
    const url = new URL(request.url)
    const approvalId = url.searchParams.get('approvalId')

    if (!approvalId) {
      return this.createErrorResponse('Approval ID required')
    }

    const pendingApprovals = this.securityManager.getPendingApprovals()
    const approval = pendingApprovals.find(a => a.approvalId === approvalId)

    if (!approval) {
      // Check if it's expired
      const now = Date.now()
      return this.createSuccessResponse({
        status: 'expired',
        message: 'Approval has expired or been processed'
      })
    }

    return this.createSuccessResponse(approval)
  }

  /**
   * Handle get audit logs
   */
  private async handleGetAuditLogs(request: Request): Promise<Response> {
    if (!this.verifyAdminToken(request)) {
      return new Response('Unauthorized', { status: 401 })
    }

    const url = new URL(request.url)
    const filters: AuditLogFilters = {
      ...(url.searchParams.get('playerId') && { playerId: url.searchParams.get('playerId')! }),
      ...(url.searchParams.get('action') && { action: url.searchParams.get('action')! }),
      ...(url.searchParams.get('startDate') && { startDate: parseInt(url.searchParams.get('startDate')!) }),
      ...(url.searchParams.get('endDate') && { endDate: parseInt(url.searchParams.get('endDate')!) }),
      ...(url.searchParams.get('limit') && { limit: parseInt(url.searchParams.get('limit')!) })
    }

    const result = this.securityManager.getAuditLogs(filters)
    
    return this.createSuccessResponse(result)
  }

  /**
   * Handle get security logs
   */
  private async handleGetSecurityLogs(request: Request): Promise<Response> {
    if (!this.verifyAdminToken(request)) {
      return new Response('Unauthorized', { status: 401 })
    }

    const logs = this.securityManager.getSecurityLogs()
    
    return this.createSuccessResponse({ logs })
  }

  /**
   * Handle get pending transactions
   */
  private async handleGetPendingTransactions(request: Request): Promise<Response> {
    if (!this.verifyAdminToken(request)) {
      return new Response('Unauthorized', { status: 401 })
    }

    const pendingApprovals = this.securityManager.getPendingApprovals()
    
    return this.createSuccessResponse({
      transactions: pendingApprovals
    })
  }

  /**
   * Handle get risk score
   */
  private async handleGetRiskScore(request: Request): Promise<Response> {
    if (!this.verifyAdminToken(request)) {
      return new Response('Unauthorized', { status: 401 })
    }

    const url = new URL(request.url)
    const playerId = url.searchParams.get('playerId')

    if (!playerId) {
      return this.createErrorResponse('Player ID required')
    }

    const riskAssessment = this.securityManager.calculateRiskScore(playerId)
    
    return this.createSuccessResponse(riskAssessment)
  }

  /**
   * Handle bulk approve
   */
  private async handleBulkApprove(request: Request): Promise<Response> {
    if (!this.verifyAdminToken(request)) {
      return new Response('Unauthorized', { status: 401 })
    }

    if (request.method !== 'POST') {
      return new Response('Method Not Allowed', { status: 405 })
    }

    try {
      const body = await request.json() as {
        approvalIds: string[]
        approved: boolean
        adminId: string
        reason: string
      }

      let processed = 0
      let success = 0
      let failed = 0

      for (const approvalId of body.approvalIds) {
        const approval = this.securityManager.processApproval(
          approvalId,
          body.approved,
          body.adminId,
          body.reason
        )

        processed++
        if (approval) {
          success++
          
          // Process approved withdrawals
          if (approval.status === 'approved' && approval.type === 'withdrawal') {
            const wallet = this.state.wallets.get(approval.playerId)
            if (wallet && wallet.balance >= approval.amount) {
              wallet.balance -= approval.amount
              wallet.lastUpdated = new Date()

              await this.recordTransaction({
                id: crypto.randomUUID(),
                playerId: approval.playerId,
                type: 'withdrawal',
                amount: -approval.amount,
                balance: wallet.balance,
                timestamp: Date.now(),
                description: approval.description,
                metadata: { approvalId: approval.approvalId, approvedBy: body.adminId }
              })
            }
          }
        } else {
          failed++
        }
      }

      await this.saveState()

      return this.createSuccessResponse({
        processed,
        success,
        failed
      })
    } catch (error) {
      return this.createErrorResponse('Invalid request', 400)
    }
  }

  /**
   * Handle get analytics
   */
  private async handleGetAnalytics(request: Request): Promise<Response> {
    if (!this.verifyAdminToken(request)) {
      return new Response('Unauthorized', { status: 401 })
    }

    const allTransactions = Array.from(this.state.transactions.values()).flat()
    const wallets = Array.from(this.state.wallets.values())

    const transactionsByType: Record<string, number> = {}
    const volumeByType: Record<string, number> = {}

    for (const transaction of allTransactions) {
      transactionsByType[transaction.type] = (transactionsByType[transaction.type] || 0) + 1
      volumeByType[transaction.type] = (volumeByType[transaction.type] || 0) + Math.abs(transaction.amount)
    }

    const activeUsers = wallets.filter(w => {
      const transactions = this.state.transactions.get(w.playerId) || []
      return transactions.some(t => t.timestamp > Date.now() - 24 * 60 * 60 * 1000)
    }).length

    return this.createSuccessResponse({
      totalTransactions: this.state.totalTransactions,
      transactionsByType,
      volumeByType,
      activeUsers,
      totalWallets: wallets.length,
      totalBalance: wallets.reduce((sum, w) => sum + w.balance, 0)
    })
  }

  /**
   * Handle search transactions
   */
  private async handleSearchTransactions(request: Request): Promise<Response> {
    if (!this.verifyAdminToken(request)) {
      return new Response('Unauthorized', { status: 401 })
    }

    const url = new URL(request.url)
    const query = url.searchParams.get('query') || ''
    const minAmount = url.searchParams.get('minAmount') ? parseFloat(url.searchParams.get('minAmount')!) : undefined
    const type = url.searchParams.get('type') || undefined

    const transactions: WalletTransaction[] = []

    // Search all transactions
    for (const [playerId, playerTransactions] of this.state.transactions) {
      for (const transaction of playerTransactions) {
        let matches = true

        if (query && !playerId.includes(query) && !transaction.description.toLowerCase().includes(query.toLowerCase())) {
          matches = false
        }

        if (minAmount && Math.abs(transaction.amount) < minAmount) {
          matches = false
        }

        if (type && transaction.type !== type) {
          matches = false
        }

        if (matches) {
          transactions.push(transaction)
        }
      }
    }

    // Sort by timestamp descending
    transactions.sort((a, b) => b.timestamp - a.timestamp)

    return this.createSuccessResponse({
      transactions: transactions.slice(0, 100) // Limit results
    })
  }
}