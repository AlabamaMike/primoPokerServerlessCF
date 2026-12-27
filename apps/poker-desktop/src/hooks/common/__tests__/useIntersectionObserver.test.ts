import { act, renderHook } from '@testing-library/react';
import { useIntersectionObserver } from '../useIntersectionObserver';

// Mock IntersectionObserver
const mockIntersectionObserver = jest.fn();
const mockObserve = jest.fn();
const mockUnobserve = jest.fn();
const mockDisconnect = jest.fn();

mockIntersectionObserver.mockReturnValue({
  observe: mockObserve,
  unobserve: mockUnobserve,
  disconnect: mockDisconnect,
});

global.IntersectionObserver = mockIntersectionObserver as any;

describe('useIntersectionObserver', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('should return a ref and isIntersecting state', () => {
    const { result, rerender } = renderHook(() => useIntersectionObserver());
    
    expect(result.current).toHaveLength(2);
    expect(result.current[0].current).toBeNull();
    expect(result.current[1]).toBe(false);
  });

  it('should create IntersectionObserver with default options', () => {
    const { result, rerender } = renderHook(() => useIntersectionObserver());
    
    result.current[0].current = document.createElement('div');
    rerender();
    expect(mockIntersectionObserver).toHaveBeenCalledWith(
      expect.any(Function),
      {
        root: null,
        rootMargin: '0px',
        threshold: 0.01
      }
    );
  });

  it('should create IntersectionObserver with custom options', () => {
    const customOptions = {
      root: null,
      rootMargin: '10px',
      threshold: 0.5
    };
    
    const { result, rerender } = renderHook(() => useIntersectionObserver(customOptions));
    
    result.current[0].current = document.createElement('div');
    rerender();
    expect(mockIntersectionObserver).toHaveBeenCalledWith(
      expect.any(Function),
      customOptions
    );
  });

  it('should observe element when ref is set', () => {
    const { result, rerender } = renderHook(() => useIntersectionObserver());
    
    const element = document.createElement('div');
    result.current[0].current = element;
    
    // Trigger effect by rerendering
    rerender();
    
    expect(mockObserve).toHaveBeenCalledWith(element);
  });

  it('should disconnect observer on unmount', () => {
    const { result, rerender, unmount } = renderHook(() => useIntersectionObserver());
    
    result.current[0].current = document.createElement('div');
    rerender();
    unmount();
    
    expect(mockDisconnect).toHaveBeenCalled();
  });

  it('should update isIntersecting when element intersects', () => {
    const { result, rerender } = renderHook(() => useIntersectionObserver());
    
    result.current[0].current = document.createElement('div');
    rerender();
    // Get the callback passed to IntersectionObserver
    const observerCallback = mockIntersectionObserver.mock.calls[0][0];
    
    // Simulate intersection
    act(() => observerCallback([{ isIntersecting: true }]));
    
    expect(result.current[1]).toBe(true);
    
    // Simulate no intersection
    act(() => observerCallback([{ isIntersecting: false }]));
    
    expect(result.current[1]).toBe(false);
  });

  it('should unobserve previous element when ref changes', () => {
    const { result, rerender } = renderHook(() => useIntersectionObserver());
    
    const element1 = document.createElement('div');
    const element2 = document.createElement('div');
    
    // Set first element
    result.current[0].current = element1;
    rerender();
    
    // Set second element
    result.current[0].current = element2;
    rerender();
    
    expect(mockUnobserve).toHaveBeenCalledWith(element1);
    expect(mockObserve).toHaveBeenCalledWith(element2);
  });

  it('should handle null ref', () => {
    const { result, rerender } = renderHook(() => useIntersectionObserver());
    
    result.current[0].current = null;
    rerender();
    
    expect(mockObserve).not.toHaveBeenCalled();
  });
});