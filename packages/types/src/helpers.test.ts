import { assertNever } from './utils/helpers';
test('unhandled variants include their value', () => {
  expect(() => assertNever('unknown' as never)).toThrow('Unexpected value: unknown');
});
