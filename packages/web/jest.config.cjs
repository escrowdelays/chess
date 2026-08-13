/**
 * Only the parts of the app that are worth being sure about are tested here: the arithmetic
 * that decides what number a player sees next to their name, and the form that turns a filled
 * page into a `PoolTerms` cell. Both are pure functions over the same wrappers the contract
 * suite uses, so they run in plain Node with no DOM and no browser.
 *
 * A CommonJS config because the package itself is ESM, and a separate tsconfig because the app
 * is built for a bundler while ts-jest needs CommonJS output.
 */
module.exports = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    testMatch: ['**/tests/**/*.spec.ts'],
    transform: {
        '^.+\\.tsx?$': ['ts-jest', { tsconfig: '<rootDir>/tsconfig.jest.json' }],
    },
};
