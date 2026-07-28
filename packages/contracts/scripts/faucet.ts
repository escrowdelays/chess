import { Address, toNano } from '@ton/core';
import { NetworkProvider } from '@ton/blueprint';

import { TestUsdtMaster } from '../wrappers/TestUsdtMaster';
import { TestUsdtWallet } from '../wrappers/TestUsdtWallet';

export async function run(provider: NetworkProvider, args: string[]) {
    const ui = provider.ui();

    const rawAddress = args.length > 0 ? args[0] : await ui.input('TestUsdtMaster address');
    const master = provider.open(TestUsdtMaster.createFromAddress(Address.parse(rawAddress)));

    const owner = provider.sender().address!;
    const walletAddress = await master.getWalletAddress(owner);

    await master.sendFaucet(provider.sender(), { value: toNano('0.1') });

    ui.write(`Faucet requested for ${owner.toString()}`);
    ui.write(`Your jetton wallet: ${walletAddress.toString()}`);

    // the mint travels master -> jetton wallet, so the balance is not readable immediately
    await provider.waitForDeploy(walletAddress);

    const wallet = provider.open(TestUsdtWallet.createFromAddress(walletAddress));
    ui.write(`Balance: ${await wallet.getBalance()} (6 decimals)`);
}
