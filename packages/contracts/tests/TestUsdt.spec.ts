import { Blockchain, SandboxContract, TreasuryContract } from '@ton/sandbox';
import { Address, Cell, toNano } from '@ton/core';
import { compile } from '@ton/blueprint';
import '@ton/test-utils';

import { TestUsdtMaster } from '../wrappers/TestUsdtMaster';
import { TestUsdtWallet } from '../wrappers/TestUsdtWallet';
import { buildOnchainMetadata } from '../wrappers/jetton-content';
import { FaucetParams, JettonErrors, JettonOpcodes } from '../wrappers/jetton-opcodes';

const UNIT = 1_000_000n; // 1 token, 6 decimals

describe('TestUsdt', () => {
    let masterCode: Cell;
    let walletCode: Cell;

    let blockchain: Blockchain;
    let admin: SandboxContract<TreasuryContract>;
    let alice: SandboxContract<TreasuryContract>;
    let bob: SandboxContract<TreasuryContract>;
    let master: SandboxContract<TestUsdtMaster>;

    const walletOf = async (owner: Address): Promise<SandboxContract<TestUsdtWallet>> => {
        const addr = await master.getWalletAddress(owner);
        return blockchain.openContract(TestUsdtWallet.createFromAddress(addr));
    };

    beforeAll(async () => {
        masterCode = await compile('TestUsdtMaster');
        walletCode = await compile('TestUsdtWallet');
    });

    beforeEach(async () => {
        blockchain = await Blockchain.create();
        admin = await blockchain.treasury('admin');
        alice = await blockchain.treasury('alice');
        bob = await blockchain.treasury('bob');

        master = blockchain.openContract(
            TestUsdtMaster.createFromConfig(
                {
                    totalSupply: 0n,
                    adminAddress: admin.address,
                    content: buildOnchainMetadata({
                        name: 'ChessCrow Test USD',
                        symbol: 'tUSDT',
                        decimals: 6,
                        description: 'Testnet stand-in for USDT on TON. No value.',
                    }),
                    jettonWalletCode: walletCode,
                },
                masterCode,
            ),
        );

        const deployResult = await master.sendDeploy(admin.getSender(), toNano('0.1'));
        expect(deployResult.transactions).toHaveTransaction({
            from: admin.address,
            to: master.address,
            deploy: true,
            success: true,
        });
    });

    describe('deployment and metadata', () => {
        it('exposes the configured jetton data', async () => {
            const data = await master.getJettonData();
            expect(data.totalSupply).toBe(0n);
            expect(data.mintable).toBe(true);
            expect(data.adminAddress.toString()).toBe(admin.address.toString());
        });

        it('derives wallet addresses deterministically', async () => {
            const fromGetter = await master.getWalletAddress(alice.address);
            const computed = TestUsdtWallet.createFromConfig(
                { jettonBalance: 0n, ownerAddress: alice.address, minterAddress: master.address },
                walletCode,
            ).address;
            expect(fromGetter.toString()).toBe(computed.toString());
        });
    });

    describe('admin mint', () => {
        it('credits the recipient and grows total supply', async () => {
            const amount = 500n * UNIT;

            const res = await master.sendMint(admin.getSender(), {
                value: toNano('0.2'),
                recipient: alice.address,
                jettonAmount: amount,
                tonAmount: toNano('0.05'),
            });

            const aliceWallet = await walletOf(alice.address);
            expect(res.transactions).toHaveTransaction({
                from: master.address,
                to: aliceWallet.address,
                deploy: true,
                success: true,
            });

            expect(await aliceWallet.getBalance()).toBe(amount);
            expect((await master.getJettonData()).totalSupply).toBe(amount);
        });

        it('rejects a mint from a non-admin', async () => {
            const res = await master.sendMint(bob.getSender(), {
                value: toNano('0.2'),
                recipient: bob.address,
                jettonAmount: 1n * UNIT,
                tonAmount: toNano('0.05'),
            });

            expect(res.transactions).toHaveTransaction({
                from: bob.address,
                to: master.address,
                success: false,
                exitCode: JettonErrors.NOT_FROM_ADMIN,
            });
            expect((await master.getJettonData()).totalSupply).toBe(0n);
        });
    });

    describe('faucet', () => {
        it('lets any address self-serve test tokens', async () => {
            const res = await master.sendFaucet(alice.getSender(), { value: toNano('0.1') });

            const aliceWallet = await walletOf(alice.address);
            expect(res.transactions).toHaveTransaction({
                from: master.address,
                to: aliceWallet.address,
                deploy: true,
                success: true,
            });

            expect(await aliceWallet.getBalance()).toBe(FaucetParams.AMOUNT);
            expect((await master.getJettonData()).totalSupply).toBe(FaucetParams.AMOUNT);
        });

        it('is callable repeatedly and accumulates', async () => {
            await master.sendFaucet(alice.getSender(), { value: toNano('0.1') });
            await master.sendFaucet(alice.getSender(), { value: toNano('0.1') });

            const aliceWallet = await walletOf(alice.address);
            expect(await aliceWallet.getBalance()).toBe(FaucetParams.AMOUNT * 2n);
        });

        it('rejects a call with insufficient TON', async () => {
            const res = await master.sendFaucet(alice.getSender(), { value: toNano('0.01') });

            expect(res.transactions).toHaveTransaction({
                from: alice.address,
                to: master.address,
                success: false,
                exitCode: JettonErrors.NOT_ENOUGH_TON,
            });
            expect((await master.getJettonData()).totalSupply).toBe(0n);
        });
    });

    describe('transfers', () => {
        beforeEach(async () => {
            await master.sendFaucet(alice.getSender(), { value: toNano('0.1') });
        });

        it('moves balance between wallets', async () => {
            const aliceWallet = await walletOf(alice.address);
            const bobWallet = await walletOf(bob.address);
            const amount = 250n * UNIT;

            const res = await aliceWallet.sendTransfer(alice.getSender(), {
                value: toNano('0.2'),
                jettonAmount: amount,
                recipient: bob.address,
                sendExcessesTo: alice.address,
            });

            expect(res.transactions).toHaveTransaction({
                from: aliceWallet.address,
                to: bobWallet.address,
                deploy: true,
                success: true,
            });

            expect(await aliceWallet.getBalance()).toBe(FaucetParams.AMOUNT - amount);
            expect(await bobWallet.getBalance()).toBe(amount);
        });

        it('emits a transfer notification when forwardTonAmount is set', async () => {
            const aliceWallet = await walletOf(alice.address);
            const bobWallet = await walletOf(bob.address);

            const res = await aliceWallet.sendTransfer(alice.getSender(), {
                value: toNano('0.3'),
                jettonAmount: 10n * UNIT,
                recipient: bob.address,
                sendExcessesTo: alice.address,
                forwardTonAmount: toNano('0.05'),
            });

            expect(res.transactions).toHaveTransaction({
                from: bobWallet.address,
                to: bob.address,
                op: JettonOpcodes.TRANSFER_NOTIFICATION,
                success: true,
            });
        });

        it('rejects a transfer initiated by someone other than the owner', async () => {
            const aliceWallet = await walletOf(alice.address);

            const res = await aliceWallet.sendTransfer(bob.getSender(), {
                value: toNano('0.2'),
                jettonAmount: 1n * UNIT,
                recipient: bob.address,
            });

            expect(res.transactions).toHaveTransaction({
                from: bob.address,
                to: aliceWallet.address,
                success: false,
                exitCode: JettonErrors.NOT_FROM_OWNER,
            });
            expect(await aliceWallet.getBalance()).toBe(FaucetParams.AMOUNT);
        });

        it('rejects a transfer exceeding the balance', async () => {
            const aliceWallet = await walletOf(alice.address);

            const res = await aliceWallet.sendTransfer(alice.getSender(), {
                value: toNano('0.2'),
                jettonAmount: FaucetParams.AMOUNT + 1n,
                recipient: bob.address,
            });

            expect(res.transactions).toHaveTransaction({
                from: alice.address,
                to: aliceWallet.address,
                success: false,
                exitCode: JettonErrors.NOT_ENOUGH_BALANCE,
            });
            expect(await aliceWallet.getBalance()).toBe(FaucetParams.AMOUNT);
        });
    });

    describe('burn', () => {
        it('reduces the wallet balance and the total supply', async () => {
            await master.sendFaucet(alice.getSender(), { value: toNano('0.1') });
            const aliceWallet = await walletOf(alice.address);
            const burnAmount = 400n * UNIT;

            const res = await aliceWallet.sendBurn(alice.getSender(), {
                value: toNano('0.2'),
                jettonAmount: burnAmount,
                sendExcessesTo: alice.address,
            });

            expect(res.transactions).toHaveTransaction({
                from: aliceWallet.address,
                to: master.address,
                op: JettonOpcodes.BURN_NOTIFICATION,
                success: true,
            });

            expect(await aliceWallet.getBalance()).toBe(FaucetParams.AMOUNT - burnAmount);
            expect((await master.getJettonData()).totalSupply).toBe(FaucetParams.AMOUNT - burnAmount);
        });
    });

    describe('administration', () => {
        it('transfers admin rights', async () => {
            await master.sendChangeAdmin(admin.getSender(), {
                value: toNano('0.05'),
                newAdmin: bob.address,
            });

            expect((await master.getJettonData()).adminAddress.toString()).toBe(bob.address.toString());

            const res = await master.sendMint(admin.getSender(), {
                value: toNano('0.2'),
                recipient: admin.address,
                jettonAmount: 1n * UNIT,
                tonAmount: toNano('0.05'),
            });
            expect(res.transactions).toHaveTransaction({
                to: master.address,
                success: false,
                exitCode: JettonErrors.NOT_FROM_ADMIN,
            });
        });

        it('answers TEP-89 wallet address discovery', async () => {
            const res = await master.sendRequestWalletAddress(alice.getSender(), {
                value: toNano('0.05'),
                ownerAddress: alice.address,
                includeOwnerAddress: true,
            });

            expect(res.transactions).toHaveTransaction({
                from: master.address,
                to: alice.address,
                op: JettonOpcodes.RESPONSE_WALLET_ADDRESS,
                success: true,
            });
        });
    });
});
