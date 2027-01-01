module.exports = {
    preset: 'ts-jest',
    coverageThreshold: { global: { statements: 51, branches: 40, functions: 47, lines: 55 } },
    testEnvironment: 'node',
    roots: ['<rootDir>/src'],
    transform: {
        '^.+\\.tsx?$': ['ts-jest', { tsconfig: 'tsconfig.json' }],
    },
    testMatch: ['**/__tests__/**/*.test.ts'],
    moduleNameMapper: {
        '^chalk$': '<rootDir>/../../../packages/common/src/__mocks__/chalk.ts',
    },
}
