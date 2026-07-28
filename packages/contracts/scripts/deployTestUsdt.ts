import { toNano } from '@ton/core';
import { compile, NetworkProvider } from '@ton/blueprint';

import { TestUsdtMaster } from '../wrappers/TestUsdtMaster';
import { buildOnchainMetadata } from '../wrappers/jetton-content';

export async function run(provider: NetworkProvider) {
    const walletCode = await compile('TestUsdtWallet');
    const masterCode = await compile('TestUsdtMaster');

    const admin = provider.sender().address!;

    const master = provider.open(
        TestUsdtMaster.createFromConfig(
            {
                totalSupply: 0n,
                adminAddress: admin,
                content: buildOnchainMetadata({
                    name: 'ChessCrow Test USD',
                    symbol: 'tUSDT',
                    decimals: 6,
                    description: 'Testnet stand-in for USDT on TON. Has no value.',
                }),
                jettonWalletCode: walletCode,
            },
            masterCode,
        ),
    );

    await master.sendDeploy(provider.sender(), toNano('0.1'));
    await provider.waitForDeploy(master.address);

    provider.ui().write(`TestUsdtMaster deployed at: ${master.address.toString()}`);
    provider.ui().write(`Admin: ${admin.toString()}`);
    provider.ui().write(`Claim test tokens with: npx blueprint run faucet ${master.address.toString()}`);
}
