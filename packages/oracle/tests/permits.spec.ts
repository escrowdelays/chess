import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Address, Cell } from '@ton/core';
import { keyPairFromSeed, signVerify } from '@ton/crypto';

import { PoolState } from '../src/chain/contract-wrappers';
import { ErrorCode } from '../src/errors';
import { LinkingService } from '../src/links/service';
import { MemoryLinkStore } from '../src/links/store';
import { FileSeatLedger, MemorySeatLedger, type SeatRecord } from '../src/permits/ledger';
import { lichessIdHash } from '../src/permits/lichess-id';
import { PermitService } from '../src/permits/service';
import { DAY_SECONDS } from '../src/rating/anchor';
import { blitzUser, historyEntry, StubLichessClient } from './helpers/lichess';
import { addressOf, poolSnapshot, StubPoolReader, type PoolConfigInput } from './helpers/pool';
import { PROOF_RULES } from './helpers/wallet';

const oracleKeys = keyPairFromSeed(Buffer.alloc(32, 7));
const strangerKeys = keyPairFromSeed(Buffer.alloc(32, 8));
const oracleKeyAsInt = BigInt(`0x${oracleKeys.publicKey.toString('hex')}`);

const NOW = 1_800_000_000;
const REGISTRATION_DEADLINE = NOW + 3600;
const PLAYER = addressOf(1);
const POOL = addressOf(7);

const scheduleOf = (overrides: Partial<PoolConfigInput> = {}): PoolConfigInput => ({
    oraclePublicKey: oracleKeyAsInt,
    registrationDeadline: REGISTRATION_DEADLINE,
    startsAt: REGISTRATION_DEADLINE,
    endsAt: REGISTRATION_DEADLINE + 7200,
    ...overrides,
});

/** The player's Lichess side: 1500 blitz, steady for a quarter, well inside the corridor. */
const steadyPlayer = () => ({
    user: blitzUser({ id: 'alice', rating: 1500 }),
    history: [historyEntry('Blitz', [[NOW - 80 * DAY_SECONDS, 1520]])],
});

type SetupOptions = {
    config?: Partial<PoolConfigInput>;
    state?: number;
    participants?: { address: Address; lichessId: string }[];
    linked?: { address: Address; lichessId: string } | null;
    now?: number;
};

function setup(options: SetupOptions = {}) {
    const reader = new StubPoolReader();
    const lichess = new StubLichessClient();
    const now = () => options.now ?? NOW;

    const pool = reader.add(
        poolSnapshot({
            address: POOL,
            state: options.state ?? PoolState.REGISTRATION,
            config: scheduleOf(options.config),
            participants: options.participants,
        }),
    );

    const linked = options.linked === undefined ? { address: PLAYER, lichessId: 'alice' } : options.linked;
    const store = new MemoryLinkStore(
        linked
            ? [
                  {
                      tonAddress: linked.address.toRawString(),
                      lichessId: linked.lichessId,
                      username: linked.lichessId,
                      linkedAt: NOW - 60,
                  },
              ]
            : [],
    );

    const { user, history } = steadyPlayer();
    lichess.addUser(user, history);

    const links = new LinkingService(
        { store, lichess, now },
        {
            lichessBaseUrl: 'https://lichess.org',
            clientId: 'chesscrow-oracle',
            redirectUri: 'http://localhost:8787/auth/lichess/callback',
            sessionTtlSeconds: 600,
            proof: PROOF_RULES,
        },
    );

    const ledger = new MemorySeatLedger();
    const permits = new PermitService(
        { reader, links, lichess, now, oracleKeys, ledger },
        { ttlSeconds: 900 },
    );

    return { permits, lichess, store, reader, pool, ledger };
}

/** Reads the forward payload exactly the way ChallengePool.tolk reads it. */
function openPayload(base64: string) {
    const payload = Cell.fromBase64(base64).beginParse();
    const opcode = payload.loadUint(32);
    const signed = payload.loadRef().beginParse();
    const signature = signed.loadBuffer(64);
    const permitCell = signed.loadRef();
    const permit = permitCell.beginParse();

    return {
        opcode,
        signature,
        permitCell,
        poolAddress: permit.loadAddress(),
        playerAddress: permit.loadAddress(),
        lichessIdHash: permit.loadUintBig(256),
        validUntil: permit.loadUint(32),
    };
}

describe('issuing a permit', () => {
    it('signs a permit the pool will accept', async () => {
        const { permits } = setup();

        const issued = await permits.issue({ tonAddress: PLAYER, poolAddress: POOL });
        const payload = openPayload(issued.payload);

        expect(payload.opcode).toBe(0x6a6f696e);
        expect(signVerify(payload.permitCell.hash(), payload.signature, oracleKeys.publicKey)).toBe(true);
        expect(signVerify(payload.permitCell.hash(), payload.signature, strangerKeys.publicKey)).toBe(false);
    });

    it('binds the permit to one pool, one wallet and one Lichess account', async () => {
        const { permits } = setup();

        const payload = openPayload((await permits.issue({ tonAddress: PLAYER, poolAddress: POOL })).payload);

        expect(payload.poolAddress.equals(POOL)).toBe(true);
        expect(payload.playerAddress.equals(PLAYER)).toBe(true);
        expect(payload.lichessIdHash).toBe(lichessIdHash('alice'));
    });

    it('expires the permit, and never later than registration closes', async () => {
        const roomy = setup();
        const closingSoon = setup({ config: { registrationDeadline: NOW + 60, startsAt: NOW + 60, endsAt: NOW + 7200 } });

        const usual = await roomy.permits.issue({ tonAddress: PLAYER, poolAddress: POOL });
        const capped = await closingSoon.permits.issue({ tonAddress: PLAYER, poolAddress: POOL });

        expect(usual.validUntil).toBe(NOW + 900);
        // A permit outliving registration would be a rating check that outlives its own pool.
        expect(capped.validUntil).toBe(NOW + 60);
    });

    it('reports what the client needs to build the transfer', async () => {
        const { permits } = setup({ config: { buyIn: 123_000_000n } });

        const issued = await permits.issue({ tonAddress: PLAYER, poolAddress: POOL });

        expect(issued).toMatchObject({
            buyIn: '123000000',
            lichessId: 'alice',
            currentRating: 1500,
            referenceRating: 1520,
        });
    });

    it('refuses to sign for a pool that trusts a different oracle key', async () => {
        const { permits } = setup({
            config: { oraclePublicKey: BigInt(`0x${strangerKeys.publicKey.toString('hex')}`) },
        });

        await expect(permits.issue({ tonAddress: PLAYER, poolAddress: POOL })).rejects.toMatchObject({
            code: ErrorCode.WRONG_ORACLE,
        });
    });

    it('turns down a wallet with no Lichess account bound to it', async () => {
        const { permits } = setup({ linked: null });

        await expect(permits.issue({ tonAddress: PLAYER, poolAddress: POOL })).rejects.toMatchObject({
            code: ErrorCode.NOT_LINKED,
        });
    });

    it('carries the rating that caused the refusal, so the player is told what to fix', async () => {
        const { permits, lichess } = setup();
        lichess.addUser(blitzUser({ id: 'alice', rating: 1150 }), [
            historyEntry('Blitz', [[NOW - 80 * DAY_SECONDS, 1150]]),
        ]);

        await expect(permits.issue({ tonAddress: PLAYER, poolAddress: POOL })).rejects.toMatchObject({
            code: ErrorCode.RATING_BELOW_MIN,
            details: { currentRating: 1150 },
        });
    });
});

describe('the pool checks a permit request repeats', () => {
    const cases: [string, SetupOptions, string][] = [
        ['the pool has already started', { state: PoolState.RUNNING }, ErrorCode.POOL_NOT_IN_REGISTRATION],
        ['registration has closed', { now: REGISTRATION_DEADLINE }, ErrorCode.REGISTRATION_CLOSED],
        [
            'the pool is full',
            {
                config: { maxParticipants: 2 },
                participants: [
                    { address: addressOf(4), lichessId: 'bob' },
                    { address: addressOf(5), lichessId: 'carol' },
                ],
            },
            ErrorCode.POOL_FULL,
        ],
        ['the wallet is not on the whitelist', { config: { whitelist: [addressOf(4)] } }, ErrorCode.NOT_WHITELISTED],
        [
            'the wallet has already joined',
            { participants: [{ address: PLAYER, lichessId: 'alice' }] },
            ErrorCode.ALREADY_JOINED,
        ],
        [
            'another wallet already holds the seat for that Lichess account',
            { participants: [{ address: addressOf(4), lichessId: 'alice' }] },
            ErrorCode.LICHESS_ID_TAKEN,
        ],
    ];

    it.each(cases)('refuses when %s', async (_name, options, code) => {
        const { permits } = setup(options);

        await expect(permits.issue({ tonAddress: PLAYER, poolAddress: POOL })).rejects.toMatchObject({ code });
    });

    it('admits a whitelisted wallet', async () => {
        const { permits } = setup({ config: { whitelist: [PLAYER, addressOf(4)] } });

        await expect(permits.issue({ tonAddress: PLAYER, poolAddress: POOL })).resolves.toMatchObject({
            lichessId: 'alice',
        });
    });

    it('does not spend Lichess requests on a pool that already rules the player out', async () => {
        // Rate limiting by Lichess is the one failure this service cannot recover from on its
        // own, so questions with a known answer must not cost an upstream call.
        const { permits, lichess } = setup({ state: PoolState.FINALIZED });

        await expect(permits.issue({ tonAddress: PLAYER, poolAddress: POOL })).rejects.toMatchObject({
            code: ErrorCode.POOL_NOT_IN_REGISTRATION,
        });
        expect(lichess.calls).toEqual([]);
    });
});

describe('the dry run behind the join button', () => {
    it('answers with a verdict instead of an error, so a client can show it', async () => {
        const { permits } = setup({ linked: null });

        const decision = await permits.decide({ tonAddress: PLAYER, poolAddress: POOL });

        expect(decision.allowed).toBe(false);
        expect(decision).toMatchObject({ code: ErrorCode.NOT_LINKED });
    });

    it('reports the rating it checked when the answer is yes', async () => {
        const { permits } = setup();

        const decision = await permits.decide({ tonAddress: PLAYER, poolAddress: POOL });

        expect(decision.allowed).toBe(true);
        expect(decision).toMatchObject({ rating: { currentRating: 1500, referenceRating: 1520, perf: 'blitz' } });
    });

    it('still fails loudly when the pool does not exist', async () => {
        const { permits } = setup();

        await expect(permits.decide({ tonAddress: PLAYER, poolAddress: addressOf(99) })).rejects.toMatchObject({
            code: ErrorCode.POOL_NOT_FOUND,
        });
    });
});

describe('the file behind the seat ledger', () => {
    const seatOf = (wallet: number, lichessId: string): SeatRecord => ({
        poolAddress: POOL.toRawString(),
        tonAddress: addressOf(wallet).toRawString(),
        lichessId,
        username: lichessId,
        issuedAt: NOW + wallet,
    });

    const inTemporaryDirectory = async (body: (path: string) => Promise<void>): Promise<void> => {
        const directory = await mkdtemp(join(tmpdir(), 'chesscrow-seats-'));
        try {
            await body(join(directory, 'seats.json'));
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    };

    it('survives a restart', async () => {
        await inTemporaryDirectory(async (path) => {
            const ledger = await FileSeatLedger.open(path);
            await ledger.record(seatOf(1, 'alice'));

            const reopened = await FileSeatLedger.open(path);
            expect(await reopened.seatsOf(POOL.toRawString())).toMatchObject([{ lichessId: 'alice' }]);
        });
    });

    // A pool filling up is several players joining at once, and each permit writes this file.
    // With one temporary name shared by every write, the second rename found its file already
    // moved and threw `ENOENT` — which reached the player as HTTP 500 instead of a permit, after
    // the other player in the same pool had already paid in.
    it('records seats promised in the same moment, without one write undoing another', async () => {
        await inTemporaryDirectory(async (path) => {
            const ledger = await FileSeatLedger.open(path);
            const players = ['alice', 'bob', 'carol', 'dave', 'erin'];

            await Promise.all(players.map((lichessId, index) => ledger.record(seatOf(index + 1, lichessId))));

            expect(await ledger.seatsOf(POOL.toRawString())).toHaveLength(players.length);
            // And the file, not just the memory in front of it: the last writer to rename decides
            // what a restart sees, so a stale snapshot winning that race loses a seat.
            expect(JSON.parse(await readFile(path, 'utf8'))).toHaveLength(players.length);
        });
    });
});
