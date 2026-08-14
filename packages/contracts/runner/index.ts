import { buildRunner, preflight } from './context';
import { log } from './log';
import { scenarios } from './scenarios';

/**
 * A whole pool, start to finish, without a wallet being opened once.
 *
 * The point is not automation for its own sake. Everything this contract does that is worth
 * being sure about happens in a state nobody reaches by accident — a pool cancelling itself two
 * players short, a buy-in the pool has to send back, a player Lichess flags while the money is
 * held — and reaching one of them by hand is twenty minutes, seven wallet confirmations and a
 * schedule that has to be typed correctly the first time. That is why those paths had run in
 * tests and never once on a live chain.
 *
 *   npm run play --workspace @chesscrow/contracts -- quarantine
 *
 * Everything is real except the chess: a real pool in testnet, real tUSDT, the oracle's own
 * wallet paying for its own messages, and the stand from packages/mock-lichess standing in for
 * an evening of rapid games.
 */
async function main(): Promise<void> {
    const wanted = process.argv[2];
    const scenario = scenarios.find((candidate) => candidate.name === wanted);

    if (!scenario) {
        console.log('Usage: npm run play --workspace @chesscrow/contracts -- <scenario>\n');
        for (const candidate of scenarios) {
            console.log(`  ${candidate.name.padEnd(11)} ${candidate.what}`);
            console.log(`  ${' '.repeat(11)} about ${candidate.minutes} minutes\n`);
        }
        process.exitCode = 1;
        return;
    }

    log.step(`${scenario.name}: ${scenario.what}`);
    log.detail(`about ${scenario.minutes} minutes, most of it waiting for a schedule`);

    const runner = await buildRunner();
    await preflight(runner, !scenario.withoutOracle);
    await scenario.run(runner, process.argv.slice(3));

    log.ok(`${scenario.name} did everything it said it would`);
}

main().catch((error: unknown) => {
    log.fail(error instanceof Error ? error.message : String(error));
    if (error instanceof Error && error.stack) {
        console.error(error.stack.split('\n').slice(1, 4).join('\n'));
    }
    process.exit(1);
});
