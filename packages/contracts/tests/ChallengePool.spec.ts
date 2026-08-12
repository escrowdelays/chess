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

    const sponsor = async (from: SandboxContract<TreasuryContract>, amount: bigint) => {
        const wallet = await walletOf(from.address);
        return wallet.sendTransfer(from.getSender(), {
            value: toNano('0.5'),
            jettonAmount: amount,
            recipient: pool.address,
            sendExcessesTo: from.address,
            forwardTonAmount: toNano('0.25'),
            forwardPayload: buildSponsorPayload(),
        });
    };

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
});
