import { useEffect, useState } from 'react';

/**
 * Hash routing, in forty lines and on purpose.
 *
 * The oracle sends a player back from Lichess to one configured URL with the outcome in the
 * query string — it will not bounce them to an arbitrary path, because a redirect target taken
 * from a request is an open redirect. With the route in the fragment, that return lands on
 * whatever page the player left from, and the app restores it without the oracle knowing
 * anything about the app's pages. It also means a static host needs no rewrite rules.
 */

export type Route =
    | { name: 'home' }
    | { name: 'create' }
    | { name: 'pool'; address: string }
    | { name: 'unknown'; path: string };

export function parseRoute(hash: string): Route {
    const path = hash.replace(/^#/, '').replace(/^\/+/, '');
    if (path === '') return { name: 'home' };
    if (path === 'create') return { name: 'create' };

    const pool = /^pool\/([^/?#]+)/.exec(path);
    if (pool) return { name: 'pool', address: decodeURIComponent(pool[1]) };

    return { name: 'unknown', path };
}

export function hrefFor(route: Route): string {
    switch (route.name) {
        case 'home':
            return '#/';
        case 'create':
            return '#/create';
        case 'pool':
            return `#/pool/${route.address}`;
        default:
            return '#/';
    }
}

export function navigate(route: Route): void {
    window.location.hash = hrefFor(route);
}

export function useRoute(): Route {
    const [route, setRoute] = useState(() => parseRoute(window.location.hash));

    useEffect(() => {
        const onChange = () => setRoute(parseRoute(window.location.hash));
        window.addEventListener('hashchange', onChange);
        return () => window.removeEventListener('hashchange', onChange);
    }, []);

    return route;
}
