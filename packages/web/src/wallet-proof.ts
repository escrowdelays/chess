import { useEffect, useState } from 'react';
import type { TonConnectUI } from '@tonconnect/ui-react';
import type { Address } from '@ton/core';

import { linkChallenge, type WalletProof } from './oracle/api';

/**
 * The wallet's answer to "is this address really yours?", kept until the binding asks for it.
 *
 * A wallet only signs a `ton_proof` while it is connecting — there is no way to ask an
 * already-connected wallet for one — so the payload has to be in the connect request before the
 * modal opens, and the signature has to be kept from then until the player presses "bind". That
 * is the whole reason this module exists rather than a function that asks for a proof on demand.
 *
 * Kept in `sessionStorage` so a page reload does not cost the player a reconnect. It is not a
 * credential worth stealing on its own: the oracle spends the challenge on first use, refuses it
 * after fifteen minutes, and the only thing it authorises is binding a Lichess account to *this*
 * wallet, which requires logging in to Lichess as well.
 */

const HELD_KEY = 'chesscrow.walletProof';

type HeldProof = {
    /** Raw form, as TON Connect reports the account. */
    address: string;
    proof: WalletProof;
};

function read(): HeldProof | null {
    try {
        const stored = sessionStorage.getItem(HELD_KEY);
        return stored ? (JSON.parse(stored) as HeldProof) : null;
    } catch {
        return null;
    }
}

/** The proof for this wallet, or null when the player has to connect again to produce one. */
export function heldProofFor(address: Address): WalletProof | null {
    return proofForRaw(address.toRawString());
}

function proofForRaw(raw: string | null): WalletProof | null {
    const held = raw ? read() : null;
    return held && held.address === raw ? held.proof : null;
}

export function forgetHeldProof(): void {
    try {
        sessionStorage.removeItem(HELD_KEY);
    } catch {
        // A browser with storage disabled costs a reconnect per binding, not an error to show.
    }
    announce();
}

function hold(held: HeldProof): void {
    try {
        sessionStorage.setItem(HELD_KEY, JSON.stringify(held));
    } catch {
        // Same: the proof is still in memory for this page, which is enough to bind right now.
    }
    announce();
}

const listeners = new Set<() => void>();

function announce(): void {
    for (const listener of listeners) listener();
}

/**
 * The proof for this wallet, re-read whenever one is stored or dropped.
 *
 * A hook rather than a plain read because the proof and the address arrive from the same TON
 * Connect event, in whatever order the listeners happen to run: a card that read storage while
 * rendering the new address could see it a moment too early and offer a reconnect nobody needs.
 */
export function useHeldProof(address: Address | null): WalletProof | null {
    const raw = address?.toRawString() ?? null;
    const [proof, setProof] = useState<WalletProof | null>(null);

    useEffect(() => {
        const update = () => setProof(proofForRaw(raw));
        update();
        listeners.add(update);
        return () => {
            listeners.delete(update);
        };
    }, [raw]);

    return proof;
}

/**
 * Keeps a fresh challenge in the connect request, and catches the signature that comes back.
 *
 * Returns an unsubscribe. Failing to fetch a challenge is deliberately not fatal: the modal is
 * released with no payload, so a player with an unreachable oracle can still connect a wallet and
 * look around, and only binding an account tells them what is wrong.
 */
export function watchWalletProof(ui: TonConnectUI): () => void {
    void arm(ui);

    return ui.onStatusChange((wallet) => {
        if (!wallet) {
            // Disconnecting is how a player asks to sign again; keeping the old proof would let
            // them bind an address the wallet is no longer even offering.
            forgetHeldProof();
            void arm(ui);
            return;
        }

        const item = wallet.connectItems?.tonProof;
        if (item && 'proof' in item) {
            hold({
                address: wallet.account.address,
                proof: {
                    ...item.proof,
                    // The wallet signs neither of these; they are what lets the oracle find the
                    // key offline, and it checks the state init against the address itself.
                    stateInit: wallet.account.walletStateInit,
                    publicKey: wallet.account.publicKey,
                },
            });
        }

        // A restored session brings no proof — nothing signed anything, the connection was only
        // remembered — so whatever is held stays held, and the next connect gets a new challenge.
        void arm(ui);
    });
}

async function arm(ui: TonConnectUI): Promise<void> {
    // Set before the await: a modal opened in the meantime shows a loader instead of connecting
    // without a payload, which would produce a wallet that cannot bind anything.
    ui.setConnectRequestParameters({ state: 'loading' });

    try {
        const challenge = await linkChallenge();
        ui.setConnectRequestParameters({ state: 'ready', value: { tonProof: challenge.payload } });
    } catch {
        ui.setConnectRequestParameters(null);
    }
}
