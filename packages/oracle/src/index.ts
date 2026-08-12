import 'dotenv/config';

import { assembleApp } from './assemble';
import { loadConfig } from './config';
import { createLogger } from './logger';

async function main(): Promise<void> {
    const logger = createLogger();
    const config = loadConfig();
    const { app, oraclePublicKey } = await assembleApp(config, logger);

    app.listen(config.port, () => {
        logger.info('oracle listening', {
            port: config.port,
            publicUrl: config.publicUrl,
            redirectUri: config.lichess.redirectUri,
            ton: config.ton.endpoint,
            // Printed on purpose: a pool created with any other key will refuse permits from
            // this instance, and that mismatch is otherwise only visible as a refunded buy-in.
            oraclePublicKey: oraclePublicKey.toString('hex'),
        });
    });
}

main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exit(1);
});
