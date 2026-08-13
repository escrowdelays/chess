import { Buffer } from 'buffer';

/**
 * `@ton/core` builds every cell on Buffer, which a browser does not have.
 *
 * This is its own module rather than a few lines at the top of `main.tsx` because ES imports
 * are all evaluated before any of the importing module's own statements run: an assignment in
 * `main.tsx` would happen after the wrappers had already been loaded, and a wrapper that touches
 * Buffer while being evaluated would have failed by then. Imported first, this runs first.
 */
(globalThis as unknown as { Buffer: typeof Buffer }).Buffer ??= Buffer;
