import { CompilerConfig } from '@ton/blueprint';

export const compile: CompilerConfig = {
    lang: 'tolk',
    entrypoint: 'contracts/pool/PoolFactory.tolk',
    withStackComments: true,
    withSrcLineComments: true,
};
