import type { PolicyDashboard, PolicyDocument, PolicyEvent, PolicyInterpretation } from "./types";
import type { DeskInit } from "@newma-desk/contracts";

function requestHeaders(config: DeskInit | undefined, write = false): Record<string, string> {
  if (!config) return { Accept: "application/json" }; // Explicit standalone connection only.
  if (!config.session?.accessToken || !config.instanceId) throw new Error("Desk 会话尚未就绪，未使用匿名访问");
  if (!config.grants.permissions.includes("investment.read") || (write && !config.grants.permissions.includes("storage.write"))) {
    throw new Error("当前页面未获政策操作权限；导入、正文抓取和复核请使用已授权的政策解读页");
  }
  return { Accept: "application/json", Authorization: `Bearer ${config.session.accessToken}`,
    "X-Newma-Desk-Instance-Id": config.instanceId };
}

export class PolicyImportRejectedError extends Error {}

export async function policyDocument(eventId: string, refresh = false, signal?: AbortSignal, config?: DeskInit): Promise<PolicyDocument> {
  const response = await fetch(`/api/policy-analysis/events/${encodeURIComponent(eventId)}/document`, {
    method: refresh ? "POST" : "GET", signal, headers: requestHeaders(config, refresh),
  });
  if (!response.ok) throw new Error(await errorMessage(response, "官方正文读取失败"));
  return response.json() as Promise<PolicyDocument>;
}

export async function importOfficialPolicy(url: string, signal?: AbortSignal, config?: DeskInit): Promise<{ event: PolicyEvent; document: PolicyDocument }> {
  const response = await fetch("/api/policy-analysis/import", {
    method: "POST", signal, headers: { ...requestHeaders(config, true), "Content-Type": "application/json" }, body: JSON.stringify({ url }),
  });
  if (!response.ok) {
    const message = await errorMessage(response, "官方政策导入失败");
    if ([400, 401, 403, 404, 422].includes(response.status)) throw new PolicyImportRejectedError(message);
    throw new Error(message);
  }
  const receipt = await response.json() as { event?: PolicyEvent; document?: PolicyDocument };
  if (!receipt.event?.id || !receipt.event.title || receipt.document?.status !== "available") {
    throw new Error("政策导入回执不完整");
  }
  return { event: receipt.event, document: receipt.document };
}

async function errorMessage(response: Response, fallback: string) {
  try {
    const body = await response.json() as { detail?: unknown };
    if (typeof body.detail === "string" && body.detail.trim()) return body.detail;
  } catch { /* keep fallback */ }
  return `${fallback}（${response.status}）`;
}

export async function fetchPolicyDashboard(signal?: AbortSignal, config?: DeskInit): Promise<PolicyDashboard> {
  const response = await fetch("/api/policy-analysis", { signal, headers: requestHeaders(config) });
  if (!response.ok) throw new Error(`政策数据读取失败（${response.status}）`);
  return response.json() as Promise<PolicyDashboard>;
}

export async function refreshPolicyDashboard(signal?: AbortSignal, config?: DeskInit): Promise<PolicyDashboard> {
  const response = await fetch("/api/policy-analysis/refresh", {
    method: "POST", signal, headers: requestHeaders(config),
  });
  if (!response.ok) throw new Error(`政策数据刷新失败（${response.status}）`);
  return response.json() as Promise<PolicyDashboard>;
}

export async function reviewPolicyAssessment(
  eventId: string, level: 1 | 2 | 3, note: string, signal?: AbortSignal, config?: DeskInit,
): Promise<PolicyEvent> {
  const response = await fetch(`/api/policy-analysis/events/${encodeURIComponent(eventId)}/assessment`, {
    method: "PATCH", signal, headers: { ...requestHeaders(config, true), "Content-Type": "application/json" },
    body: JSON.stringify({ level, note }),
  });
  if (!response.ok) throw new Error(`政策量级复核失败（${response.status}）`);
  return response.json() as Promise<PolicyEvent>;
}

export async function interpretPolicyEvent(
  eventId: string, signal?: AbortSignal, config?: DeskInit,
): Promise<PolicyInterpretation> {
  const response = await fetch(`/api/policy-analysis/events/${encodeURIComponent(eventId)}/interpretation`, {
    method: "POST", signal, headers: requestHeaders(config),
  });
  if (!response.ok) throw new Error(await errorMessage(response, "政策解读失败"));
  return response.json() as Promise<PolicyInterpretation>;
}
