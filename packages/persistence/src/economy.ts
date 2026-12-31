import { premiumStyle, rewardOffers } from '@primo-poker/shared';
import { cosmetics } from './challenges';

const day = 86400000;
const rewardPoints = 50;
const prefix = 'economy:account:';
const policyKey = 'economy:policy';
const meterKey = 'economy:totals';
type Order = {
  id: string;
  sku: string;
  cost: number;
  created: number;
  expires: number | null;
  hold?: string;
};
type Entry = {
  id: string;
  time: number;
  kind: string;
  amount: number;
  balance: number;
  sku?: string;
  orderId?: string;
};
type Account = { points: number; items: Order[]; earned: string[]; recent: Entry[] };
type Policy = { enabled: boolean; revision: number; review: string | null };
const blank = () => ({
  granted: 0,
  earned: 0,
  spent: 0,
  refunded: 0,
  issued: 0,
  returned: 0,
  expired: 0,
  used: 0,
  held: 0,
  released: 0,
  entryChips: 0,
  products: {} as Record<
    string,
    {
      issued: number;
      spent: number;
      refunded: number;
      returned: number;
      expired: number;
      used: number;
    }
  >,
});
type Flow = ReturnType<typeof blank>;
const emptyStock = () => ({ points: 0, items: 0, held: 0, premium: 0, tickets: 0, cosmetics: 0 });
const stock = (a: Account) => {
  const s = emptyStock();
  s.points = a.points;
  s.items = a.items.length;
  for (const o of a.items) {
    if (o.hold) s.held++;
    if (o.sku === 'premium-30') s.premium++;
    else if (o.sku === 'entry-100') s.tickets++;
    else s.cosmetics++;
  }
  return s;
};
type Meter = { flow: Flow; inventory: ReturnType<typeof stock>; updated: number; sequence: number };
const fresh = (): Meter => ({ flow: blank(), inventory: emptyStock(), updated: 0, sequence: 0 });
export type EconomyCommand =
  | { action: 'grant'; player: string; points: number; idempotencyKey: string }
  | { action: 'earn'; player: string; rewardId: string }
  | {
      action: 'redeem';
      player: string;
      sku: string;
      expectedPoints: number;
      idempotencyKey: string;
    }
  | { action: 'refund'; player: string; orderId: string; idempotencyKey: string }
  | { action: 'account'; player: string }
  | { action: 'styles'; players: string[] }
  | {
      action: 'policy';
      enabled: boolean;
      revision: number;
      review: string | null;
      idempotencyKey: string;
    }
  | { action: 'report' }
  | { action: 'sweep' };
type Ticket = {
  action: 'hold' | 'release' | 'use';
  player: string;
  orderId: string;
  hold: string;
  amount: number;
};
const ok = (data: unknown) => Response.json({ success: true, data });
const fail = (code: string, message: string, status = 409) =>
  Response.json({ success: false, error: { code, message } }, { status });
function styles(a: Account, now: number) {
  return a.items
    .filter(o => o.expires === null || o.expires > now)
    .flatMap(o =>
      o.sku === 'premium-30'
        ? premiumStyle.map(s => String(s.id))
        : o.sku === 'entry-100'
          ? []
          : [o.sku]
    );
}
function record(flow: Flow, e: Entry) {
  const product = e.sku
    ? (flow.products[e.sku] ??= {
        issued: 0,
        spent: 0,
        refunded: 0,
        returned: 0,
        expired: 0,
        used: 0,
      })
    : null;
  switch (e.kind) {
    case 'grant':
      flow.granted += e.amount;
      break;
    case 'earn':
      flow.earned += e.amount;
      break;
    case 'redeem':
      flow.issued++;
      flow.spent -= e.amount;
      product!.issued++;
      product!.spent -= e.amount;
      break;
    case 'refund':
      flow.returned++;
      flow.refunded += e.amount;
      product!.returned++;
      product!.refunded += e.amount;
      break;
    case 'expire':
      flow.expired++;
      product!.expired++;
      break;
    case 'hold':
      flow.held++;
      break;
    case 'release':
      flow.released++;
      break;
    case 'use':
      flow.used++;
      product!.used++;
      flow.entryChips += 100;
      break;
  }
}
export function reconciled({ flow: f, inventory: s }: Meter) {
  return (
    f.granted + f.earned - f.spent + f.refunded === s.points &&
    f.issued - f.returned - f.expired - f.used === s.items &&
    f.held - f.released - f.used === s.held &&
    s.items === s.tickets + s.premium + s.cosmetics &&
    s.held <= s.tickets &&
    Object.values(s).every(n => Number.isSafeInteger(n) && n >= 0)
  );
}

// Called inside the global wallet's serial dispatch. Ticket transitions return
// writes to be committed alongside the chip journal, never in a second request.
export class Economy {
  constructor(
    private storage: DurableObjectStorage,
    private now = Date.now()
  ) {}
  private async policy() {
    return (
      (await this.storage.get<Policy>(policyKey)) ?? { enabled: false, revision: 0, review: null }
    );
  }
  private async report() {
    const meter = (await this.storage.get<Meter>(meterKey)) ?? fresh();
    const keys = Array.from(
      { length: 30 },
      (_, i) => 'economy:day:' + new Date(this.now - i * day).toISOString().slice(0, 10)
    );
    const rows = await this.storage.get<Flow>(keys);
    return ok({
      policy: await this.policy(),
      ...meter,
      reconciled: reconciled(meter),
      revenue: { checkout: false, currency: 'USD', grossCents: 0, refundCents: 0, netCents: 0 },
      daily: keys.map(k => ({ date: k.slice(-10), ...(rows.get(k) ?? blank()) })),
      lastSweep: (await this.storage.get<number>('economy:swept')) ?? null,
    });
  }
  private async account(player: string): Promise<Account> {
    return (
      (await this.storage.get<Account>(prefix + player)) ?? {
        points: 0,
        items: [],
        earned: [],
        recent: [],
      }
    );
  }
  private async prepare(player: string) {
    const a = await this.account(player),
      before = stock(a),
      events: Entry[] = [];
    const add = (kind: string, amount: number, order?: Order) => {
      a.points += amount;
      const e: Entry = {
        id: crypto.randomUUID(),
        kind,
        time: this.now,
        amount,
        balance: a.points,
        ...(order ? { sku: order.sku, orderId: order.id } : {}),
      };
      events.push(e);
      a.recent.unshift(e);
      a.recent.length = Math.min(a.recent.length, 40);
      return e;
    };
    const expire = () => {
      a.items = a.items.filter(o => {
        if (o.hold || o.expires === null || o.expires > this.now) return true;
        add('expire', 0, o);
        return false;
      });
    };
    expire();
    const writes = async () => {
      if (!events.length) return {};
      const dailyKey = 'economy:day:' + new Date(this.now).toISOString().slice(0, 10);
      const meter = (await this.storage.get<Meter>(meterKey)) ?? fresh();
      const today = (await this.storage.get<Flow>(dailyKey)) ?? blank();
      const after = stock(a);
      for (const key of Object.keys(before) as (keyof typeof before)[])
        meter.inventory[key] += after[key] - before[key];
      const records: Record<string, unknown> = {};
      for (const e of events) {
        record(meter.flow, e);
        record(today, e);
        records['economy:event:' + String(++meter.sequence).padStart(16, '0')] = { player, ...e };
      }
      meter.updated = this.now;
      if (!reconciled(meter)) throw Error('Economy ledger mismatch');
      return { ...records, [prefix + player]: a, [meterKey]: meter, [dailyKey]: today };
    };
    return { a, add, events, expire, writes };
  }
  async ticket(cmd: Ticket) {
    if (cmd.action === 'hold' && !(await this.policy()).enabled) return 'STORE_PAUSED' as const;
    const { a, add, expire, writes } = await this.prepare(cmd.player);
    const order = a.items.find(o => o.id === cmd.orderId);
    if (!order || order.sku !== 'entry-100' || cmd.amount !== 100) return null;
    if (cmd.action === 'hold') {
      if (order.hold) return null;
      order.hold = cmd.hold;
    } else {
      if (order.hold !== cmd.hold) return null;
      delete order.hold;
      if (cmd.action === 'use') a.items.splice(a.items.indexOf(order), 1);
    }
    add(cmd.action, 0, order);
    expire();
    return writes();
  }
  async dispatch(cmd: EconomyCommand): Promise<Response> {
    if (cmd.action === 'report') return this.report();
    if (cmd.action === 'sweep') {
      const cursor = await this.storage.get<string>('economy:cursor');
      const page = await this.storage.list<Account>({
        prefix,
        limit: 32,
        ...(cursor ? { startAfter: cursor } : {}),
      });
      let last = '',
        expired = 0;
      for (const [key, a] of page) {
        last = key;
        if (!a.items.some(o => !o.hold && o.expires !== null && o.expires <= this.now)) continue;
        const op = await this.prepare(key.slice(prefix.length));
        await this.storage.put(await op.writes());
        expired += op.events.length;
      }
      if (page.size)
        await this.storage.put({
          'economy:cursor': page.size === 32 ? last : '',
          'economy:swept': this.now,
        });
      else if (cursor) await this.storage.put('economy:cursor', '');
      return ok({ expired });
    }
    if (cmd.action === 'styles') {
      if (!cmd.players.length || cmd.players.length > 100)
        return fail('INVALID_PLAYERS', 'Invalid profile page', 400);
      const rows = await this.storage.get<Account>(cmd.players.map(id => prefix + id));
      return ok(
        Object.fromEntries([...rows].map(([k, a]) => [k.slice(prefix.length), styles(a, this.now)]))
      );
    }
    if (cmd.action === 'account') {
      const { a, events, writes } = await this.prepare(cmd.player);
      if (events.length) await this.storage.put(await writes());
      const policy = await this.policy();
      return ok({
        enabled: policy.enabled,
        points: a.points,
        earned: a.earned,
        history: a.recent,
        premiumUntil: a.items.find(o => o.sku === 'premium-30')?.expires ?? null,
        items: a.items.map(({ hold, ...o }) => ({
          ...o,
          held: !!hold,
          refundableUntil: o.created + day,
        })),
        styles: styles(a, this.now),
      });
    }
    const key =
      cmd.action === 'policy'
        ? 'economy:policy-request:' + cmd.idempotencyKey
        : 'economy:request:' +
          cmd.player +
          ':' +
          (cmd.action === 'earn'
            ? 'reward:' + cmd.rewardId
            : (cmd.action === 'grant' ? 'grant:' : 'player:') + cmd.idempotencyKey);
    const fingerprint = JSON.stringify(cmd);
    const existing = await this.storage.get<{ fingerprint: string; data: object }>(key);
    if (existing)
      return existing.fingerprint === fingerprint
        ? ok(existing.data)
        : fail('ECONOMY_KEY_USED', 'Request key already used');
    const policy = await this.policy();
    if (cmd.action === 'policy') {
      if (
        cmd.revision !== policy.revision ||
        cmd.enabled === policy.enabled ||
        (cmd.enabled && !cmd.review?.trim())
      )
        return fail('POLICY_CONFLICT', 'Review the policy and its revision');
      const data = { enabled: cmd.enabled, review: cmd.review, revision: policy.revision + 1 };
      await this.storage.put({ [key]: { fingerprint, data }, [policyKey]: data });
      return ok(data);
    }
    const { a, add, writes } = await this.prepare(cmd.player);
    let entry: Entry;
    if (cmd.action === 'grant') {
      if (!Number.isSafeInteger(cmd.points) || cmd.points < 1 || cmd.points > 5000)
        return fail('INVALID_POINTS', 'Grant 1–5000 points', 400);
      entry = add('grant', cmd.points);
    } else if (cmd.action === 'earn') {
      if (!cosmetics.some(c => c.id === cmd.rewardId) || a.earned.includes(cmd.rewardId))
        return fail('REWARD_INVALID', 'Invalid reward');
      a.earned.push(cmd.rewardId);
      entry = add('earn', rewardPoints);
    } else if (cmd.action === 'redeem') {
      if (!policy.enabled) return fail('STORE_PAUSED', 'Point redemption is paused');
      const offer = rewardOffers.find(o => o.sku === cmd.sku);
      if (!offer || offer.points !== cmd.expectedPoints)
        return fail('OFFER_CHANGED', 'Reload the catalog');
      if (offer.kind !== 'ticket' && a.items.some(i => i.sku === offer.sku))
        return fail('ALREADY_OWNED', 'Already owned');
      if (a.items.length >= 24)
        return fail('INVENTORY_FULL', 'Use a ticket before redeeming again');
      if (a.points < offer.points) return fail('INSUFFICIENT_POINTS', 'Insufficient reward points');
      const order = {
        id: crypto.randomUUID(),
        sku: offer.sku,
        cost: offer.points,
        created: this.now,
        expires: 'days' in offer ? this.now + day * offer.days : null,
      };
      a.items.push(order);
      entry = add('redeem', -offer.points, order);
    } else {
      const o = a.items.find(o => o.id === cmd.orderId);
      if (!o || o.hold || this.now >= o.created + day)
        return fail(
          'REFUND_UNAVAILABLE',
          'Order is held, used, expired or outside the refund window'
        );
      a.items.splice(a.items.indexOf(o), 1);
      entry = add('refund', o.cost, o);
    }
    const data = { ...entry, ...(cmd.action === 'earn' ? { rewardId: cmd.rewardId } : {}) };
    await this.storage.put({ ...(await writes()), [key]: { fingerprint, data } });
    return ok(data);
  }
}
