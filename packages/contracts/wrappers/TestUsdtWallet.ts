import {
    Address,
    beginCell,
    Cell,
    Contract,
    contractAddress,
    ContractProvider,
    Sender,
    SendMode,
} from '@ton/core';
import { JettonOpcodes } from './jetton-opcodes';

export type TestUsdtWalletConfig = {
    jettonBalance: bigint;
    ownerAddress: Address;
    minterAddress: Address;
};

export function testUsdtWalletConfigToCell(config: TestUsdtWalletConfig): Cell {
    return beginCell()
        .storeCoins(config.jettonBalance)
        .storeAddress(config.ownerAddress)
        .storeAddress(config.minterAddress)
        .endCell();
}

export class TestUsdtWallet implements Contract {
    constructor(
        readonly address: Address,
        readonly init?: { code: Cell; data: Cell },
    ) {}

    static createFromAddress(address: Address) {
        return new TestUsdtWallet(address);
    }

    static createFromConfig(config: TestUsdtWalletConfig, code: Cell, workchain = 0) {
        const data = testUsdtWalletConfigToCell(config);
        const init = { code, data };
        return new TestUsdtWallet(contractAddress(workchain, init), init);
    }

    async sendTransfer(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint;
            queryId?: bigint;
            jettonAmount: bigint;
            recipient: Address;
            sendExcessesTo?: Address | null;
            forwardTonAmount?: bigint;
            forwardPayload?: Cell | null;
        },
    ) {
        const body = beginCell()
            .storeUint(JettonOpcodes.TRANSFER, 32)
            .storeUint(opts.queryId ?? 0n, 64)
            .storeCoins(opts.jettonAmount)
            .storeAddress(opts.recipient)
            .storeAddress(opts.sendExcessesTo ?? null)
            .storeMaybeRef(null) // customPayload
            .storeCoins(opts.forwardTonAmount ?? 0n);

        if (opts.forwardPayload) {
            body.storeSlice(opts.forwardPayload.beginParse());
        } else {
            // the contract rejects a zero-length remainder, so store the "inline, empty" bit
            body.storeUint(0, 1);
        }

        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: body.endCell(),
        });
    }

    async sendBurn(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint;
            queryId?: bigint;
            jettonAmount: bigint;
            sendExcessesTo?: Address | null;
        },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(JettonOpcodes.BURN, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeCoins(opts.jettonAmount)
                .storeAddress(opts.sendExcessesTo ?? null)
                .storeMaybeRef(null) // customPayload
                .endCell(),
        });
    }

    async getWalletData(provider: ContractProvider) {
        const result = await provider.get('get_wallet_data', []);
        return {
            jettonBalance: result.stack.readBigNumber(),
            ownerAddress: result.stack.readAddress(),
            minterAddress: result.stack.readAddress(),
            jettonWalletCode: result.stack.readCell(),
        };
    }

    /** Returns 0 for a not-yet-deployed wallet instead of throwing. */
    async getBalance(provider: ContractProvider): Promise<bigint> {
        const state = await provider.getState();
        if (state.state.type !== 'active') return 0n;
        return (await this.getWalletData(provider)).jettonBalance;
    }
}
