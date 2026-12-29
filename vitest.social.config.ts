import { defineConfig } from "vitest/config";

try { process.loadEnvFile(".env.local"); } catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}

export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/social/**/*.test.ts"],
    env: { SOCIAL_HTTP_TEST: "1" },
    fileParallelism: false,
    testTimeout: 60000,
    hookTimeout: 60000,
  },
});
