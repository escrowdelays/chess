import { Address, toNano } from '@ton/core';
import type { KeyPair } from '@ton/crypto';
import { TonClient, WalletContractV4 } from '@ton/ton';

import { ErrorCode, OracleError } from '../errors';
import { ChallengePool } from './contract-wrappers';

export type ScoreChunk = {
    scores: [Address, number][];
    /** The chunk that closes the report and starts the quarantine. */
    isFinal: boolean;
};

export interface PoolWriter {
    /** The address pools must have been created with; a report from anywhere else bounces. */
    readonly address: Address;
    submitResults(pool: Address, chunk: ScoreChunk): Promise<void>;
    disqualify(pool: Address, player: Address): Promise<void>;
    poke(pool: Address): Promise<void>;
}

export type PoolWriterOptions = {
    /** Attached to one `SubmitResults`; the surplus stays with the pool and funds its payouts. */
    submitResultsValue: bigint;
    disqualifyValue: bigint;
    pokeValue: bigint;
    /** How long to wait for the wallet's seqno to move before calling a send lost. */
    confirmAttempts: number;
    confirmIntervalMs: number;
};

export const defaultPoolWriterOptions: PoolWriterOptions = {
    submitResultsValue: toNano('0.1'),
    disqualifyValue: toNano('0.05'),
    pokeValue: toNano('0.05'),
    confirmAttempts: 20,
    confirmIntervalMs: 1_500,
};

/**
 * Sends the oracle's three messages from the oracle's own wallet.
 *
 * The whole class exists for one reason: a wallet contract accepts exactly one message per
 * seqno, and a report is several messages. Firing them off together means every one after the
 * first is silently dropped — the report would end without its final chunk and the pool would
 * self-cancel on `oracleDeadline` with the score already half written. So sends are queued and
 * each one waits for the seqno to actually move before the next is signed.
 */
export class TonPoolWriter implements PoolWriter {
    readonly address: Address;

    private readonly wallet;
    private readonly secretKey: Buffer;
    private queue: Promise<unknown> = Promise.resolve();

    constructor(
        private readonly client: TonClient,
        keys: KeyPair,
        private readonly options: PoolWriterOptions = defaultPoolWriterOptions,
    ) {
        this.wallet = client.open(WalletContractV4.create({ workchain: 0, publicKey: keys.publicKey }));
        this.secretKey = keys.secretKey;
        this.address = this.wallet.address;
    }

    async submitResults(pool: Address, chunk: ScoreChunk): Promise<void> {
        await this.send((sender) =>
            this.poolAt(pool).sendSubmitResults(sender, {
                value: this.options.submitResultsValue,
                scores: chunk.scores,
                isFinal: chunk.isFinal,
            }),
        );
    }

    async disqualify(pool: Address, player: Address): Promise<void> {
        await this.send((sender) =>
            this.poolAt(pool).sendDisqualify(sender, { value: this.options.disqualifyValue, player }),
        );
    }

    async poke(pool: Address): Promise<void> {
        await this.send((sender) => this.poolAt(pool).sendPoke(sender, { value: this.options.pokeValue }));
    }

    private poolAt(address: Address) {
        return this.client.open(ChallengePool.createFromAddress(address));
    }

    private send(run: (sender: ReturnType<typeof this.wallet.sender>) => Promise<void>): Promise<void> {
        const task = this.queue.then(
            () => this.sendNow(run),
            () => this.sendNow(run),
        );
        this.queue = task.then(
            () => undefined,
            () => undefined,
        );
        return task;
    }

    private async sendNow(run: (sender: ReturnType<typeof this.wallet.sender>) => Promise<void>): Promise<void> {
        const before = await this.call('read', () => this.wallet.getSeqno());
        await this.call('send', () => run(this.wallet.sender(this.secretKey)));
        await this.waitForSeqno(before + 1);
    }

    /**
     * A wallet's seqno advancing is the only confirmation available over the HTTP API that a
     * message was accepted rather than dropped in the mempool.
     */
    private async waitForSeqno(target: number): Promise<void> {
        for (let attempt = 0; attempt < this.options.confirmAttempts; attempt++) {
            await new Promise((resolve) => setTimeout(resolve, this.options.confirmIntervalMs));
            const seqno = await this.call('read', () => this.wallet.getSeqno());
            if (seqno >= target) {
                return;
            }
        }
        throw OracleError.upstream(
            ErrorCode.CHAIN_UNAVAILABLE,
            'The oracle wallet did not confirm the transaction in time',
            { wallet: this.address.toString(), expectedSeqno: target },
        );
    }

    /**
     * Reading the wallet and sending from it fail the same way and mean opposite things: a read
     * that failed has changed nothing, while a send that failed may have landed anyway and be
     * waiting in the mempool. Reported as one message they are indistinguishable in a log, and
     * the second one is the case where retrying blindly sends a message twice.
     */
    private async call<T>(stage: 'read' | 'send', run: () => Promise<T>): Promise<T> {
        try {
            return await run();
        } catch (cause) {
            throw OracleError.upstream(
                ErrorCode.CHAIN_UNAVAILABLE,
                stage === 'read'
                    ? 'Could not read the oracle wallet over the TON network'
                    : 'Could not send a message from the oracle wallet',
                { cause: String(cause).slice(0, 300) },
            );
        }
    }
}
