import http from 'node:http';

import undici from 'undici';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { config } from '../lib/config';

vi.mock('../lib/config', () => ({ config: { requestTimeout: 50, requestRetry: 2, isDefaultUA: false, ua: 'policy-test', enableRemoteDebugging: false } }));
vi.mock('../lib/utils/proxy', () => ({
    default: {
        proxyObj: { strategy: 'on_retry', url_regex: '.*' },
        multiProxy: { allProxies: [{}, {}] },
        getCurrentProxy: () => ({ uri: 'http://proxy.test' }),
        getDispatcherForProxy: () => ({}),
        markProxyFailed: vi.fn(),
    },
}));
vi.mock('../lib/utils/logger', () => ({ default: { debug: vi.fn(), warn: vi.fn(), error: vi.fn(), http: vi.fn() } }));

beforeEach(() => {
    vi.resetModules();
    config.requestTimeout = 50;
});
afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    vi.useRealTimers();
});

describe('policy got/ofetch timeout propagation', () => {
    it.each(['headers', 'body', 'caller', 'caller-custom'])('does not retry after %s expires or is cancelled', async (phase) => {
        config.requestTimeout = 80;
        const { default: wrappedFetch } = await import('../lib/utils/request-rewriter/fetch');
        const fetch = vi.fn(wrappedFetch);
        vi.stubGlobal('fetch', fetch);
        const { default: got } = await import('../lib/utils/got');
        const server = http.createServer((_req, res) => {
            if (phase === 'body') {
                res.writeHead(200);
                res.write('partial');
            }
            const finish = setTimeout(() => res.end('complete'), 350);
            res.on('close', () => clearTimeout(finish));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        const controller = new AbortController();
        const isCaller = phase.startsWith('caller');
        const cancel = isCaller ? setTimeout(() => controller.abort(phase === 'caller-custom' ? new Error('Caller stopped') : undefined), 30) : undefined;
        try {
            await expect(got(`http://127.0.0.1:${port}`, { retryDelay: 0, ...(isCaller ? { signal: controller.signal, timeout: 600 } : {}) })).rejects.toBeDefined();
            expect(fetch).toHaveBeenCalledTimes(1);
        } finally {
            clearTimeout(cancel);
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it('keeps configured retries for HTTP service failures', async () => {
        const { default: wrappedFetch } = await import('../lib/utils/request-rewriter/fetch');
        const fetch = vi.fn(wrappedFetch);
        vi.stubGlobal('fetch', fetch);
        vi.spyOn(undici, 'fetch').mockImplementation(async () => new undici.Response('unavailable', { status: 503 }));
        const { default: got } = await import('../lib/utils/got');
        await expect(got('http://policy.test/unavailable', { retryDelay: 0 })).rejects.toBeDefined();
        expect(fetch).toHaveBeenCalledTimes(3);
    });
});

describe('shared policy request pacing and budget', () => {
    it('paces 150 queued requests without bursts or reducing the ten-per-second ceiling', async () => {
        vi.useFakeTimers();
        const { default: fetch } = await import('../lib/utils/request-rewriter/fetch');
        const sent: number[] = [];
        vi.spyOn(undici, 'fetch').mockImplementation(async () => {
            sent.push(Date.now());
            return new undici.Response('ok');
        });
        const started = Date.now();
        const tasks = Array.from({ length: 150 }, (_, i) => fetch(`http://policy.test/${i}`));
        try {
            await vi.advanceTimersByTimeAsync(15000);
            expect(sent).toHaveLength(150);
            expect(sent.at(-1)! - started).toBeLessThanOrEqual(15000);
            for (let i = 1; i < sent.length; i++) expect(sent[i] - sent[i - 1]).toBeGreaterThanOrEqual(100);
        } finally {
            await vi.runAllTimersAsync();
            await Promise.all(tasks);
        }
    });

    it('does not send requests already cancelled before admission', async () => {
        const { default: fetch } = await import('../lib/utils/request-rewriter/fetch');
        const send = vi.spyOn(undici, 'fetch').mockResolvedValue(new undici.Response('ok'));
        const controller = new AbortController();
        controller.abort();
        await expect(fetch('http://policy.test/cancelled', { signal: controller.signal })).rejects.toMatchObject({ name: 'AbortError' });
        expect(send).not.toHaveBeenCalled();
    });

    it('does not send a queued request cancelled while waiting', async () => {
        vi.useFakeTimers();
        const { default: fetch } = await import('../lib/utils/request-rewriter/fetch');
        const send = vi.spyOn(undici, 'fetch').mockResolvedValue(new undici.Response('ok'));
        await fetch('http://policy.test/first');
        const controller = new AbortController();
        const outcome = fetch('http://policy.test/cancelled', { signal: controller.signal }).then(
            () => 'sent',
            (error) => error.name
        );
        controller.abort();
        await vi.runAllTimersAsync();
        expect(await outcome).toBe('AbortError');
        expect(send).toHaveBeenCalledTimes(1);
    });

    it('starts the network budget after admission, not while waiting for a token', async () => {
        const { default: fetch } = await import('../lib/utils/request-rewriter/fetch');
        const signals: AbortSignal[] = [];
        vi.spyOn(undici, 'fetch').mockImplementation(async (_request, options) => {
            signals.push(options?.signal as AbortSignal);
            return new undici.Response('ok');
        });
        await Promise.all(Array.from({ length: 3 }, (_, i) => fetch(`http://policy.test/${i}`)));
        expect(signals).toHaveLength(3);
        expect(signals[2]).toBeDefined();
        expect(signals[2].aborted).toBe(false);
    });

    it('does not retry another proxy after caller cancellation', async () => {
        const { default: fetch } = await import('../lib/utils/request-rewriter/fetch');
        const controller = new AbortController();
        const send = vi.spyOn(undici, 'fetch').mockImplementation(async () => {
            controller.abort();
            throw controller.signal.reason;
        });
        await expect(fetch('http://policy.test/abort', { signal: controller.signal, headers: { 'x-prefer-proxy': '1' } })).rejects.toMatchObject({ name: 'AbortError' });
        expect(send).toHaveBeenCalledTimes(1);
    });

    it.each([
        { phase: 'headers', timeout: undefined, expires: true },
        { phase: 'body', timeout: undefined, expires: true },
        { phase: 'headers', timeout: 500, expires: false },
        { phase: 'body', timeout: 0, expires: false },
    ])('handles slow $phase with explicit budget $timeout', async ({ phase, timeout, expires }) => {
        config.requestTimeout = 80;
        const { default: fetch } = await import('../lib/utils/request-rewriter/fetch');
        const server = http.createServer((_req, res) => {
            if (phase === 'body') {
                res.writeHead(200);
                res.write('partial');
            }
            const finish = setTimeout(() => res.end('complete'), 350);
            res.on('close', () => clearTimeout(finish));
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        const port = (server.address() as { port: number }).port;
        try {
            const body = fetch(`http://127.0.0.1:${port}`, { timeout }).then((response) => response.text());
            if (expires) await expect(body).rejects.toBeDefined();
            else expect(await body).toContain('complete');
        } finally {
            server.closeAllConnections();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});
