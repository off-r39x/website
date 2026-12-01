import { defineConfig } from "vitest/config";

// SPEC-170 G9 (TST-PRV-003, INF-PRV-002): provider contract smoke against a non-production sandbox. Manual and
// never part of the PR gates (G1..G8): not included by vitest.config.mts or vitest.backend.config.mts, and no CI job
// runs it. Runner retry is always 0 (SPEC-170 §69).
export default defineConfig({
  test: {
    retry: 0,
    passWithNoTests: false,
    testTimeout: 60000,
    environment: "node",
    include: ["provider-contract/*.test.ts"],
  },
});
