import { CompilerConfig } from '@ton/blueprint';

export const compile: CompilerConfig = {
    lang: 'tolk',
    entrypoint: 'contracts/testusdt/TestUsdtMaster.tolk',
    withStackComments: true,
    withSrcLineComments: true,
};
