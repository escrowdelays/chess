import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano } from '@ton/core';
import { compile } from '@ton/blueprint';
import { KeyPair, keyPairFromSeed } from '@ton/crypto';
import '@ton/test-utils';

import { TestUsdtMaster } from '../wrappers/TestUsdtMaster';
import { TestUsdtWallet } from '../wrappers/TestUsdtWallet';
import { ChallengePool } from '../wrappers/ChallengePool';
import { PoolFactory } from '../wrappers/PoolFactory';
import { buildOnchainMetadata } from '../wrappers/jetton-content';
import { GasBudget } from '../wrappers/gas-budget';
import { PerfType, PoolState } from '../wrappers/pool-opcodes';
import { buildJoinPayload, JoinPermit, PoolTerms } from '../wrappers/pool-config';

/**
 * The budgets clients attach, run against the contracts that have to live on them.
 *
 * `wrappers/gas-budget.ts` is where the web app and the oracle read these numbers from, and
 * the numbers are close to their floors on purpose — the forward part of a deposit is spent
 * for good, so every extra 0.1 there is 0.1 abandoned in a pool that has no way to give TON
 * back. This suite is the reason it is safe to keep them that low: it walks a pool from
 * creation to payout at exactly these values, on a roster of two and on a roster of sixty,
 * and it walks the refund path, which is what a deposit really has to be able to afford.
 *
 * The oracle's own three values are not here. They are configuration
 * (`RESULTS_CHUNK_SIZE`, `SUBMIT_RESULTS_VALUE` and friends), the oracle refills its wallet
 * from a faucet, and its messages carry no jettons of anyone else's.
 */

const UNIT = 1_000_000n;
const BUY_IN = 100n * UNIT;
const SUBMIT_VALUE = toNano('0.1'); // the oracle's default, mirrored from its config

const T0 = 1_800_000_000;
const STARTS_AT = T0 + 3600;
const ENDS_AT = T0 + 7200;

describe('gas budgets', () => {
    let masterCode: Cell;
    let walletCode: Cell;
    let poolCode: Cell;
    let factoryCode: Cell;
    let oracleKeys: KeyPair;

    let blockchain: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let creator: SandboxContract<TreasuryContract>;
    let alice: SandboxContract<TreasuryContract>;
    let bob: SandboxContract<TreasuryContract>;
    let master: SandboxContract<TestUsdtMaster>;
    let factory: SandboxContract<PoolFactory>;

    beforeAll(async () => {
        masterCode = await compile('TestUsdtMaster');
        walletCode = await compile('TestUsdtWallet');
        poolCode = await compile('ChallengePool');
        factoryCode = await compile('PoolFactory');
        oracleKeys = keyPairFromSeed(Buffer.alloc(32, 7));
    });

    beforeEach(async () => {
        blockchain = await Blockchain.create();
        blockchain.now = T0;

        admin = await blockchain.treasury('admin');
        creator = await blockchain.treasury('creator');
        alice = await blockchain.treasury('alice');
        bob = await blockchain.treasury('bob');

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

        factory = blockchain.openContract(
            PoolFactory.createFromConfig(
                {
                    adminAddress: admin.address,
                    jettonMasterAddress: master.address,
                    minQuarantinePeriod: 0,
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
    });

    const terms = (overrides: Partial<PoolTerms> = {}): PoolTerms => ({
        buyIn: BUY_IN,
        minParticipants: 2,
        maxParticipants: 4,
        registrationDeadline: STARTS_AT,
        startsAt: STARTS_AT,
        endsAt: ENDS_AT,
        oracleDeadline: 3600,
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

    const walletOf = async (owner: Address): Promise<SandboxContract<TestUsdtWallet>> =>
        blockchain.openContract(TestUsdtWallet.createFromAddress(await master.getWalletAddress(owner)));

    const fund = async (player: SandboxContract<TreasuryContract>) =>
        master.sendFaucet(player.getSender(), { value: GasBudget.FAUCET });

    const createPool = async (opts: { seqno?: number; terms?: PoolTerms } = {}) => {
        const seqno = opts.seqno ?? 1;
        await factory.sendCreatePool(creator.getSender(), {
            value: GasBudget.CREATE_POOL,
            poolSeqno: seqno,
            terms: opts.terms ?? terms(),
        });
        return blockchain.openContract(
            ChallengePool.createFromAddress(await factory.getPoolAddress(creator.address, seqno)),
        );
    };

    const permitFor = (pool: Address, player: Address): JoinPermit => ({
        poolAddress: pool,
        playerAddress: player,
        lichessIdHash: BigInt(`0x${Buffer.from(player.hash).toString('hex')}`) >> 1n,
        validUntil: T0 + 3600,
    });

    const join = async (
        pool: SandboxContract<ChallengePool>,
        player: SandboxContract<TreasuryContract>,
        signWith: Buffer = oracleKeys.secretKey,
    ) => {
        const wallet = await walletOf(player.address);
        return wallet.sendTransfer(player.getSender(), {
            value: GasBudget.JETTON_TRANSFER,
            jettonAmount: BUY_IN,
            recipient: pool.address,
            sendExcessesTo: player.address,
            forwardTonAmount: GasBudget.JETTON_FORWARD,
            forwardPayload: buildJoinPayload(permitFor(pool.address, player.address), signWith),
        });
    };

    it('creates a pool that can find its own jetton wallet', async () => {
        const pool = await createPool();

        const state = await pool.getPoolState();
        expect(state.state).toBe(PoolState.REGISTRATION);
        // Discovery is a message the pool sends itself out of what the creator attached, and
        // a pool that never learns its wallet address can never pay anybody.
        expect(state.poolJettonWallet).not.toBeNull();
    });

    it('carries a pool from an empty roster to a paid-out claim', async () => {
        const pool = await createPool();
        for (const player of [alice, bob]) {
            await fund(player);
            await join(pool, player);
        }
        expect((await pool.getPoolState()).participantCount).toBe(2);

        blockchain.now = STARTS_AT;
        await pool.sendPoke(bob.getSender(), { value: GasBudget.POKE });
        expect((await pool.getPoolState()).state).toBe(PoolState.RUNNING);

        blockchain.now = ENDS_AT;
        await pool.sendPoke(bob.getSender(), { value: GasBudget.POKE });
        expect((await pool.getPoolState()).state).toBe(PoolState.AWAITING_RESULTS);

        await pool.sendSubmitResults(admin.getSender(), {
            value: SUBMIT_VALUE,
            scores: [
                [alice.address, 2],
                [bob.address, 1],
            ],
            isFinal: true,
        });
        await pool.sendPoke(bob.getSender(), { value: GasBudget.POKE });
        expect((await pool.getPoolState()).state).toBe(PoolState.FINALIZED);

        const wallet = await walletOf(alice.address);
        const before = await wallet.getBalance();
        await pool.sendClaim(alice.getSender(), { value: GasBudget.CLAIM });

        expect((await wallet.getBalance()) - before).toBe((2n * BUY_IN * 2n) / 3n);
    });

    it('cancels an empty pool on a poke budget', async () => {
        const pool = await createPool();
        await pool.sendCancel(creator.getSender(), { value: GasBudget.POKE });

        expect((await pool.getPoolState()).state).toBe(PoolState.CANCELLED);
    });

    // The expensive half of a deposit: a refusal has to send the jettons back, out of the same
    // forward the join was carrying. A budget that seats a player but cannot refund one turns
    // every unsigned or expired permit into a deposit nobody can recover.
    it('refunds a deposit it refuses out of the forward alone', async () => {
        const pool = await createPool();
        await fund(alice);

        const wallet = await walletOf(alice.address);
        const before = await wallet.getBalance();
        const impostor = keyPairFromSeed(Buffer.alloc(32, 9));

        await join(pool, alice, impostor.secretKey);

        expect(await wallet.getBalance()).toBe(before);
        const state = await pool.getPoolState();
        expect(state.participantCount).toBe(0);
        expect(state.pot).toBe(0n);
    });

    // Every seat makes the participants dictionary bigger, and both joining and claiming
    // rewrite it. Two players say nothing about what those cost on a full pool.
    it('seats and pays on a roster of sixty', async () => {
        const SEATS = 60;
        const pool = await createPool({ terms: terms({ maxParticipants: 200 }) });

        const players: SandboxContract<TreasuryContract>[] = [];
        for (let i = 0; i < SEATS; i++) {
            const player = await blockchain.treasury(`player${i}`);
            players.push(player);
            await fund(player);
            await join(pool, player);
        }
        expect((await pool.getPoolState()).participantCount).toBe(SEATS);

        blockchain.now = STARTS_AT;
        await pool.sendPoke(bob.getSender(), { value: GasBudget.POKE });
        blockchain.now = ENDS_AT;
        await pool.sendPoke(bob.getSender(), { value: GasBudget.POKE });

        // Chunked the way the oracle chunks by default, on the value it sends by default.
        const CHUNK = 25;
        for (let start = 0; start < players.length; start += CHUNK) {
            await pool.sendSubmitResults(admin.getSender(), {
                value: SUBMIT_VALUE,
                scores: players
                    .slice(start, start + CHUNK)
                    .map((player): [Address, number] => [player.address, 1]),
                isFinal: start + CHUNK >= players.length,
            });
        }
        await pool.sendPoke(bob.getSender(), { value: GasBudget.POKE });
        expect((await pool.getPoolState()).state).toBe(PoolState.FINALIZED);

        const last = players[SEATS - 1];
        const wallet = await walletOf(last.address);
        const before = await wallet.getBalance();
        await pool.sendClaim(last.getSender(), { value: GasBudget.CLAIM });

        expect((await wallet.getBalance()) - before).toBe(BUY_IN);
    }, 180_000);
});
