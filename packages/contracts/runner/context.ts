import { Address } from '@ton/core';
import { TonClient } from '@ton/ton';

import { Actor } from './actor';
import { Chain } from './chain';
import { readConfig, type RunnerConfig } from './config';
import { check, log } from './log';
import { assertOracleUsesStand, Oracle, Stand } from './services';

/** Everything a scenario is handed. Built once, before a scenario is chosen. */
export type Runner = {
    config: RunnerConfig;
    chain: Chain;
    oracle: Oracle;
    stand: Stand;
    /** The creator first. A scenario asks for the seats it needs by index. */
    actors: Actor[];
};

export async function buildRunner(): Promise<Runner> {
    const config = await readConfig();

    const client = new TonClient({
        endpoint: config.endpoint,
        apiKey: config.apiKey,
        // A run is mostly waiting, and the endpoint sometimes takes its time answering rather
        // than refusing outright. Long enough to ride that out, short enough that a poll which
        // is never going to be answered does not hold the whole run behind it.
        timeout: 20_000,
    });

    return {
        config,
        chain: new Chain(client, config.factory),
        oracle: new Oracle(config.oracleUrl, config.oracleAdminToken),
        stand: new Stand(config.standUrl),
        actors: config.actors.map((actor) => new Actor(actor.name, actor.keys, client)),
    };
}

/**
 * The four things that are cheap to check and ruinous to get wrong.
 *
 * All of them fail the same way if they are not checked: the run proceeds, spends its TON, and
 * produces a pool that behaves perfectly and settles nothing. The oracle's key not matching the
 * factory's snapshot is the worst of them, because the pool only finds out when it refuses the
 * score and cancels itself an hour later.
 */
export async function preflight(runner: Runner, checkServices = true): Promise<void> {
    log.step('checking that the parts agree with each other before spending anything');

    // A rescue is refused by its own preflight otherwise, and refused precisely when it is
    // needed: a pool is left stranded by a run that died, and the likeliest thing to have died
    // is the oracle. Claiming asks it for nothing — the permit is spent, the score is on the
    // chain — so the checks that need it are skipped rather than the command being unusable.
    if (checkServices) {
        await assertOracleUsesStand(runner.oracle, runner.stand, runner.config.standUrl, runner.actors[0].address);

        const [factory, health] = await Promise.all([runner.chain.factory(), runner.oracle.health()]);
        check(
            'the factory was deployed with the key this oracle signs permits with',
            factory.oraclePublicKey === BigInt(`0x${health.oraclePublicKey}`),
            `${health.oraclePublicKey.slice(0, 8)}…${health.oraclePublicKey.slice(-4)}`,
        );
        check(
            'and with the address this oracle reports results from',
            factory.oracleAddress.equals(Address.parse(health.oracleAddress)),
            factory.oracleAddress.toString(),
        );
    } else {
        log.detail('this one asks the oracle and the stand for nothing, so neither has to be up');
    }

    for (const actor of runner.actors) {
        log.detail(`${actor.name} ${actor.address.toString()} — ${Number(await actor.ton()) / 1e9} TON`);
    }
}

/**
 * The seats a scenario needs, refused up front if they are not there or cannot pay.
 *
 * Both failures are cheap to detect and expensive to hit later: a scenario that discovers its
 * third player has no gas discovers it after two people have paid into a pool, and the money is
 * then locked until `oracleDeadline` unwinds it.
 */
export async function seatsFor(runner: Runner, count: number, needsTon: bigint): Promise<Actor[]> {
    if (runner.actors.length < count) {
        throw new Error(
            `This scenario needs ${count} wallets and .env has ${runner.actors.length}. ` +
                `Add PLAYER${runner.actors.length}_MNEMONIC and fund it from the testnet faucet.`,
        );
    }

    const actors = runner.actors.slice(0, count);
    const balances = await Promise.all(actors.map((actor) => actor.ton()));

    const broke = actors.filter((_, index) => balances[index] < needsTon);
    if (broke.length > 0) {
        throw new Error(
            `${broke.map((actor) => actor.name).join(', ')} need at least ${Number(needsTon) / 1e9} TON each: ` +
                actors.map((actor, index) => `${actor.name} ${Number(balances[index]) / 1e9}`).join(', '),
        );
    }
    return actors;
}
