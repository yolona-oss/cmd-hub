module.exports = {
    preset: 'ts-jest',
    coverageThreshold: { global: { statements: 60, branches: 63, functions: 59, lines: 64 } },
    testEnvironment: 'node',
    globalSetup: '<rootDir>/jest.setup-mongodb.js',
    roots: ['<rootDir>/src'],
    transform: {
        '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
    },
    testMatch: ['**/__tests__/**/*.test.ts'],
    moduleNameMapper: {
        // chalk v5 ships ESM-only; reuse the common-side stub.
        '^chalk$': '<rootDir>/../../../packages/common/src/__mocks__/chalk.ts',
    },
}
