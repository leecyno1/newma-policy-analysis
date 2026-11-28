import http from 'node:http';

import { serve } from '@hono/node-server';
import { Hono } from 'hono';
import undici from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../lib/config', () => ({ config: { requestTimeout: 1000, requestRetry: 2, isDefaultUA: false, ua: 'test', enableRemoteDebugging: false, format: 'rss', cache: { requestTimeout: 10, routeExpire: 10 } } }));
vi.mock('../lib/utils/proxy', () => ({ default: { proxyObj: { strategy: 'on_retry', url_regex: '.*' } } }));
vi.mock('../lib/utils/logger', () => ({ default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), http: vi.fn() } }));
const cached = vi.hoisted(() => new Map<string, string>());
vi.mock('../lib/utils/cache/index', () => ({
    default: {
        status: { available: true },
        globalCache: {
            get: (key: string) => cached.get(key),
            set: (key: string, value: string) => cached.set(key, value),
            claim: (key: string) => {
                if (cached.get(key) === '1') return false;
                cached.set(key, '1');
                return true;
            },
        },
    },
}));

beforeEach(() => {
    vi.resetModules();
    cached.clear();
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
});

async function appWithBudget() {
    const { default: fetch } = await import('../lib/utils/request-rewriter/fetch');
    vi.stubGlobal('fetch', fetch);
    const { default: budget } = await import('../lib/middleware/policy-budget');
    const app = new Hono();
    app.use('/gov/*', budget);
    app.onError((_error, ctx) => ctx.text('Upstream failed', 503));
    return app;
}

async function listen(server: http.Server) {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

async function stop(server: http.Server) {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
}

const headers = (ms: number) => ({ 'X-Newma-Policy-Timeout-Ms': String(ms) });

describe('policy collection round budget', () => {
    it('does not cache a partial feed as complete on the next request', async () => {
        const app = await appWithBudget();
        const { default: cache } = await import('../lib/middleware/cache');
        app.use(cache);
        let calls = 0;
        app.get('/gov/test', (ctx) => {
            if (!ctx.get('data')) {
                calls++;
                ctx.set('data', { title: 'statistics', item: calls === 1 ? ['one'] : ['one', 'two'] });
                if (calls === 1) {
                    ctx.header('X-Newma-Policy-Partial', '1/2');
                    ctx.header('Cache-Control', 'no-cache');
                }
            }
            return ctx.json(ctx.get('data'));
        });
        const partial = await app.request('/gov/test', { headers: headers(1000) });
        expect(partial.headers.get('X-Newma-Policy-Partial')).toBe('1/2');
        expect((await partial.json()).item).toHaveLength(1);
        const recovered = await app.request('/gov/test', { headers: headers(1000) });
        expect(recovered.headers.get('X-Newma-Policy-Partial')).toBeNull();
        expect((await recovered.json()).item).toHaveLength(2);
        const cachedResponse = await app.request('/gov/test', { headers: headers(1000) });
        expect(cachedResponse.headers.get('RSSHub-Cache-Status')).toBe('HIT');
        expect((await cachedResponse.json()).item).toHaveLength(2);
        expect(calls).toBe(2);
    });

    it('bounds body reads and queued articles without sending the cancelled queue', async () => {
        const app = await appWithBudget();
        const { default: got } = await import('../lib/utils/got');
        const upstream = http.createServer((_req, res) => {
            res.writeHead(200);
            res.write('partial');
            const timer = setTimeout(() => res.end('finished'), 700);
            res.on('close', () => clearTimeout(timer));
        });
        const url = await listen(upstream);
        const sent = vi.spyOn(undici, 'fetch');
        let settled: Promise<unknown> | undefined;
        app.get('/gov/test', async (ctx) => {
            const articles = Array.from({ length: 12 }, (_, i) => got(`${url}/${i}`));
            settled = Promise.allSettled(articles);
            await Promise.all(articles);
            return ctx.text('finished');
        });
        try {
            const response = await app.request('/gov/test', { headers: headers(60) });
            expect(response.status).toBe(504);
            expect(response.headers.get('X-Newma-Policy-Budget')).toBe('1');
            await settled;
            expect(sent).toHaveBeenCalledTimes(1);
            // Past the old queue admission time, cancelled articles still must not send.
            await new Promise((resolve) => setTimeout(resolve, 180));
            expect(sent).toHaveBeenCalledTimes(1);
        } finally {
            await stop(upstream);
        }
    });

    it('does not let one source deadline cancel another source', async () => {
        const app = await appWithBudget();
        const { default: got } = await import('../lib/utils/got');
        const upstream = http.createServer((req, res) => {
            const timer = setTimeout(() => res.end('ok'), req.url === '/slow' ? 700 : 5);
            res.on('close', () => clearTimeout(timer));
        });
        const url = await listen(upstream);
        app.get('/gov/:name', async (ctx) => {
            await got(`${url}/${ctx.req.param('name')}`);
            return ctx.text('ok');
        });
        try {
            const [slow, fast] = await Promise.all([app.request('/gov/slow', { headers: headers(50) }), app.request('/gov/fast', { headers: headers(1000) })]);
            expect([slow.status, fast.status]).toEqual([504, 200]);
        } finally {
            await stop(upstream);
        }
    });

    it('propagates an actual HTTP disconnect to an in-flight article', async () => {
        const app = await appWithBudget();
        const { default: got } = await import('../lib/utils/got');
        let started!: () => void;
        let finished!: () => void;
        const active = new Promise<void>((resolve) => {
            started = resolve;
        });
        const done = new Promise<void>((resolve) => {
            finished = resolve;
        });
        const upstream = http.createServer((_req, res) => {
            res.writeHead(200);
            res.write('partial');
            started();
        });
        const url = await listen(upstream);
        app.get('/gov/test', async (ctx) => {
            try {
                await got(url);
                return ctx.text('unexpected');
            } finally {
                finished();
            }
        });
        const server = serve({ fetch: app.fetch, hostname: '127.0.0.1', port: 0 }) as http.Server;
        if (!server.listening) await new Promise<void>((resolve) => server.once('listening', resolve));
        const port = (server.address() as { port: number }).port;
        const client = http.get(`http://127.0.0.1:${port}/gov/test`, { headers: headers(5000) });
        client.on('error', () => {});
        try {
            await active;
            client.destroy();
            await Promise.race([done, new Promise((_resolve, reject) => setTimeout(() => reject(new Error('Disconnect did not stop article')), 500))]);
        } finally {
            client.destroy();
            await stop(server);
            await stop(upstream);
        }
    });

    it('cancels a cache waiter without releasing or cancelling the active owner', async () => {
        const app = await appWithBudget();
        const { default: cache } = await import('../lib/middleware/cache');
        app.use(cache);
        let release!: () => void;
        let started!: () => void;
        const ready = new Promise<void>((resolve) => {
            started = resolve;
        });
        const pending = new Promise<void>((resolve) => {
            release = resolve;
        });
        let calls = 0;
        app.get('/gov/test', async (ctx) => {
            if (!ctx.get('data')) {
                calls++;
                started();
                await pending;
                ctx.set('data', { title: 'saved', item: [] });
            }
            return ctx.text('ok');
        });
        const owner = app.request('/gov/test', { headers: headers(1000) });
        await ready;
        const waiter = await app.request('/gov/test', { headers: headers(30) });
        expect(waiter.status).toBe(504);
        expect([...cached.values()].filter((v) => v === '1')).toHaveLength(1);
        release();
        expect((await owner).status).toBe(200);
        expect((await app.request('/gov/test')).status).toBe(200);
        expect(calls).toBe(1);
    });

    it('rejects invalid budgets without running a source and preserves legacy requests', async () => {
        const app = await appWithBudget();
        let calls = 0;
        app.get('/gov/test', (ctx) => {
            calls++;
            return ctx.text('ok');
        });
        expect((await app.request('/gov/test', { headers: headers(-1) })).status).toBe(400);
        expect(calls).toBe(0);
        expect((await app.request('/gov/test')).status).toBe(200);
    });
});
