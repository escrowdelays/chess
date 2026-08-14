import { keyPairFromSeed } from '@ton/crypto';

import { signTonProof } from '../src/chain/contract-wrappers';
import { ErrorCode } from '../src/errors';
import { verifyTonProof, type ProofRules } from '../src/links/ton-proof';
import { DOMAIN, PROOF_RULES, testWallet } from './helpers/wallet';

const NOW = 1_800_000_000;
const CHALLENGE = 'a-challenge-the-oracle-issued';

const rules = PROOF_RULES;

const wallet = testWallet(11, 'v4', NOW);
const other = testWallet(22, 'v4', NOW);

const verify = (proof = wallet.proofFor(CHALLENGE), address = wallet.address, over: Partial<ProofRules> = {}) =>
    verifyTonProof({ proof, address, rules: { ...rules, ...over }, now: NOW });

describe('the wallet signature behind a binding', () => {
    it('accepts what a v4 wallet signs for its own address', () => {
        expect(() => verify()).not.toThrow();
    });

    it('accepts a W5 wallet too, whose key sits one bit further into its data', () => {
        // W5 opens its data with a "signatures allowed" flag, so the public key is at bit 65
        // rather than 64. A verifier that knew only one offset would refuse every W5 player.
        const w5 = testWallet(33, 'v5', NOW);

        expect(() => verify(w5.proofFor(CHALLENGE), w5.address)).not.toThrow();
    });

    it('accepts a wallet that does not report its public key, reading it out of the state instead', () => {
        const proof = wallet.proofFor(CHALLENGE);
        delete proof.publicKey;

        expect(() => verify(proof)).not.toThrow();
    });

    it('refuses a signature made by a key that is not the wallet´s', () => {
        const impostor = keyPairFromSeed(Buffer.alloc(32, 99));
        const proof = wallet.proofFor(CHALLENGE);
        proof.signature = signTonProof(
            { address: wallet.address, domain: DOMAIN, timestamp: NOW, payload: CHALLENGE },
            impostor.secretKey,
        ).signature;

        expect(() => verify(proof)).toThrow(expect.objectContaining({ code: ErrorCode.TON_PROOF_INVALID }));
    });

    /**
     * The whole point of the feature: this is the request that used to succeed. Someone who wants
     * to park their Lichess account on a wallet they do not own has their own proof and somebody
     * else's address, and the two do not fit together.
     */
    it('refuses a proof presented for somebody else´s address', () => {
        expect(() => verify(other.proofFor(CHALLENGE), wallet.address)).toThrow(
            expect.objectContaining({ code: ErrorCode.TON_PROOF_INVALID }),
        );
    });

    it('refuses a public key that is not the one inside the wallet', () => {
        const proof = wallet.proofFor(CHALLENGE);
        proof.publicKey = other.keys.publicKey.toString('hex');

        expect(() => verify(proof)).toThrow(
            expect.objectContaining({
                code: ErrorCode.TON_PROOF_INVALID,
                message: expect.stringContaining('not the one inside the wallet'),
            }),
        );
    });

    it('refuses a proof signed for another app', () => {
        const elsewhere = { lengthBytes: 'evil.example'.length, value: 'evil.example' };

        expect(() => verify(wallet.proofFor(CHALLENGE, { domain: elsewhere }))).toThrow(
            expect.objectContaining({
                code: ErrorCode.TON_PROOF_INVALID,
                message: expect.stringContaining('evil.example'),
            }),
        );
    });

    /**
     * The domain is inside the signed bytes, not merely next to them. Two apps this oracle serves
     * cannot lend each other a signature, which is what makes the domain worth signing at all.
     */
    it('refuses a signature made for one allowed domain and presented as another', () => {
        const second = 'preview.chesscrow.test';
        const proof = wallet.proofFor(CHALLENGE);
        proof.domain = { lengthBytes: second.length, value: second };

        expect(() => verify(proof, wallet.address, { allowedDomains: [DOMAIN, second] })).toThrow(
            expect.objectContaining({ code: ErrorCode.TON_PROOF_INVALID }),
        );
    });

    /** Same reasoning for the challenge: a captured proof cannot be re-aimed at a fresh nonce. */
    it('refuses a signature made over a different challenge', () => {
        const proof = wallet.proofFor('some other challenge');
        proof.payload = CHALLENGE;

        expect(() => verify(proof)).toThrow(expect.objectContaining({ code: ErrorCode.TON_PROOF_INVALID }));
    });

    it('refuses a proof older than the window, naming its age', () => {
        const stale = wallet.proofFor(CHALLENGE, { timestamp: NOW - 901 });

        expect(() => verify(stale)).toThrow(
            expect.objectContaining({
                code: ErrorCode.TON_PROOF_EXPIRED,
                message: expect.stringContaining('901 seconds old'),
            }),
        );
    });

    it('accepts one from the last second of the window', () => {
        expect(() => verify(wallet.proofFor(CHALLENGE, { timestamp: NOW - 900 }))).not.toThrow();
    });

    it('tolerates a clock that runs a little ahead, but not one that runs away', () => {
        expect(() => verify(wallet.proofFor(CHALLENGE, { timestamp: NOW + 60 }))).not.toThrow();
        expect(() => verify(wallet.proofFor(CHALLENGE, { timestamp: NOW + 61 }))).toThrow(
            expect.objectContaining({ code: ErrorCode.TON_PROOF_EXPIRED }),
        );
    });

    it('refuses a state init that is not a cell at all', () => {
        const proof = wallet.proofFor(CHALLENGE);
        proof.stateInit = 'not-a-boc';

        expect(() => verify(proof)).toThrow(expect.objectContaining({ code: ErrorCode.TON_PROOF_INVALID }));
    });

    it('refuses a malformed public key without trying to use it', () => {
        const proof = wallet.proofFor(CHALLENGE);
        proof.publicKey = 'c0ffee';

        expect(() => verify(proof)).toThrow(expect.objectContaining({ code: ErrorCode.TON_PROOF_INVALID }));
    });
});
