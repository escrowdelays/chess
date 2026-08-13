import path from 'node:path';

import { Address } from '@ton/core';
import { mnemonicToPrivateKey, type KeyPair } from '@ton/crypto';
import { config as loadDotenv } from 'dotenv';

/**
 * Everything a run depends on, resolved before it starts.
 *
 * A run spends real testnet TON and takes minutes of wall clock, and its expensive failures are
 * the ones that surface halfway through — a stand that was never started, a seat with no gas to
 * claim with. So nothing here is looked up lazily: whatever is missing is missing while the
 * only thing that has happened is that a process started.
 */

export type ActorConfig = {
    /** How the logs refer to this wallet; also which `PLAYERn_MNEMONIC` it came from. */
    name: string;
    keys: KeyPair;
};

export type RunnerConfig = {
    factory: Address;
    endpoint: string;
    apiKey?: string;
    oracleUrl: string;
    oracleAdminToken?: string;
    standUrl: string;
    /** The creator first; a scenario takes as many as it needs and no more. */
    actors: ActorConfig[];
};

export async function readConfig(): Promise<RunnerConfig> {
    loadDotenv({ path: path.resolve(__dirname, '..', '.env'), quiet: true });

    const actors: ActorConfig[] = [await actorFrom('creator', 'WALLET_MNEMONIC')];
    for (let index = 1; process.env[`PLAYER${index}_MNEMONIC`]; index++) {
        actors.push(await actorFrom(`player${index}`, `PLAYER${index}_MNEMONIC`));
    }

    return {
        factory: Address.parse(required('FACTORY_ADDRESS')),
        endpoint: process.env.TON_ENDPOINT ?? 'https://testnet.toncenter.com/api/v2/jsonRPC',
        apiKey: process.env.TON_API_KEY || undefined,
        oracleUrl: trimSlash(process.env.ORACLE_URL ?? 'http://localhost:8787'),
        oracleAdminToken: process.env.ORACLE_ADMIN_TOKEN || undefined,
        // Refused rather than defaulted to lichess.org. Against the real site every game in a
        // pool has to be played by a person, and a runner pointed there would create a pool,
        // pay into it and then score everybody zero.
        standUrl: trimSlash(required('STAND_URL')),
        actors,
    };
}

async function actorFrom(name: string, variable: string): Promise<ActorConfig> {
    const words = required(variable).trim().split(/\s+/);
    if (words.length !== 24) {
        throw new Error(`${variable} should be 24 words, got ${words.length}`);
    }
    return { name, keys: await mnemonicToPrivateKey(words) };
}

function required(variable: string): string {
    const value = process.env[variable];
    if (!value) {
        throw new Error(`${variable} is not set in packages/contracts/.env — see .env.example`);
    }
    return value;
}

const trimSlash = (url: string): string => url.replace(/\/+$/, '');
