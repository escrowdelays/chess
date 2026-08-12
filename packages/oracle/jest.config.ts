import type { Config } from 'jest';

/**
 * Every test in this package runs offline: Lichess responses come from fixtures and the
 * chain is read through a stub. Stage 4 depends on that property too — a scoring rule is
 * only worth testing against a response that never changes.
 */
const config: Config = {
    preset: 'ts-jest',
    testEnvironment: 'node',
    testMatch: ['**/tests/**/*.spec.ts'],
};

export default config;
