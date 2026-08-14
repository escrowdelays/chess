import type { Address } from '@ton/core';

import { settings } from '../config';
import type { Language } from '../i18n';

/**
 * The calls the app makes to the oracle, and nothing else.
 *
 * A small set on purpose: binding an account — a challenge for the wallet to sign, then the
 * login itself — asking whether a wallet may enter a pool, and asking for the signed permit that
 * a buy-in carries. The score is read from the contract instead: the oracle's scoring endpoints
 * re-stream every participant's games to answer and are behind an admin token for that reason.
 */

export type OracleFailure = {
    /** A machine-readable code from packages/oracle/src/errors.ts, e.g. RATING_DROP_TOO_LARGE. */
    error: string;
    message: string;
    details?: Record<string, unknown>;
};

export class OracleRequestError extends Error {
    constructor(
        readonly code: string,
        message: string,
        readonly status: number,
        readonly details?: Record<string, unknown>,
    ) {
        super(message);
        this.name = 'OracleRequestError';
    }
}

export function describeOracleError(error: unknown, language: Language = 'en'): string {
    if (language !== 'ru') return error instanceof Error ? error.message : String(error);
    if (!(error instanceof OracleRequestError)) return error instanceof Error ? error.message : String(error);

    const messages: Record<string, string> = {
        ORACLE_UNREACHABLE: `Не удалось связаться с оракулом по адресу ${settings().oracleUrl}. Проверьте, запущен ли он и разрешён ли origin приложения.`,
        TOO_MANY_REQUESTS: 'Слишком много запросов. Подождите немного и попробуйте снова.',
        LICHESS_UNAVAILABLE: 'Lichess сейчас недоступен. Попробуйте позже.',
        LICHESS_RATE_LIMITED: 'Lichess временно ограничил запросы. Попробуйте позже.',
        CHAIN_UNAVAILABLE: 'Оракулу не удалось прочитать блокчейн. Попробуйте позже.',
        NOT_LINKED: 'К этому кошельку не привязан аккаунт Lichess.',
        OAUTH_DENIED: 'Вход через Lichess был отменён.',
        OAUTH_FAILED: 'Не удалось завершить вход через Lichess.',
        WRONG_ORACLE: 'Этот пул настроен на другой оракул.',
        TON_PROOF_INVALID: 'Подпись кошелька не подошла к этому адресу. Переподключите кошелёк и повторите привязку.',
        TON_PROOF_EXPIRED: 'Подпись кошелька устарела. Переподключите кошелёк и повторите привязку.',
        UNKNOWN_CHALLENGE: 'Оракул не знает этот запрос подписи или уже принял его. Переподключите кошелёк.',
    };
    return messages[error.code] ?? error.message;
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
    const url = `${settings().oracleUrl}${path}`;

    let response: Response;
    try {
        response = await fetch(url, {
            ...init,
            headers: { 'content-type': 'application/json', ...(init?.headers ?? {}) },
        });
    } catch {
        // A browser will not say why a cross-origin request failed, so the message names the
        // two things that are actually wrong when it does.
        throw new OracleRequestError(
            'ORACLE_UNREACHABLE',
            `Cannot reach the oracle at ${settings().oracleUrl}. Is it running, and does it allow this origin?`,
            0,
        );
    }

    const body = (await response.json().catch(() => null)) as unknown;
    if (!response.ok) {
        const failure = (body ?? {}) as Partial<OracleFailure>;
        throw new OracleRequestError(
            failure.error ?? 'ORACLE_ERROR',
            failure.message ?? `The oracle answered ${response.status}`,
            response.status,
            failure.details,
        );
    }
    return body as T;
}

export type Health = {
    status: string;
    oraclePublicKey: string;
    oracleAddress: string;
    /** Domains this oracle accepts a wallet signature for; the app's own host must be among them. */
    tonProofDomains?: string[];
};

export const health = () => request<Health>('/health');

export type LinkChallenge = {
    /** Handed to the wallet to sign at connect time. Single use. */
    payload: string;
    expiresAt: number;
};

export const linkChallenge = () => request<LinkChallenge>('/links/challenge', { method: 'POST' });

/** A `ton_proof` as TON Connect hands it back, with the two address fields it needs folded in. */
export type WalletProof = {
    timestamp: number;
    domain: { lengthBytes: number; value: string };
    signature: string;
    payload: string;
    stateInit: string;
    publicKey?: string;
};

export type StartedLink = {
    /** Where to send the browser; the PKCE verifier stays with the oracle. */
    authorizationUrl: string;
    state: string;
    expiresAt: number;
};

export const startLink = (tonAddress: Address, proof: WalletProof, usernameHint?: string) =>
    request<StartedLink>('/links/start', {
        method: 'POST',
        body: JSON.stringify({
            tonAddress: tonAddress.toString(),
            proof,
            ...(usernameHint ? { usernameHint } : {}),
        }),
    });

export type AccountLink = {
    tonAddress: string;
    lichessId: string;
    username: string;
    linkedAt: number;
};

/** Null rather than a throw for NOT_LINKED: no account bound yet is the normal first state. */
export async function linkOf(tonAddress: Address): Promise<AccountLink | null> {
    try {
        return await request<AccountLink>(`/links/${tonAddress.toString()}`);
    } catch (error) {
        if (error instanceof OracleRequestError && error.code === 'NOT_LINKED') return null;
        throw error;
    }
}

export type Eligibility = {
    allowed: boolean;
    reason?: string;
    message?: string;
    pool: {
        address: string;
        state: string;
        participantCount: number;
        maxParticipants: number;
        minParticipants: number;
        buyIn: string;
        jettonMasterAddress: string;
        registrationDeadline: number;
        startsAt: number;
        endsAt: number;
        whitelistEnabled: boolean;
    };
    lichess: { id: string; username: string } | null;
    rating: { perf: string; current: number; reference: number | null; gamesPlayed: number } | null;
};

export const eligibility = (pool: Address, tonAddress: Address) =>
    request<Eligibility>(`/pools/${pool.toString()}/eligibility/${tonAddress.toString()}`);

export type IssuedPermit = {
    /** Base64 BOC of the forward payload that turns a jetton transfer into a join. */
    payload: string;
    validUntil: number;
    poolAddress: string;
    playerAddress: string;
    lichessId: string;
    username: string;
    currentRating: number;
    referenceRating: number | null;
    buyIn: string;
    jettonMasterAddress: string;
};

export const requestPermit = (pool: Address, tonAddress: Address) =>
    request<IssuedPermit>('/permits', {
        method: 'POST',
        body: JSON.stringify({ poolAddress: pool.toString(), tonAddress: tonAddress.toString() }),
    });
