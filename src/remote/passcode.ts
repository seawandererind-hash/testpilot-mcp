import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

import { type AuthInfo, OAuthError, OAuthErrorCode, type OAuthMetadata, type OAuthTokenVerifier } from '@modelcontextprotocol/server';

/**
 * Passcode sign-in: TestPilot as its own small OAuth authorisation server, for one
 * person or a small team that has no identity provider (Entra ID, Okta, Auth0…).
 *
 * ChatGPT and claude.ai connect with OAuth. They register themselves (RFC 7591),
 * send the person to /oauth/authorize, where the person types the passcode the
 * server owner chose, and then swap the code for tokens (PKCE S256 only).
 *
 * Everything is stateless and signed with one key, so a server that sleeps or
 * restarts (free hosting tiers) keeps its connections. The key is derived from
 * TESTPILOT_DOWNLOAD_SECRET (if set) and the passcode, so changing the passcode
 * signs everyone out.
 */

export interface PasscodeSettings {
    passcode: string;
    /** Public URL of the MCP endpoint; tokens are issued for this resource only. */
    resource: URL;
    /** Extra secret mixed into the signing key (TESTPILOT_DOWNLOAD_SECRET). */
    secret?: string;
    /** Name shown in decision logs and pull requests. */
    ownerName?: string;
    now?: () => number;
}

export const MIN_PASSCODE_LENGTH = 12;
const ACCESS_TTL = 3600;
const REFRESH_TTL = 30 * 24 * 3600;
const CODE_TTL = 300;
const FAIL_WINDOW_MS = 15 * 60_000;
const FAILS_PER_ADDRESS = 5;
const FAILS_IN_TOTAL = 30;

type Kind = 'client' | 'code' | 'access' | 'refresh';
type Claims = Record<string, unknown> & { k: Kind };

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
    Response.json(body, { status, headers: { 'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*', ...extra } });
const oauthError = (error: string, description: string, status = 400) => json({ error, error_description: description }, status);

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

function isLoopback(url: URL): boolean {
    return url.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname);
}

/** Redirect URIs a client may register: HTTPS anywhere, or plain HTTP on this computer (Claude Code, Cursor). */
function acceptableRedirect(raw: unknown): raw is string {
    if (typeof raw !== 'string' || raw.length > 2000) return false;
    try {
        const url = new URL(raw);
        return !url.hash && (url.protocol === 'https:' || isLoopback(url));
    } catch {
        return false;
    }
}

/** Exact match, except a loopback redirect may use any port (RFC 8252 section 7.3). */
function redirectMatches(registered: string[], given: string): boolean {
    if (registered.includes(given)) return true;
    let url: URL;
    try {
        url = new URL(given);
    } catch {
        return false;
    }
    if (!isLoopback(url)) return false;
    return registered.some(r => {
        try {
            const reg = new URL(r);
            return isLoopback(reg) && reg.hostname === url.hostname && reg.pathname === url.pathname && reg.search === url.search;
        } catch {
            return false;
        }
    });
}

export class PasscodeAuth implements OAuthTokenVerifier {
    readonly issuer: string;
    readonly metadata: OAuthMetadata;
    private readonly key: Buffer;
    private readonly passcodeDigest: Buffer;
    private readonly usedCodes = new Map<string, number>();
    private failures: { at: number; address: string }[] = [];
    private readonly now: () => number;

    constructor(private readonly settings: PasscodeSettings) {
        if (settings.passcode.length < MIN_PASSCODE_LENGTH) throw new Error(`TESTPILOT_PASSCODE must be at least ${MIN_PASSCODE_LENGTH} characters long.`);
        this.now = settings.now ?? Date.now;
        this.issuer = settings.resource.origin;
        this.passcodeDigest = createHash('sha256').update(settings.passcode).digest();
        this.key = createHmac('sha256', settings.secret ?? '')
            .update(`testpilot-passcode-oauth-v1\n${settings.passcode}`)
            .digest();
        const base = this.issuer;
        this.metadata = {
            issuer: base,
            authorization_endpoint: `${base}/oauth/authorize`,
            token_endpoint: `${base}/oauth/token`,
            registration_endpoint: `${base}/oauth/register`,
            response_types_supported: ['code'],
            grant_types_supported: ['authorization_code', 'refresh_token'],
            code_challenge_methods_supported: ['S256'],
            token_endpoint_auth_methods_supported: ['none'],
            scopes_supported: ['testpilot']
        } as OAuthMetadata;
    }

    // ---- signed, stateless values ---------------------------------------------------

    private seal(claims: Claims): string {
        const body = Buffer.from(JSON.stringify(claims)).toString('base64url');
        const mac = createHmac('sha256', this.key).update(body).digest('base64url');
        return `tp1.${body}.${mac}`;
    }

    private open(value: unknown, kind: Kind): Claims | undefined {
        if (typeof value !== 'string' || value.length > 8000) return undefined;
        const m = /^tp1\.([A-Za-z0-9_-]+)\.([A-Za-z0-9_-]+)$/.exec(value);
        if (!m) return undefined;
        const expected = Buffer.from(createHmac('sha256', this.key).update(m[1]).digest('base64url'));
        const given = Buffer.from(m[2]);
        if (expected.length !== given.length || !timingSafeEqual(expected, given)) return undefined;
        let claims: Claims;
        try {
            claims = JSON.parse(Buffer.from(m[1], 'base64url').toString('utf8')) as Claims;
        } catch {
            return undefined;
        }
        if (claims.k !== kind) return undefined;
        if (typeof claims.exp === 'number' && claims.exp < this.seconds()) return undefined;
        return claims;
    }

    private seconds(): number {
        return Math.floor(this.now() / 1000);
    }

    private clientIdOf(claims: Claims): string {
        return String(claims.cid);
    }

    // ---- token verification for /mcp ---------------------------------------------------

    async verifyAccessToken(token: string): Promise<AuthInfo> {
        const claims = this.open(token, 'access');
        if (!claims) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The access token is not valid or has expired. Sign in again.');
        if (claims.aud !== this.settings.resource.href) throw new OAuthError(OAuthErrorCode.InvalidToken, 'The access token was issued for a different server.');
        return {
            token,
            clientId: this.clientIdOf(claims),
            scopes: ['testpilot'],
            expiresAt: Number(claims.exp),
            resource: this.settings.resource,
            extra: { subject: 'owner', issuer: this.issuer, user: this.settings.ownerName ?? 'TestPilot owner' }
        };
    }

    // ---- HTTP endpoints ---------------------------------------------------------------------

    /** Handles /oauth/*; returns undefined for any other path. */
    async handle(request: Request, address = 'unknown'): Promise<Response | undefined> {
        const { pathname } = new URL(request.url);
        if (!pathname.startsWith('/oauth/')) return undefined;
        if (request.method === 'OPTIONS' && (pathname === '/oauth/register' || pathname === '/oauth/token')) {
            return new Response(null, {
                status: 204,
                headers: { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Methods': 'POST, OPTIONS', 'Access-Control-Allow-Headers': request.headers.get('access-control-request-headers') ?? 'content-type' }
            });
        }
        if (pathname === '/oauth/register') return request.method === 'POST' ? this.register(request) : oauthError('invalid_request', 'Use POST.', 405);
        if (pathname === '/oauth/token') return request.method === 'POST' ? this.token(request) : oauthError('invalid_request', 'Use POST.', 405);
        if (pathname === '/oauth/authorize') {
            if (request.method === 'GET') return this.authorize(new URL(request.url).searchParams, undefined, address);
            if (request.method === 'POST') {
                const form = await request.formData().catch(() => undefined);
                if (!form) return this.page('Something went wrong', '<p>The sign-in form could not be read. Start again from ChatGPT or Claude.</p>', 400);
                const params = new URLSearchParams();
                for (const [k, v] of form.entries()) if (typeof v === 'string') params.set(k, v);
                return this.authorize(params, params.get('passcode') ?? '', address);
            }
            return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, POST' } });
        }
        return new Response('Not found', { status: 404 });
    }

    private async register(request: Request): Promise<Response> {
        let body: Record<string, unknown>;
        try {
            body = (await request.json()) as Record<string, unknown>;
        } catch {
            return oauthError('invalid_client_metadata', 'The registration request must be JSON.');
        }
        const uris = body.redirect_uris;
        if (!Array.isArray(uris) || uris.length === 0 || uris.length > 10 || !uris.every(acceptableRedirect)) {
            return oauthError('invalid_redirect_uri', 'redirect_uris must list 1 to 10 HTTPS addresses (or http://localhost addresses).');
        }
        const method = body.token_endpoint_auth_method ?? 'none';
        if (method !== 'none') return oauthError('invalid_client_metadata', 'Only public clients (token_endpoint_auth_method "none") with PKCE are supported.');
        const name = typeof body.client_name === 'string' ? body.client_name.slice(0, 80) : undefined;
        const clientId = this.seal({ k: 'client', r: uris, n: name, iat: this.seconds(), j: randomBytes(9).toString('base64url') });
        return json(
            {
                client_id: clientId,
                client_id_issued_at: this.seconds(),
                client_name: name,
                redirect_uris: uris,
                token_endpoint_auth_method: 'none',
                grant_types: ['authorization_code', 'refresh_token'],
                response_types: ['code']
            },
            201
        );
    }

    private tooManyFailures(address: string): boolean {
        const cutoff = this.now() - FAIL_WINDOW_MS;
        this.failures = this.failures.filter(f => f.at > cutoff);
        return this.failures.length >= FAILS_IN_TOTAL || this.failures.filter(f => f.address === address).length >= FAILS_PER_ADDRESS;
    }

    private checkPasscode(given: string): boolean {
        const digest = createHash('sha256').update(given).digest();
        return timingSafeEqual(digest, this.passcodeDigest);
    }

    private async authorize(params: URLSearchParams, passcode: string | undefined, address: string): Promise<Response> {
        const clientId = params.get('client_id') ?? '';
        const redirectUri = params.get('redirect_uri') ?? '';
        const client = this.open(clientId, 'client');
        const registered = Array.isArray(client?.r) ? (client!.r as string[]) : [];
        // Never redirect to an address that was not registered: show the problem here instead.
        if (!client) return this.page('Unknown app', '<p>This app is not registered with this TestPilot server, or the server&#39;s passcode changed. Remove the connector and add it again.</p>', 400);
        if (!redirectUri || !redirectMatches(registered, redirectUri)) return this.page('Wrong return address', '<p>The app asked to return to an address it did not register. Remove the connector and add it again.</p>', 400);

        const back = (query: Record<string, string>) => {
            const url = new URL(redirectUri);
            for (const [k, v] of Object.entries(query)) url.searchParams.set(k, v);
            const state = params.get('state');
            if (state !== null) url.searchParams.set('state', state);
            url.searchParams.set('iss', this.issuer);
            return new Response(null, { status: 303, headers: { Location: url.href, 'Cache-Control': 'no-store' } });
        };
        if (params.get('response_type') !== 'code') return back({ error: 'unsupported_response_type', error_description: 'Only response_type=code is supported.' });
        const challenge = params.get('code_challenge') ?? '';
        if (params.get('code_challenge_method') !== 'S256' || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) {
            return back({ error: 'invalid_request', error_description: 'PKCE with code_challenge_method=S256 is required.' });
        }
        const resource = params.get('resource');
        if (resource && resource.replace(/\/+$/, '') !== this.settings.resource.href.replace(/\/+$/, '')) {
            return back({ error: 'invalid_target', error_description: `This server only issues tokens for ${this.settings.resource.href}.` });
        }

        const appName = typeof client.n === 'string' && client.n ? client.n : new URL(redirectUri).host;
        if (passcode === undefined) return this.form(params, appName, redirectUri);

        if (this.tooManyFailures(address)) return this.form(params, appName, redirectUri, 'Too many wrong passcodes. Wait 15 minutes and try again.', 429);
        if (!this.checkPasscode(passcode)) {
            this.failures.push({ at: this.now(), address });
            return this.form(params, appName, redirectUri, 'That passcode is not right. Check it and try again.', 401);
        }

        const jti = randomBytes(16).toString('base64url');
        const code = this.seal({ k: 'code', cid: clientId, r: redirectUri, ch: challenge, jti, exp: this.seconds() + CODE_TTL });
        return back({ code });
    }

    private async token(request: Request): Promise<Response> {
        const type = request.headers.get('content-type') ?? '';
        let params: URLSearchParams;
        if (type.includes('application/json')) {
            const body = (await request.json().catch(() => ({}))) as Record<string, unknown>;
            params = new URLSearchParams(Object.entries(body).filter(([, v]) => typeof v === 'string') as [string, string][]);
        } else {
            params = new URLSearchParams(await request.text());
        }
        const clientId = params.get('client_id') ?? '';
        if (!this.open(clientId, 'client')) return oauthError('invalid_client', 'Unknown client. Remove the connector and add it again.', 401);

        const grant = params.get('grant_type');
        if (grant === 'authorization_code') {
            const code = this.open(params.get('code'), 'code');
            if (!code || code.cid !== clientId) return oauthError('invalid_grant', 'The sign-in code is not valid or has expired.');
            if (code.r !== params.get('redirect_uri')) return oauthError('invalid_grant', 'redirect_uri does not match the sign-in request.');
            const verifier = params.get('code_verifier') ?? '';
            const expected = createHash('sha256').update(verifier).digest('base64url');
            if (!verifier || expected !== code.ch) return oauthError('invalid_grant', 'code_verifier does not match the code challenge.');
            const jti = String(code.jti);
            this.forgetOldCodes();
            if (this.usedCodes.has(jti)) return oauthError('invalid_grant', 'This sign-in code was already used.');
            this.usedCodes.set(jti, Number(code.exp));
            return this.issue(clientId);
        }
        if (grant === 'refresh_token') {
            const refresh = this.open(params.get('refresh_token'), 'refresh');
            if (!refresh || refresh.cid !== clientId) return oauthError('invalid_grant', 'The refresh token is not valid or has expired. Sign in again.');
            return this.issue(clientId);
        }
        return oauthError('unsupported_grant_type', 'Use authorization_code or refresh_token.');
    }

    private forgetOldCodes(): void {
        const now = this.seconds();
        for (const [jti, exp] of this.usedCodes) if (exp < now) this.usedCodes.delete(jti);
    }

    private issue(clientId: string): Response {
        const now = this.seconds();
        const aud = this.settings.resource.href;
        return json({
            access_token: this.seal({ k: 'access', cid: clientId, aud, exp: now + ACCESS_TTL }),
            token_type: 'Bearer',
            expires_in: ACCESS_TTL,
            refresh_token: this.seal({ k: 'refresh', cid: clientId, exp: now + REFRESH_TTL }),
            scope: 'testpilot'
        });
    }

    // ---- the sign-in page --------------------------------------------------------------------

    private form(params: URLSearchParams, appName: string, redirectUri: string, problem?: string, status = 200): Response {
        const keep = ['response_type', 'client_id', 'redirect_uri', 'code_challenge', 'code_challenge_method', 'state', 'scope', 'resource'];
        const hidden = keep
            .filter(k => params.get(k) !== null)
            .map(k => `<input type="hidden" name="${k}" value="${escapeHtml(params.get(k)!)}">`)
            .join('');
        const body = `
<p><strong>${escapeHtml(appName)}</strong> wants to use your TestPilot.</p>
<p class="muted">After you sign in you go back to <strong>${escapeHtml(new URL(redirectUri).host)}</strong>.</p>
${problem ? `<p class="problem" role="alert">${escapeHtml(problem)}</p>` : ''}
<form method="post" action="/oauth/authorize">
${hidden}
<label for="passcode">TestPilot passcode</label>
<input id="passcode" name="passcode" type="password" autocomplete="current-password" required autofocus>
<button type="submit">Sign in</button>
</form>
<p class="muted">The passcode is the TESTPILOT_PASSCODE value set on this server by its owner.</p>`;
        return this.page('Sign in to TestPilot', body, status);
    }

    private page(title: string, body: string, status = 200): Response {
        const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>${escapeHtml(title)}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;background:#f4f6fb;color:#1b2333;margin:0;display:grid;place-items:center;min-height:100vh}
main{background:#fff;padding:32px;border-radius:12px;box-shadow:0 4px 24px #0001;max-width:380px;width:calc(100% - 48px)}
h1{font-size:22px;margin:0 0 12px}label{display:block;font-weight:600;margin:16px 0 6px}
input[type=password]{width:100%;box-sizing:border-box;padding:10px;border:1px solid #c5cbd8;border-radius:8px;font-size:16px}
button{margin-top:16px;width:100%;padding:11px;border:0;border-radius:8px;background:#2453d6;color:#fff;font-size:16px;font-weight:600;cursor:pointer}
.muted{color:#5b6475;font-size:14px}.problem{background:#fdecec;color:#8a1c1c;padding:8px 12px;border-radius:8px}</style></head>
<body><main><h1>${escapeHtml(title)}</h1>${body}</main></body></html>`;
        return new Response(html, {
            status,
            headers: {
                'Content-Type': 'text/html; charset=utf-8',
                'Cache-Control': 'no-store',
                'X-Frame-Options': 'DENY',
                'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; form-action 'self' https: http://localhost:* http://127.0.0.1:*; frame-ancestors 'none'",
                'Referrer-Policy': 'no-referrer',
                'X-Content-Type-Options': 'nosniff'
            }
        });
    }
}
