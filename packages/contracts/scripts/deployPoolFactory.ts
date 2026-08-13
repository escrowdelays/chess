import { Address, toNano } from '@ton/core';
import { compile, NetworkProvider } from '@ton/blueprint';
import { mnemonicToPrivateKey } from '@ton/crypto';

import { PoolFactory } from '../wrappers/PoolFactory';

/**
 * Deploys the factory that every Challenge Pool is created from.
 *
 * The three inputs are asked for rather than hardcoded, because getting any of them wrong is
 * expensive: the jetton master pins the currency all pools will settle in, and the oracle
 * address and key are what results and pool entry permits are checked against. Take both from
 * `GET /health` of a running oracle rather than deriving them by hand — a mismatch surfaces
 * only when a pool refuses its score and cancels on `oracleDeadline`.
 *
 * They can also be passed positionally, which is what makes the deployment reproducible:
 *
 *   blueprint run deployPoolFactory --testnet --mnemonic <jettonMaster> <oracleAddress> <key>
 */
export async function run(provider: NetworkProvider, args: string[] = []) {
    const ui = provider.ui();
    const admin = provider.sender().address!;

    const poolCode = await compile('ChallengePool');
    const factoryCode = await compile('PoolFactory');

    const jettonMasterAddress = Address.parse(
        args[0] ?? (await ui.input('Jetton master address (the tUSDT master from deployTestUsdt)')),
    );

    const oracleAddress = Address.parse(args[1] ?? (await ui.input('Oracle wallet address (reports results on chain)')));
    const oraclePublicKey = await resolveOraclePublicKey(
        args[2] ?? (await ui.input('Oracle public key (the oraclePublicKey of GET /health) or its 24-word mnemonic')),
    );

    // Testnet keeps this at zero so a demo does not take three days. A mainnet deployment
    // must use 72 hours: Lichess asks for that much before paying out on a result its
    // cheat detection may still revise.
    const isTestnet = provider.network() !== 'mainnet';
    const minQuarantinePeriod = isTestnet ? 0 : 72 * 3600;

    const factory = provider.open(
        PoolFactory.createFromConfig(
            {
                adminAddress: admin,
                jettonMasterAddress,
                minQuarantinePeriod,
                oracle: {
                    oracleAddress,
                    oraclePublicKey: BigInt('0x' + oraclePublicKey.toString('hex')),
                },
                poolCode,
            },
            factoryCode,
        ),
    );

    await factory.sendDeploy(provider.sender(), toNano('0.1'));
    await provider.waitForDeploy(factory.address);

    ui.write(`PoolFactory deployed at: ${factory.address.toString()}`);
    ui.write(`Admin: ${admin.toString()}`);
    ui.write(`Jetton master: ${jettonMasterAddress.toString()}`);
    ui.write(`Oracle: ${oracleAddress.toString()}`);
    ui.write(`Oracle public key: ${oraclePublicKey.toString('hex')}`);
    ui.write(`Minimum quarantine: ${minQuarantinePeriod} seconds`);
}

/**
 * The factory stores the key, not the mnemonic, so the hex form is what this really wants —
 * and it is what the oracle publishes. The mnemonic is still accepted so that a deployment
 * done before the oracle is reachable is not blocked, but it should be the exception: a secret
 * passed on a command line ends up in shell history and in the process list.
 */
async function resolveOraclePublicKey(input: string): Promise<Buffer> {
    const trimmed = input.trim();
    if (/^(0x)?[0-9a-f]{64}$/i.test(trimmed)) {
        return Buffer.from(trimmed.replace(/^0x/, ''), 'hex');
    }

    const words = trimmed.split(/\s+/).filter((word) => word.length > 0);
    if (words.length !== 24) {
        throw new Error(
            `Expected a 64-character hex public key or a 24-word mnemonic, got ${words.length} word(s)`,
        );
    }
    return (await mnemonicToPrivateKey(words)).publicKey;
}
