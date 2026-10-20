import react from "@vitejs/plugin-react";
import { loadEnv } from "vite";
import { defineConfig } from "vitest/config";

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    base: "/mod-runtime/policy-analysis/",
    plugins: [react()],
    server: { proxy: { "/api": env.VITE_API_PROXY_TARGET || (mode === "standalone" ? "http://127.0.0.1:18953" : "http://127.0.0.1:8911") } },
    test: { include: ["src/**/*.{test,spec}.{ts,tsx}"], environment: "jsdom" },
  };
});
