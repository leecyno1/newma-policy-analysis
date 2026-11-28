import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import feedCache from '../lib/middleware/cache';
import policyBudget from '../lib/middleware/policy-budget';
import { handler } from '../lib/routes/gov/nfra';
import ofetch from '../lib/utils/ofetch';
import { policyRequestBudget } from '../lib/utils/policy-request-budget';

const cachedFeeds = vi.hoisted(() => new Map<string, string>());
vi.mock('../lib/config', () => ({ config: { format: 'rss', cache: { requestTimeout: 10, routeExpire: 10 } } }));
vi.mock('../lib/utils/ofetch', () => ({ default: vi.fn() }));
vi.mock('../lib/utils/cache/index', () => ({
    default: {
        tryGet: (_key, fetch) => fetch(),
        status: { available: true },
        globalCache: {
            get: (key: string) => cachedFeeds.get(key),
            set: (key: string, value: string) => cachedFeeds.set(key, value),
            claim: (key: string) => {
                if (cachedFeeds.get(key) === '1') {
                    return false;
                }
                cachedFeeds.set(key, '1');
                return true;
            },
        },
    },
}));

const context = { req: { param: () => ({ id: '926' }), query: () => undefined } };
const bread = {
    data: [
        { itemId: 926, itemPid: 923, itemName: '政策法规', desc: '官方政策', type: '监管总局' },
        { itemId: 925, itemPid: 923, itemName: '公告通知', desc: '官方公告', type: '监管总局' },
    ],
};
const rows = Array.from({ length: 19 }, (_, id) => ({ docId: id + 1, docTitle: `政策${id + 1}`, docSubtitle: '摘要', publishDate: '2026-10-20 09:00', pdfFileUrl: `/file/${id + 1}.pdf` }));
const page = '<html lang="zh-CN"><head><title>监管总局</title></head><body><div class="header-left"><img src="/logo.png"></div></body></html>';

function response(url: string) {
    if (url.includes('getItemBread')) return bread;
    if (url.includes('SelectDocByItemIdAndChild')) return { data: { rows } };
    if (url.includes('ItemList.html')) return page;
    const id = url.match(/data_docId=(\d+)/)![1];
    return {
        data: {
            docTitle: `正文标题${id}`,
            docClob: `<html lang="zh-CN"><div class="Section0">完整正文${id}</div></html>`,
            publishDate: '2026-10-21 09:00',
            docEditdate: '2026-10-22',
            docSource: '官方',
            listTwoItem: [{ ItemLvs: [{ itemName: '法规' }] }],
        },
    };
}

beforeEach(() => {
    vi.resetAllMocks();
    cachedFeeds.clear();
});

describe('NFRA independent request scheduling', () => {
    it('starts the list without waiting for the breadcrumb', async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        vi.mocked(ofetch).mockImplementation(async (url) => {
            if (String(url).includes('getItemBread')) await gate;
            return response(String(url));
        });
        const pending = handler(context);
        try {
            expect(vi.mocked(ofetch).mock.calls.some(([url]) => String(url).includes('SelectDocByItemIdAndChild'))).toBe(true);
        } finally {
            release();
            await pending;
        }
    });

    it('starts page metadata before bodies finish and retains all 18 default articles', async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });
        vi.mocked(ofetch).mockImplementation(async (url) => {
            if (String(url).includes('SelectByDocId')) await gate;
            return response(String(url));
        });
        const pending = handler(context);
        try {
            await vi.waitFor(() => expect(vi.mocked(ofetch).mock.calls.some(([url]) => String(url).includes('ItemList.html'))).toBe(true), { timeout: 150, interval: 5 });
        } finally {
            release();
            await pending;
        }
        const result = await pending;
        expect(result.title).toBe('监管总局 - 政策法规');
        expect(result.image).toBe('https://www.nfra.gov.cn/logo.png');
        expect(result.item).toHaveLength(18);
        expect(result.item.map((item) => item.guid)).toEqual(rows.slice(0, 18).map((item) => `cbirc-${item.docId}`));
        for (const [index, item] of result.item.entries()) {
            expect(item.description).toBe(`完整正文${index + 1}`);
            expect(item.content.text).toBe(item.description);
            expect(item.pubDate.toISOString()).toBe('2026-10-21T01:00:00.000Z');
            expect(item.enclosure_url).toBe(`https://www.nfra.gov.cn/file/${index + 1}.pdf`);
            expect(item.author).toBe('官方');
            expect(item.category).toEqual(['法规']);
        }
    });

    it.each(['getItemBread', 'SelectDocByItemIdAndChild', 'ItemList.html', 'SelectByDocId'])('propagates %s failure instead of reporting an empty feed', async (failed) => {
        vi.mocked(ofetch).mockImplementation(async (url) => {
            if (String(url).includes(failed)) throw new Error('official source unavailable');
            return response(String(url));
        });
        await expect(handler(context)).rejects.toThrow('official source unavailable');
    });
});

function createApp() {
    const app = new Hono<{ Variables: { data: Awaited<ReturnType<typeof handler>> } }>();
    app.onError((_error, ctx) => ctx.text('NFRA unavailable', 503));
    app.use('/gov/*', policyBudget);
    app.use(feedCache);
    app.get('/gov/nfra/:id', async (ctx) => {
        const data = ctx.get('data') ?? (await handler(ctx));
        ctx.set('data', data);
        return ctx.json(data);
    });
    return app;
}

const feedPath = '/gov/nfra/926';
const budgetHeaders = (ms = 1000) => ({ 'X-Newma-Policy-Timeout-Ms': String(ms) });
const articleIds = rows.slice(0, 18).map((row) => `cbirc-${row.docId}`);
const partialIds = articleIds.filter((id) => id !== 'cbirc-7');
const isArticleSeven = (url: string) => url.includes('data_docId=7.json');

describe('budgeted NFRA policy and regulation feed', () => {
    it('preserves article order and caches only after a complete recovery', async () => {
        vi.mocked(ofetch).mockImplementation((url) => {
            if (isArticleSeven(String(url))) {
                return Promise.reject(new Error('one article failed'));
            }
            return Promise.resolve(response(String(url)));
        });
        const app = createApp();
        const partial = await app.request(feedPath, { headers: budgetHeaders() });
        expect(partial.status).toBe(200);
        expect(partial.headers.get('X-Newma-Policy-Partial')).toBe('17/18');
        expect(partial.headers.get('Cache-Control')).toBe('no-cache');
        const { item } = await partial.json();
        expect(item.map((article) => article.guid)).toEqual(partialIds);
        expect(item[0].content.text).toBe('完整正文1');

        vi.mocked(ofetch).mockImplementation((url) => Promise.resolve(response(String(url))));
        const recovered = await app.request(feedPath, { headers: budgetHeaders() });
        expect(recovered.status).toBe(200);
        expect(recovered.headers.get('X-Newma-Policy-Partial')).toBeNull();
        expect((await recovered.json()).item.map((article) => article.guid)).toEqual(articleIds);

        vi.mocked(ofetch).mockClear();
        const cached = await app.request(feedPath, { headers: budgetHeaders() });
        expect(cached.headers.get('RSSHub-Cache-Status')).toBe('HIT');
        expect(cached.headers.get('X-Newma-Policy-Partial')).toBeNull();
        expect((await cached.json()).item.map((article) => article.guid)).toEqual(articleIds);
        expect(ofetch).not.toHaveBeenCalled();
    });

    it('keeps completed bodies before the article deadline and cancels the slow body', async () => {
        let slowSignal: AbortSignal | undefined;
        vi.mocked(ofetch).mockImplementation((url) => {
            if (isArticleSeven(String(url))) {
                slowSignal = policyRequestBudget.getStore()?.signal;
                return new Promise(() => {});
            }
            return Promise.resolve(response(String(url)));
        });
        const result = await createApp().request(feedPath, { headers: budgetHeaders(250) });
        expect(result.status).toBe(200);
        expect(slowSignal?.reason?.name).toBe('TimeoutError');
        expect(result.headers.get('X-Newma-Policy-Partial')).toBe('17/18');
        expect((await result.json()).item.map((article) => article.guid)).toEqual(partialIds);
    });

    it.each(['SelectByDocId', 'SelectDocByItemIdAndChild', 'ItemList.html'])('fails without a partial marker when %s fails outright', async (failed) => {
        vi.mocked(ofetch).mockImplementation((url) => {
            if (String(url).includes(failed)) {
                return Promise.reject(new Error('upstream failed'));
            }
            return Promise.resolve(response(String(url)));
        });
        const result = await createApp().request(feedPath, { headers: budgetHeaders() });
        expect(result.status).toBe(503);
        expect(result.headers.get('X-Newma-Policy-Partial')).toBeNull();
    });

    it('does not publish a partial feed when the caller cancels', async () => {
        const caller = new AbortController();
        const { promise: bodyStarted, resolve: beginSlowBody } = Promise.withResolvers<void>();
        vi.mocked(ofetch).mockImplementation((url) => {
            if (isArticleSeven(String(url))) {
                beginSlowBody();
                return new Promise(() => {});
            }
            return Promise.resolve(response(String(url)));
        });
        const pending = createApp().request(feedPath, { headers: budgetHeaders(), signal: caller.signal });
        await bodyStarted;
        caller.abort();
        const result = await pending;
        expect(result.status).toBe(503);
        expect(result.headers.get('X-Newma-Policy-Partial')).toBeNull();
    });

    it('does not mark a partial feed after cancellation while page metadata is pending', async () => {
        const caller = new AbortController();
        const { promise: articlesFinished, resolve: finishArticles } = Promise.withResolvers<void>();
        const { promise: metadata, resolve: finishMetadata } = Promise.withResolvers<string>();
        vi.mocked(ofetch).mockImplementation((url) => {
            if (String(url).includes('ItemList.html')) {
                return metadata;
            }
            if (isArticleSeven(String(url))) {
                policyRequestBudget.getStore()!.signal.addEventListener('abort', () => finishArticles(), { once: true });
                return Promise.reject(new Error('one article failed'));
            }
            return Promise.resolve(response(String(url)));
        });
        const pending = createApp().request(feedPath, { headers: budgetHeaders(), signal: caller.signal });
        await articlesFinished;
        caller.abort();
        finishMetadata(page);
        const result = await pending;
        expect(result.status).toBe(503);
        expect(result.headers.get('X-Newma-Policy-Partial')).toBeNull();
    });

    it('keeps the strict behavior for other NFRA categories', async () => {
        vi.mocked(ofetch).mockImplementation((url) => {
            if (isArticleSeven(String(url))) {
                return Promise.reject(new Error('one article failed'));
            }
            return Promise.resolve(response(String(url)));
        });
        const result = await createApp().request('/gov/nfra/925', { headers: budgetHeaders() });
        expect(result.status).toBe(503);
        expect(result.headers.get('X-Newma-Policy-Partial')).toBeNull();
    });
});
