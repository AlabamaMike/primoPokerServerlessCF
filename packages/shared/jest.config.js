module.exports = {
  preset: 'ts-jest',
  testEnvironment: 'node',
  testMatch: ['**/__tests__/**/*.test.ts'],
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  transform: {
    '^.+\\.ts$': 'ts-jest',
  },
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/**/*.test.ts',
    '!src/index.ts',
  ],
  moduleNameMapper: {
    '^cloudflare:workers$': '<rootDir>/../api/src/__mocks__/cloudflare-workers.ts',
    '^@primo-poker/([^/]+)$': '<rootDir>/../$1/src/index.ts',
    '^@/(.*)$': '<rootDir>/src/$1',
  },
}