export default {
  moduleNameMapper: {
    '^cloudflare:workers$': '<rootDir>/../api/src/__mocks__/cloudflare-workers.ts', '^@primo-poker/([^/]+)$': '<rootDir>/../$1/src/index.ts' },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx', 'json', 'node'],
  coverageProvider: 'v8',
  preset: 'ts-jest',
  testEnvironment: 'node',
  roots: ['<rootDir>/src'],
  testMatch: ['**/__tests__/**/*.test.ts'],
  collectCoverageFrom: [
    'src/**/*.ts',
    '!src/**/*.d.ts',
    '!src/index.ts',
  ],
};