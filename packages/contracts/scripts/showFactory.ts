import { Address } from '@ton/core';
import { NetworkProvider } from '@ton/blueprint';

import { PoolFactory } from '../wrappers/PoolFactory';

/**
 * Prints what a deployed factory actually holds.
 *
 * Worth having as its own script rather than a one-off: the oracle address and key are typed in
 * by hand at deploy time, and a mistake in either is invisible until a pool refuses the score
 * and cancels on `oracleDeadline`. Comparing this output with `GET /health` of the oracle takes
 * seconds and is the only check that closes that gap before anyone pays a buy-in.
 */
export async function run(provider: NetworkProvider, args: string[] = []) {
    const ui = provider.ui();
    const address = Address.parse(args[0] ?? (await ui.input('PoolFactory address')));
    const factory = provider.open(PoolFactory.createFromAddress(address));

    const data = await factory.getFactoryData();

    ui.write(`Factory:            ${address.toString()}`);
    ui.write(`Admin:              ${data.adminAddress.toString()}`);
    ui.write(`Jetton master:      ${data.jettonMasterAddress.toString()}`);
    ui.write(`Pools created:      ${data.poolsCreated}`);
    ui.write(`Min quarantine:     ${data.minQuarantinePeriod} seconds`);
    ui.write(`Oracle address:     ${data.oracleAddress.toString()}`);
    // Padded back to 64 characters: the getter returns an integer, so a key that happens to
    // start with a zero byte would otherwise print one character short and look like a mismatch.
    ui.write(`Oracle public key:  ${data.oraclePublicKey.toString(16).padStart(64, '0')}`);
    ui.write(`Pool code hash:     ${data.poolCode.hash().toString('hex')}`);
}
