import { Cell, toNano } from '@ton/core';
import { keyPairFromSeed } from '@ton/crypto';

import { buildJoinPayload } from '../../contracts/wrappers/pool-config';
import { FaucetParams, JettonOpcodes, PoolOpcodes, poolTermsToCell } from '../src/chain/contracts';
import {
    cancelMessage,
    claimMessage,
    createPoolMessage,
    faucetMessage,
    GasBudget,
    joinMessage,
    oraclePrepayment,
    oraclePrepaymentMessage,
    pokeMessage,
    sponsorMessage,
} from '../src/chain/messages';
import { defaultPoolForm, validatePoolForm } from '../src/chain/terms';
import { ALICE, BUY_IN, CREATOR, addressOf } from './helpers/pool';

const NOW = 1_800_000_000;
const POOL = addressOf(7);
const FACTORY = addressOf(6);
const JETTON_WALLET = addressOf(5);

const bodyOf = (payload: string | undefined) => Cell.fromBase64(payload!).beginParse();

/**
 * A message is the only thing this app ever produces, so what is in one is worth checking.
 *
 * The stakes are not even: a malformed body is refused by the contract and costs gas, but a
 * *well-formed* body with the wrong forward payload is a jetton transfer that arrives, is not
 * recognised as an entry and is sent back — two transfers and a confused player.
 */
describe('the messages a wallet is asked to sign', () => {
    it('asks the factory for a pool with the terms that were filled in', () => {
        const validated = validatePoolForm(defaultPoolForm(NOW), NOW);
        if (!validated.ok) throw new Error('the default form should validate');

        const message = createPoolMessage(FACTORY, 42, validated.terms);
        expect(message.address).toBe(FACTORY.toString());
        expect(message.amount).toBe(GasBudget.CREATE_POOL.toString());

        const body = bodyOf(message.payload);
        expect(body.loadUint(32)).toBe(PoolOpcodes.CREATE_POOL);
        expect(body.loadUintBig(64)).toBe(0n);
        expect(body.loadUint(32)).toBe(42);
        expect(body.loadRef().equals(poolTermsToCell(validated.terms))).toBe(true);
    });

    it('sends the buy-in to the pool with the permit riding on it', () => {
        const permit = buildJoinPayload(
            { poolAddress: POOL, playerAddress: ALICE, lichessIdHash: 12345n, validUntil: NOW + 900 },
            keyPairFromSeed(Buffer.alloc(32, 7)).secretKey,
        );

        const message = joinMessage({
            playerJettonWallet: JETTON_WALLET,
            pool: POOL,
            buyIn: BUY_IN,
            player: ALICE,
            permitPayload: permit.toBoc().toString('base64'),
        });

        // The transfer goes to the player's own jetton wallet, not to the pool: that is what
        // makes it a transfer the player pays for and signs.
        expect(message.address).toBe(JETTON_WALLET.toString());

        const body = bodyOf(message.payload);
        expect(body.loadUint(32)).toBe(JettonOpcodes.TRANSFER);
        body.loadUintBig(64);
        expect(body.loadCoins()).toBe(BUY_IN);
        expect(body.loadAddress().equals(POOL)).toBe(true);
        // Excess TON comes back to the player rather than staying with the pool.
        expect(body.loadAddress().equals(ALICE)).toBe(true);
        expect(body.loadMaybeRef()).toBeNull();
        // Enough has to be forwarded for the pool to act on the notification at all.
        expect(body.loadCoins()).toBe(GasBudget.JETTON_FORWARD);

        // The forward payload is inlined, not referenced: the root cell of a transfer body has
        // under 150 bits left, which is why the permit itself hangs off a ref inside it.
        expect(body.loadUint(32)).toBe(PoolOpcodes.JOIN_POOL);
        expect(body.loadRef().equals(permit.refs[0])).toBe(true);
    });

    it('marks a sponsor deposit as one', () => {
        const message = sponsorMessage({
            creatorJettonWallet: JETTON_WALLET,
            pool: POOL,
            amount: 300n * 1_000_000n,
            creator: CREATOR,
        });

        const body = bodyOf(message.payload);
        body.skip(32 + 64);
        expect(body.loadCoins()).toBe(300n * 1_000_000n);
        expect(body.loadAddress().equals(POOL)).toBe(true);
        body.loadAddress();
        body.loadMaybeRef();
        body.loadCoins();
        expect(body.loadUint(32)).toBe(PoolOpcodes.SPONSOR);
    });

    it.each([
        ['claim', claimMessage, PoolOpcodes.CLAIM, GasBudget.CLAIM],
        ['poke', pokeMessage, PoolOpcodes.POKE_STATE, GasBudget.POKE],
        ['cancel', cancelMessage, PoolOpcodes.CANCEL_POOL, GasBudget.POKE],
    ] as const)('sends a bare %s to the pool itself', (_name, build, opcode, value) => {
        const message = build(POOL);
        expect(message.address).toBe(POOL.toString());
        expect(message.amount).toBe(value.toString());

        const body = bodyOf(message.payload);
        expect(body.loadUint(32)).toBe(opcode);
        expect(body.loadUintBig(64)).toBe(0n);
        expect(body.remainingBits).toBe(0);
    });

    it('asks the jetton master for test tokens and pays for the mint it triggers', () => {
        const master = addressOf(4);
        const message = faucetMessage(master);

        expect(message.address).toBe(master.toString());

        const body = bodyOf(message.payload);
        expect(body.loadUint(32)).toBe(JettonOpcodes.FAUCET_MINT);
        expect(body.loadUintBig(64)).toBe(0n);
        // No arguments at all: the faucet always mints a fixed amount to whoever sent it, which
        // is what lets the app offer it without an admin key behind it.
        expect(body.remainingBits).toBe(0);

        // The master forwards most of this to deploy the recipient's jetton wallet, so sending
        // exactly its minimum would leave the mint to be paid out of a balance it does not have.
        expect(BigInt(message.amount)).toBeGreaterThan(FaucetParams.MIN_TON);
    });

    /**
     * The prepayment is the one amount in this app that no contract checks, so a mistake in it
     * is invisible until somebody adds up what the oracle spent against what it was sent.
     */
    it.each([
        // One report chunk, three pokes: the smallest pool there can be costs the same as a
        // full chunk, because a chunk is a message and not a per-seat price.
        [2, '0.25'],
        [25, '0.25'],
        // Seat 26 opens a second chunk. This step is the whole reason the figure is a function
        // of the roster cap rather than a constant.
        [26, '0.35'],
        // The upper end, and the number the gas chapter of ROADMAP.md arrived at by hand.
        [250, '1.15'],
    ])('prices the oracle prepayment for a pool of up to %i players', (maxParticipants, expected) => {
        expect(oraclePrepayment(maxParticipants)).toBe(toNano(expected));
    });

    it('pays the oracle the factory names, and says which pool the money is for', () => {
        const oracle = addressOf(9);
        const message = oraclePrepaymentMessage({ oracle, maxParticipants: 16, poolSeqno: 42 });

        expect(message.address).toBe(oracle.toString());
        expect(message.amount).toBe(oraclePrepayment(16).toString());

        const body = bodyOf(message.payload);
        // Opcode zero is a text comment: a plain transfer a wallet displays and an operator can
        // read, with the seqno that — together with the sender — identifies the pool.
        expect(body.loadUint(32)).toBe(0);
        expect(body.loadStringTail()).toBe('chesscrow pool 42');
    });

    it('budgets enough gas for a pool to pay for its own messages', () => {
        // Whether a budget works is settled against the compiled contracts, in
        // packages/contracts/tests/gas-budget.spec.ts. What is worth restating on this side is
        // the shape of the floors, because each one is a message the pool has to send out of
        // what it was handed: a payout for a claim, a refund for a deposit it refuses, and the
        // TEP-89 discovery a fresh pool sends itself.
        expect(GasBudget.CREATE_POOL).toBeGreaterThanOrEqual(toNano('0.055'));
        expect(GasBudget.CLAIM).toBeGreaterThanOrEqual(toNano('0.05'));
        expect(GasBudget.JETTON_FORWARD).toBeGreaterThanOrEqual(toNano('0.045'));
        // A jetton wallet chain costs about 0.05 above whatever it forwards, and the excess
        // comes back to the sender, so this side of it is only ever a question of headroom.
        expect(GasBudget.JETTON_TRANSFER - GasBudget.JETTON_FORWARD).toBeGreaterThanOrEqual(toNano('0.05'));
    });
});
