import { defineConfig } from 'vite';
import react from '@vitejs/plugin-react';

/**
 * The app imports `packages/contracts/wrappers` directly, as TypeScript source: those wrappers
 * are the project's shared boundary and the pool address is the hash of a cell built by them,
 * so a stale compiled copy would be a deploy landing on the wrong contract. `fs.allow` is what
 * lets the dev server read outside this package, and `preserveSymlinks: false` keeps the single
 * hoisted `@ton/core` — two copies of it break every `instanceof Address` check in the wrappers.
 */
export default defineConfig({
    plugins: [react()],
    resolve: {
        preserveSymlinks: false,
    },
    define: {
        // @ton/core and its dependencies expect the Node global; the Buffer shim in main.tsx
        // needs somewhere to attach.
        global: 'globalThis',
    },
    server: {
        port: 5173,
        fs: {
            allow: ['..', '../..'],
        },
    },
    build: {
        target: 'es2022',
        sourcemap: true,
    },
});
