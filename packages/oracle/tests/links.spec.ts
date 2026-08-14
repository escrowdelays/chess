import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Address } from '@ton/core';

import { ErrorCode, OracleError } from '../src/errors';
import { LinkingService } from '../src/links/service';
import { FileLinkStore, MemoryLinkStore, type AccountLink } from '../src/links/store';
import { blitzUser, StubLichessClient } from './helpers/lichess';
import { addressOf } from './helpers/pool';
import { PROOF_RULES, testWallet, type TestWallet } from './helpers/wallet';

const NOW = 1_800_000_000;

const linkOf = (address: Address, lichessId: string, at = NOW): AccountLink => ({
    tonAddress: address.toRawString(),
    lichessId,
    username: lichessId,
    linkedAt: at,
});

describe('the account binding table', () => {
    it('answers from either side', async () => {
        const store = new MemoryLinkStore();
        await store.save(linkOf(addressOf(1), 'alice'));

        expect(await store.findByAddress(addressOf(1).toRawString())).toMatchObject({ lichessId: 'alice' });
        expect(await store.findByLichessId('alice')).toMatchObject({ tonAddress: addressOf(1).toRawString() });
    });

    it('keeps one Lichess account on one address: rebinding evicts the old wallet', async () => {
        const store = new MemoryLinkStore();
        await store.save(linkOf(addressOf(1), 'alice'));
        await store.save(linkOf(addressOf(2), 'alice'));

        expect(await store.findByAddress(addressOf(1).toRawString())).toBeNull();
        expect(await store.findByAddress(addressOf(2).toRawString())).toMatchObject({ lichessId: 'alice' });
        expect(await store.list()).toHaveLength(1);
    });

    it('keeps one address on one Lichess account: rebinding evicts the old account', async () => {
        const store = new MemoryLinkStore();
        await store.save(linkOf(addressOf(1), 'alice'));
        await store.save(linkOf(addressOf(1), 'bob'));

        expect(await store.findByLichessId('alice')).toBeNull();
        expect(await store.findByLichessId('bob')).toMatchObject({ tonAddress: addressOf(1).toRawString() });
        expect(await store.list()).toHaveLength(1);
    });

    it('survives a restart', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'chesscrow-links-'));
        const path = join(directory, 'nested', 'links.json');

        try {
            const store = await FileLinkStore.open(path);
            await store.save(linkOf(addressOf(1), 'alice'));

            const reopened = await FileLinkStore.open(path);
            expect(await reopened.findByLichessId('alice')).toMatchObject({
                tonAddress: addressOf(1).toRawString(),
            });
            expect(JSON.parse(await readFile(path, 'utf8'))).toHaveLength(1);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    // Same file, same collision as the seat ledger's: two players coming back from Lichess at
    // once each write this table, and a shared temporary name made the second write fail.
    it('saves bindings written in the same moment, without one write undoing another', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'chesscrow-links-'));
        const path = join(directory, 'links.json');

        try {
            const store = await FileLinkStore.open(path);
            const accounts = ['alice', 'bob', 'carol', 'dave', 'erin'];

            await Promise.all(accounts.map((lichessId, index) => store.save(linkOf(addressOf(index + 1), lichessId))));

            expect(await store.list()).toHaveLength(accounts.length);
            expect(JSON.parse(await readFile(path, 'utf8'))).toHaveLength(accounts.length);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });

    it('starts empty when the file does not exist yet', async () => {
        const directory = await mkdtemp(join(tmpdir(), 'chesscrow-links-'));
        try {
            const store = await FileLinkStore.open(join(directory, 'links.json'));
            expect(await store.list()).toEqual([]);
        } finally {
            await rm(directory, { recursive: true, force: true });
        }
    });
});

describe('linking a wallet to a Lichess account', () => {
    const wallet = testWallet(1, 'v4', NOW);

    const setup = (now: () => number = () => NOW) => {
        const lichess = new StubLichessClient();
        const store = new MemoryLinkStore();
        const service = new LinkingService(
            { store, lichess, now },
            {
                lichessBaseUrl: 'https://lichess.org',
                clientId: 'chesscrow-oracle',
                redirectUri: 'http://localhost:8787/auth/lichess/callback',
                sessionTtlSeconds: 600,
                proof: PROOF_RULES,
            },
        );
        return { lichess, store, service };
    };

    /** Starting a login now takes a wallet signature, so every test walks both steps. */
    const start = (service: LinkingService, signer: TestWallet = wallet, usernameHint?: string) => {
        const challenge = service.challenge();
        return service.start({
            tonAddress: signer.address,
            proof: signer.proofFor(challenge.payload),
            usernameHint,
        });
    };

    it('completes the flow and records the binding', async () => {
        const { lichess, service } = setup();
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addCode('code-1', 'alice');

        const started = start(service);
        const link = await service.complete({ state: started.state, code: 'code-1' });

        expect(link).toMatchObject({ tonAddress: wallet.address.toRawString(), lichessId: 'alice' });
        expect(await service.linkOf(wallet.address)).toMatchObject({ lichessId: 'alice' });
    });

    it('redeems the code with the verifier the challenge was derived from', async () => {
        const { lichess, service } = setup();
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addCode('code-1', 'alice');

        const started = start(service);
        await service.complete({ state: started.state, code: 'code-1' });

        const exchange = lichess.calls.find((call) => call.startsWith('exchangeCode:'));
        const verifier = exchange?.split(':')[2] ?? '';
        expect(verifier.length).toBeGreaterThanOrEqual(43);
        expect(started.authorizationUrl).not.toContain(verifier);
    });

    it('gives the access token back once it has read the username', async () => {
        const { lichess, service } = setup();
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addCode('code-1', 'alice');

        const started = start(service);
        await service.complete({ state: started.state, code: 'code-1' });

        // A Lichess token lives for a year. Keeping one for every player who ever linked an
        // account would make this service worth attacking for its database alone.
        expect(lichess.revoked).toEqual(['token-for-code-1']);
    });

    it('refuses a state it did not issue', async () => {
        const { service } = setup();

        await expect(service.complete({ state: 'made-up', code: 'code-1' })).rejects.toMatchObject({
            code: ErrorCode.UNKNOWN_STATE,
        });
    });

    it('refuses to replay a state that was already redeemed', async () => {
        const { lichess, service } = setup();
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addCode('code-1', 'alice');

        const started = start(service);
        await service.complete({ state: started.state, code: 'code-1' });

        await expect(service.complete({ state: started.state, code: 'code-1' })).rejects.toMatchObject({
            code: ErrorCode.UNKNOWN_STATE,
        });
    });

    it('forgets a login nobody finished', () => {
        let now = NOW;
        const { service } = setup(() => now);

        start(service);
        expect(service.pendingCount()).toBe(1);

        now += 601;
        expect(service.pendingCount()).toBe(0);
    });

    it('does not bind an account Lichess has flagged', async () => {
        const { lichess, service } = setup();
        lichess.addUser(blitzUser({ id: 'cheater', tosViolation: true }));
        lichess.addCode('code-2', 'cheater');

        const started = start(service);

        await expect(service.complete({ state: started.state, code: 'code-2' })).rejects.toMatchObject({
            code: ErrorCode.TOS_VIOLATION,
        });
        expect(await service.linkOf(wallet.address)).toBeNull();
    });

    it('names the missing binding when a permit is asked for without one', async () => {
        const { service } = setup();

        await expect(service.requireLink(addressOf(3))).rejects.toBeInstanceOf(OracleError);
        await expect(service.requireLink(addressOf(3))).rejects.toMatchObject({ code: ErrorCode.NOT_LINKED });
    });

    /**
     * The refusals below are what the binding is worth. Until this existed, `tonAddress` was a
     * field the client filled in, so anyone could bind their own Lichess account to a stranger's
     * wallet and the stranger had to run the flow themselves to take it back.
     */
    it('refuses to start a login for a wallet that has not signed', () => {
        const { service } = setup();
        const challenge = service.challenge();
        const impostor = testWallet(2, 'v4', NOW);

        expect(() =>
            service.start({ tonAddress: wallet.address, proof: impostor.proofFor(challenge.payload) }),
        ).toThrow(expect.objectContaining({ code: ErrorCode.TON_PROOF_INVALID }));
    });

    it('refuses a challenge it never issued', () => {
        const { service } = setup();

        expect(() => service.start({ tonAddress: wallet.address, proof: wallet.proofFor('made-up') })).toThrow(
            expect.objectContaining({ code: ErrorCode.UNKNOWN_CHALLENGE }),
        );
    });

    it('spends a challenge on first use, so a captured proof cannot be replayed', () => {
        const { service } = setup();
        const challenge = service.challenge();
        const proof = wallet.proofFor(challenge.payload);

        service.start({ tonAddress: wallet.address, proof });

        expect(() => service.start({ tonAddress: wallet.address, proof })).toThrow(
            expect.objectContaining({ code: ErrorCode.UNKNOWN_CHALLENGE }),
        );
    });

    // Even a wrong signature spends it: otherwise the challenge is something an attacker can keep
    // trying signatures against for as long as it lives.
    it('spends a challenge on a failed attempt too', () => {
        const { service } = setup();
        const challenge = service.challenge();
        const proof = wallet.proofFor(challenge.payload);
        proof.signature = Buffer.alloc(64).toString('base64');

        expect(() => service.start({ tonAddress: wallet.address, proof })).toThrow(
            expect.objectContaining({ code: ErrorCode.TON_PROOF_INVALID }),
        );
        expect(() => service.start({ tonAddress: wallet.address, proof: wallet.proofFor(challenge.payload) })).toThrow(
            expect.objectContaining({ code: ErrorCode.UNKNOWN_CHALLENGE }),
        );
    });

    it('forgets a challenge nobody signed', () => {
        let now = NOW;
        const { service } = setup(() => now);

        const challenge = service.challenge();
        expect(service.challengeCount()).toBe(1);

        now += 901;
        expect(service.challengeCount()).toBe(0);
        expect(() => service.start({ tonAddress: wallet.address, proof: wallet.proofFor(challenge.payload) })).toThrow(
            expect.objectContaining({ code: ErrorCode.UNKNOWN_CHALLENGE }),
        );
    });

    it('recognises the same wallet whichever way its address is spelled', async () => {
        const { lichess, service } = setup();
        lichess.addUser(blitzUser({ id: 'alice' }));
        lichess.addCode('code-1', 'alice');

        const started = start(service);
        await service.complete({ state: started.state, code: 'code-1' });

        const bounceable = Address.parse(wallet.address.toString({ bounceable: true }));
        const nonBounceable = Address.parse(wallet.address.toString({ bounceable: false, urlSafe: true }));

        expect(await service.linkOf(bounceable)).not.toBeNull();
        expect(await service.linkOf(nonBounceable)).not.toBeNull();
    });
});
