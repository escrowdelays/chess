/** Where the player was standing when they left for Lichess. */
const RETURN_KEY = 'chesscrow.oauth.returnTo';

/**
 * The oracle can only send a browser back to one configured URL — a redirect target taken from
 * the request would make the callback an open redirect — so the page the player left from is
 * remembered here and restored when they come back.
 */
export function rememberReturnPath(): void {
    sessionStorage.setItem(RETURN_KEY, window.location.hash || '#/');
}

export function takeReturnPath(): string {
    const path = sessionStorage.getItem(RETURN_KEY) ?? '#/';
    sessionStorage.removeItem(RETURN_KEY);
    return path;
}
