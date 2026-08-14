import { Address, beginCell, storeStateInit } from '@ton/core';
import { keyPairFromSeed, type KeyPair } from '@ton/crypto';
import { WalletContractV4, WalletContractV5R1 } from '@ton/ton';

import { signTonProof } from '../../src/chain/contract-wrappers';
import type { ProofRules, TonProof } from '../../src/links/ton-proof';

/**
 * A wallet with keys, standing in for a player's Tonkeeper.
 *
 * Real wallet contracts on purpose, not hand-built cells: what the verifier checks is that the
 * state init hashes to the address and that the key sits where a standard wallet keeps it, and
 * both of those are properties of the actual contracts. `WalletContractV4` and
 * `WalletContractV5R1` differ in exactly the way the verifier has to tolerate — W5 puts a flag
 * bit in front of the seqno, moving the key by one bit.
 */
export type TestWallet = {
    address: Address;
    keys: KeyPair;
    /** base64 BOC of the wallet's initial state, as TON Connect reports it. */
    stateInit: string;
    /** A proof this wallet would produce for the given challenge. */
    proofFor(payload: string, overrides?: Partial<TonProof> & { domain?: TonProof['domain'] }): TonProof;
};

export const DOMAIN = 'localhost:5173';

/** What the oracle is configured with in tests: one app, the defaults from `.env.example`. */
export const PROOF_RULES: ProofRules = { allowedDomains: [DOMAIN], maxAgeSeconds: 900, clockSkewSeconds: 60 };

export function testWallet(seed: number, version: 'v4' | 'v5' = 'v4', now = 1_800_000_000): TestWallet {
    const keys = keyPairFromSeed(Buffer.alloc(32, seed));
    const contract =
        version === 'v4'
            ? WalletContractV4.create({ workchain: 0, publicKey: keys.publicKey })
            : WalletContractV5R1.create({ workchain: 0, publicKey: keys.publicKey });

    const stateInit = beginCell().store(storeStateInit(contract.init)).endCell().toBoc().toString('base64');

    return {
        address: contract.address,
        keys,
        stateInit,
        proofFor(payload, overrides = {}) {
            const domain = overrides.domain ?? { lengthBytes: Buffer.byteLength(DOMAIN), value: DOMAIN };
            const signed = signTonProof(
                {
                    address: contract.address,
                    domain: domain.value,
                    domainLengthBytes: domain.lengthBytes,
                    timestamp: overrides.timestamp ?? now,
                    payload,
                },
                keys.secretKey,
            );

            return {
                ...signed,
                stateInit,
                publicKey: keys.publicKey.toString('hex'),
                ...overrides,
                domain,
            };
        },
    };
}
