// Internal messages only. Public projections must never serialize match occupants.
export type MatchTerms = {
  gameType: string;
  bettingStructure: string;
  smallBlind: number;
  bigBlind: number;
  maxPlayers: number;
  buyIn: number;
  autoConsolidate: boolean;
};
export type MatchSeat = {
  id: string;
  seat: number;
  key?: string | undefined;
  movable?: { hold: string; chips: number } | undefined;
};
export type MatchRequest = MatchTerms & { key: string; source?: string; requireOpponent?: boolean };
export function fitsTable(
  c: Pick<
    MatchTerms,
    'gameType' | 'bettingStructure' | 'smallBlind' | 'bigBlind' | 'maxPlayers'
  > & { minBuyIn: number; maxBuyIn: number },
  p: MatchTerms
) {
  return (
    c.gameType === p.gameType &&
    c.bettingStructure === p.bettingStructure &&
    c.smallBlind === p.smallBlind &&
    c.bigBlind === p.bigBlind &&
    c.maxPlayers === p.maxPlayers &&
    c.minBuyIn <= p.buyIn &&
    p.buyIn <= c.maxBuyIn
  );
}
