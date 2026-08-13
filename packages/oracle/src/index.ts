import 'dotenv/config';

import { assembleApp } from './assemble';
import { loadConfig } from './config';
import { createLogger } from './logger';

async function main(): Promise<void> {
    const logger = createLogger();
    const config = loadConfig();
    const { app, oraclePublicKey, oracleAddress } = await assembleApp(config, logger);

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
            watchIntervalMs: config.watcher.intervalMs,
        });
    });
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
