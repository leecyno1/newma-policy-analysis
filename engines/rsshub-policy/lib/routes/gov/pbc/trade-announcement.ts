import { load } from 'cheerio';

import type { DataItem, Route } from '@/types';
import cache from '@/utils/cache';
import got from '@/utils/got';
import { parseDate } from '@/utils/parse-date';
import timezone from '@/utils/timezone';

export const route: Route = {
    path: '/tradeAnnouncement',
    categories: ['finance'],
    example: '/gov/pbc/tradeAnnouncement',
    parameters: {},
    features: {
        requireConfig: false,
        requirePuppeteer: false,
        antiCrawler: false,
        supportBT: false,
        supportPodcast: false,
        supportScihub: false,
    },
    name: '货币政策司公开市场交易公告',
    maintainers: ['nczitzk'],
    handler,
};

async function handler(ctx) {
    const link = 'https://www.pbc.gov.cn/zhengcehuobisi/125207/125213/125431/125475/index.html';
    const { data } = await got(link);
    const $ = load(data);
    const list = $('font.newslist_style')
        .toArray()
        .slice(0, ctx.req.query('limit') ? Number(ctx.req.query('limit')) : undefined)
        .map((item): DataItem => {
            const $item = $(item);
            const a = $item.find('a[title]');
            return {
                title: a.attr('title')!,
                link: new URL(a.attr('href')!, link).href,
            };
        });

    const items = await Promise.all(
        list.map((item) =>
            cache.tryGet(item.link!, async () => {
                const { data: detailHtml } = await got(item.link!);
                const content = load(detailHtml);
                item.description = content('#zoom').html();
                item.pubDate = timezone(parseDate(content('#shijian').text()), 8);
                return item;
            })
        )
    );

    return {
        title: '中国人民银行 - 货币政策司公开市场交易公告',
        link,
        item: items,
    };
}
