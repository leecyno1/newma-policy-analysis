import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ModHostConnection } from "@newma-desk/mod-sdk";
import type { DeskInit, ModPageContext } from "@newma-desk/contracts";
import type { PolicyDashboard, PolicyEvent, PolicyDocument, PolicyInterpretation } from "./types";
import { PolicyAnalysisApp } from "./App";

const bridge = vi.hoisted(() => ({ connect: vi.fn() }));
vi.mock("@newma-desk/mod-sdk", async (original) => ({ ...await original<typeof import("@newma-desk/mod-sdk")>(), connectModHost: bridge.connect }));

let root: Root | undefined;
let element: HTMLDivElement;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.history.replaceState(null, "", "/?view=sources&mod=policy-analysis");
  element = document.createElement("div");
  document.body.append(element);
});
afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  element.remove();
  vi.unstubAllGlobals();
});

function snapshot(name: string, status = "ready"): PolicyDashboard {
  return {
    schemaVersion: "1.0", generatedAt: "2026-10-22T00:00:00Z", today: "2026-10-22",
    events: [], sources: [{ id: "test", name, url: "https://example.org", categories: [], rssHubPath: "/test" }],
    summary: { total: 0, level3: 0, upcoming: 0, nextDate: null,
      lifecycle: { scheduled: 0, solicitation: 0, published: 0, effective: 0, amended: 0, adjusted: 0, repealed: 0, expired: 0 } },
    assessment: [], collector: {
      foundation: "合成测试", revision: "test", mode: "test", status, note: "非真实政策数据",
      feeds: status === "not-configured" ? [] : [{ sourceId: "test", status: status === "unavailable" ? "failed" : "ok", items: 0 }],
    },
  };
}
const json = (data: unknown, status = 200) => new Response(JSON.stringify(data), { status });
async function mountStandalone() {
  bridge.connect.mockResolvedValue({ embedded: false, close: () => {} });
  await act(async () => { root = createRoot(element); root.render(<PolicyAnalysisApp />); });
}

describe("standalone navigation", () => {
  it.each([
    ["policy-analysis", "sources", "政策渠道"], ["policy-calendar", "calendar", "政策日历"],
    ["policy-flow", "feed", "政策流"], ["policy-interpretation", "interpretation", "政策解读"],
  ])("opens %s directly without requiring a legacy view parameter", async (mod, view, title) => {
    window.history.replaceState(null, "", `/?mod=${mod}`);
    vi.stubGlobal("fetch", vi.fn(async () => json(snapshot("直达来源"))));
    await mountStandalone();
    expect(element.querySelector("h1")?.textContent).toBe(title);
    expect(element.querySelector(".policy-root")?.getAttribute("data-view")).toBe(view);
    expect(bridge.connect.mock.calls.at(-1)?.[0].modId).toBe(mod);
  });

  it.each(["?view=feed", "?modId=policy-flow", "?mod=unknown&view=feed", "?view=feed&mod=policy-analysis"])("preserves legacy or alias entry %s", async search => {
    window.history.replaceState(null, "", `/${search}`);
    vi.stubGlobal("fetch", vi.fn(async () => json(snapshot("兼容来源"))));
    await mountStandalone();
    expect(element.querySelector("h1")?.textContent).toBe("政策流");
    expect(element.querySelector(".policy-root")?.getAttribute("data-view")).toBe("feed");
  });

  it("uses the visible view identity after standalone navigation without reconnecting or clearing data", async () => {
    const request = vi.fn(async () => json(snapshot("身份验证来源")));
    vi.stubGlobal("fetch", request);
    const page = await setup();
    const count = bridge.connect.mock.calls.length;
    await clickButton("政策流");
    expect(new URLSearchParams(window.location.search).get("mod")).toBe("policy-flow");
    expect(page.readContext().view).toMatchObject({ id: "policy-flow", title: "政策流" });
    expect(bridge.connect.mock.calls).toHaveLength(count);
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => {
      window.history.replaceState(null, "", "/?mod=policy-analysis");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(page.readContext().view).toMatchObject({ id: "policy-analysis", title: "政策渠道" });
    expect(bridge.connect.mock.calls).toHaveLength(count);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("updates the view URL, preserves unrelated parameters, and restores it on reload", async () => {
    window.history.replaceState({ owner: "test" }, "", "/?view=sources&mod=policy-analysis&theme=dark&policy=old#evidence");
    const request = vi.fn().mockImplementation(async () => json(snapshot("本机来源")));
    vi.stubGlobal("fetch", request);
    await mountStandalone();
    const previousLength = window.history.length;
    await clickButton("政策流");
    expect(new URLSearchParams(window.location.search).get("view")).toBe("feed");
    expect(window.location.search).toContain("mod=policy-flow&theme=dark");
    expect(window.location.search).not.toContain("policy=");
    expect(window.location.hash).toBe("#evidence");
    expect(window.history.state).toEqual({ owner: "test" });
    expect(window.history.length).toBe(previousLength + 1);
    await clickButton("政策流");
    expect(window.history.length).toBe(previousLength + 1);
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => root!.unmount());
    await mountStandalone();
    expect(element.querySelector("h1")?.textContent).toBe("政策流");
  });

  it("handles back/forward without refetching or losing the pending import URL", async () => {
    const request = vi.fn().mockImplementation(async () => json(snapshot("本机来源")));
    vi.stubGlobal("fetch", request);
    await mountStandalone();
    const initialUrl = window.location.href;
    await clickButton("政策流");
    const feedUrl = window.location.href;
    await enterUrl("https://www.gov.cn/unsaved");
    // jsdom: deliver the URL and popstate that browser history traversal produces.
    for (const [url, title] of [[initialUrl, "政策渠道"], [feedUrl, "政策流"]]) {
      await act(async () => {
        window.history.replaceState(null, "", url);
        window.dispatchEvent(new PopStateEvent("popstate"));
      });
      expect(element.querySelector("h1")?.textContent).toBe(title);
      expect(document.title).toBe(`${title} · Newma-Desk`);
    }
    expect(element.querySelector<HTMLInputElement>('[aria-label="官方政策链接"]')?.value).toBe("https://www.gov.cn/unsaved");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("leaves embedded route ownership to the host", async () => {
    vi.stubGlobal("parent", {});
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => json(snapshot("宿主来源"))));
    const page = await setup();
    expect(element.querySelector('[role="tablist"]')).toBeNull();
    await act(async () => {
      window.history.replaceState(null, "", "/?view=feed&mod=policy-analysis");
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(element.querySelector(".policy-root")?.getAttribute("data-view")).toBe("sources");
    expect(page.readContext().filters.view).toBe("sources");
    expect(page.readContext().view?.id).toBe("policy-analysis");
  });

  it("records the imported policy route without replaying import on history navigation", async () => {
    window.history.replaceState(null, "", "/?view=calendar&mod=policy-calendar");
    const event = { ...importedEvent, documentType: "formal-policy" as const };
    const data = { ...snapshot("本机来源"), events: [event] };
    const request = vi.fn(async (url: string, options?: RequestInit) => {
      if (url.endsWith("/import")) return json({ event, document: policyBody() });
      if (url.endsWith("/document")) return json(policyBody());
      if (url.includes("/notebook")) return json({ detail: "not found" }, 404);
      return json(data);
    });
    vi.stubGlobal("fetch", request);
    await mountStandalone();
    await enterUrl(); await submitImport();
    expect(new URLSearchParams(window.location.search).get("view")).toBe("interpretation");
    expect(new URLSearchParams(window.location.search).get("policy")).toBe(event.id);
    const importedUrl = window.location.href;
    await clickButton("渠道");
    await act(async () => {
      window.history.replaceState(null, "", importedUrl);
      window.dispatchEvent(new PopStateEvent("popstate"));
    });
    expect(element.querySelector("h1")?.textContent).toBe("政策解读");
    expect(request.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });

  it("records the selected related policy in the standalone URL", async () => {
    window.history.replaceState(null, "", "/?view=feed&mod=policy-flow&policy=official-test");
    const data = policyData();
    data.events[0]!.relatedPolicyIds = ["second"];
    vi.stubGlobal("fetch", vi.fn(async (url: string) => json(url.endsWith("/document") ? policyBody() : data)));
    await mountStandalone();
    const related = element.querySelector<HTMLButtonElement>(".policy-chain button:not(.current)");
    expect(related?.textContent).toContain("第二条合成政策");
    await act(async () => related!.click());
    expect(new URLSearchParams(window.location.search).get("policy")).toBe("second");
    expect(new URLSearchParams(window.location.search).get("view")).toBe("feed");
  });
});

function deferred() {
  let resolve!: (value: Response) => void;
  return { promise: new Promise<Response>((done) => { resolve = done; }), resolve: (value: Response) => resolve(value) };
}
async function setup(permissions = ["investment.read", "storage.write"], accessToken = "synthetic-session") {
  let handler!: (id: string, input: Record<string, unknown>) => unknown;
  const config = { environment: { theme: "light" }, user: { id: "test-user" }, workspace: { id: "test-workspace" },
    instanceId: "test-instance", session: { id: "test-session", accessToken, expiresAt: "2099-01-01T00:00:00Z" },
    grants: { permissions }, gateways: { storage: "http://test.invalid" } };
  let changeWorkspace!: () => void;
  let renewSession!: () => void;
  let update!: (config: DeskInit) => void;
  let readContext!: () => ModPageContext;
  const publishContext = vi.fn();
  bridge.connect.mockResolvedValue({
    embedded: true, close: () => {},
    config,
    subscribe: (notify: (next: typeof config) => void) => {
      update = notify as typeof update;
      changeWorkspace = () => notify({ ...config, workspace: { id: "another-workspace" } });
      renewSession = () => notify({ ...config, session: { ...config.session, accessToken: "renewed-session" } });
      return () => {};
    }, setContextProvider: (read: typeof readContext) => { readContext = read; return () => {}; }, publishContext,
    setUiActionHandler: (next: typeof handler) => { handler = next; return () => {}; },
  } as unknown as Extract<ModHostConnection, { embedded: true }>);
  await act(async () => { root = createRoot(element); root.render(<PolicyAnalysisApp />); });
  return { publishContext, changeWorkspace: () => changeWorkspace(), renewSession: () => renewSession(),
    update: (patch: Partial<DeskInit>) => update({ ...config, ...patch } as DeskInit), readContext: () => readContext(),
    action: () => handler, invoke: () => Promise.resolve(handler("policy.refresh", {})) };
}

describe("policy refresh result", () => {
  it("connects the packaged API page to the local Desk host", async () => {
    const originalLocation = window.location;
    vi.stubGlobal("location", new URL("http://127.0.0.1:8911/mod-runtime/policy-analysis/?mod=policy-analysis&view=sources"));
    vi.stubGlobal("fetch", vi.fn(async () => json(snapshot("本机政策来源"))));
    try {
      await setup();
      expect(bridge.connect.mock.calls.at(-1)?.[0].parentOrigin).toBe("http://127.0.0.1:5888");
    } finally {
      vi.stubGlobal("location", originalLocation);
    }
  });
  it("shows partial collection and its explanation in the page and Context", async () => {
    const data = snapshot("统计局", "degraded");
    data.collector.feeds = [{ sourceId: "test", status: "partial", items: 1, reason: "正文取得 1/15 篇，其余未完成。" }];
    vi.stubGlobal("fetch", vi.fn().mockImplementation(async () => json(data)));
    const page = await setup();
    expect(element.textContent).toContain("部分采集");
    expect(element.querySelector("details summary")?.textContent).toBe("查看采集说明");
    expect(JSON.stringify(page.readContext())).toContain("1/15");
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke(); });
    await expect(result).resolves.toMatchObject({ status: "partial" });
  });

  it("keeps a draft and does not refetch on theme updates, but rereads on same-session token renewal", async () => {
    window.history.replaceState(null, "", "/?view=feed&mod=policy-flow");
    const request = vi.fn().mockImplementation(async () => json(snapshot("来源")));
    vi.stubGlobal("fetch", request);
    const page = await setup();
    await enterUrl("https://example.org/unsaved-policy");
    const input = element.querySelector<HTMLInputElement>('input[aria-label="官方政策链接"]')!;
    await act(async () => page.update({ environment: { theme: "dark", locale: "zh-CN", timezone: "Asia/Shanghai" } }));
    expect(element.querySelector('input[aria-label="官方政策链接"]')).toBe(input);
    expect(input.value).toBe("https://example.org/unsaved-policy");
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => page.renewSession());
    expect(element.querySelector('input[aria-label="官方政策链接"]')).toBe(input);
    expect(input.value).toBe("https://example.org/unsaved-policy");
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.at(-1)![1].headers.Authorization).toBe("Bearer renewed-session");
  });

  it("clears old evidence when the session loses its token and does not fetch anonymously", async () => {
    const request = vi.fn().mockResolvedValue(json(snapshot("旧授权来源")));
    vi.stubGlobal("fetch", request);
    const page = await setup();
    await act(async () => page.update({ session: { id: "test-session", accessToken: "", expiresAt: "2099-01-01T00:00:00Z" } }));
    expect(element.textContent).not.toContain("旧授权来源");
    expect(JSON.stringify(page.readContext())).not.toContain("旧授权来源");
    expect(element.textContent).toContain("未使用匿名访问");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it.each([
    { instanceId: "new-instance" },
    { session: { id: "new-session", accessToken: "new-token", expiresAt: "2099-01-01T00:00:00Z" } },
    { grants: { permissions: ["investment.read"], actions: [] } },
    { gateways: { storage: "http://different.invalid" } },
  ] as Partial<DeskInit>[])("isolates old evidence and callbacks after scope change $instanceId $session.id", async (patch) => {
    const request = vi.fn().mockResolvedValueOnce(json(snapshot("旧授权来源"))).mockResolvedValue(json(snapshot("新授权来源")));
    vi.stubGlobal("fetch", request);
    const page = await setup();
    const oldAction = page.action();
    await act(async () => {
      page.update(patch);
      expect(element.textContent).not.toContain("旧授权来源");
      expect(JSON.stringify(page.readContext())).not.toContain("旧授权来源");
      expect(() => oldAction("policy.refresh", {})).toThrow("授权已更新");
    });
    expect(element.textContent).toContain("新授权来源");
    expect(request.mock.calls.every(([, options]) => options?.method !== "POST")).toBe(true);
  });

  it("clears old HTML and Context immediately on A → B → A and does not replay collection", async () => {
    const pending = deferred();
    const request = vi.fn().mockResolvedValueOnce(json(snapshot("旧授权来源")))
      .mockReturnValueOnce(pending.promise).mockResolvedValueOnce(json(snapshot("当前授权来源")));
    vi.stubGlobal("fetch", request);
    const page = await setup();
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke().catch(error => error); });
    await act(async () => {
      page.update({ workspace: { id: "another-workspace" } });
      expect(element.textContent).not.toContain("旧授权来源");
      expect(JSON.stringify(page.readContext())).not.toContain("旧授权来源");
      page.update({ workspace: { id: "test-workspace" } });
    });
    expect(await result).toBeInstanceOf(Error);
    await act(async () => pending.resolve(json(snapshot("旧采集迟到"))));
    expect(element.textContent).toContain("当前授权来源");
    expect(element.textContent).not.toContain("旧采集迟到");
    expect(request.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("waits for the connection and sends the bound session instead of an anonymous first request", async () => {
    let resolve!: (value: unknown) => void;
    bridge.connect.mockReturnValue(new Promise((done) => { resolve = done; }));
    const request = vi.fn().mockImplementation(async () => json(snapshot("已授权来源")));
    vi.stubGlobal("fetch", request);
    await act(async () => { root = createRoot(element); root.render(<PolicyAnalysisApp />); });
    expect(request).not.toHaveBeenCalled();
    await act(async () => resolve({ embedded: true, close: () => {}, subscribe: () => () => {},
      setContextProvider: () => () => {}, publishContext: () => {}, setUiActionHandler: () => () => {},
      config: { environment: { theme: "light" }, user: { id: "u" }, workspace: { id: "w" },
        instanceId: "bound-instance", session: { accessToken: "bound-session" }, grants: { permissions: ["investment.read"] } },
    }));
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![1].headers).toMatchObject({ Authorization: "Bearer bound-session", "X-Newma-Desk-Instance-Id": "bound-instance" });
    expect(element.textContent).toContain("当前页面为只读研究权限");
  });

  it("does not fall back to anonymous fetching when an embedded connection has no session", async () => {
    const request = vi.fn();
    vi.stubGlobal("fetch", request);
    await setup(["investment.read"], "");
    expect(request).not.toHaveBeenCalled();
    expect(element.textContent).toContain("未使用匿名访问");
  });

  it("keeps standalone local reads available without a Desk session", async () => {
    bridge.connect.mockResolvedValue({ embedded: false, close: () => {} });
    const request = vi.fn().mockImplementation(async () => json(snapshot("本机来源")));
    vi.stubGlobal("fetch", request);
    await act(async () => { root = createRoot(element); root.render(<PolicyAnalysisApp />); });
    expect(request).toHaveBeenCalledTimes(1);
    expect(request.mock.calls[0]![1].headers).not.toHaveProperty("Authorization");
    expect(element.textContent).toContain("本机来源");
  });

  it("does not report a replacement GET as successful collection after session renewal", async () => {
    const next = deferred();
    const request = vi.fn().mockResolvedValueOnce(json(snapshot("旧来源"))).mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(json(snapshot("重读来源")));
    vi.stubGlobal("fetch", request);
    const page = await setup();
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke().catch((error) => error); });
    await act(async () => page.renewSession());
    expect(await result).toBeInstanceOf(Error);
    await act(async () => next.resolve(json(snapshot("旧会话迟到来源"))));
    expect(request.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
    expect(request.mock.calls.at(-1)![1].headers.Authorization).toBe("Bearer renewed-session");
    expect(element.textContent).not.toContain("旧会话迟到来源");
    expect(element.textContent).toContain("重读来源");
  });

  it("starts a narrow calendar as a readable agenda and keeps the selected mode", async () => {
    window.history.replaceState(null, "", "/?view=calendar&mod=policy-calendar");
    vi.stubGlobal("innerWidth", 390);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(snapshot("测试来源"))));
    const page = await setup();
    expect(page.publishContext.mock.calls.at(-1)?.[0].filters.calendarMode).toBe("agenda");
    const month = Array.from(element.querySelectorAll("button")).find((node) => node.textContent === "月历")!;
    await act(async () => month.click());
    expect(page.publishContext.mock.calls.at(-1)?.[0].filters.calendarMode).toBe("month");
  });

  it("does not display missing initial data as zero counts", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({}, 503)));
    const page = await setup();
    expect(Array.from(element.querySelectorAll(".summary-strip strong")).map((node) => node.textContent)).toEqual(["--", "—", "—", "—"]);
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.refresh.status).toBe("error");
  });

  it("uses successful source collection time, not the latest failed attempt, as data time", async () => {
    const payload = snapshot("缓存来源", "unavailable");
    payload.collector.collectedAt = "2026-10-22T00:00:00Z";
    payload.collector.feeds[0]!.lastSuccessAt = "2026-10-18T00:00:00Z";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(payload)));
    const page = await setup();
    expect(page.publishContext.mock.calls.at(-1)?.[0].data).toMatchObject({ asOf: "2026-10-18T00:00:00Z", freshness: "stale" });
  });

  it("labels unconfigured cached successes as history, not current collection health", async () => {
    const payload = snapshot("历史渠道");
    payload.collector.mode = "rsshub-cache";
    payload.collector.configured = false;
    payload.collector.collectedAt = "2026-10-28T00:00:00Z";
    Object.assign(payload.collector.feeds[0]!, { items: 7, lastSuccessAt: "2026-10-28T00:00:00Z", lastAttemptAt: "2026-10-28T00:00:00Z" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(payload)));
    const page = await setup();
    expect(element.textContent).toContain("采集器未配置");
    expect(element.textContent).toContain("历史采集记录");
    expect(element.textContent).not.toContain("个采集渠道正常");
    expect(element.textContent).not.toContain("本次合并");
    expect(element.querySelector(".source-adapter em")?.className).toBe("caution");
    expect((page.readContext().data.summary as { collector: { configured: boolean } }).collector.configured).toBe(false);
  });

  it("distinguishes a configured collector awaiting its first run from historical data", async () => {
    const payload = snapshot("待采集渠道", "pending");
    payload.collector.mode = "rsshub-cache";
    payload.collector.configured = true;
    payload.collector.feeds[0]!.status = "pending";
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(payload)));
    await setup();
    expect(element.textContent).toContain("尚未采集");
    expect(element.textContent).toContain("尚无采集记录");
    expect(element.textContent).not.toContain("采集器未配置");
  });

  it("includes old or invalid successes in the source attention filter", async () => {
    const payload = snapshot("过期渠道");
    payload.collector.mode = "rsshub-cache";
    payload.collector.configured = true;
    payload.sources.push({ id: "fresh", name: "近期渠道", url: "https://example.org", categories: [], rssHubPath: "/fresh" },
      { id: "invalid", name: "时间异常渠道", url: "https://example.org", categories: [], rssHubPath: "/invalid" });
    Object.assign(payload.collector.feeds[0]!, { lastSuccessAt: new Date(Date.now() - 48 * 3600_000).toISOString() });
    payload.collector.feeds.push({ sourceId: "fresh", status: "ok", items: 1, lastSuccessAt: new Date().toISOString() },
      { sourceId: "invalid", status: "ok", items: 1, lastSuccessAt: "not-a-date" });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json(payload)));
    const page = await setup();
    const rows = Array.from(element.querySelectorAll(".source-row"));
    expect(rows.find((row) => row.textContent?.includes("近期渠道"))?.querySelector("em")?.className).toBe("ok");
    expect(rows.find((row) => row.textContent?.includes("过期渠道"))?.querySelector("em")?.className).toBe("caution");
    const checkbox = element.querySelector<HTMLInputElement>('.source-coverage-heading input[type="checkbox"]')!;
    await act(async () => checkbox.click());
    expect(element.querySelector(".source-table")?.textContent).toContain("过期渠道");
    expect(element.querySelector(".source-table")?.textContent).toContain("时间异常渠道");
    expect(element.querySelector(".source-table")?.textContent).not.toContain("近期渠道");
    expect(element.textContent).toContain("时间待核验");
    expect((page.readContext().filters.visibleSources as Array<{ id: string }>).map((item) => item.id)).toEqual(["test", "invalid"]);
  });

  it("waits for collection and publishes updated context before reporting success", async () => {
    const next = deferred();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("旧来源"))).mockReturnValueOnce(next.promise));
    const page = await setup();
    let completed = false;
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke(); void result.then(() => { completed = true; }); });
    expect(completed).toBe(false);
    await act(async () => next.resolve(json(snapshot("新来源"))));
    await expect(result).resolves.toMatchObject({ refreshed: true, status: "ready" });
    expect(element.textContent).toContain("新来源");
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.refresh.status).toBe("ready");
  });

  it("rejects HTTP failure while explicitly retaining previous data", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("保留旧来源"))).mockResolvedValueOnce(json({}, 503)));
    const page = await setup();
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke().catch((error) => error); });
    expect(await result).toBeInstanceOf(Error);
    expect(element.textContent).toContain("保留旧来源");
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary).toMatchObject({
      refresh: { status: "error" }, displayingPreviousData: true,
    });
  });

  it.each(["not-configured", "unavailable"])("does not report %s HTTP200 responses as successful collection", async (status) => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("来源"))).mockResolvedValueOnce(json(snapshot("来源", status))));
    const page = await setup();
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke().catch((error) => error); });
    expect(await result).toBeInstanceOf(Error);
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.refresh.status).toBe("error");
  });

  it("returns partial coverage instead of complete success for degraded collection", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("来源"))).mockResolvedValueOnce(json(snapshot("部分来源", "degraded"))));
    const page = await setup();
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke(); });
    await expect(result).resolves.toMatchObject({ refreshed: true, status: "partial" });
  });

  it("rejects duplicate refresh and page exit, ignoring late completion", async () => {
    const next = deferred();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("来源"))).mockReturnValueOnce(next.promise));
    const page = await setup();
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke().catch((error) => error); });
    await expect(Promise.resolve().then(() => page.invoke())).rejects.toThrow("刷新");
    await act(async () => { root?.unmount(); root = undefined; });
    expect(await result).toBeInstanceOf(Error);
    const publications = page.publishContext.mock.calls.length;
    await act(async () => next.resolve(json(snapshot("迟到数据"))));
    expect(page.publishContext).toHaveBeenCalledTimes(publications);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects an in-flight action after workspace changes without resending or consuming late data", async () => {
    const next = deferred();
    const request = vi.fn().mockResolvedValueOnce(json(snapshot("原有来源"))).mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(json(snapshot("新工作区来源")));
    vi.stubGlobal("fetch", request);
    const page = await setup();
    let result!: Promise<unknown>;
    await act(async () => { result = page.invoke().catch((error) => error); });
    await act(async () => page.changeWorkspace());
    expect(await result).toBeInstanceOf(Error);
    await act(async () => next.resolve(json(snapshot("旧工作区迟到资料"))));
    expect(element.textContent).not.toContain("旧工作区迟到资料");
    expect(request).toHaveBeenCalledTimes(3);
    expect(request.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
    expect(element.textContent).toContain("新工作区来源");
  });
});

const importedEvent: PolicyEvent = {
  id: "official-test", title: "合成政策导入", date: "2026-10-22", institution: "测试机构", category: "测试",
  level: 1, status: "published", certainty: "official", summary: "非真实政策", rationale: [],
  sourceUrl: "https://www.gov.cn/test-policy", marketScope: [], assessmentConfidence: 0.5,
  assessmentStatus: "machine", documentType: "meeting-speech", lifecycleStage: "published",
  policySeriesKey: "test", relatedPolicyIds: [], entities: [], comparison: null,
};
const importReceipt = () => ({ event: importedEvent, document: { status: "available", revision: 1, note: "合成正文" } });
function importedDashboard() {
  const data = snapshot("导入后来源"); data.events = [importedEvent]; data.summary.total = 1; return data;
}
async function enterUrl(value = importedEvent.sourceUrl) {
  const input = element.querySelector<HTMLInputElement>('[aria-label="官方政策链接"]')!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
async function submitImport() {
  await act(async () => {
    element.querySelector("form.official-import")!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
  });
}
describe("official policy import receipt", () => {
  beforeEach(() => window.history.replaceState(null, "", "/?view=feed&mod=policy-flow"));

  it("shows a rejected official URL without losing the server explanation", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("来源")))
      .mockResolvedValueOnce(json({ detail: "官方标题或网页发布日期未识别，请先核验原文。" }, 422)));
    const page = await setup(); await enterUrl(); await submitImport();
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.import.status).toBe("rejected");
    expect(element.textContent).toContain("网页发布日期未识别");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("rejects an incomplete HTTP200 receipt without claiming the import succeeded", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("来源"))).mockResolvedValueOnce(json({})));
    const page = await setup(); await enterUrl(); await submitImport();
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.import.status).toBe("unconfirmed");
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("does not duplicate submissions and stops observation on unmount", async () => {
    const next = deferred();
    const request = vi.fn().mockResolvedValueOnce(json(snapshot("来源"))).mockReturnValueOnce(next.promise);
    vi.stubGlobal("fetch", request);
    const page = await setup(); await enterUrl(); await submitImport(); await submitImport();
    expect(request).toHaveBeenCalledTimes(2);
    const signal = request.mock.calls[1]![1].signal as AbortSignal;
    await act(async () => { root!.unmount(); root = undefined; });
    expect(signal.aborted).toBe(true);
    const publications = page.publishContext.mock.calls.length;
    await act(async () => next.resolve(json(importReceipt())));
    expect(page.publishContext).toHaveBeenCalledTimes(publications);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it("retains a confirmed import when list reload fails and recovers with GET only", async () => {
    const request = vi.fn().mockResolvedValueOnce(json(snapshot("旧来源")))
      .mockResolvedValueOnce(json(importReceipt())).mockResolvedValueOnce(json({}, 503));
    vi.stubGlobal("fetch", request);
    const page = await setup(); await enterUrl(); await submitImport();
    expect(element.textContent).toContain("已导入");
    expect(element.textContent).toContain("列表未更新");
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.import).toMatchObject({ status: "list-error", policyId: importedEvent.id });
    request.mockResolvedValueOnce(json(importedDashboard())).mockResolvedValue(json(importReceipt().document));
    const reread = Array.from(element.querySelectorAll("button")).find((b) => b.textContent === "重新读取列表")!;
    await act(async () => reread.click());
    expect(page.publishContext.mock.calls.at(-1)?.[0].selection.policyId).toBe(importedEvent.id);
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.import.status).toBe("ready");
    expect(request.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });

  it("does not claim a refreshed list includes the imported policy when it does not", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("旧来源")))
      .mockResolvedValueOnce(json(importReceipt())).mockResolvedValueOnce(json(snapshot("遗漏政策"))));
    const page = await setup(); await enterUrl(); await submitImport();
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.import.status).toBe("list-error");
    expect(element.textContent).toContain("列表未更新");
  });

  it("preserves a new URL typed while the submitted import is pending", async () => {
    const next = deferred();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json(snapshot("来源"))).mockReturnValueOnce(next.promise)
      .mockResolvedValueOnce(json(importedDashboard())).mockResolvedValue(json(importReceipt().document)));
    await setup(); await enterUrl(); await submitImport();
    await enterUrl("https://www.gov.cn/next-policy");
    await act(async () => next.resolve(json(importReceipt())));
    expect(element.querySelector<HTMLInputElement>('[aria-label="官方政策链接"]')!.value).toBe("https://www.gov.cn/next-policy");
  });

  it.each(["import", "list"])("ignores late %s results after workspace changes", async (stage) => {
    const next = deferred();
    const request = vi.fn().mockResolvedValueOnce(json(snapshot("来源")));
    if (stage === "import") request.mockReturnValueOnce(next.promise);
    else request.mockResolvedValueOnce(json(importReceipt())).mockReturnValueOnce(next.promise);
    request.mockImplementation(async () => json(snapshot("新工作区来源")));
    vi.stubGlobal("fetch", request);
    const page = await setup(); await enterUrl(); await submitImport();
    await act(async () => page.changeWorkspace());
    const count = request.mock.calls.length;
    await act(async () => next.resolve(json(stage === "import" ? importReceipt() : importedDashboard())));
    expect(request).toHaveBeenCalledTimes(count);
    expect(element.textContent).not.toContain(importedEvent.title);
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.import.status).toBe("idle");
  });

  it("keeps an unconfirmed import failure explicit without automatic resubmission", async () => {
    const request = vi.fn().mockResolvedValueOnce(json(snapshot("来源"))).mockRejectedValueOnce(new TypeError("network"));
    vi.stubGlobal("fetch", request);
    const page = await setup(); await enterUrl(); await submitImport();
    expect(page.publishContext.mock.calls.at(-1)?.[0].data.summary.import.status).toBe("unconfirmed");
    expect(element.textContent).toContain("结果未确认");
    expect(element.querySelector<HTMLInputElement>('[aria-label="官方政策链接"]')!.value).toBe(importedEvent.sourceUrl);
    expect(request).toHaveBeenCalledTimes(2);
  });
});

function policyBody(revision = 1): PolicyDocument {
  return { status: "available", revision, text: `合成正文版本${revision}`, paragraphs: ["合成证据"], note: "测试正文" };
}
function policyReport(revision = 1, policyId = importedEvent.id): PolicyInterpretation {
  return { policyId, title: "合成研究底稿", sourceUrl: importedEvent.sourceUrl, mode: "rule", document: policyBody(revision),
    impactAnalysis: { facts: ["合成研究事实"], inferences: [], uncertainties: [] },
    historicalComparison: { matchedPolicies: [], added: [], removed: [], shared: [], note: "合成" },
    transcriptComparison: { status: "unavailable", basis: "none", note: "合成" } };
}
function policyData(): PolicyDashboard {
  const data = snapshot("测试政策来源");
  data.events = [importedEvent, { ...importedEvent, id: "second", title: "第二条合成政策" }]
    .map((event) => ({ ...event, documentType: "formal-policy" }));
  return data;
}
async function clickButton(label: string) {
  const button = Array.from(element.querySelectorAll("button")).find((node) => node.textContent === label);
  expect(button, label).toBeDefined();
  await act(async () => button!.click());
}
function operationFetch(operation: (url: string, options?: RequestInit) => Promise<Response>, bodyRevision = 1) {
  return vi.fn((url: string, options?: RequestInit) => {
    if (url === "/api/policy-analysis" && !options?.method) return Promise.resolve(json(policyData()));
    if (url.endsWith("/document") && options?.method === "GET") return Promise.resolve(json(policyBody(bodyRevision)));
    return operation(url, options);
  });
}

describe("policy operation lifecycle", () => {
  beforeEach(() => window.history.replaceState(null, "", "/?view=interpretation&mod=policy-interpretation"));

  it("keeps publication separate from evidenced commencement in the panel and Agent context", async () => {
    const document = { ...policyBody(2), publishedAt: "2026-11-09", effectiveAt: "2027-01-01",
      effectiveDateQuote: "《合成条例》自2027年1月1日起施行。" };
    vi.stubGlobal("fetch", vi.fn(async (url: string) => url.endsWith("/document")
      ? json(document) : url === "/api/policy-analysis" ? json(policyData()) : json({ detail: "missing" }, 404)));
    const page = await setup();
    const panel = element.querySelector(".policy-document")!;
    expect(panel.textContent).toContain("网页发布2026-11-09");
    expect(panel.textContent).toContain("施行日期2027-01-01");
    expect(panel.querySelector("blockquote")?.textContent).toBe(document.effectiveDateQuote);
    expect(page.readContext().data?.summary?.officialDocument).toMatchObject({
      publishedAt: "2026-11-09", effectiveAt: "2027-01-01", revision: 2,
      effectiveDateQuote: document.effectiveDateQuote,
    });
  });

  it.each(["review", "document", "interpretation"])("ignores late %s after workspace change", async (kind) => {
    if (kind === "review") window.history.replaceState(null, "", "/?view=feed&mod=policy-flow");
    const next = deferred();
    const request = operationFetch(() => next.promise);
    vi.stubGlobal("fetch", request);
    const page = await setup();
    await clickButton(kind === "review" ? "确认 L3" : kind === "document" ? "重新抓取正文" : "生成研究底稿");
    const signal = request.mock.calls.find(([, options]) => ["POST", "PATCH"].includes(options?.method ?? ""))![1]!.signal!;
    await act(async () => page.changeWorkspace());
    await act(async () => next.resolve(json(kind === "review" ? { ...importedEvent, level: 3, assessmentStatus: "reviewed" }
      : kind === "document" ? policyBody(2) : policyReport())));
    const context = page.publishContext.mock.calls.at(-1)![0];
    expect(signal.aborted).toBe(true);
    expect(context.selection.level).toBe(1);
    expect(context.data.summary.officialDocument?.revision).not.toBe(2);
    expect(context.data.summary.ruleAnalysis).toBeUndefined();
    expect(context.data.summary.policyOperation?.status).not.toBe("ready");
  });

  it("does not attach a late review to a different selected policy", async () => {
    window.history.replaceState(null, "", "/?view=feed&mod=policy-flow");
    const next = deferred(); vi.stubGlobal("fetch", operationFetch(() => next.promise));
    const page = await setup(); await clickButton("确认 L3");
    await act(async () => element.querySelectorAll<HTMLButtonElement>(".policy-row")[1]!.click());
    await act(async () => next.resolve(json({ ...importedEvent, level: 3, assessmentStatus: "reviewed" })));
    await act(async () => element.querySelectorAll<HTMLButtonElement>(".policy-row")[0]!.click());
    expect(page.publishContext.mock.calls.at(-1)![0].selection.level).toBe(1);
    expect(element.textContent).toContain("结果未确认");
  });

  it.each([1, 2])("keeps the existing report after refreshing body revision %s", async (revision) => {
    vi.stubGlobal("fetch", operationFetch(async (url) => json(url.endsWith("/interpretation") ? policyReport() : policyBody(revision))));
    const page = await setup(); await clickButton("生成研究底稿"); await clickButton("重新抓取正文");
    const context = page.publishContext.mock.calls.at(-1)![0];
    expect(context.data.summary.ruleAnalysis).toMatchObject({ policyId: importedEvent.id, documentRevision: 1, bodyVersionMismatch: revision === 2 });
    expect(context.data.summary.officialDocument.revision).toBe(revision);
    if (revision === 2) expect(element.textContent).toContain("旧底稿未自动更新");
  });

  it("preserves old evidence when a body refresh returns missing with HTTP200", async () => {
    vi.stubGlobal("fetch", operationFetch(async () => json({ status: "missing", note: "异常空回执" })));
    const page = await setup(); await clickButton("重新抓取正文");
    const context = page.publishContext.mock.calls.at(-1)![0];
    expect(context.data.summary.officialDocument.revision).toBe(1);
    expect(context.data.summary.documentRead.status).toBe("failed");
  });

  it.each(["wrong-id", "wrong-level"])("rejects a %s review receipt", async (problem) => {
    window.history.replaceState(null, "", "/?view=feed&mod=policy-flow");
    vi.stubGlobal("fetch", operationFetch(async () => json({ ...importedEvent, id: problem === "wrong-id" ? "second" : importedEvent.id,
      level: problem === "wrong-level" ? 2 : 3, assessmentStatus: "reviewed" })));
    const page = await setup(); await clickButton("确认 L3");
    expect(page.publishContext.mock.calls.at(-1)![0].selection.level).toBe(1);
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.policyOperation.status).toBe("error");
  });

  it.each(["wrong-id", "old-body"])("rejects interpretation with %s", async (problem) => {
    vi.stubGlobal("fetch", operationFetch(async () => json(policyReport(problem === "old-body" ? 1 : 2,
      problem === "wrong-id" ? "second" : importedEvent.id)), 2));
    const page = await setup(); await clickButton("生成研究底稿");
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.ruleAnalysis).toBeUndefined();
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.policyOperation.status).toBe("error");
  });

  it("does not carry a generated report into the next workspace", async () => {
    vi.stubGlobal("fetch", operationFetch(async () => json(policyReport())));
    const page = await setup(); await clickButton("生成研究底稿");
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.ruleAnalysis).toBeDefined();
    await act(async () => page.changeWorkspace());
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.ruleAnalysis).toBeUndefined();
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.policyOperation.status).toBe("idle");
  });

  it("waits for review receipt, blocks competing refresh, and updates the selected level", async () => {
    window.history.replaceState(null, "", "/?view=feed&mod=policy-flow");
    const next = deferred();
    const request = operationFetch(() => next.promise); vi.stubGlobal("fetch", request);
    const page = await setup();
    const button = Array.from(element.querySelectorAll("button")).find((node) => node.textContent === "确认 L3")!;
    await act(async () => { button.click(); button.click(); });
    expect(request.mock.calls.filter(([, options]) => options?.method === "PATCH")).toHaveLength(1);
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.policyOperation.status).toBe("running");
    expect(page.publishContext.mock.calls.at(-1)![0].selection.level).toBe(1);
    await expect(Promise.resolve().then(() => page.invoke())).rejects.toThrow("尚未完成");
    await act(async () => next.resolve(json({ ...importedEvent, level: 3, assessmentStatus: "reviewed" })));
    expect(page.publishContext.mock.calls.at(-1)![0].selection.level).toBe(3);
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.policyOperation.status).toBe("ready");
  });

  it("ignores an old cached-document failure after a successful fresh body", async () => {
    const old = deferred();
    const request = operationFetch(async () => json(policyBody(2)));
    request.mockImplementation((url, options) => {
      if (url === "/api/policy-analysis") return Promise.resolve(json(policyData()));
      return options?.method === "GET" ? old.promise : Promise.resolve(json(policyBody(2)));
    });
    vi.stubGlobal("fetch", request);
    const page = await setup(); await clickButton("读取官方正文");
    await act(async () => old.resolve(json({}, 503)));
    const context = page.publishContext.mock.calls.at(-1)![0];
    expect(context.data.summary.officialDocument.revision).toBe(2);
    expect(context.data.summary.documentRead.status).toBe("available");
  });

  it("clears an earlier document-read error after returning and reading it successfully", async () => {
    let lookups = 0;
    vi.stubGlobal("fetch", vi.fn((url: string) => Promise.resolve(json(url === "/api/policy-analysis" ? policyData()
      : ++lookups === 1 ? {} : policyBody(), url !== "/api/policy-analysis" && lookups === 1 ? 503 : 200))));
    const page = await setup();
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.documentRead.status).toBe("failed");
    await act(async () => element.querySelectorAll<HTMLButtonElement>(".policy-row")[1]!.click());
    await act(async () => element.querySelectorAll<HTMLButtonElement>(".policy-row")[0]!.click());
    expect(page.publishContext.mock.calls.at(-1)![0].data.summary.documentRead.status).toBe("available");
    expect(element.textContent).not.toContain("正文读取失败");
  });

  it("stops observing an interpretation after unmount without issuing a second task", async () => {
    const next = deferred(); const request = operationFetch(() => next.promise); vi.stubGlobal("fetch", request);
    const page = await setup(); await clickButton("生成研究底稿");
    const signal = request.mock.calls.find(([, options]) => options?.method === "POST")![1]!.signal!;
    await act(async () => { root!.unmount(); root = undefined; });
    expect(signal.aborted).toBe(true);
    const publications = page.publishContext.mock.calls.length;
    await act(async () => next.resolve(json(policyReport())));
    expect(page.publishContext).toHaveBeenCalledTimes(publications);
    expect(request.mock.calls.filter(([, options]) => options?.method === "POST")).toHaveLength(1);
  });
});
