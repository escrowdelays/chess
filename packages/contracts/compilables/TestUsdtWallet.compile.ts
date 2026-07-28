import { CompilerConfig } from '@ton/blueprint';

export const compile: CompilerConfig = {
    lang: 'tolk',
    entrypoint: 'contracts/testusdt/TestUsdtWallet.tolk',
    withStackComments: true,
    withSrcLineComments: true,
};
