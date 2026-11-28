import { beforeEach, describe, expect, it, vi } from 'vitest';

import { route } from '../lib/routes/gov/stats';
import ofetch from '../lib/utils/ofetch';
import { policyRequestBudget } from '../lib/utils/policy-request-budget';

vi.mock('../lib/utils/ofetch', () => ({ default: Object.assign(vi.fn(), { raw: vi.fn() }) }));
vi.mock('../lib/utils/cache', () => ({ default: { tryGet: (_key, fetch) => fetch() } }));

const context = { req: { param: () => ({ path: 'sj/sjjd' }), query: () => undefined }, header: vi.fn() };
const budgeted = (signal = new AbortController().signal, ms = 1000) =>
    policyRequestBudget.run({ signal, expiresUnixAt: Math.ceil((Date.now() + ms) / 1000), deadlineAt: performance.now() + ms }, () => route.handler!(context as never));
const list = (links: string[]) => `<title>数据解读</title><div class="list-content">${links.map((link, i) => `<a class="pchide" title="解读${i}" href="${link}">解读</a>`).join('')}</div>`;
const detail = '<div class="detail-title-des"><h2><p>2026-10-27 09:30</p></h2></div><p>来源：国家统计局</p><div class="TRS_Editor"><p>完整解读正文</p></div><a oldsrc="original" href="./table.xlsx">附表</a>';

beforeEach(() => {
    vi.resetAllMocks();
    vi.mocked(ofetch.raw).mockResolvedValue({
        _data: list(Array.from({ length: 16 }, (_, i) => `./202610/article${i}.html`)),
        headers: new Headers({ 'set-cookie': 'wzws_sessionid=test-only; Path=/; Secure' }),
    } as never);
    vi.mocked(ofetch).mockResolvedValue(detail);
});

describe('statistics official feed', () => {
    it('retains completed articles in list order and marks partial results uncacheable', async () => {
        vi.mocked(ofetch).mockRejectedValueOnce(new Error('one article unavailable'));
        const result = await budgeted();
        expect(ofetch).toHaveBeenCalledTimes(15);
        expect(result.item).toHaveLength(14);
        expect(result.item[0].title).toBe('解读1');
        expect(result.item[13].title).toBe('解读14');
        expect(context.header).toHaveBeenCalledWith('X-Newma-Policy-Partial', '14/15');
        expect(context.header).toHaveBeenCalledWith('Cache-Control', 'no-cache');
    });

    it('returns completed bodies before the round deadline and cancels slow siblings', async () => {
        let slowSignal: AbortSignal | undefined;
        vi.mocked(ofetch).mockImplementationOnce(() => {
            slowSignal = policyRequestBudget.getStore()!.signal;
            return new Promise(() => {});
        });
        const result = await budgeted(undefined, 80);
        expect(result.item).toHaveLength(14);
        expect(slowSignal?.aborted).toBe(true);
        expect(context.header).toHaveBeenCalledWith('X-Newma-Policy-Partial', '14/15');
    });

    it('does not turn caller cancellation into partial success', async () => {
        const parent = new AbortController();
        vi.mocked(ofetch).mockImplementationOnce(async () => {
            parent.abort(new Error('caller left'));
            return detail;
        });
        await expect(budgeted(parent.signal)).rejects.toThrow('caller left');
        expect(context.header).not.toHaveBeenCalled();
    });

    it('fails if no body succeeded, then allows a complete recovery', async () => {
        vi.mocked(ofetch).mockRejectedValue(new Error('all unavailable'));
        await expect(budgeted()).rejects.toThrow();
        expect(context.header).not.toHaveBeenCalled();
        vi.mocked(ofetch).mockResolvedValue(detail);
        expect((await budgeted()).item).toHaveLength(15);
        expect(context.header).not.toHaveBeenCalled();
    });

    it('gets the HTTPS list and session together without a separate home request, retaining 15 full articles', async () => {
        const result = await route.handler!(context as never);
        expect(ofetch.raw).toHaveBeenCalledTimes(1);
        expect(ofetch.raw).toHaveBeenCalledWith('https://www.stats.gov.cn/sj/sjjd/', { headers: { Referer: 'https://www.stats.gov.cn' } });
        expect(result.link).toBe('https://www.stats.gov.cn/sj/sjjd/');
        expect(ofetch).toHaveBeenCalledTimes(15);
        expect(result.item).toHaveLength(15);
        for (const [i, item] of result.item.entries()) {
            expect(item.title).toBe(`解读${i}`);
            expect(item.link).toBe(`https://www.stats.gov.cn/sj/sjjd/202610/article${i}.html`);
            expect(item.description).toContain('完整解读正文');
            expect(item.description).toContain('https://www.stats.gov.cn/sj/sjjd/202610/table.xlsx');
            expect(item.pubDate.toISOString()).toBe('2026-10-27T01:30:00.000Z');
            expect(item.author).toBe('国家统计局');
        }
        expect(ofetch).toHaveBeenCalledWith(result.item[0].link, { headers: { Cookie: 'wzws_sessionid=test-only', Referer: 'https://www.stats.gov.cn' } });
    });

    it('does not forward the site session to linked external publishers', async () => {
        vi.mocked(ofetch.raw).mockResolvedValue({ _data: list(['https://www.gov.cn/zhengce/test.html']), headers: new Headers({ 'set-cookie': 'wzws_sessionid=test-only; Path=/; Secure' }) } as never);
        vi.mocked(ofetch).mockResolvedValue('<h1>政策解读</h1><div class="info">2026-10-27 09:30 来源：新华社</div><div class="pages_content">外部原文</div>');
        const result = await route.handler!(context as never);
        expect(result.item[0].description).toBe('外部原文');
        expect(ofetch).toHaveBeenCalledWith('https://www.gov.cn/zhengce/test.html', { headers: { Referer: 'https://www.stats.gov.cn' } });
    });

    it('omits Cookie when the official list supplies no session', async () => {
        vi.mocked(ofetch.raw).mockResolvedValue({ _data: list(['./a.html']), headers: new Headers() } as never);
        await route.handler!(context as never);
        expect(ofetch).toHaveBeenCalledWith('https://www.stats.gov.cn/sj/sjjd/a.html', { headers: { Referer: 'https://www.stats.gov.cn' } });
    });

    it.each(['list', 'body'])('propagates %s failure without a successful empty result', async (part) => {
        if (part === 'list') vi.mocked(ofetch.raw).mockRejectedValueOnce(new Error('official unavailable'));
        else vi.mocked(ofetch).mockRejectedValueOnce(new Error('official unavailable'));
        await expect(route.handler!(context as never)).rejects.toThrow('official unavailable');
    });
});
