import { GatewayError } from "@newma-desk/mod-sdk";
import type { PolicyFollowup } from "./PolicyNotebook";

type RecordValue<T> = { revision: number; value: T };

function receipt<T>(data: unknown, policyId: string, expectedRevision?: number): RecordValue<T> {
  const record = data as RecordValue<PolicyFollowup> | null;
  const value = record?.value;
  if (!record || !Number.isSafeInteger(record.revision) || record.revision < 1
    || (expectedRevision !== undefined && record.revision !== expectedRevision + 1)
    || !value || value.policyId !== policyId || value.report?.policyId !== policyId
    || typeof value.savedAt !== "string" || !Number.isFinite(Date.parse(value.savedAt))
    || !["watching", "observing", "archived"].includes(value.state)
    || ![value.note, value.observation, value.nextReview, value.sourceUrl].every((item) => typeof item === "string")
    || value.report.sourceUrl !== value.sourceUrl
    || value.report.mode !== "rule" || typeof value.report.title !== "string"
    || !value.report.impactAnalysis || !value.report.historicalComparison || !value.report.transcriptComparison
    || value.report.document?.revision !== value.documentRevision) {
    throw new Error("本机笔记回执不完整，结果未确认；请保留草稿并重新载入核对");
  }
  return record as RecordValue<T>;
}

async function request<T>(policyId: string, value?: T, expectedRevision?: number): Promise<RecordValue<T>> {
  const response = await fetch(`/api/policy-analysis/notebook/${encodeURIComponent(policyId)}`, {
    method: value === undefined ? "GET" : "PUT", credentials: "omit", redirect: "error",
    headers: { Accept: "application/json", ...(value === undefined ? {} : { "Content-Type": "application/json" }) },
    body: value === undefined ? undefined : JSON.stringify({ value, expectedRevision }),
  });
  if (!response.ok) {
    let message = `本机笔记请求失败（${response.status}）`;
    try {
      const body = await response.json() as { detail?: unknown };
      if (typeof body.detail === "string") message = body.detail;
    } catch { /* Preserve the real HTTP failure. */ }
    throw new GatewayError(response.status, message);
  }
  return receipt<T>(await response.json(), policyId, expectedRevision);
}

// Policy-owned local API, not a replacement for Desk's user-scoped storage gateway.
export function createLocalNotebookClient() {
  return {
    get: <T>(_namespace: string, policyId: string) => request<T>(policyId),
    put: <T>(_namespace: string, policyId: string, value: T, revision: number) => request(policyId, value, revision),
  };
}
