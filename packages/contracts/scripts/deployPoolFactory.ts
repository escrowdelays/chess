import { Address, toNano } from '@ton/core';
import { compile, NetworkProvider } from '@ton/blueprint';
import { mnemonicToPrivateKey } from '@ton/crypto';

import { PoolFactory } from '../wrappers/PoolFactory';

/**
 * Deploys the factory that every Challenge Pool is created from.
 *
 * Two inputs are asked for rather than hardcoded, because getting either wrong is
 * expensive: the jetton master pins the currency all pools will settle in, and the oracle
 * key is what pool entry permits are checked against.
 */
export async function run(provider: NetworkProvider) {
    const ui = provider.ui();
    const admin = provider.sender().address!;

    const poolCode = await compile('ChallengePool');
    const factoryCode = await compile('PoolFactory');

    const jettonMasterAddress = Address.parse(
        await ui.input('Jetton master address (the tUSDT master from deployTestUsdt)'),
    );

    const oracleAddress = Address.parse(await ui.input('Oracle wallet address (reports results on chain)'));
    const oracleMnemonic = await ui.input('Oracle mnemonic (24 words, used only to derive its public key)');
    const oracleKeys = await mnemonicToPrivateKey(oracleMnemonic.trim().split(/\s+/));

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
                    oraclePublicKey: BigInt('0x' + oracleKeys.publicKey.toString('hex')),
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
    ui.write(`Minimum quarantine: ${minQuarantinePeriod} seconds`);
}
