import { createHash, randomBytes } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { afterEach, describe, expect, it } from 'vitest';

import { createHttpApp } from '../src/http.js';
import { DownloadSigner } from '../src/remote/delivery.js';
import { PasscodeAuth } from '../src/remote/passcode.js';

const PUBLIC = new URL('https://testpilot.example.com/mcp');
const ORIGIN = PUBLIC.origin;
const PASSCODE = 'correct horse battery';
const CLAUDE_CALLBACK = 'https://claude.ai/api/mcp/auth_callback';

const apps: { close: () => Promise<void> }[] = [];
afterEach(async () => {
    await Promise.all(apps.splice(0).map(a => a.close()));
});

function hostedApp(auth = new PasscodeAuth({ passcode: PASSCODE, resource: PUBLIC, secret: 's3cret', ownerName: 'Surya' })) {
    const app = createHttpApp({
        mode: 'remote',
        host: '0.0.0.0',
        publicUrl: PUBLIC,
        verifier: auth,
        authServer: auth.metadata,
        passcode: auth,
        workspacesDir: mkdtempSync(path.join(tmpdir(), 'tp-pass-')),
        signer: new DownloadSigner('x')
    });
    apps.push(app);
    return app;
}

type App = ReturnType<typeof hostedApp>;

const pkce = () => {
    const verifier = randomBytes(32).toString('base64url');
    return { verifier, challenge: createHash('sha256').update(verifier).digest('base64url') };
};

async function register(app: App, redirect = CLAUDE_CALLBACK): Promise<string> {
    const res = await app.fetch(new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: [redirect], client_name: 'Claude', token_endpoint_auth_method: 'none' }) }));
    expect(res.status).toBe(201);
    return ((await res.json()) as { client_id: string }).client_id;
}

function authorizeParams(clientId: string, challenge: string, redirect = CLAUDE_CALLBACK): URLSearchParams {
    return new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: 'S256', state: 'st-1', resource: PUBLIC.href });
}

async function submit(app: App, params: URLSearchParams, passcode: string, ip = '203.0.113.9'): Promise<Response> {
    const form = new URLSearchParams(params);
    form.set('passcode', passcode);
    return app.fetch(new Request(`${ORIGIN}/oauth/authorize`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded', 'X-Forwarded-For': ip }, body: form }));
}

async function tokenRequest(app: App, body: Record<string, string>): Promise<Response> {
    return app.fetch(new Request(`${ORIGIN}/oauth/token`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) }));
}

async function signIn(app: App, redirect = CLAUDE_CALLBACK) {
    const clientId = await register(app, redirect);
    const { verifier, challenge } = pkce();
    const res = await submit(app, authorizeParams(clientId, challenge, redirect), PASSCODE);
    expect(res.status).toBe(303);
    const back = new URL(res.headers.get('location')!);
    return { clientId, verifier, back, code: back.searchParams.get('code')! };
}

describe('passcode sign-in (built-in OAuth for ChatGPT and claude.ai)', () => {
    it('advertises itself so clients can discover where to sign in', async () => {
        const app = hostedApp();
        const unauth = await app.fetch(new Request(PUBLIC, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }));
        expect(unauth.status).toBe(401);
        expect(unauth.headers.get('www-authenticate')).toContain(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`);
        const prm = (await (await app.fetch(new Request(`${ORIGIN}/.well-known/oauth-protected-resource/mcp`))).json()) as Record<string, unknown>;
        expect(prm).toMatchObject({ resource: PUBLIC.href, authorization_servers: [ORIGIN] });
        const as = (await (await app.fetch(new Request(`${ORIGIN}/.well-known/oauth-authorization-server`))).json()) as Record<string, unknown>;
        expect(as).toMatchObject({ issuer: ORIGIN, registration_endpoint: `${ORIGIN}/oauth/register`, code_challenge_methods_supported: ['S256'], token_endpoint_auth_methods_supported: ['none'] });
        const home = await app.fetch(new Request(`${ORIGIN}/`));
        expect(await home.text()).toContain('passcode');
    });

    it('signs in with the passcode, then the token works on /mcp and can be refreshed', async () => {
        const app = hostedApp();
        const clientId = await register(app);
        const { verifier, challenge } = pkce();
        const params = authorizeParams(clientId, challenge);

        const page = await app.fetch(new Request(`${ORIGIN}/oauth/authorize?${params}`));
        expect(page.status).toBe(200);
        expect(page.headers.get('x-frame-options')).toBe('DENY');
        const html = await page.text();
        expect(html).toContain('Claude');
        expect(html).toContain('claude.ai');

        const wrong = await submit(app, params, 'not the passcode');
        expect(wrong.status).toBe(401);
        expect(await wrong.text()).toContain('not right');

        const ok = await submit(app, params, PASSCODE);
        expect(ok.status).toBe(303);
        const back = new URL(ok.headers.get('location')!);
        expect(back.origin + back.pathname).toBe(CLAUDE_CALLBACK);
        expect(back.searchParams.get('state')).toBe('st-1');
        expect(back.searchParams.get('iss')).toBe(ORIGIN);

        const res = await tokenRequest(app, { grant_type: 'authorization_code', code: back.searchParams.get('code')!, redirect_uri: CLAUDE_CALLBACK, client_id: clientId, code_verifier: verifier });
        expect(res.status).toBe(200);
        const tokens = (await res.json()) as { access_token: string; refresh_token: string; token_type: string };
        expect(tokens.token_type).toBe('Bearer');

        const transport = new StreamableHTTPClientTransport(PUBLIC, {
            fetch: (url, init) => {
                const headers = new Headers(init?.headers);
                headers.set('Authorization', `Bearer ${tokens.access_token}`);
                return app.fetch(new Request(url, { ...init, headers }));
            }
        });
        const client = new Client({ name: 'test', version: '1.0.0' });
        await client.connect(transport);
        const { tools } = await client.listTools();
        expect(tools.map(t => t.name)).toContain('hosted_workspace');
        await client.close();

        const refreshed = await tokenRequest(app, { grant_type: 'refresh_token', refresh_token: tokens.refresh_token, client_id: clientId });
        expect(refreshed.status).toBe(200);
        expect(((await refreshed.json()) as { access_token: string }).access_token).toMatch(/^tp1\./);
    });

    it('refuses a reused code, a wrong code_verifier and another client', async () => {
        const app = hostedApp();
        const first = await signIn(app);
        const other = await register(app);
        expect((await tokenRequest(app, { grant_type: 'authorization_code', code: first.code, redirect_uri: CLAUDE_CALLBACK, client_id: first.clientId, code_verifier: pkce().verifier })).status).toBe(400);
        expect((await tokenRequest(app, { grant_type: 'authorization_code', code: first.code, redirect_uri: CLAUDE_CALLBACK, client_id: other, code_verifier: first.verifier })).status).toBe(400);
        expect((await tokenRequest(app, { grant_type: 'authorization_code', code: first.code, redirect_uri: CLAUDE_CALLBACK, client_id: first.clientId, code_verifier: first.verifier })).status).toBe(200);
        const again = await tokenRequest(app, { grant_type: 'authorization_code', code: first.code, redirect_uri: CLAUDE_CALLBACK, client_id: first.clientId, code_verifier: first.verifier });
        expect(again.status).toBe(400);
        expect(((await again.json()) as { error_description: string }).error_description).toContain('already used');
    });

    it('never redirects to an address the app did not register, and refuses odd registrations', async () => {
        const app = hostedApp();
        const clientId = await register(app);
        const res = await app.fetch(new Request(`${ORIGIN}/oauth/authorize?${authorizeParams(clientId, pkce().challenge, 'https://evil.example.com/cb')}`));
        expect(res.status).toBe(400);
        expect(res.headers.get('location')).toBeNull();
        const forged = await app.fetch(new Request(`${ORIGIN}/oauth/authorize?${authorizeParams(clientId.slice(0, -2) + 'xx', pkce().challenge)}`));
        expect(forged.status).toBe(400);
        for (const uris of [['http://example.com/cb'], ['javascript:alert(1)'], []]) {
            const r = await app.fetch(new Request(`${ORIGIN}/oauth/register`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ redirect_uris: uris }) }));
            expect(r.status).toBe(400);
        }
    });

    it('lets Claude Code and Cursor return to any localhost port they registered', async () => {
        const app = hostedApp();
        const clientId = await register(app, 'http://localhost:33418/callback');
        const { challenge } = pkce();
        const res = await submit(app, authorizeParams(clientId, challenge, 'http://localhost:51234/callback'), PASSCODE);
        expect(res.status).toBe(303);
        expect(res.headers.get('location')).toMatch(/^http:\/\/localhost:51234\/callback\?code=/);
    });

    it('requires PKCE and slows down passcode guessing', async () => {
        const app = hostedApp();
        const clientId = await register(app);
        const noPkce = new URLSearchParams({ response_type: 'code', client_id: clientId, redirect_uri: CLAUDE_CALLBACK, state: 's' });
        const r = await app.fetch(new Request(`${ORIGIN}/oauth/authorize?${noPkce}`));
        expect(new URL(r.headers.get('location')!).searchParams.get('error')).toBe('invalid_request');

        const params = authorizeParams(clientId, pkce().challenge);
        for (let i = 0; i < 5; i++) expect((await submit(app, params, `guess-${i}-xxxxxxx`, '198.51.100.7')).status).toBe(401);
        expect((await submit(app, params, PASSCODE, '198.51.100.7')).status).toBe(429);
        expect((await submit(app, params, PASSCODE, '192.0.2.1')).status).toBe(303);
    });

    it('keeps connections across restarts, and a new passcode signs everyone out', async () => {
        const a = new PasscodeAuth({ passcode: PASSCODE, resource: PUBLIC, secret: 's3cret' });
        const app = hostedApp(a);
        const { code, clientId, verifier } = await signIn(app);
        const tokens = (await (await tokenRequest(app, { grant_type: 'authorization_code', code, redirect_uri: CLAUDE_CALLBACK, client_id: clientId, code_verifier: verifier })).json()) as { access_token: string };
        const restarted = new PasscodeAuth({ passcode: PASSCODE, resource: PUBLIC, secret: 's3cret' });
        expect((await restarted.verifyAccessToken(tokens.access_token)).extra?.subject).toBe('owner');
        const changed = new PasscodeAuth({ passcode: 'a brand new passcode', resource: PUBLIC, secret: 's3cret' });
        await expect(changed.verifyAccessToken(tokens.access_token)).rejects.toThrow(/not valid/);
        const elsewhere = new PasscodeAuth({ passcode: PASSCODE, resource: new URL('https://other.example.com/mcp'), secret: 's3cret' });
        await expect(elsewhere.verifyAccessToken(tokens.access_token)).rejects.toThrow(/different server/);
        expect(() => new PasscodeAuth({ passcode: 'short', resource: PUBLIC })).toThrow(/at least 12/);
    });
});
