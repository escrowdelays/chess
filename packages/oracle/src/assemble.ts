import { mnemonicToPrivateKey } from '@ton/crypto';
import { TonClient } from '@ton/ton';
import type { Express } from 'express';

import { TonPoolReader } from './chain/pool-reader';
import { TonPoolWriter } from './chain/pool-writer';
import type { OracleConfig } from './config';
import { HttpLichessClient } from './lichess/http-client';
import { RateLimitedFetcher, realSleep } from './lichess/rate-limit';
import { LinkingService } from './links/service';
import { FileLinkStore } from './links/store';
import { buildApp } from './http/app';
import { createLogger, type Logger } from './logger';
import { FileSeatLedger } from './permits/ledger';
import { PermitService } from './permits/service';
import { PoolDirectory } from './pools/directory';
import { ScoringService } from './scoring/service';
import { PoolWatcher } from './scoring/watcher';

export type AssembledOracle = {
    app: Express;
    oraclePublicKey: Buffer;
    /** Pools must name this address as their oracle, or nothing this service sends will land. */
    oracleAddress: string;
    watcher: PoolWatcher;
};

/**
 * Wires the service together from real implementations.
 *
 * Every collaborator is an interface with a stub in the test suite, and this is the only file
 * that knows which concrete one is used in production — which is what lets the tests cover the
 * rating rules, the scoring rules and the API without touching Lichess or the chain.
 */
export async function assembleApp(
    config: OracleConfig,
    logger: Logger = createLogger(),
): Promise<AssembledOracle> {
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
    const ledger = await FileSeatLedger.open(config.seatLedgerPath);
    const nowSeconds = () => Math.floor(Date.now() / 1000);

    const linking = new LinkingService(
        { store, lichess, now: nowSeconds },
        {
            lichessBaseUrl: config.lichess.baseUrl,
            clientId: config.lichess.clientId,
            redirectUri: config.lichess.redirectUri,
            sessionTtlSeconds: config.oauthSessionTtlSeconds,
            proof: config.proof,
        },
    );

    const client = new TonClient({ endpoint: config.ton.endpoint, apiKey: config.ton.apiKey });
    const reader = new TonPoolReader(client);
    const writer = new TonPoolWriter(client, oracleKeys, config.writer);

    const permits = new PermitService(
        { reader, links: linking, lichess, now: nowSeconds, oracleKeys, ledger },
        { ttlSeconds: config.permitTtlSeconds, anchorOptions: config.anchor },
    );

    const scoring = new ScoringService(
        { reader, writer, links: store, ledger, lichess, now: nowSeconds, sleep: realSleep, logger },
        config.scoring,
    );

    const pools = new PoolDirectory(
        { reader, ledger, now: nowSeconds, logger },
        // The same `WATCH_POOLS` the watcher gets: a pool worth scoring is a pool worth listing.
        { ttlSeconds: config.poolList.ttlSeconds, extraPools: config.watcher.pools },
    );

    const watcher = new PoolWatcher(
        { reader, scoring, ledger, now: nowSeconds, logger },
        {
            intervalMs: config.watcher.intervalMs || 60_000,
            extraPools: config.watcher.pools,
            finalizeGraceSeconds: config.watcher.finalizeGraceSeconds,
        },
    );
    if (config.watcher.intervalMs > 0) {
        watcher.start();
    }

    const app = buildApp({
        linking,
        permits,
        scoring,
        pools,
        oraclePublicKey: oracleKeys.publicKey,
        oracleWalletAddress: writer.address,
        tonProofDomains: config.proof.allowedDomains,
        logger,
        webAppUrl: config.webAppUrl,
        corsOrigins: config.corsOrigins,
        requestsPerMinute: config.requestsPerMinute,
        adminToken: config.adminToken,
    });

    return {
        app,
        oraclePublicKey: oracleKeys.publicKey,
        oracleAddress: writer.address.toString(),
        watcher,
    };
}
