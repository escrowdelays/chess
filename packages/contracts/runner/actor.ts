import { Address, beginCell, storeStateInit, type Sender } from '@ton/core';
import type { KeyPair } from '@ton/crypto';
import { TonClient, WalletContractV4 } from '@ton/ton';

import { signTonProof } from '../wrappers/ton-proof';
import { log, sleep } from './log';
import { readAgain, reasonOf } from './retry';

/**
 * One wallet, and the discipline needed to send from it over an HTTP endpoint.
 *
 * Two rules shape all of this. A wallet accepts exactly one external message per seqno, so
 * messages from the same actor are sent one at a time and each waits for the seqno to actually
 * move — the same lesson the oracle's writer is built around, and the difference between a
 * three-message sequence and one delivered message. And a send whose response was lost is not
 * a send that failed: the message may be in the mempool, so it is never blindly repeated. The
 * seqno is the only thing that says which of the two happened.
 */
export class Actor {
    readonly address: Address;

    private readonly contract: WalletContractV4;
    private readonly wallet;
    private readonly keys: KeyPair;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        readonly name: string,
        keys: KeyPair,
        client: TonClient,
    ) {
        this.contract = WalletContractV4.create({ workchain: 0, publicKey: keys.publicKey });
        this.wallet = client.open(this.contract);
        this.keys = keys;
        this.address = this.wallet.address;
    }

    /**
     * The `ton_proof` a real player's wallet signs when it connects to the app.
     *
     * Here it is signed outright, because the runner holds the key and has no wallet to tap. The
     * layout comes from `wrappers/ton-proof.ts`, which is the same module the oracle verifies
     * with — the point being that a run fails if the two ever drift apart.
     */
    tonProof(payload: string, domain: string) {
        return {
            ...signTonProof(
                { address: this.address, domain, timestamp: Math.floor(Date.now() / 1000), payload },
                this.keys.secretKey,
            ),
            stateInit: beginCell().store(storeStateInit(this.contract.init)).endCell().toBoc().toString('base64'),
            publicKey: this.keys.publicKey.toString('hex'),
        };
    }

    /**
     * Sends one message and returns once the wallet has taken it.
     *
     * The wallet having taken it is not the recipient having processed it — an internal message
     * still has to be delivered — so anything that depends on the effect waits for the effect.
     */
    async send(what: string, run: (via: Sender) => Promise<void>): Promise<void> {
        const task = this.queue.then(
            () => this.sendNow(what, run),
            () => this.sendNow(what, run),
        );
        this.queue = task.then(
            () => undefined,
            () => undefined,
        );
        return task;
    }

    async ton(): Promise<bigint> {
        return readAgain(`${this.name}'s balance`, () => this.wallet.getBalance());
    }

    private async sendNow(what: string, run: (via: Sender) => Promise<void>, attempts = 3): Promise<void> {
        const before = await readAgain(`${this.name}'s seqno`, () => this.wallet.getSeqno());

        for (let attempt = 1; attempt <= attempts; attempt++) {
            let refused: unknown;
            try {
                await run(this.wallet.sender(this.keys.secretKey));
            } catch (cause) {
                refused = cause;
            }

            // Asked even when the send threw, and asked before anything is retried: an endpoint
            // that dropped the response may well have forwarded the message, and a second copy
            // of a buy-in is a second buy-in. A throw only shortens how long the answer is
            // waited for — a message that did go out lands in seconds.
            if (await this.seqnoReached(before + 1, refused ? 6 : 24)) {
                log.detail(`${this.name}: ${what}`);
                return;
            }
            if (refused && attempt < attempts) {
                log.warn(`${this.name} could not send ${what}, retrying: ${reasonOf(refused)}`);
                continue;
            }
            throw refused ?? new Error(`${this.name}'s wallet never accepted ${what}`);
        }
    }

    private async seqnoReached(target: number, attempts: number, intervalMs = 2_500): Promise<boolean> {
        for (let attempt = 0; attempt < attempts; attempt++) {
            await sleep(intervalMs);
            const seqno = await readAgain(`${this.name}'s seqno`, () => this.wallet.getSeqno());
            if (seqno >= target) {
                return true;
            }
        }
        return false;
    }
}
