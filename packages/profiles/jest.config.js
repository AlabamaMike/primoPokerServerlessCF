export default {
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  transform: {
    '^.+\\.ts$': 'ts-jest',
  },
  moduleNameMapper: {
    '^cloudflare:workers$': '<rootDir>/../api/src/__mocks__/cloudflare-workers.ts',
    '^@primo-poker/([^/]+)$': '<rootDir>/../$1/src/index.ts',
  },
};