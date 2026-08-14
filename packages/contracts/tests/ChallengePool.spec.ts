import { Blockchain, SandboxContract, SendMessageResult, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano, beginCell } from '@ton/core';
import { compile } from '@ton/blueprint';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import '@ton/test-utils';

import { TestUsdtMaster } from '../wrappers/TestUsdtMaster';
import { TestUsdtWallet } from '../wrappers/TestUsdtWallet';
import { ChallengePool } from '../wrappers/ChallengePool';
import { PoolFactory } from '../wrappers/PoolFactory';
import { buildOnchainMetadata } from '../wrappers/jetton-content';
import { JettonOpcodes } from '../wrappers/jetton-opcodes';
import { PerfType, PoolErrors, PoolState, RefundReason } from '../wrappers/pool-opcodes';
import {
    buildJoinPayload,
    buildJoinPayloadWithRawSignature,
    buildSponsorPayload,
    JoinPermit,
    PoolTerms,
} from '../wrappers/pool-config';
import { transitionDue } from '../runner/pool';

const UNIT = 1_000_000n; // 1 tUSDT, 6 decimals
const BUY_IN = 100n * UNIT;

/** Fixed clock so that every deadline in the suite is expressed relative to one instant. */
const T0 = 1_800_000_000;
const REGISTRATION_CLOSES = T0 + 3600;
const STARTS_AT = T0 + 3600;
const ENDS_AT = T0 + 7200;
const ORACLE_DEADLINE = 3600;

const lichessIdHash = (username: string): bigint => {
    let hash = 0n;
    for (const ch of username) {
        hash = (hash * 131n + BigInt(ch.charCodeAt(0))) % (1n << 255n);
    }
    return hash;
};

describe('ChallengePool', () => {
    let masterCode: Cell;
    let walletCode: Cell;
    let poolCode: Cell;
    let factoryCode: Cell;

    let blockchain: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let creator: SandboxContract<TreasuryContract>;
    let alice: SandboxContract<TreasuryContract>;
    let bob: SandboxContract<TreasuryContract>;
    let carol: SandboxContract<TreasuryContract>;
    let oracleKeys: KeyPair;

    let master: SandboxContract<TestUsdtMaster>;
    let factory: SandboxContract<PoolFactory>;
    let pool: SandboxContract<ChallengePool>;

    const walletOf = async (owner: Address): Promise<SandboxContract<TestUsdtWallet>> =>
        blockchain.openContract(TestUsdtWallet.createFromAddress(await master.getWalletAddress(owner)));

    const defaultTerms = (overrides: Partial<PoolTerms> = {}): PoolTerms => ({
        buyIn: BUY_IN,
        minParticipants: 2,
        maxParticipants: 4,
        registrationDeadline: REGISTRATION_CLOSES,
        startsAt: STARTS_AT,
        endsAt: ENDS_AT,
        oracleDeadline: ORACLE_DEADLINE,
        quarantinePeriod: 0,
        gameRules: {
            gameLimit: 20,
            perfType: PerfType.BLITZ,
            clockInitial: 300,
            clockIncrement: 3,
            minRating: 1200,
            maxRating: 1800,
            maxRatingDrop: 100,
        },
        ...overrides,
    });

    /** Reasons carried by the external logs a refund emits, in emission order. */
    const refundReasons = (result: SendMessageResult): number[] =>
        result.externals.map((ext) => ext.body.beginParse().loadUint(16));

    const createPool = async (opts: { seqno?: number; terms?: PoolTerms } = {}) => {
        const seqno = opts.seqno ?? 1;
        const result = await factory.sendCreatePool(creator.getSender(), {
            value: toNano('0.5'),
            poolSeqno: seqno,
            terms: opts.terms ?? defaultTerms(),
        });
        const address = await factory.getPoolAddress(creator.address, seqno);
        return { result, pool: blockchain.openContract(ChallengePool.createFromAddress(address)) };
    };

    const join = async (
        player: SandboxContract<TreasuryContract>,
        opts: {
            target?: SandboxContract<ChallengePool>;
            amount?: bigint;
            permit?: Partial<JoinPermit>;
            payload?: Cell;
            signWith?: Buffer;
        } = {},
    ) => {
        const target = opts.target ?? pool;
        const wallet = await walletOf(player.address);

        const permit: JoinPermit = {
            poolAddress: target.address,
            playerAddress: player.address,
            lichessIdHash: lichessIdHash(player.address.toString()),
            validUntil: T0 + 3600,
            ...opts.permit,
        };

        return wallet.sendTransfer(player.getSender(), {
            value: toNano('0.5'),
            jettonAmount: opts.amount ?? BUY_IN,
            recipient: target.address,
            sendExcessesTo: player.address,
            forwardTonAmount: toNano('0.25'),
            forwardPayload: opts.payload ?? buildJoinPayload(permit, opts.signWith ?? oracleKeys.secretKey),
        });
    };

    const sponsor = async (
        from: SandboxContract<TreasuryContract>,
        amount: bigint,
        target: SandboxContract<ChallengePool> = pool,
    ) => {
        const wallet = await walletOf(from.address);
        return wallet.sendTransfer(from.getSender(), {
            value: toNano('0.5'),
            jettonAmount: amount,
            recipient: target.address,
            sendExcessesTo: from.address,
            forwardTonAmount: toNano('0.25'),
            forwardPayload: buildSponsorPayload(),
        });
    };

    /** Whoever pokes gains nothing, so any sender will do. */
    const poke = async (target: SandboxContract<ChallengePool> = pool) =>
        target.sendPoke(bob.getSender(), { value: toNano('0.05') });

    const jettonBalance = async (owner: SandboxContract<TreasuryContract>): Promise<bigint> =>
        (await walletOf(owner.address)).getBalance();

    /** Seats a roster and walks the pool to the point where the oracle is expected to report. */
    const seatAndRun = async (
        players: SandboxContract<TreasuryContract>[],
        opts: { target?: SandboxContract<ChallengePool>; sponsorAmount?: bigint } = {},
    ) => {
        const target = opts.target ?? pool;

        if (opts.sponsorAmount) {
            await sponsor(creator, opts.sponsorAmount, target);
        }
        for (const player of players) {
            await join(player, { target });
        }

        blockchain.now = STARTS_AT;
        await poke(target);
        blockchain.now = ENDS_AT;
        await poke(target);

        return target;
    };

    /** The oracle's address in this suite is the admin's, see the factory config below. */
    const submitScores = async (
        scores: [SandboxContract<TreasuryContract> | Address, number][],
        opts: {
            target?: SandboxContract<ChallengePool>;
            isFinal?: boolean;
            from?: SandboxContract<TreasuryContract>;
        } = {},
    ) => {
        const target = opts.target ?? pool;
        return target.sendSubmitResults((opts.from ?? admin).getSender(), {
            value: toNano('0.2'),
            scores: scores.map(([who, points]): [Address, number] => [
                who instanceof Address ? who : who.address,
                points,
            ]),
            isFinal: opts.isFinal ?? true,
        });
    };

    const disqualify = async (
        player: SandboxContract<TreasuryContract>,
        opts: { target?: SandboxContract<ChallengePool>; from?: SandboxContract<TreasuryContract> } = {},
    ) =>
        (opts.target ?? pool).sendDisqualify((opts.from ?? admin).getSender(), {
            value: toNano('0.05'),
            player: player.address,
        });

    beforeAll(async () => {
        masterCode = await compile('TestUsdtMaster');
        walletCode = await compile('TestUsdtWallet');
        poolCode = await compile('ChallengePool');
        factoryCode = await compile('PoolFactory');
    });

    beforeEach(async () => {
        blockchain = await Blockchain.create();
        blockchain.now = T0;

        admin = await blockchain.treasury('admin');
        creator = await blockchain.treasury('creator');
        alice = await blockchain.treasury('alice');
        bob = await blockchain.treasury('bob');
        carol = await blockchain.treasury('carol');
        oracleKeys = keyPairFromSeed(Buffer.alloc(32, 7));

        master = blockchain.openContract(
            TestUsdtMaster.createFromConfig(
                {
                    totalSupply: 0n,
                    adminAddress: admin.address,
                    content: buildOnchainMetadata({
                        name: 'ChessCrow Test USD',
                        symbol: 'tUSDT',
                        decimals: 6,
                        description: 'Testnet stand-in for USDT on TON. No value.',
                    }),
                    jettonWalletCode: walletCode,
                },
                masterCode,
            ),
        );
        await master.sendDeploy(admin.getSender(), toNano('0.1'));

        for (const actor of [creator, alice, bob, carol]) {
            await master.sendFaucet(actor.getSender(), { value: toNano('0.1') });
        }

        factory = blockchain.openContract(
            PoolFactory.createFromConfig(
                {
                    adminAddress: admin.address,
                    jettonMasterAddress: master.address,
                    minQuarantinePeriod: 0, // testnet policy, see PoolFactoryConfig
                    oracle: {
                        oracleAddress: admin.address,
                        oraclePublicKey: BigInt('0x' + oracleKeys.publicKey.toString('hex')),
                    },
                    poolCode,
                },
                factoryCode,
            ),
        );
        await factory.sendDeploy(admin.getSender(), toNano('0.5'));

        pool = (await createPool()).pool;
    });

    describe('factory', () => {
        it('exposes the configuration it was deployed with', async () => {
            const data = await factory.getFactoryData();
            expect(data.adminAddress.toString()).toBe(admin.address.toString());
            expect(data.jettonMasterAddress.toString()).toBe(master.address.toString());
            expect(data.minQuarantinePeriod).toBe(0);
            expect(data.oraclePublicKey).toBe(BigInt('0x' + oracleKeys.publicKey.toString('hex')));
            expect(data.poolsCreated).toBe(1);
        });

        // The pool address is the hash of its initial storage, so this compares the
        // TypeScript layout against the one the contract actually deploys.
        it('derives pool addresses identically on and off chain', async () => {
            const fromContract = await factory.getPoolAddress(creator.address, 7);
            const computed = ChallengePool.createFromIdentity(
                { factoryAddress: factory.address, creatorAddress: creator.address, poolSeqno: 7 },
                poolCode,
            ).address;
            expect(fromContract.toString()).toBe(computed.toString());
        });

        it('gives every creator and seqno its own address', async () => {
            const a = await factory.getPoolAddress(creator.address, 1);
            const b = await factory.getPoolAddress(creator.address, 2);
            const c = await factory.getPoolAddress(alice.address, 1);
            expect(a.toString()).not.toBe(b.toString());
            expect(a.toString()).not.toBe(c.toString());
        });

        it('rejects a quarantine shorter than policy allows', async () => {
            const strictFactory = blockchain.openContract(
                PoolFactory.createFromConfig(
                    {
                        adminAddress: admin.address,
                        jettonMasterAddress: master.address,
                        minQuarantinePeriod: 72 * 3600, // mainnet policy
                        oracle: {
                            oracleAddress: admin.address,
                            oraclePublicKey: BigInt('0x' + oracleKeys.publicKey.toString('hex')),
                        },
                        poolCode,
                    },
                    factoryCode,
                ),
            );
            await strictFactory.sendDeploy(admin.getSender(), toNano('0.5'));

            const result = await strictFactory.sendCreatePool(creator.getSender(), {
                value: toNano('0.5'),
                poolSeqno: 1,
                terms: defaultTerms({ quarantinePeriod: 3600 }),
            });

            expect(result.transactions).toHaveTransaction({
                to: strictFactory.address,
                success: false,
                exitCode: PoolErrors.QUARANTINE_TOO_SHORT,
            });
        });

        it('lets only the admin rotate the oracle', async () => {
            const rotated = { oracleAddress: bob.address, oraclePublicKey: 42n };

            const denied = await factory.sendSetOracle(bob.getSender(), { value: toNano('0.05'), oracle: rotated });
            expect(denied.transactions).toHaveTransaction({
                to: factory.address,
                success: false,
                exitCode: PoolErrors.NOT_FROM_ADMIN,
            });

            await factory.sendSetOracle(admin.getSender(), { value: toNano('0.05'), oracle: rotated });
            expect((await factory.getFactoryData()).oraclePublicKey).toBe(42n);
        });

        it('leaves an existing pool on the oracle it was created with', async () => {
            await factory.sendSetOracle(admin.getSender(), {
                value: toNano('0.05'),
                oracle: { oracleAddress: bob.address, oraclePublicKey: 42n },
            });

            // The pool still honours permits from the original key.
            const result = await join(alice);
            expect(refundReasons(result)).toEqual([]);
            expect((await pool.getPoolState()).participantCount).toBe(1);
        });

        it('lets only the admin replace the pool code and the admin', async () => {
            const deniedCode = await factory.sendSetPoolCode(bob.getSender(), {
                value: toNano('0.05'),
                poolCode: factoryCode,
            });
            expect(deniedCode.transactions).toHaveTransaction({
                to: factory.address,
                success: false,
                exitCode: PoolErrors.NOT_FROM_ADMIN,
            });

            await factory.sendSetAdmin(admin.getSender(), { value: toNano('0.05'), newAdmin: bob.address });
            expect((await factory.getFactoryData()).adminAddress.toString()).toBe(bob.address.toString());
        });
    });

    describe('pool creation', () => {
        it('opens for registration and discovers its own jetton wallet', async () => {
            const state = await pool.getPoolState();
            expect(state.state).toBe(PoolState.REGISTRATION);
            expect(state.participantCount).toBe(0);
            expect(state.pot).toBe(0n);
            expect(state.creatorAddress.toString()).toBe(creator.address.toString());
            expect(state.factoryAddress.toString()).toBe(factory.address.toString());
            expect(state.poolSeqno).toBe(1);

            const expectedWallet = await master.getWalletAddress(pool.address);
            expect(state.poolJettonWallet?.toString()).toBe(expectedWallet.toString());
        });

        it('refuses a second initialization on the same seqno', async () => {
            const { result } = await createPool({ seqno: 1 });
            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.ALREADY_INITIALIZED,
            });
        });

        it('accepts InitPool only from its own factory', async () => {
            const forged = await creator.send({
                to: pool.address,
                value: toNano('0.1'),
                body: beginCell()
                    .storeUint(0x1a5c0001, 32)
                    .storeUint(0n, 64)
                    .storeRef(await pool.getPoolConfig())
                    .endCell(),
            });
            expect(forged.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOT_FROM_FACTORY,
            });
        });

        it.each([
            ['fewer than two participants', { minParticipants: 1 }],
            ['a maximum below the minimum', { minParticipants: 4, maxParticipants: 3 }],
            ['a start that has already passed', { startsAt: T0 - 1, registrationDeadline: T0 - 1 }],
            ['an end before the start', { endsAt: STARTS_AT - 1 }],
            ['registration closing after the start', { registrationDeadline: STARTS_AT + 1 }],
            ['an oracle deadline too short to report in', { oracleDeadline: 60 }],
            ['no games to play', { gameRules: { ...defaultTerms().gameRules, gameLimit: 0 } }],
            ['an inverted rating range', { gameRules: { ...defaultTerms().gameRules, minRating: 1900 } }],
            ['an unknown time category', { gameRules: { ...defaultTerms().gameRules, perfType: 9 } }],
        ])('refuses a pool with %s', async (_label, override) => {
            const { result } = await createPool({ seqno: 42, terms: defaultTerms(override as Partial<PoolTerms>) });
            expect(result.transactions).toHaveTransaction({
                success: false,
                exitCode: PoolErrors.INVALID_CONFIG,
            });
        });
    });

    // A pool is meant to fit anything from three friends playing ten games to a club
    // running a season, so the shape of the tournament is configuration, not policy.
    describe('parameter ranges', () => {
        const opens = async (seqno: number, terms: PoolTerms) => {
            const created = await createPool({ seqno, terms });
            return (await created.pool.getPoolState()).state;
        };

        it('accepts a pool of two and a pool of two hundred and fifty-five', async () => {
            expect(await opens(10, defaultTerms({ minParticipants: 2, maxParticipants: 2 }))).toBe(
                PoolState.REGISTRATION,
            );
            expect(await opens(11, defaultTerms({ minParticipants: 2, maxParticipants: 255 }))).toBe(
                PoolState.REGISTRATION,
            );
        });

        it('accepts a single game and accepts sixty-five thousand', async () => {
            const rules = defaultTerms().gameRules;
            expect(await opens(12, defaultTerms({ gameRules: { ...rules, gameLimit: 1 } }))).toBe(
                PoolState.REGISTRATION,
            );
            expect(await opens(13, defaultTerms({ gameRules: { ...rules, gameLimit: 65535 } }))).toBe(
                PoolState.REGISTRATION,
            );
        });

        it('accepts any buy-in, including none at all', async () => {
            expect(await opens(14, defaultTerms({ buyIn: 0n }))).toBe(PoolState.REGISTRATION);
            expect(await opens(15, defaultTerms({ buyIn: 1_000_000n * UNIT }))).toBe(PoolState.REGISTRATION);
        });

        it('lets players into a pool funded entirely by its sponsor', async () => {
            const free = (await createPool({ seqno: 16, terms: defaultTerms({ buyIn: 0n }) })).pool;

            const result = await join(alice, { target: free, amount: 0n });

            expect(refundReasons(result)).toEqual([]);
            const state = await free.getPoolState();
            expect(state.participantCount).toBe(1);
            expect(state.pot).toBe(0n);
        });

        it('seats a roster larger than one dictionary scan would make affordable', async () => {
            const big = (
                await createPool({ seqno: 17, terms: defaultTerms({ minParticipants: 2, maxParticipants: 20 }) })
            ).pool;

            for (let i = 0; i < 20; i++) {
                const player = await blockchain.treasury(`player-${i}`);
                await master.sendFaucet(player.getSender(), { value: toNano('0.1') });
                const result = await join(player, { target: big });
                expect(refundReasons(result)).toEqual([]);
            }

            const state = await big.getPoolState();
            expect(state.participantCount).toBe(20);
            expect(state.pot).toBe(20n * BUY_IN);
            expect((await big.getParticipants()).size).toBe(20);
        });
    });

    describe('sponsor deposit', () => {
        it('adds the creator money to the prize fund', async () => {
            const result = await sponsor(creator, 500n * UNIT);
            expect(refundReasons(result)).toEqual([]);

            const state = await pool.getPoolState();
            expect(state.sponsorDeposited).toBe(500n * UNIT);
            expect(state.pot).toBe(500n * UNIT);
            expect(state.participantCount).toBe(0);
        });

        it('sends back money from anyone other than the creator', async () => {
            const wallet = await walletOf(alice.address);
            const before = await wallet.getBalance();

            const result = await sponsor(alice, 500n * UNIT);

            expect(refundReasons(result)).toEqual([RefundReason.NOT_CREATOR]);
            expect(await wallet.getBalance()).toBe(before);
            expect((await pool.getPoolState()).pot).toBe(0n);
        });
    });

    describe('joining', () => {
        it('registers a participant and records the buy-in', async () => {
            const result = await join(alice);
            expect(refundReasons(result)).toEqual([]);

            const state = await pool.getPoolState();
            expect(state.participantCount).toBe(1);
            expect(state.pot).toBe(BUY_IN);

            const entry = await pool.getParticipant(alice.address);
            expect(entry.found).toBe(true);
            expect(entry.buyInPaid).toBe(BUY_IN);
            expect(entry.scorePoints).toBe(0);
            expect(entry.disqualified).toBe(false);
            expect(entry.claimed).toBe(false);
            expect(entry.lichessIdHash).toBe(lichessIdHash(alice.address.toString()));
        });

        it('keeps the pot equal to the sponsor deposit plus every buy-in', async () => {
            await sponsor(creator, 250n * UNIT);
            await join(alice);
            await join(bob);

            const state = await pool.getPoolState();
            const participants = await pool.getParticipants();
            const buyIns = participants.values().reduce((sum, entry) => sum + entry.buyInPaid, 0n);

            expect(participants.size).toBe(2);
            expect(state.pot).toBe(state.sponsorDeposited + buyIns);
            expect(state.pot).toBe(250n * UNIT + 2n * BUY_IN);
        });

        const expectRefusedJoin = async (
            opts: Parameters<typeof join>[1],
            reason: number,
        ) => {
            const wallet = await walletOf(alice.address);
            const before = await wallet.getBalance();

            const result = await join(alice, opts);

            expect(refundReasons(result)).toEqual([reason]);
            expect(await wallet.getBalance()).toBe(before);
            expect((await pool.getPoolState()).participantCount).toBe(0);
        };

        it('sends back a buy-in of the wrong size', async () => {
            await expectRefusedJoin({ amount: BUY_IN - 1n }, RefundReason.WRONG_AMOUNT);
        });

        it('sends back a permit signed by the wrong key', async () => {
            const impostor = keyPairFromSeed(Buffer.alloc(32, 9));
            await expectRefusedJoin({ signWith: impostor.secretKey }, RefundReason.BAD_PERMIT);
        });

        it('sends back a permit that has expired', async () => {
            await expectRefusedJoin({ permit: { validUntil: T0 - 1 } }, RefundReason.BAD_PERMIT);
        });

        it('sends back a permit issued to somebody else', async () => {
            await expectRefusedJoin({ permit: { playerAddress: bob.address } }, RefundReason.BAD_PERMIT);
        });

        it('sends back a permit issued for a different pool', async () => {
            const other = await createPool({ seqno: 2 });
            const wallet = await walletOf(alice.address);
            const before = await wallet.getBalance();

            const result = await join(alice, { permit: { poolAddress: other.pool.address } });

            expect(refundReasons(result)).toEqual([RefundReason.BAD_PERMIT]);
            expect(await wallet.getBalance()).toBe(before);
        });

        it('sends back a signature over a permit that was swapped afterwards', async () => {
            const honest: JoinPermit = {
                poolAddress: pool.address,
                playerAddress: alice.address,
                lichessIdHash: lichessIdHash('alice'),
                validUntil: T0 + 3600,
            };
            const signed = buildJoinPayload(honest, oracleKeys.secretKey);
            const signature = signed.refs[0].beginParse().loadBuffer(64);

            const tampered = buildJoinPayloadWithRawSignature({ ...honest, lichessIdHash: 999n }, signature);
            const result = await join(alice, { payload: tampered });

            expect(refundReasons(result)).toEqual([RefundReason.BAD_PERMIT]);
        });

        it('lets one Lichess account hold only one seat', async () => {
            await join(alice);
            const sharedId = lichessIdHash(alice.address.toString());

            const wallet = await walletOf(bob.address);
            const before = await wallet.getBalance();
            const result = await join(bob, { permit: { lichessIdHash: sharedId } });

            expect(refundReasons(result)).toEqual([RefundReason.LICHESS_ID_TAKEN]);
            expect(await wallet.getBalance()).toBe(before);
            expect((await pool.getPoolState()).participantCount).toBe(1);
        });

        it('lets one address hold only one seat', async () => {
            await join(alice);
            const result = await join(alice, { permit: { lichessIdHash: 777n } });

            expect(refundReasons(result)).toEqual([RefundReason.ALREADY_JOINED]);
            expect((await pool.getPoolState()).participantCount).toBe(1);
        });

        it('sends back a buy-in that arrives after registration closed', async () => {
            blockchain.now = REGISTRATION_CLOSES;

            const wallet = await walletOf(alice.address);
            const before = await wallet.getBalance();
            const result = await join(alice, { permit: { validUntil: REGISTRATION_CLOSES + 60 } });

            expect(refundReasons(result)).toEqual([RefundReason.REGISTRATION_CLOSED]);
            expect(await wallet.getBalance()).toBe(before);
        });

        it('sends back a buy-in once every seat is taken', async () => {
            const small = await createPool({ seqno: 3, terms: defaultTerms({ minParticipants: 2, maxParticipants: 2 }) });
            await join(alice, { target: small.pool });
            await join(bob, { target: small.pool });

            const wallet = await walletOf(carol.address);
            const before = await wallet.getBalance();
            const result = await join(carol, { target: small.pool });

            expect(refundReasons(result)).toEqual([RefundReason.POOL_FULL]);
            expect(await wallet.getBalance()).toBe(before);
            expect((await small.pool.getPoolState()).participantCount).toBe(2);
        });

        it.each([
            ['a payload it cannot read', beginCell().storeUint(0xdeadbeef, 32).endCell()],
            ['a payload too short to carry an opcode', beginCell().storeUint(0, 1).endCell()],
            ['a join payload with no permit attached', beginCell().storeUint(0x6a6f696e, 32).endCell()],
        ])('sends back a deposit with %s', async (_label, payload) => {
            const wallet = await walletOf(alice.address);
            const before = await wallet.getBalance();

            const result = await join(alice, { payload });

            expect(refundReasons(result).length).toBe(1);
            expect(await wallet.getBalance()).toBe(before);
            expect((await pool.getPoolState()).participantCount).toBe(0);
        });

        it('refuses a transfer notification that did not come from its own jetton wallet', async () => {
            const forged = await bob.send({
                to: pool.address,
                value: toNano('0.3'),
                body: beginCell()
                    .storeUint(JettonOpcodes.TRANSFER_NOTIFICATION, 32)
                    .storeUint(0n, 64)
                    .storeCoins(BUY_IN)
                    .storeAddress(bob.address)
                    .storeUint(0, 1)
                    .endCell(),
            });

            expect(forged.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.UNKNOWN_JETTON_SENDER,
            });
            expect((await pool.getPoolState()).pot).toBe(0n);
        });
    });

    describe('whitelist', () => {
        let closed: SandboxContract<ChallengePool>;

        beforeEach(async () => {
            closed = (
                await createPool({ seqno: 5, terms: defaultTerms({ whitelist: [alice.address, bob.address] }) })
            ).pool;
        });

        it('admits an address on the list', async () => {
            const result = await join(alice, { target: closed });
            expect(refundReasons(result)).toEqual([]);
            expect((await closed.getPoolState()).participantCount).toBe(1);
        });

        it('sends back a buy-in from an address that is not on the list', async () => {
            const wallet = await walletOf(carol.address);
            const before = await wallet.getBalance();

            const result = await join(carol, { target: closed });

            expect(refundReasons(result)).toEqual([RefundReason.NOT_WHITELISTED]);
            expect(await wallet.getBalance()).toBe(before);
        });
    });

    describe('state transitions', () => {
        it('refuses to start before the clock says so', async () => {
            const result = await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });
            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.TOO_EARLY,
            });
            expect((await pool.getPoolState()).state).toBe(PoolState.REGISTRATION);
        });

        it('starts once enough people joined', async () => {
            await join(alice);
            await join(bob);
            blockchain.now = STARTS_AT;

            await pool.sendPoke(carol.getSender(), { value: toNano('0.05') });
            expect((await pool.getPoolState()).state).toBe(PoolState.RUNNING);
        });

        it('cancels itself when too few people joined', async () => {
            await join(alice);
            blockchain.now = STARTS_AT;

            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });
            expect((await pool.getPoolState()).state).toBe(PoolState.CANCELLED);
        });

        it('walks from running to awaiting results at the finish line', async () => {
            await join(alice);
            await join(bob);
            blockchain.now = STARTS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });

            const tooEarly = await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });
            expect(tooEarly.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.TOO_EARLY,
            });

            blockchain.now = ENDS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });
            expect((await pool.getPoolState()).state).toBe(PoolState.AWAITING_RESULTS);
        });

        it('unwinds itself when the oracle never reports', async () => {
            await join(alice);
            await join(bob);
            blockchain.now = STARTS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });
            blockchain.now = ENDS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });

            const tooEarly = await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });
            expect(tooEarly.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.TOO_EARLY,
            });

            blockchain.now = ENDS_AT + ORACLE_DEADLINE;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });
            expect((await pool.getPoolState()).state).toBe(PoolState.CANCELLED);
        });

        // The runner's rescue command has to decide, off-chain and before spending anything,
        // whether a poke would move a stranded pool or be refused as too early. That decision is
        // a copy of the branch above, and a copy is only worth having if it is held against the
        // original: these walk the contract through every state it can be poked in and check that
        // the copy named the same deadline and the same destination each time.
        it('agrees with the runner about what a poke would do to a pool nobody joined', async () => {
            expect(transitionDue(await pool.getPoolState(), defaultTerms())).toEqual({
                becomes: PoolState.CANCELLED,
                dueAt: STARTS_AT,
            });

            blockchain.now = STARTS_AT;
            await poke();
            const cancelled = await pool.getPoolState();
            expect(cancelled.state).toBe(PoolState.CANCELLED);
            expect(transitionDue(cancelled, defaultTerms())).toBeNull();
        });

        it('agrees with the runner along the whole ladder of a pool that filled up', async () => {
            await join(alice);
            await join(bob);
            expect(transitionDue(await pool.getPoolState(), defaultTerms())).toEqual({
                becomes: PoolState.RUNNING,
                dueAt: STARTS_AT,
            });

            blockchain.now = STARTS_AT;
            await poke();
            expect(transitionDue(await pool.getPoolState(), defaultTerms())).toEqual({
                becomes: PoolState.AWAITING_RESULTS,
                dueAt: ENDS_AT,
            });

            blockchain.now = ENDS_AT;
            await poke();
            expect(transitionDue(await pool.getPoolState(), defaultTerms())).toEqual({
                becomes: PoolState.CANCELLED,
                dueAt: ENDS_AT + ORACLE_DEADLINE,
            });

            blockchain.now = ENDS_AT + ORACLE_DEADLINE;
            await poke();
            const cancelled = await pool.getPoolState();
            expect(cancelled.state).toBe(PoolState.CANCELLED);
            expect(transitionDue(cancelled, defaultTerms())).toBeNull();
        });

        it('agrees with the runner about a quarantine, whose deadline lives in the pool', async () => {
            const terms = defaultTerms({ quarantinePeriod: 3600 });
            const guarded = (await createPool({ seqno: 40, terms })).pool;
            await seatAndRun([alice, bob], { target: guarded });
            await submitScores(
                [
                    [alice, 6],
                    [bob, 4],
                ],
                { target: guarded },
            );

            const held = await guarded.getPoolState();
            expect(held.state).toBe(PoolState.QUARANTINE);
            // Named against the arithmetic and not against `held.quarantineUntil`, which is the
            // very field the runner reads: comparing it to itself would pass on any answer.
            expect(transitionDue(held, terms)).toEqual({
                becomes: PoolState.FINALIZED,
                dueAt: ENDS_AT + 3600,
            });

            blockchain.now = ENDS_AT + 3600;
            await poke(guarded);
            const finalized = await guarded.getPoolState();
            expect(finalized.state).toBe(PoolState.FINALIZED);
            expect(transitionDue(finalized, terms)).toBeNull();
        });

        it('sends back a buy-in that arrives once the pool is no longer registering', async () => {
            await join(alice);
            await join(bob);
            blockchain.now = STARTS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });

            const wallet = await walletOf(carol.address);
            const before = await wallet.getBalance();
            const result = await join(carol, { permit: { validUntil: STARTS_AT + 60 } });

            expect(refundReasons(result)).toEqual([RefundReason.WRONG_STATE]);
            expect(await wallet.getBalance()).toBe(before);
        });
    });

    describe('cancellation and refunds', () => {
        it('lets the creator call off a pool nobody joined', async () => {
            await sponsor(creator, 300n * UNIT);
            await pool.sendCancel(creator.getSender(), { value: toNano('0.05') });
            expect((await pool.getPoolState()).state).toBe(PoolState.CANCELLED);
        });

        it('stops the creator from calling off a pool people paid into', async () => {
            await join(alice);
            const result = await pool.sendCancel(creator.getSender(), { value: toNano('0.05') });

            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.PARTICIPANTS_PRESENT,
            });
            expect((await pool.getPoolState()).state).toBe(PoolState.REGISTRATION);
        });

        it('lets nobody but the creator call the pool off', async () => {
            const result = await pool.sendCancel(bob.getSender(), { value: toNano('0.05') });
            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOT_FROM_CREATOR,
            });
        });

        it('returns exactly what each participant paid in', async () => {
            await join(alice);
            blockchain.now = STARTS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });

            const wallet = await walletOf(alice.address);
            const before = await wallet.getBalance();

            await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });

            expect(await wallet.getBalance()).toBe(before + BUY_IN);
            expect((await pool.getParticipant(alice.address)).claimed).toBe(true);
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('returns the sponsor deposit to the creator', async () => {
            await sponsor(creator, 300n * UNIT);
            await pool.sendCancel(creator.getSender(), { value: toNano('0.05') });

            const wallet = await walletOf(creator.address);
            const before = await wallet.getBalance();

            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });

            expect(await wallet.getBalance()).toBe(before + 300n * UNIT);
            const state = await pool.getPoolState();
            expect(state.sponsorClaimed).toBe(true);
            expect(state.pot).toBe(0n);
        });

        it('pays a creator who also played both the deposit and the buy-in', async () => {
            await sponsor(creator, 300n * UNIT);
            await join(creator);
            blockchain.now = STARTS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });

            const wallet = await walletOf(creator.address);
            const before = await wallet.getBalance();

            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });

            expect(await wallet.getBalance()).toBe(before + 300n * UNIT + BUY_IN);
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('pays each claim once', async () => {
            await join(alice);
            blockchain.now = STARTS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });
            await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });

            const result = await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });
            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOTHING_TO_CLAIM,
            });
        });

        it('pays nothing to someone who never joined', async () => {
            await join(alice);
            blockchain.now = STARTS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });

            const result = await pool.sendClaim(carol.getSender(), { value: toNano('0.15') });
            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOTHING_TO_CLAIM,
            });
        });

        it('pays nobody while the pool is still registering', async () => {
            await join(alice);
            const result = await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });

            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.WRONG_STATE,
            });
        });

        it('empties the pot exactly when everyone claims', async () => {
            await sponsor(creator, 150n * UNIT);
            await join(alice);
            blockchain.now = STARTS_AT;
            await pool.sendPoke(alice.getSender(), { value: toNano('0.05') });

            await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });
            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });

            expect((await pool.getPoolState()).pot).toBe(0n);
        });
    });

    describe('publishing the score', () => {
        it('records the table and opens the quarantine', async () => {
            await seatAndRun([alice, bob]);

            const result = await submitScores([
                [alice, 7],
                [bob, 3],
            ]);
            expect(result.transactions).toHaveTransaction({ to: pool.address, success: true });

            const state = await pool.getPoolState();
            expect(state.state).toBe(PoolState.QUARANTINE);
            expect(state.totalScorePoints).toBe(10);
            expect(state.scoredCount).toBe(2);
            expect(state.resultsPublishedAt).toBe(ENDS_AT);
            expect(state.quarantineUntil).toBe(ENDS_AT);

            const entry = await pool.getParticipant(alice.address);
            expect(entry.scorePoints).toBe(7);
            expect(entry.scoreReported).toBe(true);
        });

        it('takes a table from the oracle and from nobody else', async () => {
            await seatAndRun([alice, bob]);

            const result = await submitScores([[alice, 10]], { from: bob });

            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOT_FROM_ORACLE,
            });
            expect((await pool.getPoolState()).state).toBe(PoolState.AWAITING_RESULTS);
        });

        it('refuses a table while the pool is still registering or still running', async () => {
            await join(alice);
            await join(bob);

            const whileRegistering = await submitScores([[alice, 4]]);
            expect(whileRegistering.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.WRONG_STATE,
            });

            blockchain.now = STARTS_AT;
            await poke();

            const whileRunning = await submitScores([[alice, 4]]);
            expect(whileRunning.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.WRONG_STATE,
            });
            expect((await pool.getParticipant(alice.address)).scoreReported).toBe(false);
        });

        it('accepts the table in chunks and closes it with the last one', async () => {
            await seatAndRun([alice, bob, carol]);

            await submitScores([[alice, 5]], { isFinal: false });
            let state = await pool.getPoolState();
            expect(state.state).toBe(PoolState.AWAITING_RESULTS);
            expect(state.totalScorePoints).toBe(5);

            await submitScores(
                [
                    [bob, 3],
                    [carol, 0],
                ],
                { isFinal: true },
            );
            state = await pool.getPoolState();
            expect(state.state).toBe(PoolState.QUARANTINE);
            expect(state.totalScorePoints).toBe(8);
            expect(state.scoredCount).toBe(2);
        });

        it('refuses a whole chunk that names somebody who never joined', async () => {
            await seatAndRun([alice, bob]);

            const result = await submitScores([
                [alice, 6],
                [carol, 4],
            ]);

            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.UNKNOWN_PARTICIPANT,
            });
            // The line that came before the bad one is gone too: a report built against the
            // wrong roster is not worth salvaging.
            expect((await pool.getPoolState()).totalScorePoints).toBe(0);
            expect((await pool.getParticipant(alice.address)).scorePoints).toBe(0);
        });

        it('scores each participant once, so a resent chunk cannot double the table', async () => {
            await seatAndRun([alice, bob]);
            await submitScores([[alice, 6]], { isFinal: false });

            const resent = await submitScores(
                [
                    [alice, 6],
                    [bob, 2],
                ],
                { isFinal: false },
            );

            expect(resent.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.SCORE_ALREADY_SET,
            });
            expect((await pool.getPoolState()).totalScorePoints).toBe(6);
            expect((await pool.getParticipant(bob.address)).scoreReported).toBe(false);
        });

        it('refuses a score no set of games could have produced', async () => {
            await seatAndRun([alice, bob]);

            // gameLimit is 20, so two points per game caps the score at 40.
            const tooHigh = await submitScores([[alice, 41]], { isFinal: false });
            expect(tooHigh.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.SCORE_TOO_HIGH,
            });

            await submitScores([[alice, 40]], { isFinal: false });
            expect((await pool.getPoolState()).totalScorePoints).toBe(40);
        });

        it('unwinds the pool when the oracle abandons the report between chunks', async () => {
            await seatAndRun([alice, bob]);
            await submitScores([[alice, 6]], { isFinal: false });

            blockchain.now = ENDS_AT + ORACLE_DEADLINE;
            await poke();
            expect((await pool.getPoolState()).state).toBe(PoolState.CANCELLED);

            // A half-published score changes nothing about a cancellation: everyone is made whole.
            const before = await jettonBalance(alice);
            await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });
            expect(await jettonBalance(alice)).toBe(before + BUY_IN);
        });

        it('holds the money for the whole quarantine and then finalizes', async () => {
            const guarded = (await createPool({ seqno: 20, terms: defaultTerms({ quarantinePeriod: 3600 }) })).pool;
            await seatAndRun([alice, bob], { target: guarded });
            await submitScores(
                [
                    [alice, 6],
                    [bob, 4],
                ],
                { target: guarded },
            );

            expect((await guarded.getPoolState()).quarantineUntil).toBe(ENDS_AT + 3600);

            const denied = await guarded.sendClaim(alice.getSender(), { value: toNano('0.15') });
            expect(denied.transactions).toHaveTransaction({
                to: guarded.address,
                success: false,
                exitCode: PoolErrors.WRONG_STATE,
            });

            const tooEarly = await poke(guarded);
            expect(tooEarly.transactions).toHaveTransaction({
                to: guarded.address,
                success: false,
                exitCode: PoolErrors.TOO_EARLY,
            });
            expect((await guarded.getPoolState()).state).toBe(PoolState.QUARANTINE);

            blockchain.now = ENDS_AT + 3600;
            await poke(guarded);

            const state = await guarded.getPoolState();
            expect(state.state).toBe(PoolState.FINALIZED);
            expect(state.finalPot).toBe(2n * BUY_IN);
            expect(state.unclaimedShares).toBe(2);
        });
    });

    describe('payouts', () => {
        /** Score sets chosen so that the division does not come out even. */
        const scoreSets: [number[], bigint][] = [
            [[7, 11, 13], 250n * UNIT],
            [[1, 1, 1], 0n],
            [[40, 0, 3], 333n * UNIT],
        ];

        it.each(scoreSets)('divides the pot in proportion to %s over a deposit of %s', async (scores, deposit) => {
            const players = [alice, bob, carol];
            await seatAndRun(players, { sponsorAmount: deposit });
            await submitScores(players.map((player, i): [SandboxContract<TreasuryContract>, number] => [player, scores[i]]));
            await poke(); // quarantine is zero here, so this finalizes straight away

            const pot = deposit + BigInt(players.length) * BUY_IN;
            const totalSp = BigInt(scores.reduce((sum, points) => sum + points, 0));
            expect((await pool.getPoolState()).finalPot).toBe(pot);

            let paidOut = 0n;
            for (const [i, player] of players.entries()) {
                const expected = (pot * BigInt(scores[i])) / totalSp;
                const before = await jettonBalance(player);

                const result = await pool.sendClaim(player.getSender(), { value: toNano('0.15') });
                if (expected === 0n) {
                    // Nothing to send, so nothing to claim — the buy-in stays in the pot.
                    expect(result.transactions).toHaveTransaction({
                        to: pool.address,
                        success: false,
                        exitCode: PoolErrors.NOTHING_TO_CLAIM,
                    });
                }

                const paid = (await jettonBalance(player)) - before;
                expect(paid).toBe(expected);
                paidOut += paid;
            }

            const creatorBefore = await jettonBalance(creator);
            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });
            const remainder = (await jettonBalance(creator)) - creatorBefore;

            // Invariant 1 of the spec: nothing is created and nothing disappears.
            expect(paidOut + remainder).toBe(pot);
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('pays each share once', async () => {
            await seatAndRun([alice, bob]);
            await submitScores([
                [alice, 6],
                [bob, 4],
            ]);
            await poke();

            await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });
            const again = await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });

            expect(again.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOTHING_TO_CLAIM,
            });
            expect((await pool.getParticipant(alice.address)).claimed).toBe(true);
        });

        it('pays nobody while the score is published but the quarantine is not over', async () => {
            const guarded = (await createPool({ seqno: 21, terms: defaultTerms({ quarantinePeriod: 3600 }) })).pool;
            await seatAndRun([alice, bob], { target: guarded });
            await submitScores(
                [
                    [alice, 6],
                    [bob, 4],
                ],
                { target: guarded },
            );

            for (const claimant of [alice, creator]) {
                const result = await guarded.sendClaim(claimant.getSender(), { value: toNano('0.15') });
                expect(result.transactions).toHaveTransaction({
                    to: guarded.address,
                    success: false,
                    exitCode: PoolErrors.WRONG_STATE,
                });
            }
            expect((await guarded.getPoolState()).pot).toBe(2n * BUY_IN);
        });

        it('pays nobody while the tournament is still on', async () => {
            await seatAndRun([alice, bob]);

            const result = await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });
            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.WRONG_STATE,
            });
        });

        it('lets the creator take what rounding left behind, and only once nobody is owed', async () => {
            const players = [alice, bob, carol];
            // One extra unit on top of three equal buy-ins: three equal scores cannot divide it.
            await seatAndRun(players, { sponsorAmount: 1n });
            await submitScores(players.map((player): [SandboxContract<TreasuryContract>, number] => [player, 1]));
            await poke();

            const tooEarly = await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });
            expect(tooEarly.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOTHING_TO_CLAIM,
            });

            for (const player of players) {
                await pool.sendClaim(player.getSender(), { value: toNano('0.15') });
            }
            expect((await pool.getPoolState()).unclaimedShares).toBe(0);

            // The sweep belongs to the creator alone, even with nobody else owed anything.
            const stranger = await pool.sendClaim(admin.getSender(), { value: toNano('0.15') });
            expect(stranger.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOTHING_TO_CLAIM,
            });

            const before = await jettonBalance(creator);
            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });

            expect((await jettonBalance(creator)) - before).toBe(1n);
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('pays a creator who also played both a share and the remainder', async () => {
            // One unit on top of two buy-ins, so that seven points cannot divide the pot evenly.
            await seatAndRun([creator, alice], { sponsorAmount: 1n });
            await submitScores([
                [creator, 3],
                [alice, 4],
            ]);
            await poke();

            const pot = 2n * BUY_IN + 1n;
            const aliceShare = (pot * 4n) / 7n;
            const creatorShare = (pot * 3n) / 7n;

            const aliceBefore = await jettonBalance(alice);
            await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });
            expect((await jettonBalance(alice)) - aliceBefore).toBe(aliceShare);

            const creatorBefore = await jettonBalance(creator);
            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });

            // The last claim settles the share and sweeps what floor division left over.
            expect((await jettonBalance(creator)) - creatorBefore).toBe(pot - aliceShare);
            expect(pot - aliceShare - creatorShare).toBe(1n);
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('computes and pays a pool of twenty exactly as it does a pool of two', async () => {
            const big = (
                await createPool({ seqno: 30, terms: defaultTerms({ minParticipants: 2, maxParticipants: 20 }) })
            ).pool;

            const players: SandboxContract<TreasuryContract>[] = [];
            for (let i = 0; i < 20; i++) {
                const player = await blockchain.treasury(`scorer-${i}`);
                await master.sendFaucet(player.getSender(), { value: toNano('0.1') });
                players.push(player);
            }
            await seatAndRun(players, { target: big });

            const scores = players.map((_, i) => i + 1);
            const line = (i: number): [SandboxContract<TreasuryContract>, number] => [players[i], scores[i]];
            await submitScores(
                players.slice(0, 10).map((_, i) => line(i)),
                { target: big, isFinal: false },
            );
            await submitScores(
                players.slice(10).map((_, i) => line(i + 10)),
                { target: big, isFinal: true },
            );
            await poke(big);

            const pot = 20n * BUY_IN;
            const totalSp = BigInt(scores.reduce((sum, points) => sum + points, 0));
            const state = await big.getPoolState();
            expect(state.state).toBe(PoolState.FINALIZED);
            expect(state.finalPot).toBe(pot);
            expect(state.totalScorePoints).toBe(Number(totalSp));

            let paidOut = 0n;
            for (const [i, player] of players.entries()) {
                const before = await jettonBalance(player);
                await big.sendClaim(player.getSender(), { value: toNano('0.15') });
                const paid = (await jettonBalance(player)) - before;

                expect(paid).toBe((pot * BigInt(scores[i])) / totalSp);
                paidOut += paid;
            }

            const creatorBefore = await jettonBalance(creator);
            await big.sendClaim(creator.getSender(), { value: toNano('0.15') });
            const remainder = (await jettonBalance(creator)) - creatorBefore;

            expect(paidOut + remainder).toBe(pot);
            expect((await big.getPoolState()).pot).toBe(0n);
        });
    });

    describe('disqualification', () => {
        it('moves the cheater share to everyone else, exactly by the formula', async () => {
            const players = [alice, bob, carol];
            await seatAndRun(players);
            await submitScores([
                [alice, 10],
                [bob, 6],
                [carol, 4],
            ]);

            await disqualify(carol);

            const state = await pool.getPoolState();
            expect(state.totalScorePoints).toBe(16);
            expect(state.scoredCount).toBe(2);
            expect(state.disqualifiedCount).toBe(1);

            const voided = await pool.getParticipant(carol.address);
            expect(voided.disqualified).toBe(true);
            expect(voided.scorePoints).toBe(0);

            await poke();
            const pot = 3n * BUY_IN;

            for (const [player, points] of [
                [alice, 10n],
                [bob, 6n],
            ] as [SandboxContract<TreasuryContract>, bigint][]) {
                const before = await jettonBalance(player);
                await pool.sendClaim(player.getSender(), { value: toNano('0.15') });
                // Divided by 16 rather than 20: the cheater buy-in is now part of the honest shares.
                expect((await jettonBalance(player)) - before).toBe((pot * points) / 16n);
            }

            const refused = await pool.sendClaim(carol.getSender(), { value: toNano('0.15') });
            expect(refused.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOTHING_TO_CLAIM,
            });
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('hands the whole pot to the creator when everyone is disqualified', async () => {
            await seatAndRun([alice, bob], { sponsorAmount: 100n * UNIT });
            await submitScores([
                [alice, 6],
                [bob, 4],
            ]);

            await disqualify(alice);
            await disqualify(bob);

            const quarantined = await pool.getPoolState();
            expect(quarantined.totalScorePoints).toBe(0);
            expect(quarantined.disqualifiedCount).toBe(2);

            await poke();
            expect((await pool.getPoolState()).unclaimedShares).toBe(0);

            const before = await jettonBalance(creator);
            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });
            expect((await jettonBalance(creator)) - before).toBe(100n * UNIT + 2n * BUY_IN);

            const refused = await pool.sendClaim(alice.getSender(), { value: toNano('0.15') });
            expect(refused.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOTHING_TO_CLAIM,
            });
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('returns the buy-ins when nobody scored at all', async () => {
            await seatAndRun([alice, bob], { sponsorAmount: 100n * UNIT });

            // A report with an empty table: the tournament happened and nobody qualified for a point.
            await submitScores([]);
            expect((await pool.getPoolState()).totalScorePoints).toBe(0);

            await poke();
            expect((await pool.getPoolState()).unclaimedShares).toBe(2);

            for (const player of [alice, bob]) {
                const before = await jettonBalance(player);
                await pool.sendClaim(player.getSender(), { value: toNano('0.15') });
                expect((await jettonBalance(player)) - before).toBe(BUY_IN);
            }

            const before = await jettonBalance(creator);
            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });
            expect((await jettonBalance(creator)) - before).toBe(100n * UNIT);
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('returns the buy-ins only to the honest when nobody scored and one cheated', async () => {
            await seatAndRun([alice, bob, carol], { sponsorAmount: 60n * UNIT });
            await submitScores([]);
            await disqualify(carol);
            await poke();

            // Claimed before anyone else, to prove the creator entitlement does not depend
            // on the order in which people come for their money.
            const creatorBefore = await jettonBalance(creator);
            await pool.sendClaim(creator.getSender(), { value: toNano('0.15') });
            expect((await jettonBalance(creator)) - creatorBefore).toBe(60n * UNIT + BUY_IN);

            for (const player of [alice, bob]) {
                const before = await jettonBalance(player);
                await pool.sendClaim(player.getSender(), { value: toNano('0.15') });
                expect((await jettonBalance(player)) - before).toBe(BUY_IN);
            }

            const refused = await pool.sendClaim(carol.getSender(), { value: toNano('0.15') });
            expect(refused.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOTHING_TO_CLAIM,
            });
            expect((await pool.getPoolState()).pot).toBe(0n);
        });

        it('takes a disqualification from the oracle and from nobody else', async () => {
            await seatAndRun([alice, bob]);
            await submitScores([
                [alice, 6],
                [bob, 4],
            ]);

            const result = await disqualify(alice, { from: bob });
            expect(result.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.NOT_FROM_ORACLE,
            });
            expect((await pool.getParticipant(alice.address)).disqualified).toBe(false);
        });

        it('refuses a disqualification before the score is published and after the pool is finalized', async () => {
            await seatAndRun([alice, bob]);

            const beforeScore = await disqualify(alice);
            expect(beforeScore.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.WRONG_STATE,
            });

            await submitScores([
                [alice, 6],
                [bob, 4],
            ]);
            await poke();

            const afterFinal = await disqualify(alice);
            expect(afterFinal.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.WRONG_STATE,
            });
            expect((await pool.getParticipant(alice.address)).disqualified).toBe(false);
        });

        it('refuses to disqualify a stranger, or the same player twice', async () => {
            await seatAndRun([alice, bob]);
            await submitScores([
                [alice, 6],
                [bob, 4],
            ]);

            const stranger = await disqualify(carol);
            expect(stranger.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.UNKNOWN_PARTICIPANT,
            });

            await disqualify(alice);
            const twice = await disqualify(alice);
            expect(twice.transactions).toHaveTransaction({
                to: pool.address,
                success: false,
                exitCode: PoolErrors.ALREADY_DISQUALIFIED,
            });
            expect((await pool.getPoolState()).totalScorePoints).toBe(4);
        });
    });
});
