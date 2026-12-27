import {
  Card,
  Player,
  GameState,
  GamePhase,
  PlayerStatus,
  BetResult,
  ShowdownResult,
  TableConfig,
  GameType,
  CardUtils,
  RandomUtils,
  PokerMath,
  GameRuleError,
  InsufficientFundsError,
  assertNever,
} from '@primo-poker/shared';
import { Hand, HandEvaluation } from './hand-evaluator';

export interface IPokerGame {
  dealCards(): Promise<void>;
  processBet(playerId: string, amount: number): Promise<BetResult>;
  evaluateShowdown(): Promise<ShowdownResult>;
  getGameState(): GameState;
}

export class PokerGame implements IPokerGame {
  protected gameState: GameState;
  protected players = new Map<string, Player>();
  private deck: Card[] = [];
  protected playerHands = new Map<string, Card[]>();
  protected currentBets = new Map<string, number>();
  private contributions = new Map<string, number>();
  private acted = new Set<string>();

  constructor(
    protected tableConfig: TableConfig,
    initialPlayers: Player[],
    dealerIndex?: number
  ) {
    if (initialPlayers.length < 2) throw new GameRuleError('At least two players required');
    const button =
      dealerIndex ?? crypto.getRandomValues(new Uint32Array(1))[0]! % initialPlayers.length;
    if (!Number.isInteger(button) || button < 0 || button >= initialPlayers.length)
      throw new GameRuleError('Invalid dealer position');
    const { smallBlind, bigBlind } = PokerMath.calculateBlindPositions(
      initialPlayers.length,
      button
    );
    for (const player of initialPlayers) {
      this.players.set(player.id, player);
      this.currentBets.set(player.id, 0);
    }
    this.gameState = {
      tableId: tableConfig.id,
      gameId: RandomUtils.generateUUID(),
      phase: GamePhase.WAITING,
      pot: 0,
      sidePots: [],
      communityCards: [],
      currentBet: tableConfig.bigBlind,
      minRaise: tableConfig.bigBlind,
      activePlayerId: this.getNextActivePlayer(initialPlayers[bigBlind]!.id),
      dealerId: initialPlayers[button]!.id,
      smallBlindId: initialPlayers[smallBlind]!.id,
      bigBlindId: initialPlayers[bigBlind]!.id,
      handNumber: 1,
      timestamp: new Date(),
    };
  }

  async dealCards(): Promise<void> {
    if (this.gameState.phase !== GamePhase.WAITING) {
      throw new GameRuleError('Cannot deal cards in current game phase');
    }

    // Create and shuffle deck
    this.deck = this.shuffleDeck(CardUtils.createDeck());

    // Deal hole cards based on game type
    const cardsPerPlayer = this.getCardsPerPlayer();
    for (const [playerId] of this.players) {
      const holeCards: Card[] = [];
      for (let i = 0; i < cardsPerPlayer; i++) {
        const card = this.deck.pop();
        if (!card) throw new GameRuleError('Insufficient cards in deck');
        holeCards.push(card);
      }
      this.playerHands.set(playerId, holeCards);
    }

    // Post blinds
    await this.postBlinds();
    this.gameState.timestamp = new Date();
  }

  async processBet(playerId: string, amount: number): Promise<BetResult> {
    const player = this.players.get(playerId);
    if (!player) {
      return { success: false, error: 'Player not found' };
    }

    if (this.gameState.activePlayerId !== playerId) {
      return { success: false, error: 'Not your turn' };
    }

    if (!Number.isSafeInteger(amount) || amount < 0 || this.gameState.phase === GamePhase.WAITING)
      return { success: false, error: 'Invalid bet' };
    try {
      const paid = this.currentBets.get(playerId) ?? 0;
      const owed = this.gameState.currentBet - paid;
      if (amount > player.chipCount) throw new InsufficientFundsError(amount, player.chipCount);
      if (amount === 0 && owed > 0) {
        player.status = PlayerStatus.SITTING_OUT;
      } else {
        const raise = amount - owed;
        if (raise !== 0 && raise < this.gameState.minRaise && amount !== player.chipCount)
          throw new GameRuleError('Raise amount too small');
        if (raise > 0) {
          this.gameState.minRaise = Math.max(raise, this.gameState.minRaise);
          this.gameState.currentBet = paid + amount;
        }
        this.commit(player, amount);
      }
      this.acted.add(playerId);
      await this.advance(playerId);
      return { success: true, newGameState: this.getGameState(), playerChips: player.chipCount };
    } catch (error) {
      return {
        success: false,
        error: error instanceof Error ? error.message : 'Unknown error',
      };
    }
  }

  async evaluateShowdown(): Promise<ShowdownResult> {
    if (this.gameState.phase !== GamePhase.SHOWDOWN) {
      throw new GameRuleError('Cannot evaluate showdown in current phase');
    }

    const activePlayers = Array.from(this.players.values()).filter(
      player => player.status === PlayerStatus.ACTIVE
    );

    const handEvaluations: Array<{
      playerId: string;
      evaluation: HandEvaluation;
      hand: Card[];
    }> = [];

    // Evaluate each player's hand
    for (const player of activePlayers) {
      const holeCards = this.playerHands.get(player.id) || [];
      const allCards = [...holeCards, ...this.gameState.communityCards];
      const evaluation = Hand.evaluate(allCards);

      handEvaluations.push({
        playerId: player.id,
        evaluation,
        hand: evaluation.cards,
      });
    }

    // Sort by hand strength (best first)
    handEvaluations.sort((a, b) => Hand.compareHands(a.evaluation, b.evaluation));

    // Determine winners and distribute pot
    const winners = this.determineWinners(handEvaluations);
    await this.distributePot(winners);

    return {
      winners: winners.map(winner => ({
        playerId: winner.playerId,
        hand: winner.hand,
        handRanking: winner.evaluation.ranking,
        winAmount: winner.winAmount,
      })),
    };
  }

  getGameState(): GameState {
    return structuredClone(this.gameState);
  }

  private shuffleDeck(deck: Card[]): Card[] {
    return RandomUtils.shuffleArray(deck);
  }

  protected getCardsPerPlayer(): number {
    switch (this.tableConfig.gameType) {
      case GameType.TEXAS_HOLDEM:
        return 2;
      case GameType.OMAHA:
        return 4;
      case GameType.OMAHA_HI_LO:
        return 4;
      case GameType.SEVEN_CARD_STUD:
        return 2;
      case GameType.SEVEN_CARD_STUD_HI_LO:
        return 2; // Initial down cards
      default:
        return 2;
    }
  }

  private commit(player: Player, amount: number) {
    player.chipCount -= amount;
    this.currentBets.set(player.id, (this.currentBets.get(player.id) ?? 0) + amount);
    this.contributions.set(player.id, (this.contributions.get(player.id) ?? 0) + amount);
    this.gameState.pot += amount;
  }

  protected async postBlinds(): Promise<void> {
    const sb = this.players.get(this.gameState.smallBlindId)!;
    const bb = this.players.get(this.gameState.bigBlindId)!;
    this.commit(sb, Math.min(this.tableConfig.smallBlind, sb.chipCount));
    this.commit(bb, Math.min(this.tableConfig.bigBlind, bb.chipCount));
    this.gameState.phase = GamePhase.PRE_FLOP;
    await this.advance(bb.id);
  }

  private getNextActivePlayer(after: string): string | undefined {
    const seats = [...this.players.keys()];
    const start = seats.indexOf(after);
    for (let i = 1; i <= seats.length; i++) {
      const id = seats[(start + i) % seats.length]!;
      const player = this.players.get(id)!;
      if (
        player.status === PlayerStatus.ACTIVE &&
        player.chipCount > 0 &&
        (!this.acted.has(id) || this.currentBets.get(id)! < this.gameState.currentBet)
      )
        return id;
    }
    return undefined;
  }

  private pots() {
    // Only an all-in caps eligibility. Folded contributions still fund the pot.
    const entries = [...this.contributions];
    const caps = new Set(
      entries.filter(([id]) => this.players.get(id)!.chipCount === 0).map(([, n]) => n)
    );
    caps.add(Math.max(...this.contributions.values()));
    let previous = 0;
    return [...caps]
      .sort((a, b) => a - b)
      .map(cap => {
        const amount = entries.reduce(
          (sum, [, n]) => sum + Math.max(0, Math.min(cap, n) - previous),
          0
        );
        previous = cap;
        return { amount, eligible: entries.filter(([, n]) => n >= cap).map(([id]) => id) };
      });
  }

  private async advance(after: string): Promise<void> {
    const live = [...this.players.values()].filter(p => p.status === PlayerStatus.ACTIVE);
    if (live.length === 1) {
      live[0]!.chipCount += this.gameState.pot;
      this.gameState.pot = 0;
      this.gameState.sidePots = [];
      this.gameState.phase = GamePhase.FINISHED;
      this.gameState.activePlayerId = undefined;
      return;
    }
    const next = this.getNextActivePlayer(after);
    const canBet = live.filter(p => p.chipCount > 0).length > 1;
    this.gameState.sidePots = this.pots()
      .slice(1)
      .filter(p => p.eligible.length > 1)
      .map(p => p.amount);
    if (next && (canBet || this.currentBets.get(next)! < this.gameState.currentBet)) {
      this.gameState.activePlayerId = next;
      return;
    }
    this.gameState.activePlayerId = undefined;
    switch (this.gameState.phase) {
      case GamePhase.PRE_FLOP:
        await this.dealFlop();
        break;
      case GamePhase.FLOP:
        await this.dealTurn();
        break;
      case GamePhase.TURN:
        await this.dealRiver();
        break;
      case GamePhase.RIVER:
        this.gameState.phase = GamePhase.SHOWDOWN;
        break;
      case GamePhase.WAITING:
      case GamePhase.SHOWDOWN:
      case GamePhase.FINISHED:
        // These phases should not trigger dealing of community cards
        throw new GameRuleError(`Cannot deal community cards in ${this.gameState.phase} phase`);
      default:
        assertNever(this.gameState.phase);
    }

    // Reset betting for new round
    if (this.gameState.phase !== GamePhase.SHOWDOWN) {
      this.gameState.currentBet = 0;
      this.gameState.minRaise = this.tableConfig.bigBlind;
      this.acted.clear();
      this.players.forEach(p => this.currentBets.set(p.id, 0));
      await this.advance(this.gameState.dealerId);
    }
  }

  protected async dealFlop(): Promise<void> {
    // Burn one card
    this.deck.pop();

    // Deal three community cards
    for (let i = 0; i < 3; i++) {
      const card = this.deck.pop();
      if (!card) throw new GameRuleError('Insufficient cards for flop');
      this.gameState.communityCards.push(card);
    }

    this.gameState.phase = GamePhase.FLOP;
  }

  protected async dealTurn(): Promise<void> {
    // Burn one card
    this.deck.pop();

    // Deal one community card
    const card = this.deck.pop();
    if (!card) throw new GameRuleError('Insufficient cards for turn');
    this.gameState.communityCards.push(card);

    this.gameState.phase = GamePhase.TURN;
  }

  protected async dealRiver(): Promise<void> {
    // Burn one card
    this.deck.pop();

    // Deal one community card
    const card = this.deck.pop();
    if (!card) throw new GameRuleError('Insufficient cards for river');
    this.gameState.communityCards.push(card);

    this.gameState.phase = GamePhase.RIVER;
  }

  private determineWinners(
    handEvaluations: Array<{
      playerId: string;
      evaluation: HandEvaluation;
      hand: Card[];
    }>
  ): Array<{
    playerId: string;
    evaluation: HandEvaluation;
    hand: Card[];
    winAmount: number;
  }> {
    const winners: Array<{
      playerId: string;
      evaluation: HandEvaluation;
      hand: Card[];
      winAmount: number;
    }> = [];

    for (const pot of this.pots()) {
      const eligible = handEvaluations.filter(h => pot.eligible.includes(h.playerId));
      if (!eligible.length) throw new GameRuleError('No eligible winner');
      const tied = eligible.filter(
        h => Hand.compareHands(h.evaluation, eligible[0]!.evaluation) === 0
      );
      const share = Math.floor(pot.amount / tied.length);
      // Give odd chips to tied winners clockwise from the button.
      const seats = [...this.players.keys()];
      const button = seats.indexOf(this.gameState.dealerId);
      const order = (id: string) => (seats.indexOf(id) - button - 1 + seats.length) % seats.length;
      tied.sort((a, b) => order(a.playerId) - order(b.playerId));
      const remainder = pot.amount % tied.length;
      tied.forEach((hand, index) => {
        const amount = share + (index < remainder ? 1 : 0);
        const winner = winners.find(w => w.playerId === hand.playerId);
        if (winner) winner.winAmount += amount;
        else winners.push({ ...hand, winAmount: amount });
      });
    }
    return winners;
  }

  private async distributePot(
    winners: Array<{
      playerId: string;
      evaluation: HandEvaluation;
      hand: Card[];
      winAmount: number;
    }>
  ): Promise<void> {
    for (const winner of winners) {
      const player = this.players.get(winner.playerId);
      if (player) {
        player.chipCount += winner.winAmount;
      }
    }

    this.gameState.pot = 0;
    this.gameState.sidePots = [];
    this.gameState.phase = GamePhase.FINISHED;
  }
}
