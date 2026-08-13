import { Router } from 'express';

import { accountToUser } from './build';
import type { World } from './world';

/**
 * The Lichess API, as far as the oracle reads it.
 *
 * Six endpoints and one consent screen. What is imitated is not only the payloads but the
 * refusals — a used authorization code, a mismatched PKCE verifier, an unknown username, a
 * denied consent — because those are the paths that are impossible to rehearse against the
 * real site and are exactly where a client is wrong.
 */

const bearerOf = (header: string | undefined): string | undefined =>
    header?.startsWith('Bearer ') ? header.slice('Bearer '.length) : undefined;

export function lichessApi(world: World): Router {
    const router = Router();

    /**
     * Step one of OAuth. The real screen asks a human to approve; so does this one, because
     * the flow being driven by a browser redirect is half of what can go wrong with it.
     * `username` in the query approves immediately, which is what a script uses.
     */
    router.get('/oauth', (req, res) => {
        const query = req.query as Record<string, string | undefined>;
        const redirectUri = query.redirect_uri;
        const state = query.state;

        if (!redirectUri) {
            res.status(400).json({ error: 'redirect_uri is required' });
            return;
        }
        if (query.response_type && query.response_type !== 'code') {
            res.redirect(302, appendParams(redirectUri, { error: 'unsupported_response_type', state }));
            return;
        }

        if (query.deny !== undefined) {
            res.redirect(302, appendParams(redirectUri, { error: 'access_denied', state }));
            return;
        }

        const username = query.username;
        if (username) {
            const account = world.find(username);
            if (!account) {
                res.status(404).send(page(`No such account here: ${escapeHtml(username)}`, ''));
                return;
            }
            const code = world.authorize({
                accountId: account.id,
                redirectUri,
                codeChallenge: query.code_challenge,
                codeChallengeMethod: query.code_challenge_method,
            });
            res.redirect(302, appendParams(redirectUri, { code, state }));
            return;
        }

        res.type('html').send(consentScreen(world, req.originalUrl, query));
    });

    router.post('/api/token', (req, res) => {
        const body = (req.body ?? {}) as Record<string, string | undefined>;
        if (body.grant_type !== 'authorization_code') {
            res.status(400).json({ error: 'unsupported_grant_type' });
            return;
        }
        if (!body.code) {
            res.status(400).json({ error: 'invalid_request', error_description: 'code is required' });
            return;
        }

        const outcome = world.exchange({
            code: body.code,
            codeVerifier: body.code_verifier,
            redirectUri: body.redirect_uri,
        });
        if ('error' in outcome) {
            res.status(400).json({ error: outcome.error, error_description: outcome.description });
            return;
        }

        res.json({ token_type: 'Bearer', access_token: outcome.accessToken, expires_in: 31_536_000 });
    });

    router.delete('/api/token', (req, res) => {
        const token = bearerOf(req.header('authorization'));
        if (token) {
            world.revoke(token);
        }
        res.json({});
    });

    router.get('/api/account', (req, res) => {
        const token = bearerOf(req.header('authorization'));
        const account = token ? world.accountByToken(token) : undefined;
        if (!account) {
            res.status(401).json({ error: 'No such token' });
            return;
        }
        res.json(accountToUser(account));
    });

    router.get('/api/user/:username', (req, res) => {
        const account = world.find(req.params.username);
        if (!account) {
            res.status(404).json({ error: 'Not found' });
            return;
        }
        res.json(accountToUser(account));
    });

    router.get('/api/user/:username/rating-history', (req, res) => {
        const account = world.find(req.params.username);
        if (!account) {
            res.status(404).json({ error: 'Not found' });
            return;
        }
        res.json(account.history);
    });

    /** The export, in ndjson: one game per line, no wrapping array. */
    router.get('/api/games/user/:username', (req, res) => {
        const account = world.find(req.params.username);
        if (!account) {
            res.status(404).json({ error: 'Not found' });
            return;
        }

        const query = req.query as Record<string, string | undefined>;
        const games = world.gamesOf({
            username: account.id,
            since: numberOf(query.since),
            until: numberOf(query.until),
            perfType: query.perfType,
            rated: query.rated === undefined ? undefined : query.rated === 'true',
            ascending: query.sort !== 'dateDesc',
        });

        res.type('application/x-ndjson');
        res.send(games.map((game) => JSON.stringify(game)).join('\n'));
    });

    return router;
}

const numberOf = (value: string | undefined): number | undefined => {
    if (value === undefined) {
        return undefined;
    }
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : undefined;
};

function appendParams(base: string, params: Record<string, string | undefined>): string {
    const url = new URL(base);
    for (const [key, value] of Object.entries(params)) {
        if (value !== undefined) {
            url.searchParams.set(key, value);
        }
    }
    return url.toString();
}

function withUsername(originalUrl: string, username: string): string {
    const url = new URL(originalUrl, 'http://mock.invalid');
    url.searchParams.set('username', username);
    return `${url.pathname}${url.search}`;
}

function denyUrl(originalUrl: string): string {
    const url = new URL(originalUrl, 'http://mock.invalid');
    url.searchParams.set('deny', '1');
    return `${url.pathname}${url.search}`;
}

function consentScreen(world: World, originalUrl: string, query: Record<string, string | undefined>): string {
    const rows = world
        .list()
        .map((account) => {
            const perf = Object.entries(account.perfs)[0];
            const rating = perf ? `${perf[0]} ${perf[1].rating}${perf[1].prov ? '?' : ''}` : 'no rating';
            const flags = [account.disabled ? 'closed' : null, account.tosViolation ? 'flagged' : null]
                .filter(Boolean)
                .join(', ');
            return `<li><a href="${escapeHtml(withUsername(originalUrl, account.username))}">${escapeHtml(
                account.username,
            )}</a> <span class="muted">${escapeHtml(rating)}${flags ? ` · ${escapeHtml(flags)}` : ''}</span></li>`;
        })
        .join('\n');

    return page(
        'Sign in as',
        `<p class="muted">${escapeHtml(query.client_id ?? 'a client')} is asking for
            <code>${escapeHtml(query.scope ?? 'no scopes')}</code>.</p>
        <ul>${rows}</ul>
        <p><a class="deny" href="${escapeHtml(denyUrl(originalUrl))}">Refuse</a></p>`,
    );
}

function page(title: string, body: string): string {
    return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Mock Lichess</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; margin: 0; padding: 32px 20px; background: #14110f; color: #f0ece4; }
  main { max-width: 34rem; margin: 0 auto; }
  h1 { font-size: 1.3rem; }
  ul { list-style: none; padding: 0; }
  li { padding: 10px 0; border-bottom: 1px solid #2b2622; }
  a { color: #d9b382; }
  .muted { color: #94897c; }
  .deny { color: #94897c; }
  .badge { display: inline-block; margin-bottom: 20px; padding: 2px 8px; border: 1px solid #4a3f36;
           border-radius: 999px; font-size: 12px; color: #94897c; }
</style></head>
<body><main>
<div class="badge">mock — not lichess.org</div>
<h1>${title}</h1>
${body}
</main></body></html>`;
}

function escapeHtml(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;');
}
