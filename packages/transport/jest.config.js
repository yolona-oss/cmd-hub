module.exports = {
    preset: 'ts-jest',
    coverageThreshold: { global: { statements: 44, branches: 38, functions: 40, lines: 44 } },
    testEnvironment: 'node',
    roots: ['<rootDir>/src'],
    transform: {
        '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
    },
    testMatch: ['**/__tests__/**/*.test.ts'],
    // chalk v5 is ESM-only; map to the common CJS stub so the
    // logger transitively pulled in by `manifest-aggregator.ts` loads.
    moduleNameMapper: {
        '^chalk$': '<rootDir>/../common/src/__mocks__/chalk.ts',
    },
}
