import 'dotenv/config';

import { assembleApp } from './assemble';
import { loadConfig } from './config';
import { createLogger } from './logger';

async function main(): Promise<void> {
    const logger = createLogger();
    const config = loadConfig();
    const { app, oraclePublicKey, oracleAddress } = await assembleApp(config, logger);

    // Refusing every binding is a working configuration as far as this process is concerned, and
    // it looks to a player like the wallet is at fault. Said once, at startup, where it is fixable.
    if (config.proof.allowedDomains.length === 0) {
        logger.warn('no ton_proof domains configured, so no wallet can bind a Lichess account', {
            fix: 'set WEB_APP_URL, CORS_ORIGINS or TON_PROOF_DOMAINS',
        });
    }

    app.listen(config.port, () => {
        logger.info('oracle listening', {
            port: config.port,
            publicUrl: config.publicUrl,
            redirectUri: config.lichess.redirectUri,
            ton: config.ton.endpoint,
            // Both printed on purpose: a pool created with any other key refuses permits from
            // this instance, and one created with any other address refuses its score. Either
            // mismatch is otherwise only visible as a refunded buy-in or a cancelled pool.
            oraclePublicKey: oraclePublicKey.toString('hex'),
            oracleAddress,
            tonProofDomains: config.proof.allowedDomains,
            watchIntervalMs: config.watcher.intervalMs,
            // A pool that sits finished-but-locked for an hour looks like a stuck oracle, so
            // the number that makes it do that is said out loud where it was chosen.
            finalizeGraceSeconds: config.watcher.finalizeGraceSeconds,
        });
    });
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
