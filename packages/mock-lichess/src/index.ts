import { createMockLichess } from './app';
import { DEFAULT_SCENARIO } from './scenarios';

const port = Number(process.env.MOCK_LICHESS_PORT ?? 9090);
const scenario = process.env.MOCK_LICHESS_SCENARIO ?? DEFAULT_SCENARIO;

const { app, world } = createMockLichess({ scenario });

app.listen(port, '127.0.0.1', () => {
    console.log(`mock lichess on http://127.0.0.1:${port} — scenario "${scenario}"`);
    console.log('point the oracle at it with LICHESS_BASE_URL=http://127.0.0.1:' + port);
    console.log(
        'accounts: ' +
            world
                .list()
                .map((account) => {
                    const perf = Object.entries(account.perfs)[0];
                    return perf ? `${account.username} (${perf[0]} ${perf[1].rating})` : `${account.username} (—)`;
                })
                .join(', '),
    );
});
