import type { PlayerWallet } from '@primo-poker/shared';
import type {
  WalletManagerState,
  DailyLimit,
  WalletTransaction,
  FrozenAmount,
} from './wallet-manager-do';

// Never rewrite the old snapshot after the first incremental commit. It is the
// immutable source for accounts that have not been touched since the upgrade.
const indexKey = 'wallet:v2:head';
const prefix = 'wallet:v2:account:';
const pageSize = 32;
type Account = {
  wallet: PlayerWallet;
  transactions: WalletTransaction[];
  holds: FrozenAmount[];
  limits: DailyLimit[];
};
type Header = Pick<
  WalletManagerState,
  | 'createdAt'
  | 'lastUpdated'
  | 'totalTransactions'
  | 'chipFlows'
  | 'rakeStatistics'
  | 'idempotencyKeys'
> & {
  version: 2;
  accounts: number;
  wallets: number;
  baseTransactions: number;
};

export function emptyWalletState(): WalletManagerState {
  return {
    wallets: new Map(),
    transactions: new Map(),
    dailyLimits: new Map(),
    frozenAmounts: new Map(),
    idempotencyKeys: new Map(),
    rakeStatistics: new Map(),
    createdAt: Date.now(),
    lastUpdated: Date.now(),
    totalTransactions: 0,
  };
}

export class WalletStorage {
  private readonly updated = new Set<string>();
  private readonly saved = new Set<string>();
  private incremental = false;
  private baseTransactions = 0;

  constructor(
    private storage: DurableObjectStorage,
    private enable: boolean
  ) {}

  async load() {
    const base = await this.storage.get<WalletManagerState>('walletState');
    const state = base
      ? ({
          ...base,
          wallets: new Map(Object.entries(base.wallets || {})),
          transactions: new Map(Object.entries(base.transactions || {})),
          dailyLimits: new Map(Object.entries(base.dailyLimits || {})),
          frozenAmounts: new Map(Object.entries(base.frozenAmounts || {})),
          idempotencyKeys: new Map(Object.entries(base.idempotencyKeys || {})),
          rakeStatistics: new Map(Object.entries(base.rakeStatistics || {})),
        } as WalletManagerState)
      : emptyWalletState();
    const head = await this.storage.get<Header>(indexKey);
    this.baseTransactions = state.totalTransactions;
    this.updated.clear();
    this.saved.clear();
    // A rollback to the compatibility release must keep using v2 after activation.
    this.incremental = !!head || this.enable;
    if (!head) {
      // An incomplete restore must never resurrect an older account snapshot.
      if ((await this.storage.list({ prefix, limit: 1 })).size)
        throw Error('Missing wallet storage header');
      return state;
    }
    if (
      head.version !== 2 ||
      head.baseTransactions !== this.baseTransactions ||
      head.totalTransactions < this.baseTransactions
    )
      throw Error('Wallet storage version mismatch');
    let startAfter = '';
    while (true) {
      const rows = await this.storage.list<Account>({
        prefix,
        limit: pageSize,
        ...(startAfter && { startAfter }),
      });
      if (!rows.size) break;
      for (const [key, row] of rows) {
        const id = row.wallet.playerId;
        if (key !== prefix + id || this.saved.has(id)) throw Error('Wallet account mismatch');
        this.saved.add(id);
        state.wallets.set(id, row.wallet);
        state.transactions.set(id, row.transactions);
        state.frozenAmounts.set(id, row.holds);
        for (const limit of row.limits) state.dailyLimits.set(id + '_' + limit.date, limit);
        startAfter = key;
      }
      if (rows.size < pageSize) break;
    }
    if (this.saved.size !== head.accounts || state.wallets.size !== head.wallets)
      throw Error('Incomplete wallet storage');
    state.totalTransactions = head.totalTransactions;
    state.lastUpdated = head.lastUpdated;
    state.createdAt = head.createdAt;
    state.chipFlows = head.chipFlows ?? {};
    state.idempotencyKeys = head.idempotencyKeys;
    state.rakeStatistics = head.rakeStatistics;
    return state;
  }

  changed(player: string) {
    this.updated.add(player);
  }

  async commit(state: WalletManagerState, extra: Record<string, unknown>) {
    const lastUpdated = Date.now();
    if (!this.incremental) {
      const snapshot = {
        ...state,
        lastUpdated,
        wallets: Object.fromEntries(state.wallets),
        transactions: Object.fromEntries(state.transactions),
        dailyLimits: Object.fromEntries(state.dailyLimits),
        frozenAmounts: Object.fromEntries(state.frozenAmounts),
        idempotencyKeys: Object.fromEntries(state.idempotencyKeys),
        rakeStatistics: Object.fromEntries(state.rakeStatistics),
      };
      await this.storage.put({ walletState: snapshot, ...extra });
      this.updated.clear();
      return;
    }
    const batch: Record<string, unknown> = { ...extra };
    // Limits reset at UTC midnight. Retain yesterday as well for a crossing request.
    const days = [lastUpdated, lastUpdated - 86400000].map(ms =>
      new Date(ms).toISOString().slice(0, 10)
    );
    for (const id of this.updated) {
      const wallet = state.wallets.get(id);
      if (!wallet) throw Error('Missing changed wallet');
      const account: Account = {
        wallet,
        transactions: state.transactions.get(id) ?? [],
        holds: state.frozenAmounts.get(id) ?? [],
        limits: days.flatMap(date => state.dailyLimits.get(id + '_' + date) ?? []),
      };
      batch[prefix + id] = account;
      this.saved.add(id);
    }
    this.updated.clear();
    const head: Header = {
      version: 2,
      baseTransactions: this.baseTransactions,
      accounts: this.saved.size,
      wallets: state.wallets.size,
      createdAt: state.createdAt,
      lastUpdated,
      totalTransactions: state.totalTransactions,
      chipFlows: state.chipFlows ?? {},
      rakeStatistics: state.rakeStatistics,
      idempotencyKeys: state.idempotencyKeys,
    };
    batch[indexKey] = head;
    // Keep receipts, both transfer legs, limits and ledger entries in one commit.
    const keys = Object.keys(batch);
    if (keys.length <= 128) return this.storage.put(batch);
    await this.storage.transaction(async txn => {
      for (let i = 0; i < keys.length; i += 128)
        await txn.put(Object.fromEntries(keys.slice(i, i + 128).map(k => [k, batch[k]])));
    });
  }
}
