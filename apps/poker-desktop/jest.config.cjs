module.exports = {
  testEnvironment:'jsdom',
  moduleFileExtensions:['ts','tsx','js','jsx','json','node'],
  roots:['<rootDir>/src'],
  testMatch:['**/*.test.ts','**/*.test.tsx','**/*.spec.ts','**/*.spec.tsx'],
  transform:{'^.+\\.tsx?$':['ts-jest',{tsconfig:{jsx:'react-jsx',isolatedModules:true,esModuleInterop:true}}]},
  moduleNameMapper:{
    '^.+\\.css$':'<rootDir>/src/test/style-stub.cjs',
    '^react$': require.resolve('react'),
    '^react/jsx-runtime$': require.resolve('react/jsx-runtime'),
    '^react-dom$': require.resolve('react-dom'),
    '^react-dom/client$': require.resolve('react-dom/client'),
    '^@/(.*)$':'<rootDir>/src/$1','^@primo-poker/([^/]+)$':'<rootDir>/../../packages/$1/src/index.ts'},
  setupFilesAfterEnv:['<rootDir>/src/test/jest-setup.ts'],
};
