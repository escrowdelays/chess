import { beginCell, Cell, Dictionary } from '@ton/core';
import { sha256_sync } from '@ton/crypto';

export type JettonMetadata = {
    name: string;
    symbol: string;
    decimals: number;
    description?: string;
    image?: string;
};

function snakeCell(value: string): Cell {
    // TEP-64 snake format: 0x00 prefix, then UTF-8 bytes chained across refs.
    return beginCell().storeUint(0x00, 8).storeStringTail(value).endCell();
}

/**
 * Builds a TEP-64 on-chain content cell so that wallets and explorers can render
 * the token without an external metadata server.
 */
export function buildOnchainMetadata(meta: JettonMetadata): Cell {
    const dict = Dictionary.empty(Dictionary.Keys.BigUint(256), Dictionary.Values.Cell());

    const entries: Record<string, string> = {
        name: meta.name,
        symbol: meta.symbol,
        decimals: meta.decimals.toString(),
    };
    if (meta.description !== undefined) entries.description = meta.description;
    if (meta.image !== undefined) entries.image = meta.image;

    for (const [key, value] of Object.entries(entries)) {
        dict.set(BigInt('0x' + sha256_sync(key).toString('hex')), snakeCell(value));
    }

    return beginCell().storeUint(0x00, 8).storeDict(dict).endCell();
}
