module.exports = {
    preset: 'ts-jest',
    coverageThreshold: { global: { statements: 66, branches: 59, functions: 62, lines: 69 } },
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
