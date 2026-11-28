import { AsyncLocalStorage } from 'node:async_hooks';

import type { Context } from 'hono';

export const policyRequestBudget = new AsyncLocalStorage<{ signal: AbortSignal; expiresUnixAt: number; deadlineAt: number }>();

// Reject the waiter immediately; the queue's public expiration API removes its
// pending token entry later. A cancelled waiter must never send an HTTP request.
export const waitWithSignal = <T>(work: Promise<T>, signal: AbortSignal): Promise<T> =>
    new Promise((resolve, reject) => {
        const abort = () => reject(signal.reason);
        if (signal.aborted) {
            abort();
        } else {
            signal.addEventListener('abort', abort, { once: true });
        }
        work.then(
            (value) => {
                signal.removeEventListener('abort', abort);
                resolve(value);
            },
            (error) => {
                signal.removeEventListener('abort', abort);
                reject(error);
            }
        );
    });

export async function readPolicyArticles<T>(items: T[], fetchItem: (item: T) => Promise<T>, noArticlesMessage: string): Promise<T[]> {
    const budget = policyRequestBudget.getStore();
    if (!budget) {
        return Promise.all(items.map((item) => fetchItem(item)));
    }
    budget.signal.throwIfAborted();
    const remaining = budget.deadlineAt - performance.now();
    const controller = new AbortController();
    const signal = AbortSignal.any([budget.signal, controller.signal]);
    // Reserve at most 500 ms for feed rendering and delivery, without changing the list limit.
    const timer = setTimeout(() => controller.abort(new DOMException('Policy article deadline exceeded', 'TimeoutError')), Math.max(0, remaining - Math.min(500, remaining * 0.1)));
    try {
        const results = await policyRequestBudget.run({ ...budget, signal }, () => Promise.allSettled(items.map((item) => waitWithSignal(fetchItem(item), signal))));
        budget.signal.throwIfAborted();
        const completed = results.flatMap((result) => (result.status === 'fulfilled' ? [result.value] : []));
        if (!completed.length && items.length) {
            throw new Error(noArticlesMessage);
        }
        return completed;
    } finally {
        clearTimeout(timer);
        controller.abort(new DOMException('Policy article collection finished', 'AbortError'));
    }
}

export function markPartialPolicyFeed(ctx: Pick<Context, 'header'>, completed: number, total: number): void {
    policyRequestBudget.getStore()?.signal.throwIfAborted();
    if (completed < total) {
        ctx.header('X-Newma-Policy-Partial', `${completed}/${total}`);
        // A whole-feed cache hit would lose the partial coverage marker.
        ctx.header('Cache-Control', 'no-cache');
    }
}
