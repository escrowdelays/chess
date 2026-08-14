import { createHash } from 'node:crypto';

import type { Address } from '@ton/core';
import { sign } from '@ton/crypto';

/**
 * The bytes a wallet signs when a dApp asks for `ton_proof` — the layout, and nothing else.
 *
 * This is a layout two sides of the project have to agree on byte for byte: the oracle verifies
 * a proof produced by somebody's wallet, and the runner produces one for a wallet whose keys it
 * holds. Two transcriptions of one layout is precisely what went wrong with `PoolConfig` on
 * Этап 5, so there is one, and it lives in the package both of them already depend on.
 *
 * Transcribed from the TON Connect specification, "Address proof signature (`ton_proof`)":
 *
 *     message   = utf8("ton-proof-item-v2/") ++ workchain ++ addressHash ++
 *                 domainLength ++ domain ++ timestamp ++ payload
 *     signature = Ed25519(sha256(0xffff ++ utf8("ton-connect") ++ sha256(message)))
 *
 * The endianness is not uniform and not guessable: the workchain is big-endian, the domain length
 * and the timestamp are little-endian. Getting one of the three wrong produces a signature that
 * does not verify, with nothing anywhere to say why — which is the reason this file has exactly
 * one job and a specification quote above it.
 */

const PROOF_PREFIX = 'ton-proof-item-v2/';
const CONNECT_PREFIX = 'ton-connect';

export type TonProofMessage = {
    /** The wallet the proof is about; both its workchain and its hash are signed. */
    address: Address;
    /** Host and port as a wallet reports them, e.g. `localhost:5173`. */
    domain: string;
    /**
     * The length the signer put in the message, normally the byte length of the domain. Taken as
     * given rather than recomputed, because it is the signed value: a wallet that counts
     * differently is a signature that fails to verify, not a proof to be repaired here.
     */
    domainLengthBytes?: number;
    /** Unix seconds from the signer's own clock. */
    timestamp: number;
    payload: string;
};

/** The 32 bytes an ed25519 signature is made over. */
export function tonProofMessageHash(message: TonProofMessage): Buffer {
    const workchain = Buffer.alloc(4);
    // Signed on purpose: the masterchain is -1, and `writeUInt32BE` throws on a negative.
    workchain.writeInt32BE(message.address.workChain);

    const domainLength = Buffer.alloc(4);
    domainLength.writeUInt32LE(message.domainLengthBytes ?? Buffer.byteLength(message.domain, 'utf8'));

    const timestamp = Buffer.alloc(8);
    timestamp.writeBigUInt64LE(BigInt(message.timestamp));

    const signed = Buffer.concat([
        Buffer.from(PROOF_PREFIX, 'utf8'),
        workchain,
        message.address.hash,
        domainLength,
        Buffer.from(message.domain, 'utf8'),
        timestamp,
        Buffer.from(message.payload, 'utf8'),
    ]);

    return sha256(Buffer.concat([Buffer.from([0xff, 0xff]), Buffer.from(CONNECT_PREFIX, 'utf8'), sha256(signed)]));
}

/** The signed half of a `TonProofItemReply`, as a wallet would fill it in. */
export type SignedTonProof = {
    timestamp: number;
    domain: { lengthBytes: number; value: string };
    /** base64, as it travels over HTTP. */
    signature: string;
    payload: string;
};

/**
 * Signs a proof the way a wallet signs one.
 *
 * Only a wallet does this in production; here it is the runner, which owns its players' keys and
 * has no browser to ask. Sharing it with the verifier's layout is the point — a proof the runner
 * signs is refused by the oracle if the two ever disagree, but a run failing on its first login
 * is a much later and much more confusing way to learn it.
 */
export function signTonProof(message: TonProofMessage, secretKey: Buffer): SignedTonProof {
    return {
        timestamp: message.timestamp,
        domain: {
            lengthBytes: message.domainLengthBytes ?? Buffer.byteLength(message.domain, 'utf8'),
            value: message.domain,
        },
        signature: sign(tonProofMessageHash(message), secretKey).toString('base64'),
        payload: message.payload,
    };
}

function sha256(value: Buffer): Buffer {
    return createHash('sha256').update(value).digest();
}
