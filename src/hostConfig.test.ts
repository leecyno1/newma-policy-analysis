import { expect, it, vi } from "vitest";
import { connectModHost, type ModHostRuntime } from "@newma-desk/mod-sdk";

it("the installed policy SDK follows A → B → A on the existing connection", async () => {
  let listener: ((event: MessageEvent) => void) | undefined;
  const parent = { postMessage: vi.fn() } as unknown as Window;
  const child = { parent, addEventListener: (_: string, callback: EventListener) => { listener = callback as typeof listener; }, removeEventListener: vi.fn() } as unknown as Window;
  const runtime: ModHostRuntime = { window: child, setTimeout: globalThis.setTimeout.bind(globalThis), clearTimeout: globalThis.clearTimeout.bind(globalThis) };
  const pending = connectModHost({ modId: "policy-analysis", parentOrigin: "https://desk.example", applyAppearance: false }, runtime);
  const alice = { type: "vibedesk:init", protocolVersion: "1.0", modId: "policy-analysis", instanceId: "synthetic-instance",
    user: { id: "alice" }, workspace: { id: "workspace-a" }, environment: { theme: "light", locale: "zh-CN", timezone: "Asia/Shanghai" },
    session: { id: "synthetic-session", accessToken: "synthetic-token", expiresAt: "2099-01-01T00:00:00Z" },
    gateways: { actions: "https://desk.example/api/actions", data: "https://desk.example/api/data" },
    grants: { permissions: ["investment.read"], actions: ["policy.refresh"] } };
  const send = (data: unknown) => listener?.({ source: parent, origin: "https://desk.example", data } as MessageEvent);
  send(alice);
  const host = await pending;
  if (!host.embedded) throw new Error("Expected embedded policy connection");
  try {
    send({ ...alice, user: { id: "bob" }, workspace: { id: "workspace-b" } });
    expect(host.config.user.id).toBe("bob");
    expect(host.config.workspace.id).toBe("workspace-b");
    send(alice);
    expect(host.config.workspace.id).toBe("workspace-a");
  } finally { host.close(); }
});
