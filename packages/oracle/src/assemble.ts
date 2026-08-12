import { mnemonicToPrivateKey } from '@ton/crypto';
import { TonClient } from '@ton/ton';
import type { Express } from 'express';

import { TonPoolReader } from './chain/pool-reader';
import type { OracleConfig } from './config';
import { HttpLichessClient } from './lichess/http-client';
import { RateLimitedFetcher, realSleep } from './lichess/rate-limit';
import { LinkingService } from './links/service';
import { FileLinkStore } from './links/store';
import { buildApp } from './http/app';
import { createLogger, type Logger } from './logger';
import { PermitService } from './permits/service';

/**
 * Wires the service together from real implementations.
 *
 * Every collaborator is an interface with a stub in the test suite, and this is the only file
 * that knows which concrete one is used in production — which is what lets the tests cover the
 * rating rules and the API without touching Lichess or the chain.
 */
export async function assembleApp(
    config: OracleConfig,
    logger: Logger = createLogger(),
): Promise<{ app: Express; oraclePublicKey: Buffer }> {
    const oracleKeys = await mnemonicToPrivateKey(config.oracleMnemonic);

    const fetcher = new RateLimitedFetcher(
        {
            fetch: (url, init) => fetch(url, init),
            sleep: realSleep,
            now: Date.now,
        },
        {
            minIntervalMs: config.lichess.minIntervalMs,
            maxRetries: config.lichess.maxRetries,
            defaultCooldownMs: config.lichess.cooldownMs,
        },
    );

    const lichess = new HttpLichessClient(config.lichess.baseUrl, fetcher);
    const store = await FileLinkStore.open(config.linkStorePath);
    const nowSeconds = () => Math.floor(Date.now() / 1000);

    const linking = new LinkingService(
        { store, lichess, now: nowSeconds },
        {
            lichessBaseUrl: config.lichess.baseUrl,
            clientId: config.lichess.clientId,
            redirectUri: config.lichess.redirectUri,
            sessionTtlSeconds: config.oauthSessionTtlSeconds,
        },
    );

    const reader = new TonPoolReader(new TonClient({ endpoint: config.ton.endpoint, apiKey: config.ton.apiKey }));

    const permits = new PermitService(
        { reader, links: linking, lichess, now: nowSeconds, oracleKeys },
        { ttlSeconds: config.permitTtlSeconds, anchorOptions: config.anchor },
    );

    const app = buildApp({
        linking,
        permits,
        oraclePublicKey: oracleKeys.publicKey,
        logger,
        webAppUrl: config.webAppUrl,
        requestsPerMinute: config.requestsPerMinute,
    });

    return { app, oraclePublicKey: oracleKeys.publicKey };
}
