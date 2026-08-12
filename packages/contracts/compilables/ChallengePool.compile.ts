import { CompilerConfig } from '@ton/blueprint';

export const compile: CompilerConfig = {
    lang: 'tolk',
    entrypoint: 'contracts/pool/ChallengePool.tolk',
    withStackComments: true,
    withSrcLineComments: true,
};
