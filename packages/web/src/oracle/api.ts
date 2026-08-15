import type { Address } from '@ton/core';

import { settings } from '../config';
import type { Language } from '../i18n';

/**
 * The calls the app makes to the oracle, and nothing else.
 *
 * A small set on purpose: binding an account — a challenge for the wallet to sign, then the
 * login itself — asking whether a wallet may enter a pool, asking for the signed permit that a
 * buy-in carries, and the two read-only lists the chain cannot answer: which pools exist, and
 * what everybody has scored so far.
 *
 * Those last two are conveniences and are treated as such everywhere they are used. The score a
 * pool pays by is the one in the contract, and the pool page reads it from there; a provisional
 * table only fills in the gap between the first game and the report, and a pool's own page works
 * with the oracle switched off.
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

/**
 * A refusal to let this wallet into this pool, in the reader's language.
 *
 * Separate from `describeOracleError` because a refusal is not a failure: the request succeeded and
 * the answer is no, with a code naming which of the pool's own rules was missed. English comes from
 * the oracle, which writes the numbers into the sentence — "Rating 1420 is below the pool's floor of
 * 1500" — and Russian comes from this table, which cannot.
 */
export function describeEligibilityRefusal(
    reason: string | undefined,
    message: string | undefined,
    language: Language,
): string {
    if (language !== 'ru') return message ?? 'The oracle refused this entry.';

    const reasons: Record<string, string> = {
        NOT_LINKED: 'Сначала привяжите аккаунт Lichess к этому кошельку.',
        ACCOUNT_CLOSED: 'Этот аккаунт Lichess закрыт.',
        TOS_VIOLATION: 'Аккаунт Lichess заблокирован за нарушение правил.',
        NO_RATING_FOR_PERF: 'Для выбранного режима у аккаунта нет рейтинга.',
        PROVISIONAL_RATING: 'Рейтинг в выбранном режиме ещё предварительный.',
        RATING_BELOW_MIN: 'Рейтинг ниже минимального значения этого пула.',
        RATING_ABOVE_MAX: 'Рейтинг выше максимального значения этого пула.',
        RATING_DROP_TOO_LARGE: 'Текущий рейтинг слишком сильно ниже ориентира за последние 90 дней.',
        POOL_NOT_IN_REGISTRATION: 'Пул больше не принимает участников.',
        REGISTRATION_CLOSED: 'Регистрация уже закрыта.',
        POOL_FULL: 'В пуле нет свободных мест.',
        NOT_WHITELISTED: 'Этого кошелька нет в белом списке.',
        ALREADY_JOINED: 'Этот кошелёк уже участвует в пуле.',
        LICHESS_ID_TAKEN: 'Этот аккаунт Lichess уже занимает место в пуле.',
        WRONG_ORACLE: 'Пул настроен на другой оракул.',
    };
    return (reason && reasons[reason]) || message || 'Оракул отклонил вход в пул.';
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

/**
 * How the oracle describes a pool: the same object in every answer that mentions one.
 *
 * Jetton amounts arrive as decimal strings because a pot does not fit in a JSON number, and the
 * phase arrives as a lowercase name rather than the numeric state — `oracle/view.ts` turns it
 * back into the `PoolPhase` the badge and the rest of the app already speak.
 */
export type OraclePool = {
    address: string;
    state: string;
    participantCount: number;
    maxParticipants: number;
    minParticipants: number;
    pot: string;
    buyIn: string;
    jettonMasterAddress: string;
    registrationDeadline: number;
    startsAt: number;
    endsAt: number;
    gameRules: {
        gameLimit: number;
        perfType: number;
        clockInitial: number;
        clockIncrement: number;
        minRating: number;
        maxRating: number;
        maxRatingDrop: number;
    };
    whitelistEnabled: boolean;
};

export type Eligibility = {
    allowed: boolean;
    reason?: string;
    message?: string;
    pool: OraclePool;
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

export type StandingsRow = {
    address: string;
    /** Null for a seat whose Lichess account the oracle cannot name; it still scores a zero. */
    username: string | null;
    /** Doubled, as everywhere: a win is 2 and a draw is 1. */
    points: number;
    countedGames: number;
    gamesSeen: number;
};

export type Standings = {
    pool: OraclePool;
    provisional: boolean;
    /** When the oracle last walked the games. The answer is cached, so this is not "now". */
    computedAt: number;
    totalPoints: number;
    standings: StandingsRow[];
};

/**
 * The provisional table, while the tournament is on.
 *
 * Null rather than a throw when there is no live table to show. `NO_LIVE_STANDINGS` is the answer
 * for a pool that has not started and for one the contract has already scored, and the client
 * does the same thing in both cases — reads the chain — so it is a state and not a failure. It
 * also happens by itself: a pool that finalizes between two polls answers 409 to the poll that
 * was already in flight, and a page must not grow an error banner because a tournament ended.
 */
export async function standings(pool: Address): Promise<Standings | null> {
    try {
        return await request<Standings>(`/pools/${pool.toString()}/standings`);
    } catch (error) {
        if (error instanceof OracleRequestError && error.code === 'NO_LIVE_STANDINGS') return null;
        throw error;
    }
}

export type ListedPool = OraclePool & {
    /** Finalized or cancelled: nothing will happen to it again. Listed anyway, as history. */
    settled: boolean;
    /** Anybody could enter right now — phase, clock and seats, none of it about a wallet. */
    open: boolean;
};

export type PoolListing = {
    /** When the oracle last read the chain for this list; it is cached for about a minute. */
    computedAt: number;
    pools: ListedPool[];
    /** Known pools the oracle could not read. Named rather than dropped; see the roadmap. */
    unreachable: string[];
};

/**
 * Every pool this oracle knows about.
 *
 * Asked without `?open=1` on purpose. Each row carries the same `open` flag the filter uses, so
 * one answer serves both the whole list and the joinable part of it, and a reader who unticks the
 * box does not spend a request — nor wait out the list's TTL to see a pool that just closed.
 */
export const pools = () => request<PoolListing>('/pools');
