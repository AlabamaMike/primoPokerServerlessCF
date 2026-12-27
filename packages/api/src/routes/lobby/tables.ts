import { IRequest } from 'itty-router';
import { ApiResponse, WorkerEnvironment, RandomUtils } from '@primo-poker/shared';
import { logger } from '@primo-poker/core';

export interface LobbyTableFilter {
  stakes?: string[] | undefined;
  seatsAvailable?: string | undefined;
  gameType?: string | undefined;
  minStakes?: number | undefined;
  maxStakes?: number | undefined;
  hasSeats?: boolean | undefined;
  search?: string | undefined;
}

export interface LobbyTableSort {
  field: 'players' | 'stakes' | 'avgPot' | 'handsPerHour';
  direction: 'asc' | 'desc';
}

export interface LobbyTable {
  id: string;
  name: string;
  gameType: string;
  stakes: {
    smallBlind: number;
    bigBlind: number;
    currency: string;
  };
  seats: {
    total: number;
    occupied: number;
    available: number;
  };
  statistics: {
    avgPot: number;
    handsPerHour: number;
    playersPerFlop: number;
  };
  waitingList: number;
  isActive: boolean;
  createdAt: string;
}

export interface LobbyTablesResponse {
  tables: LobbyTable[];
  pagination: {
    cursor?: string;
    hasMore: boolean;
    total: number;
  };
}

export class LobbyTablesRoute {
  constructor(private env: WorkerEnvironment) {}

  async handleGetTables(request: IRequest): Promise<Response> {
    const correlationId = request.headers.get('X-Correlation-ID') || RandomUtils.generateUUID();
    logger.setContext({ correlationId, operation: 'getLobbyTables' });

    try {
      // Parse query parameters
      const url = new URL(request.url);
      const queryParams = url.searchParams;

      // Filters
      const hasSeats = queryParams.get('hasSeats');
      if (hasSeats !== null && !['true', 'false', '1', '0'].includes(hasSeats))
        return this.errorResponse('Invalid hasSeats', 400);
      const filters: LobbyTableFilter = {
        search: queryParams.get('search')?.trim().toLowerCase(),
        hasSeats: hasSeats === null ? undefined : ['true', '1'].includes(hasSeats),
        minStakes: queryParams.has('minStakes') ? Number(queryParams.get('minStakes')) : undefined,
        maxStakes: queryParams.has('maxStakes') ? Number(queryParams.get('maxStakes')) : undefined,
        stakes: queryParams.get('stakes')?.split(','),
        seatsAvailable: queryParams.get('seats_available') || undefined,
        gameType: queryParams.get('game_type') || queryParams.get('gameType') || undefined,
      };

      // Sorting
      const sortParam = queryParams.get('sort');
      let sort: LobbyTableSort | undefined;
      if (sortParam) {
        const [field, direction] = sortParam.split('_');
        if (['players', 'stakes', 'avgPot', 'handsPerHour'].includes(field!)) {
          sort = {
            field: field as LobbyTableSort['field'],
            direction: direction === 'asc' || direction === 'desc' ? direction : 'desc',
          };
        }
      }

      // Pagination
      const page = Number(queryParams.get('page') ?? 1);
      if (
        ![filters.minStakes ?? 0, filters.maxStakes ?? 0, page].every(
          n => Number.isSafeInteger(n) && n >= 0
        ) ||
        page < 1 ||
        (filters.minStakes ?? 0) > (filters.maxStakes ?? Infinity)
      )
        return this.errorResponse('Invalid stakes or page', 400);
      const limit = Math.min(Number(queryParams.get('limit') || '50'), 100);

      const cursor =
        queryParams.get('cursor') ??
        queryParams.get('offset') ??
        (page > 1 ? String((page - 1) * limit) : undefined);
      logger.info('Fetching lobby tables', { filters, sort, cursor, limit });

      // Get tables from LobbyCoordinator
      if (!this.env.LOBBY_COORDINATOR) {
        logger.error('LOBBY_COORDINATOR not configured');
        return this.errorResponse('Service temporarily unavailable', 503);
      }

      const durableObjectId = this.env.LOBBY_COORDINATOR.idFromName('main-lobby');
      const lobbyCoordinator = this.env.LOBBY_COORDINATOR.get(durableObjectId);

      const response = await lobbyCoordinator.fetch(`http://internal/tables`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          filters,
          sort,
          cursor,
          limit,
        }),
      });

      if (!response.ok) {
        const error = await response.text();
        logger.error('Failed to fetch tables from LobbyCoordinator', {
          error,
          status: response.status,
        });
        return this.errorResponse('Failed to fetch tables', response.status);
      }

      const result = (await response.json()) as LobbyTablesResponse;
      logger.info('Successfully fetched lobby tables', { tableCount: result.tables.length });

      return this.successResponse(result);
    } catch (error) {
      logger.error('Error fetching lobby tables', error, { correlationId });
      return this.errorResponse('Internal server error', 500);
    } finally {
      logger.clearContext();
    }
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
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      },
    });
  }

  private errorResponse(message: string, status: number = 500): Response {
    const response: ApiResponse = {
      success: false,
      error: {
        code: status.toString(),
        message,
      },
      timestamp: new Date().toISOString(),
    };

    return new Response(JSON.stringify(response), {
      status,
      headers: {
        'Content-Type': 'application/json',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type, Authorization',
      },
    });
  }
}
