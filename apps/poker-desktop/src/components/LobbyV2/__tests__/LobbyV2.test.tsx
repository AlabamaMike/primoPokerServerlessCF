import React from 'react';
import { render, screen, waitFor, fireEvent } from '@testing-library/react';
import '@testing-library/jest-dom';
import LobbyV2 from '../index';
import { useTableStore } from '../../../stores/table-store';
import { testSafeInvoke } from '../../../utils/test-utils';

// Mock dependencies
jest.mock('../../../utils/test-utils');
jest.mock('../../../hooks/useLobbyWebSocket', () => ({
  useLobbyWebSocket: () => ({ isConnected: true })
}));

const mockTestSafeInvoke = testSafeInvoke as jest.MockedFunction<typeof testSafeInvoke>;

describe('LobbyV2', () => {
  beforeEach(() => {
    useTableStore.setState({ tables: [], selectedTableId: null, favoriteTables: [], tablesError: null });
    localStorage.clear();

    // Mock API responses
    mockTestSafeInvoke.mockImplementation(async (command) => {
      if (command === 'get_tables') {
        return [
          {
            id: 'table-1',
            name: 'Dragon\'s Fortune',
            gameType: 'nlhe',
            stakes: { smallBlind: 1, bigBlind: 2 },
            currentPlayers: 5,
            maxPlayers: 6,
            avgPot: 88,
            waitlist: 0,
            speed: 'normal',
            handsPerHour: 60,
            playersPerFlop: 45,
            rakebackPercent: 10,
            features: ['featured', 'lucky8']
          }
        ];
      }
      if (command === 'get_lobby_stats') {
        return {
          playersOnline: 8888,
          activeTables: 88,
          totalPot: 888888
        };
      }
      return {};
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  test('renders lobby components', async () => {
    render(<LobbyV2 apiUrl="test-api" />);

    // Check header elements
    expect(screen.getByText('Primo Poker')).toBeInTheDocument();
    expect(screen.getByText('Quick Seat')).toBeInTheDocument();
    
    // Check game type tabs
    expect(screen.getByText('Cash Games')).toBeInTheDocument();
    expect(screen.getByText('Sit & Go')).toBeInTheDocument();
    expect(screen.getByText('Tournaments')).toBeInTheDocument();
    
    // Wait for data to load
    await waitFor(() => {
      expect(screen.getByText('Dragon\'s Fortune')).toBeInTheDocument();
    });
  });

  test('loads and displays tables', async () => {
    render(<LobbyV2 apiUrl="test-api" />);

    // Initially shows loading
    expect(screen.getByText('Loading tables...')).toBeInTheDocument();

    // Wait for tables to load
    await waitFor(() => {
      expect(screen.getByText('Dragon\'s Fortune')).toBeInTheDocument();
      expect(screen.getByText('€1/€2')).toBeInTheDocument();
      expect(screen.getByText('5/6')).toBeInTheDocument();
    });
  });

  test('displays lobby statistics', async () => {
    render(<LobbyV2 apiUrl="test-api" />);

    await waitFor(() => {
      expect(screen.getByText('8,888')).toBeInTheDocument(); // Players online
      expect(screen.getByText('88')).toBeInTheDocument(); // Active tables
      expect(screen.getByText('€888,888')).toBeInTheDocument(); // Total pot
    });
  });

  test('opens quick seat modal when button clicked', async () => {
    render(<LobbyV2 apiUrl="test-api" />);

    const quickSeatButton = screen.getByText('Quick Seat');
    fireEvent.click(quickSeatButton);

    await waitFor(() => {
      expect(screen.getAllByText('Quick Seat').length).toBeGreaterThan(1);
      expect(screen.getAllByText('Game Type').length).toBeGreaterThan(1);
      expect(screen.getByText('Find Best Table')).toBeInTheDocument();
    });
  });

  test('selects table when clicked', async () => {
    render(<LobbyV2 apiUrl="test-api" />);

    await waitFor(() => {
      expect(screen.getByText('Dragon\'s Fortune')).toBeInTheDocument();
    });

    fireEvent.click(screen.getByTestId('table-row-table-1'));
    expect(await screen.findByRole('heading', { name: "Dragon's Fortune" })).toBeInTheDocument();
    expect(screen.getByText('Current Players')).toBeInTheDocument();
  });

  test('toggles favorite when star clicked', async () => {
    render(<LobbyV2 apiUrl="test-api" />);

    await waitFor(() => {
      expect(screen.getByText('Dragon\'s Fortune')).toBeInTheDocument();
    });

    // Find and click favorite button
    const favoriteButtons = await screen.findAllByText('☆');
    fireEvent.click(favoriteButtons[0]);

    // Check that it changes to filled star
    await waitFor(() => {
      expect(screen.getByText('⭐')).toBeInTheDocument();
    });
  });

  test('shows websocket connection status', async () => {
    render(<LobbyV2 apiUrl="test-api" />);

    await waitFor(() => {
      expect(screen.getByText('Live')).toBeInTheDocument();
    });
  });

  test('handles join table action', async () => {
    const onJoinTable = jest.fn();
    render(<LobbyV2 apiUrl="test-api" onJoinTable={onJoinTable} />);

    await waitFor(() => {
      expect(screen.getByText('Dragon\'s Fortune')).toBeInTheDocument();
    });

    // Mock successful join
    mockTestSafeInvoke.mockResolvedValueOnce({ success: true });

    // Click JOIN button
    const joinButton = await screen.findByText('JOIN');
    fireEvent.click(joinButton);

    await waitFor(() => {
      expect(mockTestSafeInvoke).toHaveBeenCalledWith('join_table', expect.any(Object));
    });
  });
});

beforeAll(() => {
  jest.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600);
  jest.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000);
});
afterAll(() => jest.restoreAllMocks());
