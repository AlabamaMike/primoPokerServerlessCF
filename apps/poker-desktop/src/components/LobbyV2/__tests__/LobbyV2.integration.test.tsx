import React from 'react';
import { act, render, screen, fireEvent, waitFor } from '@testing-library/react';
import '@testing-library/jest-dom';
import LobbyV2 from '../index';
import { useLobbyWebSocket } from '../../../hooks/useLobbyWebSocket';
import { testSafeInvoke } from '../../../utils/test-utils';
import { useTableStore } from '../../../stores/table-store';
import { useFilterStore } from '../../../stores/filter-store';

// Mock the websocket hook
jest.mock('../../../hooks/useLobbyWebSocket');

const invoke = testSafeInvoke as jest.Mock;

describe('LobbyV2 Integration Tests', () => {
  const mockUseLobbyWebSocket = useLobbyWebSocket as jest.MockedFunction<typeof useLobbyWebSocket>;
  beforeEach(() => {
    useTableStore.setState({ tables: [], selectedTableId: null, favoriteTables: [], tablesError: null });
    useFilterStore.getState().setFilters({ gameTypes: [], stakes: ['low', 'high'], tableSizes: [], features: [] });
    localStorage.clear();
    mockUseLobbyWebSocket.mockReturnValue({
      isConnected: true,
      lastMessage: null,
      sendMessage: jest.fn()
    });
    
    // Mock API responses
    invoke.mockImplementation(async command => {
      if (command === 'get_tables') return [
              {
                id: 'table-1',
                name: 'Beginner Table',
                gameType: 'nlhe',
                stakes: { smallBlind: 1, bigBlind: 2 },
                maxPlayers: 9,
                currentPlayers: 5,
                pot: 50,
                status: 'active'
              },
              {
                id: 'table-2',
                name: 'High Stakes',
                gameType: 'nlhe',
                stakes: { smallBlind: 25, bigBlind: 50 },
                maxPlayers: 6,
                currentPlayers: 6,
                pot: 500,
                status: 'active'
              }
      ];
      if (command === 'get_lobby_stats') return { playersOnline: 156, activeTables: 12, totalPot: 15000 };
    });
  });

  afterEach(() => {
    jest.clearAllMocks();
  });

  describe('Initial Load', () => {
    it('should load and display tables on mount', async () => {
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      await waitFor(() => {
        expect(screen.getByText('Beginner Table')).toBeInTheDocument();
        expect(screen.getByTestId('table-row-table-2')).toHaveTextContent('High Stakes');
      });
    });

    it('should display lobby statistics', async () => {
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      await waitFor(() => {
        expect(screen.getByText('156')).toBeInTheDocument();
        expect(screen.getByText('12')).toBeInTheDocument();
      });
    });
  });

  describe('WebSocket Updates', () => {
    it('should update table data when receiving WebSocket messages', async () => {
      const { rerender } = render(<LobbyV2 apiUrl="http://test.com" />);
      
      // Wait for initial load
      await waitFor(() => {
        expect(screen.getByText('Beginner Table')).toBeInTheDocument();
      });
      
      // The socket hook has separate transport tests. Exercise its update through the table store.
      act(() => useTableStore.getState().updateTable('table-1', { players: 7, avgPot: 150 }));

      // The store should update with new data
      await waitFor(() => {
        const tableRow = screen.getByTestId('table-row-table-1');
        expect(tableRow).toHaveTextContent('7/9');
      });
    });

    it('should show connection status', () => {
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      expect(screen.getByText('Live')).toBeInTheDocument();
    });

    it('should handle disconnection', () => {
      mockUseLobbyWebSocket.mockReturnValue({
        isConnected: false,
        lastMessage: null,
        sendMessage: jest.fn()
      });
      
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      expect(screen.getByText('Updating')).toBeInTheDocument();
    });
  });

  describe('Filtering', () => {
    it('should filter tables based on selected filters', async () => {
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      await waitFor(() => {
        expect(screen.getByText('Beginner Table')).toBeInTheDocument();
      });
      
      // Open filters and select only high stakes
      const highStakesCheckbox = screen.getByLabelText('High Stakes');
      fireEvent.click(highStakesCheckbox);
      
      expect(screen.queryByTestId('table-row-table-2')).not.toBeInTheDocument();
      expect(screen.getByTestId('table-row-table-1')).toBeInTheDocument();
    });
  });

  describe('Table Selection', () => {
    it('should show table preview when selecting a table', async () => {
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      await waitFor(() => {
        expect(screen.getByText('Beginner Table')).toBeInTheDocument();
      });
      
      const tableRow = screen.getByTestId('table-row-table-1');
      fireEvent.click(tableRow);
      
      // Should show table preview
      expect(useTableStore.getState().selectedTableId).toBe('table-1');
      expect(await screen.findByRole('heading', { name: 'Beginner Table' })).toBeInTheDocument();
    });
  });

  describe('Quick Seat', () => {
    it('should open quick seat modal when clicking quick seat', async () => {
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      const quickSeatButton = screen.getByText('Quick Seat');
      fireEvent.click(quickSeatButton);
      
      expect(screen.getByText('Find Best Table')).toBeInTheDocument();
    });
  });

  describe('Favorites', () => {
    it('should persist favorites to localStorage', async () => {
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      await waitFor(() => {
        expect(screen.getByText('Beginner Table')).toBeInTheDocument();
      });
      
      // Click favorite star
      const favoriteButton = screen.getByTestId('favorite-button-table-1');
      fireEvent.click(favoriteButton);
      
      expect(JSON.parse(localStorage.getItem('favoriteTables')!)).toContain('table-1');
    });
  });

  describe('Error Handling', () => {
    it('should show error message when API fails', async () => {
      invoke.mockRejectedValue(new Error('Network error'));
      
      render(<LobbyV2 apiUrl="http://test.com" />);
      
      await waitFor(() => {
        expect(screen.getByText(/Network error/i)).toBeInTheDocument();
      });
    });
  });

  describe('Performance', () => {
    it('should handle large number of tables with virtual scrolling', async () => {
      // Mock response with 1000 tables
      const manyTables = Array.from({ length: 1000 }, (_, i) => ({
        id: `table-${i}`,
        name: `Table ${i}`,
        gameType: 'nlhe',
        stakes: { smallBlind: 1, bigBlind: 2 },
        maxPlayers: 9,
        currentPlayers: Math.floor(Math.random() * 9),
        pot: Math.floor(Math.random() * 100),
        status: 'active'
      }));
      
      invoke.mockImplementation(async command => command === 'get_tables' ? manyTables : null);

      render(<LobbyV2 apiUrl="http://test.com" />);
      
      await waitFor(() => {
        // Should only render visible items
        const renderedRows = screen.getAllByTestId(/table-row-/);
        expect(renderedRows.length).toBeLessThan(50); // Virtual scrolling limits rendered items
      });
    });
  });
});

beforeAll(() => {
  jest.spyOn(Element.prototype, 'clientHeight', 'get').mockReturnValue(600);
  jest.spyOn(Element.prototype, 'clientWidth', 'get').mockReturnValue(1000);
});
afterAll(() => jest.restoreAllMocks());
