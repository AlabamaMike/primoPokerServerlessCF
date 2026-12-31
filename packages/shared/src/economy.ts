import { z } from 'zod';

// The store has no conversion to cash. Chip values describe entry fees only.
export const rewardOffers = [
  { sku: 'velvet', name: 'Velvet', kind: 'frame', points: 50, colors: ['#B13261', '#330E43'] },
  {
    sku: 'ocean-glass',
    name: 'Ocean Glass',
    kind: 'frame',
    points: 75,
    colors: ['#37C9C3', '#005385'],
  },
  { sku: 'night-owl', name: 'Night Owl', kind: 'title', points: 50 },
  { sku: 'premium-30', name: 'Premium · 30 days', kind: 'premium', points: 150, days: 30 },
  {
    sku: 'entry-100',
    name: 'Tournament ticket · 100 play chips',
    kind: 'ticket',
    points: 100,
    days: 30,
    entry: 100,
  },
] as const;
export const premiumStyle = [
  { id: 'premium-sunrise', slot: 'frame', name: 'Sunrise', colors: ['#FCDE93', '#A6592D'] },
  { id: 'premium-host', slot: 'title', name: 'After Hours' },
] as const;
export const storeStyles = [
  ...rewardOffers
    .filter(o => o.kind === 'title' || o.kind === 'frame')
    .map(o => ({ id: o.sku, slot: o.kind })),
  ...premiumStyle,
];
const key = z.string().uuid();
export const RedeemSchema = z
  .object({
    sku: z.string().min(1).max(48),
    expectedPoints: z.number().int().positive().max(100000),
    idempotencyKey: key,
  })
  .strict();
export const RefundSchema = z.object({ orderId: key, idempotencyKey: key }).strict();
export const EarnSchema = z.object({ rewardId: z.string().min(1).max(48) }).strict();
export const EntryTicketSchema = z.object({ ticketId: key.optional() }).strict();
