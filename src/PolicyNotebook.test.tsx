import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { DeskInit } from "@newma-desk/contracts";
import { GatewayError } from "@newma-desk/mod-sdk";
import { PolicyNotebook, type PolicyNotebookContext, type PolicyFollowup } from "./PolicyNotebook";
import type { PolicyInterpretation } from "./types";

const storage = vi.hoisted(() => ({ get: vi.fn(), put: vi.fn() }));
vi.mock("@newma-desk/mod-sdk", async (original) => ({
  ...await original<typeof import("@newma-desk/mod-sdk")>(),
  createModStorageClientFromDesk: () => storage,
}));
let root: Root;
let container: HTMLDivElement;
const context = vi.fn<(value: PolicyNotebookContext) => void>();
const restore = vi.fn();
const config = {
  modId: "policy-interpretation", instanceId: "notebook-test", session: { accessToken: "test-only" },
  gateways: { storage: "http://test.invalid" }, grants: { permissions: ["storage.read", "storage.write"] },
  user: { id: "user-a" }, workspace: { id: "workspace-a" },
} as unknown as DeskInit;
function report(revision = 1): PolicyInterpretation {
  return { policyId: "policy-1", title: "合成测试政策", sourceUrl: "https://www.gov.cn/test", mode: "rule",
    document: { status: "available", revision, text: "不重复存储全文", paragraphs: ["不重复存储段落"], note: "合成测试" },
    impactAnalysis: { facts: [], inferences: [], uncertainties: [] },
    historicalComparison: { matchedPolicies: [], added: [], removed: [], shared: [], note: "合成测试" },
    transcriptComparison: { status: "unavailable", basis: "none", note: "合成测试" } };
}
function saved(): PolicyFollowup {
  return { policyId: "policy-1", sourceUrl: "https://www.gov.cn/test", savedAt: "2026-10-22T00:00:00Z", documentRevision: 1,
    state: "watching", note: "已保存结论", observation: "待观察", nextReview: "2026-11-01",
    report: { ...report(), document: { status: "available", revision: 1, note: "合成测试" } } };
}
async function render(current?: PolicyInterpretation, nextConfig = config, revision = 1) {
  await act(async () => root.render(<PolicyNotebook key={`${nextConfig.user.id}:${nextConfig.workspace.id}`} config={nextConfig}
    policyId="policy-1" report={current} documentRevision={revision} onRestore={restore} onContext={context} />));
}
const latest = () => context.mock.calls.at(-1)![0];
const saveButton = () => Array.from(container.querySelectorAll("button")).find((b) => /保存跟踪与底稿|保存中/.test(b.textContent!))!;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  storage.get.mockReset(); storage.put.mockReset(); context.mockClear(); restore.mockClear();
  storage.get.mockResolvedValue({ revision: 3, value: saved() });
  container = document.createElement("div"); document.body.append(container); root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.unstubAllGlobals(); });

it("keeps a saved draft clean but marks regenerated evidence as unsaved", async () => {
  await render(report());
  expect(latest().draftChanged).toBe(false);
  await render(report(2), config, 2);
  expect(latest()).toMatchObject({ draftChanged: true, saveStatus: "unsaved", bodyVersionMismatch: true });
  expect(container.textContent).toContain("未保存");
});

it("restores a saved report on reopen without rewriting storage", async () => {
  await render();
  expect(restore).toHaveBeenCalledExactlyOnceWith(saved().report);
  expect(latest()).toMatchObject({ saveStatus: "saved", draftChanged: false });
  expect(storage.put).not.toHaveBeenCalled();
});

it("does not replace a newly generated report when an older saved report arrives", async () => {
  let complete!: (value: unknown) => void;
  storage.get.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  await render();
  await render(report(2), config, 2);
  await act(async () => complete({ revision: 3, value: saved() }));
  expect(restore).not.toHaveBeenCalled();
  expect(latest()).toMatchObject({ saveStatus: "unsaved", bodyVersionMismatch: true });
});

it("ignores a former workspace's late report and preserves saved body version on restore", async () => {
  let complete!: (value: unknown) => void;
  storage.get.mockImplementationOnce(() => new Promise((resolve) => { complete = resolve; }));
  await render();
  storage.get.mockRejectedValueOnce(new GatewayError(404, "missing"));
  await render(undefined, { ...config, workspace: { ...config.workspace, id: "workspace-b" } });
  await act(async () => complete({ revision: 3, value: saved() }));
  expect(restore).not.toHaveBeenCalled();
  await render(undefined, config, 2);
  expect(restore).toHaveBeenCalledExactlyOnceWith(saved().report);
  expect(latest()).toMatchObject({ documentRevision: 1, bodyVersionMismatch: true, draftChanged: false });
});

it("waits for the actual save and exposes its saved revision", async () => {
  await render(report(2), config, 2);
  let complete!: (value: unknown) => void;
  storage.put.mockImplementation(() => new Promise((resolve) => { complete = resolve; }));
  await act(async () => saveButton().click());
  expect(latest().saveStatus).toBe("saving");
  expect(container.textContent).not.toContain("已保存到当前用户与工作区");
  const [namespace, key, value, expectedRevision] = storage.put.mock.calls[0]!;
  expect([namespace, key, expectedRevision]).toEqual(["policy-research", "policy-1", 3]);
  expect(value.report.document.text).toBeUndefined();
  expect(value.report.document.paragraphs).toBeUndefined();
  await act(async () => complete({ revision: 4, value }));
  expect(latest()).toMatchObject({ saveStatus: "saved", storageRevision: 4, draftChanged: false, documentRevision: 2, bodyVersionMismatch: false });
});

it("preserves the draft on conflict and never retries a write", async () => {
  await render(report(2), config, 2);
  storage.put.mockRejectedValueOnce(new GatewayError(409, "conflict"));
  await act(async () => saveButton().click());
  expect(container.textContent).toContain("本页草稿保留");
  expect(latest()).toMatchObject({ note: "已保存结论", saveStatus: "error", draftChanged: true });
  expect(storage.put).toHaveBeenCalledTimes(1);
});

it("ignores storage key order and old full-text fields without hiding changed evidence", async () => {
  await render(report(2), config, 2);
  const sortKeys = (_key: string, value: unknown) => value && typeof value === "object" && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value;
  storage.put.mockImplementation(async (_namespace, _key, value) => ({
    revision: 4, value: JSON.parse(JSON.stringify(value, sortKeys)),
  }));
  await act(async () => saveButton().click());
  expect(latest()).toMatchObject({ saveStatus: "saved", draftChanged: false, storageRevision: 4 });
  expect(container.textContent).not.toContain("有未保存更改");
  await render({ ...report(2), impactAnalysis: { facts: ["新增证据"], inferences: [], uncertainties: [] } });
  expect(latest().draftChanged).toBe(true);
  expect(container.textContent).not.toContain("已保存到当前用户与工作区");
  await act(async () => root.unmount());
  root = createRoot(container);
  storage.get.mockResolvedValueOnce({ revision: 5, value: { ...saved(), report: report() } });
  await render(report());
  expect(latest().draftChanged).toBe(false);
});

it("does not reload over drafts on token renewal and does isolate workspace remounts", async () => {
  await render();
  await render(undefined, { ...config, session: { ...config.session!, accessToken: "renewed-test-only" } });
  expect(storage.get).toHaveBeenCalledTimes(1);
  storage.get.mockRejectedValueOnce(new GatewayError(404, "missing"));
  await render(undefined, { ...config, workspace: { ...config.workspace, id: "workspace-b" } });
  expect(latest()).toMatchObject({ workspaceId: "workspace-b", note: "", storage: "loaded" });
  expect(container.textContent).not.toContain("查看已保存底稿");
});

it("saves and reopens explicit standalone notes through the local API, not Desk storage", async () => {
  let record: { revision: number; value: PolicyFollowup } | undefined;
  const fetcher = vi.fn(async (_url: unknown, init?: RequestInit) => {
    if (init?.method === "PUT") {
      const submitted = JSON.parse(String(init.body));
      expect(submitted.expectedRevision).toBe(0);
      record = { revision: 1, value: { ...submitted.value, savedAt: "2026-11-05T00:00:00Z" } };
    }
    return new Response(JSON.stringify(record ?? { detail: "missing" }), { status: record ? 200 : 404 });
  });
  vi.stubGlobal("fetch", fetcher);
  const show = () => root.render(<PolicyNotebook standalone policyId="policy-1" report={report()}
    onRestore={restore} onContext={context} />);
  await act(async () => show());
  expect(latest()).toMatchObject({ storageMode: "local", storage: "loaded", storageRevision: 0 });
  expect(container.textContent).toContain("本机单用户笔记");
  await act(async () => saveButton().click());
  expect(latest()).toMatchObject({ saveStatus: "saved", storageRevision: 1, draftChanged: false });
  expect(container.textContent).toContain("已保存到此服务的本机笔记库");
  await act(async () => root.unmount());
  root = createRoot(container);
  await act(async () => show());
  expect(latest()).toMatchObject({ saveStatus: "saved", storageMode: "local", storageRevision: 1 });
  expect(storage.get).not.toHaveBeenCalled();
  expect(storage.put).not.toHaveBeenCalled();
  expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(["GET", "PUT", "GET"]);
  expect(fetcher.mock.calls.every(([, init]) => init?.credentials === "omit")).toBe(true);
});

it("never falls back to local notes during handshake or missing Desk grants", async () => {
  const fetcher = vi.fn(); vi.stubGlobal("fetch", fetcher);
  await act(async () => root.render(<PolicyNotebook policyId="policy-1" onRestore={restore} onContext={context} />));
  expect(latest().storageMode).toBe("unavailable");
  await act(async () => root.render(<PolicyNotebook standalone config={{ ...config, grants: { permissions: [] } } as unknown as DeskInit}
    policyId="policy-1" onRestore={restore} onContext={context} />));
  expect(latest().storageMode).toBe("unavailable");
  expect(fetcher).not.toHaveBeenCalled();
  expect(storage.get).not.toHaveBeenCalled();
});

it("retains the standalone draft when save returns an invalid or unknown receipt", async () => {
  const fetcher = vi.fn().mockResolvedValueOnce(new Response("{}", { status: 404 }))
    .mockResolvedValueOnce(new Response(JSON.stringify({ revision: 1, value: { ...saved(), policyId: "other" } })));
  vi.stubGlobal("fetch", fetcher);
  await act(async () => root.render(<PolicyNotebook standalone policyId="policy-1" report={report(2)}
    onRestore={restore} onContext={context} />));
  await act(async () => saveButton().click());
  expect(latest()).toMatchObject({ saveStatus: "error", draftChanged: true, storageRevision: 0, storageMode: "local" });
  expect(container.textContent).toContain("结果未确认");
  expect(container.textContent).not.toContain("已保存到此服务");
  expect(fetcher).toHaveBeenCalledTimes(2);
});
