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

export type TestUsdtMasterConfig = {
    totalSupply: bigint;
    adminAddress: Address;
    content: Cell;
    jettonWalletCode: Cell;
};

export function testUsdtMasterConfigToCell(config: TestUsdtMasterConfig): Cell {
    return beginCell()
        .storeCoins(config.totalSupply)
        .storeAddress(config.adminAddress)
        .storeRef(config.content)
        .storeRef(config.jettonWalletCode)
        .endCell();
}

/**
 * Body of an `InternalTransferStep` message (op 0x178d4519), used both when minting
 * and when one jetton wallet pays another.
 */
export function buildInternalTransferBody(opts: {
    queryId?: bigint;
    jettonAmount: bigint;
    transferInitiator: Address | null;
    sendExcessesTo: Address | null;
    forwardTonAmount?: bigint;
    forwardPayload?: Cell | null;
}): Cell {
    const body = beginCell()
        .storeUint(JettonOpcodes.INTERNAL_TRANSFER, 32)
        .storeUint(opts.queryId ?? 0n, 64)
        .storeCoins(opts.jettonAmount)
        .storeAddress(opts.transferInitiator)
        .storeAddress(opts.sendExcessesTo)
        .storeCoins(opts.forwardTonAmount ?? 0n);

    if (opts.forwardPayload) {
        body.storeSlice(opts.forwardPayload.beginParse());
    } else {
        // one zero bit: an empty inline payload, satisfies the non-empty remainder check
        body.storeUint(0, 1);
    }

    return body.endCell();
}

export class TestUsdtMaster implements Contract {
    constructor(
        readonly address: Address,
        readonly init?: { code: Cell; data: Cell },
    ) {}

    static createFromAddress(address: Address) {
        return new TestUsdtMaster(address);
    }

    static createFromConfig(config: TestUsdtMasterConfig, code: Cell, workchain = 0) {
        const data = testUsdtMasterConfigToCell(config);
        const init = { code, data };
        return new TestUsdtMaster(contractAddress(workchain, init), init);
    }

    async sendDeploy(provider: ContractProvider, via: Sender, value: bigint) {
        await provider.internal(via, {
            value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell().endCell(),
        });
    }

    /** Admin-only mint (TEP-74 style). */
    async sendMint(
        provider: ContractProvider,
        via: Sender,
        opts: {
            value: bigint;
            queryId?: bigint;
            recipient: Address;
            jettonAmount: bigint;
            /** TON attached to the deploy/transfer message towards the recipient wallet */
            tonAmount: bigint;
            forwardTonAmount?: bigint;
        },
    ) {
        const internalTransfer = buildInternalTransferBody({
            queryId: opts.queryId,
            jettonAmount: opts.jettonAmount,
            transferInitiator: null,
            sendExcessesTo: null,
            forwardTonAmount: opts.forwardTonAmount ?? 0n,
        });

        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(JettonOpcodes.MINT, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeAddress(opts.recipient)
                .storeCoins(opts.tonAmount)
                .storeRef(internalTransfer)
                .endCell(),
        });
    }

    /** Testnet faucet: anyone may call it, always mints FAUCET_AMOUNT to the sender. */
    async sendFaucet(provider: ContractProvider, via: Sender, opts: { value: bigint; queryId?: bigint }) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(JettonOpcodes.FAUCET_MINT, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .endCell(),
        });
    }

    async sendChangeAdmin(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; queryId?: bigint; newAdmin: Address },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(JettonOpcodes.CHANGE_ADMIN, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeAddress(opts.newAdmin)
                .endCell(),
        });
    }

    async sendChangeContent(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; queryId?: bigint; newContent: Cell },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(JettonOpcodes.CHANGE_CONTENT, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeRef(opts.newContent)
                .endCell(),
        });
    }

    /** TEP-89 wallet address discovery, answered with op 0xd1735400. */
    async sendRequestWalletAddress(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; queryId?: bigint; ownerAddress: Address; includeOwnerAddress: boolean },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(JettonOpcodes.REQUEST_WALLET_ADDRESS, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeAddress(opts.ownerAddress)
                .storeBit(opts.includeOwnerAddress)
                .endCell(),
        });
    }

    async getJettonData(provider: ContractProvider) {
        const result = await provider.get('get_jetton_data', []);
        return {
            totalSupply: result.stack.readBigNumber(),
            mintable: result.stack.readBoolean(),
            adminAddress: result.stack.readAddress(),
            content: result.stack.readCell(),
            jettonWalletCode: result.stack.readCell(),
        };
    }

    async getWalletAddress(provider: ContractProvider, owner: Address): Promise<Address> {
        const result = await provider.get('get_wallet_address', [
            { type: 'slice', cell: beginCell().storeAddress(owner).endCell() },
        ]);
        return result.stack.readAddress();
    }
}
