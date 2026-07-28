import { Config } from '@ton/blueprint';

export const config: Config = {
    // keep *.compile.ts in compilables/ instead of mixing them into wrappers/
    separateCompilables: true,
    recursiveWrappers: true,
};
