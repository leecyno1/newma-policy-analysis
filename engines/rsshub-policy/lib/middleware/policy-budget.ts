import type { MiddlewareHandler } from 'hono';

import { policyRequestBudget } from '@/utils/policy-request-budget';

const policyBudget: MiddlewareHandler = async (ctx, next) => {
    const value = ctx.req.header('X-Newma-Policy-Timeout-Ms');
    if (value === undefined) {
        await next();
        return;
    }
    const milliseconds = Number(value);
    if (!/^\d+$/.test(value) || !Number.isSafeInteger(milliseconds) || milliseconds < 1 || milliseconds > 300_000) {
        return ctx.text('Invalid policy request budget', 400);
    }
    const controller = new AbortController();
    const caller = ctx.req.raw.signal;
    const disconnect = () => controller.abort(new DOMException('Policy client disconnected', 'AbortError'));
    if (caller.aborted) disconnect();
    else caller.addEventListener('abort', disconnect, { once: true });
    const timer = setTimeout(() => controller.abort(new DOMException('Policy collection deadline exceeded', 'TimeoutError')), milliseconds);
    ctx.header('X-Newma-Policy-Budget', '1');
    try {
        await policyRequestBudget.run({ signal: controller.signal, expiresUnixAt: Math.ceil((Date.now() + milliseconds) / 1000), deadlineAt: performance.now() + milliseconds }, next);
        if (controller.signal.reason?.name === 'TimeoutError') {
            ctx.res = ctx.text('Policy collection deadline exceeded', 504);
        }
    } finally {
        clearTimeout(timer);
        caller.removeEventListener('abort', disconnect);
        // If one article failed, stop siblings still fetching or waiting in line.
        controller.abort(new DOMException('Policy collection finished', 'AbortError'));
    }
};

export default policyBudget;
