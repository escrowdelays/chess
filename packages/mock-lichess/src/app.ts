import express, { Express } from 'express';

import { controlApi } from './control-api';
import { lichessApi } from './lichess-api';
import { World } from './world';
import { buildAccount } from './build';
import { DEFAULT_SCENARIO, scenarios } from './scenarios';

export type MockOptions = {
    /** Roster to start with; one of `scenarios`. */
    scenario?: string;
    /** Frozen clock, for tests that need a game to be at a known second. */
    now?: () => number;
};

/**
 * The server: Lichess on the paths Lichess uses, and the world's controls under `/_control`.
 *
 * They share one process because they share one world, and they are told apart by prefix so
 * that pointing `LICHESS_BASE_URL` at this server is the whole of the setup. Nothing here is
 * authenticated: it is a fixture with an HTTP interface, and it has no business listening on
 * anything but a loopback address.
 */
export function createMockLichess(options: MockOptions = {}): { app: Express; world: World } {
    const world = new World(options.now);
    const name = options.scenario ?? DEFAULT_SCENARIO;
    const roster = scenarios[name];
    if (!roster) {
        throw new Error(`Unknown scenario: ${name}. Known: ${Object.keys(scenarios).join(', ')}`);
    }
    world.reset(roster.map((spec) => buildAccount(spec, world.now())));

    const app = express();
    app.use(express.json());
    app.use(express.urlencoded({ extended: false }));

    // Injected failures apply to the imitated API only: a control request that could not be
    // trusted to arrive would make a scenario impossible to set up.
    app.use((req, res, next) => {
        if (req.path.startsWith('/_control')) {
            next();
            return;
        }
        const fault = world.takeFault(req.path);
        if (!fault) {
            next();
            return;
        }
        if (fault.retryAfter !== undefined) {
            res.set('Retry-After', String(fault.retryAfter));
        }
        res.status(fault.status).json({ error: `Injected fault: ${fault.status}` });
    });

    app.get('/health', (_req, res) => {
        res.json({ ok: true, scenario: name, accounts: world.list().length, games: world.gameCount() });
    });

    app.use('/_control', controlApi(world));
    app.use(lichessApi(world));

    app.use((_req, res) => {
        res.status(404).json({ error: 'Not found' });
    });

    return { app, world };
}
