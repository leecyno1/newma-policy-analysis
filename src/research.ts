import type { PolicyEvent, PolicySource } from "./types";

export function withinPolicyWindow(event: PolicyEvent, today: string, days: number): boolean {
  if (!days) return true;
  const age = Date.parse(`${today}T00:00:00Z`) - Date.parse(`${event.date}T00:00:00Z`);
  return age >= 0 && age < days * 86400_000;
}

export function sourceCoverage(source: PolicySource, events: PolicyEvent[]) {
  const hostname = policyHost(source.url);
  if (!hostname) return { discovered: 0, readable: 0 };
  const records = events.filter((event) => {
    if (event.status !== "published") return false;
    const host = policyHost(event.sourceUrl);
    // gov.cn is shared by many ministries; its subdomains are not all gov.cn coverage.
    return host === hostname || (hostname !== "gov.cn" && !!host && host.endsWith(`.${hostname}`));
  });
  return { discovered: records.length, readable: records.filter((event) => event.documentEvidence?.status === "available").length };
}

function policyHost(value: string) {
  try {
    const url = new URL(value);
    return url.protocol === "http:" || url.protocol === "https:" ? url.hostname.replace(/^www\./, "") : null;
  } catch {
    return null;
  }
}
