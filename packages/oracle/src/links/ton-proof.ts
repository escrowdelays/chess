import { Address, Cell, loadStateInit } from '@ton/core';
import { signVerify } from '@ton/crypto';

import { tonProofMessageHash } from '../chain/contract-wrappers';
import { ErrorCode, OracleError } from '../errors';

/**
 * The wallet half of a binding: evidence that whoever asks to bind an address holds its key.
 *
 * OAuth proves the Lichess account. Nothing used to prove the TON address — the client simply
 * named one — so anyone could park their own Lichess account on somebody else's wallet. Nothing
 * could be *spent* that way, because a permit only works for a buy-in sent from the address it
 * was issued to, but the address's owner had to run the flow themselves to undo it. `ton_proof`
 * is what TON Connect has the wallet sign at connect time, and checking it turns "this address
 * is mine" into "this address's key signed for this app, a moment ago".
 *
 * **All of this is offline, and that is the design.** The public key could be read from the
 * wallet with a `get_public_key` call, but it is already inside the state init the wallet sends
 * along, and a state init whose hash equals the address *is* that wallet's initial state: an
 * attacker cannot produce one for an address they do not own, because the address is that hash.
 * Keeping the check off the chain keeps the binding path free of Toncenter — which drops requests
 * in bursts and would turn a login into `CHAIN_UNAVAILABLE` — and keeps this function testable
 * without a network, like every other rule in this service.
 */

/** A `TonProofItemReply` as it arrives over HTTP, with the address item's fields folded in. */
export type TonProof = {
    /** Unix seconds from the wallet's clock. */
    timestamp: number;
    domain: { lengthBytes: number; value: string };
    /** base64. */
    signature: string;
    /** Whatever the app asked to have signed; here, a challenge this service issued. */
    payload: string;
    /** base64 BOC — `TonAddressItemReply.walletStateInit`. */
    stateInit: string;
    /** hex — `TonAddressItemReply.publicKey`. Not every wallet reports it. */
    publicKey?: string;
};

export type ProofRules = {
    /** Domains a proof may be signed for: host and port, exactly as a wallet reports them. */
    allowedDomains: string[];
    /** How long a signature stays acceptable after the wallet made it. */
    maxAgeSeconds: number;
    /** How far ahead of us a wallet's clock may be before its proof looks like a forgery. */
    clockSkewSeconds: number;
};

/**
 * Where the public key sits inside wallet data. v3 and v4 open with a seqno and a subwallet id,
 * 32 bits each; W5 puts a one-bit "signatures allowed" flag in front of them.
 *
 * Both offsets are tried, and no table of known wallet code hashes is needed to decide between
 * them — such a table goes stale with every new wallet version, and it is not what makes this
 * safe. The state init is already pinned to the address by its hash, so every candidate read out
 * of it belongs to that wallet; the signature then has to match the one the caller claims.
 */
const PUBLIC_KEY_BIT_OFFSETS = [64, 65];

const PUBLIC_KEY_BITS = 256;

/**
 * Throws unless the proof was made by the key behind `address`, for one of our domains, just now.
 *
 * The payload is *not* checked here — it is signed, so it is bound to whatever the caller sent —
 * because deciding whether it is a challenge this service actually issued needs the list of live
 * challenges, and that is state. The caller checks it; this function stays pure.
 */
export function verifyTonProof(input: { proof: TonProof; address: Address; rules: ProofRules; now: number }): void {
    const { proof, address, rules, now } = input;

    if (!rules.allowedDomains.includes(proof.domain.value)) {
        throw new OracleError(
            ErrorCode.TON_PROOF_INVALID,
            400,
            `This wallet signed in to "${proof.domain.value}", which is not an app this oracle serves`,
            { domain: proof.domain.value, allowed: rules.allowedDomains },
        );
    }

    const age = now - proof.timestamp;
    if (age > rules.maxAgeSeconds) {
        throw new OracleError(
            ErrorCode.TON_PROOF_EXPIRED,
            400,
            `This wallet signature is ${age} seconds old; reconnect the wallet and try again`,
        );
    }
    if (-age > rules.clockSkewSeconds) {
        // A signature from the future is either a clock that is wrong or a number that was made
        // up; neither is something to accept, and the message names the curable one.
        throw new OracleError(
            ErrorCode.TON_PROOF_EXPIRED,
            400,
            `This wallet signature is dated ${-age} seconds in the future; check the device's clock`,
        );
    }

    const stateInit = parseStateInit(proof.stateInit);
    if (!stateInit.hash().equals(address.hash)) {
        // The address of a contract *is* the hash of its initial state, so this is the whole
        // reason the key below can be trusted: a state init that hashes to this address was not
        // made up by somebody else.
        throw new OracleError(
            ErrorCode.TON_PROOF_INVALID,
            400,
            'The wallet state in this proof does not belong to the address it is for',
        );
    }

    const candidates = publicKeysIn(stateInit);
    if (candidates.length === 0) {
        throw new OracleError(
            ErrorCode.TON_PROOF_INVALID,
            400,
            'No public key could be read out of this wallet, so its signature cannot be checked',
        );
    }

    const claimed = parseClaimedKey(proof.publicKey);
    if (claimed && !candidates.some((candidate) => candidate.equals(claimed))) {
        throw new OracleError(
            ErrorCode.TON_PROOF_INVALID,
            400,
            'The public key offered with this proof is not the one inside the wallet',
        );
    }

    const hash = tonProofMessageHash({
        address,
        domain: proof.domain.value,
        domainLengthBytes: proof.domain.lengthBytes,
        timestamp: proof.timestamp,
        payload: proof.payload,
    });
    const signature = Buffer.from(proof.signature, 'base64');
    const keys = claimed ? [claimed] : candidates;

    // Plain ed25519, which is what a wallet on TON mainnet or testnet signs with. Signatures on an
    // L2 are separated by a domain derived from that chain's global id, so a wallet connected to
    // one is refused here rather than mistakenly accepted — and this project is TON-only.
    if (!keys.some((key) => signVerify(hash, signature, key))) {
        throw new OracleError(
            ErrorCode.TON_PROOF_INVALID,
            400,
            'The wallet signature in this proof does not check out',
        );
    }
}

function parseStateInit(base64: string): Cell {
    let cell: Cell;
    try {
        cell = Cell.fromBase64(base64);
    } catch {
        throw new OracleError(ErrorCode.TON_PROOF_INVALID, 400, 'The wallet state in this proof is not a cell');
    }
    return cell;
}

/**
 * Every 256-bit run inside the wallet's data that a standard wallet keeps its key at.
 *
 * Reading the data needs the state init unwrapped, because `code` and `data` are references
 * rather than inline fields.
 */
function publicKeysIn(stateInit: Cell): Buffer[] {
    let data: Cell | null | undefined;
    try {
        data = loadStateInit(stateInit.beginParse()).data;
    } catch {
        return [];
    }
    if (!data) {
        return [];
    }

    const keys: Buffer[] = [];
    for (const offset of PUBLIC_KEY_BIT_OFFSETS) {
        const slice = data.beginParse();
        if (slice.remainingBits < offset + PUBLIC_KEY_BITS) {
            continue;
        }
        slice.skip(offset);
        keys.push(slice.loadBuffer(PUBLIC_KEY_BITS / 8));
    }
    return keys;
}

function parseClaimedKey(value: string | undefined): Buffer | null {
    if (!value) {
        return null;
    }
    const key = Buffer.from(value, 'hex');
    if (key.length !== PUBLIC_KEY_BITS / 8) {
        throw new OracleError(ErrorCode.TON_PROOF_INVALID, 400, 'The public key offered with this proof is malformed');
    }
    return key;
}
