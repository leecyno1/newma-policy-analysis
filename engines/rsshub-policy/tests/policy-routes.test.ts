import { beforeEach, describe, expect, it, vi } from 'vitest';

import { route as mofcom } from '../lib/routes/gov/mofcom/article';
import { route as pbc } from '../lib/routes/gov/pbc/trade-announcement';
import got from '../lib/utils/got';

vi.mock('../lib/utils/got', () => ({ default: vi.fn() }));
vi.mock('../lib/utils/cache', () => ({ default: { tryGet: (_key, fetch) => fetch() } }));

const context = { req: { query: () => '1', param: () => 'b' } };

beforeEach(() => vi.resetAllMocks());

describe('official policy HTTP routes', () => {
    it('reads PBC announcements and dated body without a browser', async () => {
        vi.mocked(got)
            .mockResolvedValueOnce({ data: '<font class="newslist_style"><a href="/notice/1" title="公开市场业务交易公告">公告</a></font><font class="newslist_style"><a href="/notice/2" title="第二条">公告</a></font>' } as never)
            .mockResolvedValueOnce({ data: '<span id="shijian">2026-10-22 09:20</span><div id="zoom">开展逆回购操作</div>' } as never);
        const result = await pbc.handler!(context as never);
        expect(pbc.features?.requirePuppeteer).toBe(false);
        expect(got).toHaveBeenCalledTimes(2);
        expect(got).toHaveBeenLastCalledWith('https://www.pbc.gov.cn/notice/1');
        expect(result.item[0].description).toContain('逆回购');
        expect(result.item[0].pubDate.toISOString()).toBe('2026-10-22T01:20:00.000Z');
    });

    it('resolves the current MOFCOM policy list API and actual body', async () => {
        vi.mocked(got)
            .mockResolvedValueOnce({ data: `<title>政策发布</title><script url="/api/list" queryData="{'pageId':'current'}"></script>` } as never)
            .mockResolvedValueOnce({ data: { data: { html: '<ul class="txtList_01"><li><a href="/policy/1" title="出口管制公告">公告</a><span>[2026-10-19]</span></li></ul>' } } } as never)
            .mockResolvedValueOnce({ data: '<meta name="PubDate" content="2026-10-19 15:00"><div class="art-con">发文单位</div><div class="art-con" ergodic="article">出口管制实际条款</div>' } as never);
        const result = await mofcom.handler!(context as never);
        expect(result.link).toBe('https://www.mofcom.gov.cn/zwgk/zcfb/index.html');
        expect(got).toHaveBeenNthCalledWith(2, 'https://www.mofcom.gov.cn/api/list', { searchParams: { pageId: 'current' }, headers: { referer: result.link } });
        expect(result.item[0].link).toBe('https://www.mofcom.gov.cn/policy/1');
        expect(result.item[0].description).toBe('出口管制实际条款');
        expect(result.item[0].pubDate.toISOString()).toBe('2026-10-19T07:00:00.000Z');
    });

    it('propagates official request failure', async () => {
        vi.mocked(got).mockRejectedValueOnce(new Error('upstream unavailable'));
        await expect(pbc.handler!(context as never)).rejects.toThrow('upstream unavailable');
    });
});
