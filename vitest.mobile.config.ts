import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

try { process.loadEnvFile(".env.local"); } catch (error) {
  if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
}

const path = (relative: string) => fileURLToPath(new URL(relative, import.meta.url));

export default defineConfig({
  resolve: {
    alias: [
      { find: "@/config/api", replacement: path("../Ndolo-Mobile/config/api.ts") },
      { find: "@/utils/imageUrl", replacement: path("../Ndolo-Mobile/utils/imageUrl.ts") },
      { find: "@react-native-async-storage/async-storage", replacement: path("./tests/support/mobile-storage.ts") },
      { find: "axios", replacement: path("./node_modules/axios/index.js") },
      { find: "@", replacement: path("./src") },
    ],
  },
  server: { fs: { allow: [path("../")] } },
  test: {
    environment: "node",
    include: ["tests/mobile/**/*.test.ts"],
    fileParallelism: false,
    testTimeout: 60000,
    hookTimeout: 30000,
  },
});
