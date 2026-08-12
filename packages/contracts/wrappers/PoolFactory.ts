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
import { PoolOpcodes } from './pool-opcodes';
import { OracleConfig, oracleConfigToCell, PoolTerms, poolTermsToCell } from './pool-config';

export type PoolFactoryConfig = {
    adminAddress: Address;
    jettonMasterAddress: Address;
    poolsCreated?: number;
    /**
     * Shortest quarantine any pool from this factory may set. Deploy a testnet factory with 0
     * so demos do not take three days; a mainnet factory uses 72 hours, which is what Lichess
     * asks for before paying out on results its cheat detection may still revise.
     */
    minQuarantinePeriod: number;
    oracle: OracleConfig;
    poolCode: Cell;
};

export function poolFactoryConfigToCell(config: PoolFactoryConfig): Cell {
    return beginCell()
        .storeAddress(config.adminAddress)
        .storeAddress(config.jettonMasterAddress)
        .storeUint(config.poolsCreated ?? 0, 32)
        .storeUint(config.minQuarantinePeriod, 32)
        .storeRef(oracleConfigToCell(config.oracle))
        .storeRef(config.poolCode)
        .endCell();
}

export type FactoryDataReply = {
    adminAddress: Address;
    jettonMasterAddress: Address;
    poolsCreated: number;
    minQuarantinePeriod: number;
    oracleAddress: Address;
    oraclePublicKey: bigint;
    poolCode: Cell;
};

export class PoolFactory implements Contract {
    constructor(
        readonly address: Address,
        readonly init?: { code: Cell; data: Cell },
    ) {}

    static createFromAddress(address: Address) {
        return new PoolFactory(address);
    }

    static createFromConfig(config: PoolFactoryConfig, code: Cell, workchain = 0) {
        const init = { code, data: poolFactoryConfigToCell(config) };
        return new PoolFactory(contractAddress(workchain, init), init);
    }

    async sendDeploy(provider: ContractProvider, via: Sender, value: bigint) {
        await provider.internal(via, {
            value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell().endCell(),
        });
    }

    /**
     * The caller picks `poolSeqno`, which lets a client show the pool address before the pool
     * exists. Reusing a seqno is safe: the deploy lands on the pool already at that address,
     * which refuses a second initialization.
     */
    async sendCreatePool(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; queryId?: bigint; poolSeqno: number; terms: PoolTerms },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.CREATE_POOL, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeUint(opts.poolSeqno, 32)
                .storeRef(poolTermsToCell(opts.terms))
                .endCell(),
        });
    }

    /** Applies to pools created from now on; every existing pool keeps its own snapshot. */
    async sendSetOracle(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; queryId?: bigint; oracle: OracleConfig },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.SET_ORACLE, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeRef(oracleConfigToCell(opts.oracle))
                .endCell(),
        });
    }

    async sendSetPoolCode(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; queryId?: bigint; poolCode: Cell },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.SET_POOL_CODE, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeRef(opts.poolCode)
                .endCell(),
        });
    }

    async sendSetAdmin(
        provider: ContractProvider,
        via: Sender,
        opts: { value: bigint; queryId?: bigint; newAdmin: Address },
    ) {
        await provider.internal(via, {
            value: opts.value,
            sendMode: SendMode.PAY_GAS_SEPARATELY,
            body: beginCell()
                .storeUint(PoolOpcodes.SET_FACTORY_ADMIN, 32)
                .storeUint(opts.queryId ?? 0n, 64)
                .storeAddress(opts.newAdmin)
                .endCell(),
        });
    }

    async getFactoryData(provider: ContractProvider): Promise<FactoryDataReply> {
        const { stack } = await provider.get('get_factory_data', []);
        return {
            adminAddress: stack.readAddress(),
            jettonMasterAddress: stack.readAddress(),
            poolsCreated: stack.readNumber(),
            minQuarantinePeriod: stack.readNumber(),
            oracleAddress: stack.readAddress(),
            oraclePublicKey: stack.readBigNumber(),
            poolCode: stack.readCell(),
        };
    }

    async getPoolAddress(provider: ContractProvider, creator: Address, poolSeqno: number): Promise<Address> {
        const { stack } = await provider.get('get_pool_address', [
            { type: 'slice', cell: beginCell().storeAddress(creator).endCell() },
            { type: 'int', value: BigInt(poolSeqno) },
        ]);
        return stack.readAddress();
    }
}
