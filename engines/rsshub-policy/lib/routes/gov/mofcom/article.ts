import { load } from 'cheerio';

import type { DataItem, Route } from '@/types';
import cache from '@/utils/cache';
import got from '@/utils/got';
import { parseDate } from '@/utils/parse-date';
import timezone from '@/utils/timezone';

const host = 'https://www.mofcom.gov.cn';

export const route: Route = {
    path: '/article/:suffix{.+}',
    name: '政务公开',
    example: '/gov/mofcom/article/b',
    parameters: { suffix: '旧版 article 之后的后缀；b 对应新版政策发布栏目 /zwgk/zcfb/' },
    maintainers: ['LogicJake'],
    handler,
};

async function handler(ctx) {
    const suffix = ctx.req.param('suffix');
    const url = suffix === 'b' ? `${host}/zwgk/zcfb/index.html` : `${host}/article/${suffix}/`;
    const { data: res } = await got(url);
    const $ = load(res);
    let listPage = $;
    if (suffix === 'b') {
        const script = $('script[querydata][url]');
        const requestUrl = new URL(script.attr('url')!, host).href;
        const searchParams = JSON.parse(script.attr('querydata')!.replaceAll("'", '"'));
        const { data } = await got(requestUrl, { searchParams, headers: { referer: url } });
        listPage = load(data.data.html);
    }
    listPage('.listline').remove();
    const list = listPage('.txtList_01 li')
        .toArray()
        .slice(0, ctx.req.query('limit') ? Number(ctx.req.query('limit')) : undefined)
        .map((item): DataItem & { link: string } => {
            const $item = listPage(item);
            const date =
                $item.find('span').length === 0
                    ? $item
                          .find('a')
                          .attr('title')!
                          .match(/(\d{4}年\d{1,2}月\d{1,2})/)![1]
                    : $item
                          .find('span')
                          .text()
                          .match(/((\d{4}-\d{2}-\d{2})(\s\d{2}:\d{2}:\d{2})?)/)![1];
            return {
                title: $item.find('a').attr('title')!,
                link: new URL($item.find('a').attr('href')!, host).href,
                pubDate: timezone(parseDate(date, ['YYYY-MM-DD HH:mm:ss', 'YYYY-MM-DD', 'YYYY年M月D']), 8),
            };
        });

    const items = await Promise.all(
        list.map((item) =>
            cache.tryGet(item.link, async () => {
                let responses = await got(item.link);
                // xwfb/xwlxfbh || xwfb/xwztfbh
                const redirect = responses.data.match(/_cofing1=\{href:"(.*)",type/) || responses.data.match(/window\.location\.href='(.*)'/);
                if (redirect) {
                    responses = await got(redirect[1], {
                        headers: {
                            Referer: item.link,
                        },
                    });
                }
                const $ = load(responses.data);
                const iframe = $('.art-con iframe').attr('src');
                if ($('.art-con iframe').attr('src')) {
                    const { data: res } = await got(iframe);
                    item.description = load(res)('tbody').html();
                } else {
                    item.description = $('[ergodic=article]').html() || $('.art-con').html() || /* xwfb/xwztfbh */ $('.textlive').html();
                }
                item.pubDate = $('meta[name="PubDate"]').length ? timezone(parseDate($('meta[name="PubDate"]').attr('content')!, 'YYYY-MM-DD HH:mm'), 8) : item.pubDate;

                return item;
            })
        )
    );
    return {
        title: $('head > title').text(),
        description: $('meta[name=description]').attr('content'),
        link: url,
        item: items,
    };
}
