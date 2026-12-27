/**
 * Secure Poker Game Implementation
 *
 * Uses SecureDeckManager and SecureRNG Durable Object for all random operations.
 * Ensures cryptographically secure gameplay with full audit trails.
 */

import {
  Player,
  GameState,
  GamePhase,
  PlayerAction,
  PlayerStatus,
  BetResult,
  ShowdownResult,
  TableConfig,
  GameRuleError,
} from '@primo-poker/shared';
import { CryptoHelpers } from '@primo-poker/security';
import { PokerGame } from './poker-game';
import { SecureDeckManager, SecureDeck } from './secure-deck-manager';

export interface ISecurePokerGame {
  dealCards(): Promise<void>;
  processBet(playerId: string, amount: number): Promise<BetResult>;
  evaluateShowdown(): Promise<ShowdownResult>;
  getGameState(): GameState;
  getAuditTrail(): AuditEntry[];
}

export interface AuditEntry {
  timestamp: number;
  operation: string;
  playerId?: string;
  details: any;
  entropyUsed?: number;
}

export class SecurePokerGame extends PokerGame implements ISecurePokerGame {
  private secureDeck?: SecureDeck;
  private deckManager: SecureDeckManager;
  private auditTrail: AuditEntry[] = [];

  constructor(tableConfig: TableConfig, initialPlayers: Player[], rngEndpoint: string) {
    const dealerIndex = CryptoHelpers.generateSecureInteger(0, initialPlayers.length - 1);
    super(tableConfig, initialPlayers, dealerIndex);
    this.deckManager = new SecureDeckManager(tableConfig.id, rngEndpoint);
    const { dealerId, smallBlindId, bigBlindId } = this.gameState;
    this.addAuditEntry({
      operation: 'initialize_game',
      details: {
        dealerIndex,
        dealerId,
        smallBlindId,
        bigBlindId,
        playerCount: initialPlayers.length,
      },
    });
  }

  async dealCards(): Promise<void> {
    if (this.gameState.phase !== GamePhase.WAITING) {
      throw new GameRuleError('Cannot deal cards in current game phase');
    }

    try {
      // Create and commit deck
      const deck = await this.deckManager.createDeck();
      const committedDeck = await this.deckManager.commitDeck(deck, this.gameState.gameId);

      // Shuffle deck with cryptographic security
      this.secureDeck = await this.deckManager.shuffleDeck(committedDeck, this.gameState.gameId);

      const shuffleEntropy = this.secureDeck.shuffleHistory[0]?.entropyUsed;
      this.addAuditEntry({
        operation: 'deck_shuffled',
        details: {
          commitment: committedDeck.commitment,
          shuffleProof: this.secureDeck.shuffleHistory[0],
          deckIntegrity: await this.deckManager.verifyDeckIntegrity(this.secureDeck),
        },
        ...(shuffleEntropy !== undefined && { entropyUsed: shuffleEntropy }),
      });

      // Deal hole cards
      const { playerHands, deck: updatedDeck } = await this.deckManager.dealHoleCards(
        this.secureDeck,
        this.players.size,
        this.getCardsPerPlayer()
      );

      this.secureDeck = updatedDeck;

      // Assign hole cards to players
      let playerIndex = 0;
      for (const [playerId] of this.players) {
        const holeCards = playerHands[playerIndex];
        if (!holeCards) throw new GameRuleError('Failed to deal cards to player');
        this.playerHands.set(playerId, holeCards);

        this.addAuditEntry({
          operation: 'deal_hole_cards',
          playerId,
          details: {
            cardCount: holeCards.length,
            deckRemainingCards: this.secureDeck.cards.length,
          },
        });

        playerIndex++;
      }

      // Post blinds
      await this.postBlinds();

      this.gameState.timestamp = new Date();
    } catch (error) {
      this.addAuditEntry({
        operation: 'deal_cards_error',
        details: {
          error: error instanceof Error ? error.message : 'Unknown error',
          phase: this.gameState.phase,
        },
      });
      throw error;
    }
  }

  async processBet(playerId: string, amount: number): Promise<BetResult> {
    const { currentBet, pot } = this.gameState;
    const owed = currentBet - (this.currentBets.get(playerId) ?? 0);
    const action =
      amount === 0
        ? owed
          ? PlayerAction.FOLD
          : PlayerAction.CHECK
        : amount === owed
          ? PlayerAction.CALL
          : currentBet
            ? PlayerAction.RAISE
            : PlayerAction.BET;
    const result = await super.processBet(playerId, amount);
    if (result.success)
      this.addAuditEntry({
        operation: 'player_action',
        playerId,
        details: { action, amount, pot: pot + amount, playerChips: result.playerChips },
      });
    else
      this.addAuditEntry({
        operation: 'bet_error',
        playerId,
        details: { error: result.error, attemptedAmount: amount },
      });
    return result;
  }

  async evaluateShowdown(): Promise<ShowdownResult> {
    const pot = this.gameState.pot;
    const result = await super.evaluateShowdown();
    this.addAuditEntry({
      operation: 'showdown',
      details: {
        activePlayers: [...this.players.values()].filter(p => p.status === PlayerStatus.ACTIVE)
          .length,
        winners: result.winners.map(({ playerId, handRanking, winAmount }) => ({
          playerId,
          handRanking,
          winAmount,
        })),
        totalPot: pot,
      },
    });
    return result;
  }

  getAuditTrail(): AuditEntry[] {
    return [...this.auditTrail];
  }

  private addAuditEntry(entry: Omit<AuditEntry, 'timestamp'>): void {
    this.auditTrail.push({
      ...entry,
      timestamp: Date.now(),
    });

    // Keep audit trail size manageable
    if (this.auditTrail.length > 1000) {
      this.auditTrail = this.auditTrail.slice(-500);
    }
  }

  protected async postBlinds(): Promise<void> {
    const { smallBlindId, bigBlindId } = this.gameState;
    const smallBlind = {
      playerId: smallBlindId,
      amount: Math.min(this.tableConfig.smallBlind, this.players.get(smallBlindId)!.chipCount),
    };
    const bigBlind = {
      playerId: bigBlindId,
      amount: Math.min(this.tableConfig.bigBlind, this.players.get(bigBlindId)!.chipCount),
    };
    this.addAuditEntry({
      operation: 'post_blinds',
      details: { smallBlind, bigBlind, pot: smallBlind.amount + bigBlind.amount },
    });
    await super.postBlinds();
  }

  protected async dealFlop(): Promise<void> {
    if (!this.secureDeck) {
      throw new GameRuleError('No deck available');
    }

    const { communityCards, deck } = await this.deckManager.dealCommunityCards(
      this.secureDeck,
      'flop'
    );

    this.secureDeck = deck;
    this.gameState.communityCards.push(...communityCards);
    this.gameState.phase = GamePhase.FLOP;

    this.addAuditEntry({
      operation: 'deal_flop',
      details: {
        cardsDealt: communityCards.length,
        deckRemainingCards: this.secureDeck.cards.length,
      },
    });
  }

  protected async dealTurn(): Promise<void> {
    if (!this.secureDeck) {
      throw new GameRuleError('No deck available');
    }

    const { communityCards, deck } = await this.deckManager.dealCommunityCards(
      this.secureDeck,
      'turn'
    );

    this.secureDeck = deck;
    this.gameState.communityCards.push(...communityCards);
    this.gameState.phase = GamePhase.TURN;

    this.addAuditEntry({
      operation: 'deal_turn',
      details: {
        cardsDealt: communityCards.length,
        deckRemainingCards: this.secureDeck.cards.length,
      },
    });
  }

  protected async dealRiver(): Promise<void> {
    if (!this.secureDeck) {
      throw new GameRuleError('No deck available');
    }

    const { communityCards, deck } = await this.deckManager.dealCommunityCards(
      this.secureDeck,
      'river'
    );

    this.secureDeck = deck;
    this.gameState.communityCards.push(...communityCards);
    this.gameState.phase = GamePhase.RIVER;

    this.addAuditEntry({
      operation: 'deal_river',
      details: {
        cardsDealt: communityCards.length,
        deckRemainingCards: this.secureDeck.cards.length,
      },
    });
  }

  async exportGameData(): Promise<{
    gameState: GameState;
    deckCommitment: any;
    auditTrail: AuditEntry[];
    deckVerification: boolean;
  }> {
    const deckVerification = this.secureDeck
      ? await this.deckManager.verifyDeckIntegrity(this.secureDeck)
      : false;

    return {
      gameState: this.getGameState(),
      deckCommitment: this.secureDeck?.commitment,
      auditTrail: this.getAuditTrail(),
      deckVerification,
    };
  }
}
