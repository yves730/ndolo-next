import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from "axios";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createAuthHttpFixture } from "../../scripts/auth-http-fixture.mjs";
import storage from "../support/mobile-storage";

type Pair = { token: string; refreshToken: string };
type MobileAuthService = {
  login(input: { email: string; password: string }): Promise<Pair>;
  refreshToken(value: string): Promise<Pair>;
  logout(): Promise<void>;
};
type MobileClient = {
  default: AxiosInstance;
  tokenManager: { getToken(): Promise<string | null>; getRefreshToken(): Promise<string | null> };
};

let fixture: Awaited<ReturnType<typeof createAuthHttpFixture>>;
let client: MobileClient;
let service: MobileAuthService;
let globalGuard: number | undefined;

beforeAll(async () => {
  const authFile = fileURLToPath(new URL("../../../Ndolo-Mobile/services/auth/authService.ts", import.meta.url));
  const clientFile = fileURLToPath(new URL("../../../Ndolo-Mobile/services/api/client.ts", import.meta.url));
  if (!existsSync(authFile) || !existsSync(clientFile)) throw new Error("The unchanged sibling Ndolo-Mobile checkout is required for this opt-in test");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await storage.clear();
  fixture = await createAuthHttpFixture();
  vi.stubEnv("EXPO_PUBLIC_API_URL", `${fixture.base}/api/v1`);
  client = await vi.importActual<MobileClient>(clientFile);
  service = (await vi.importActual<{ default: MobileAuthService }>(authFile)).default;
  expect(client.default.defaults.baseURL).toBe(`${fixture.base}/api/v1`);
  const guard = (config: InternalAxiosRequestConfig) => {
    if (new URL(config.url ?? "", config.baseURL ?? fixture.base).origin !== fixture.base) {
      throw new Error("Mobile contract tests must not leave the isolated local fixture");
    }
    return config;
  };
  globalGuard = axios.interceptors.request.use(guard);
  client.default.interceptors.request.use(guard);
});

afterAll(async () => {
  try { if (fixture) await fixture.close(); } finally {
    if (globalGuard !== undefined) axios.interceptors.request.eject(globalGuard);
    await storage.clear();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  }
});

it("serves the actual unchanged login/401-interceptor/explicit-refresh/logout code", async () => {
  const loggedIn = await service.login({ email: fixture.email, password: fixture.password });
  expect(loggedIn.refreshToken).toMatch(/^r1\./);
  expect(await client.tokenManager.getToken()).toBe(loggedIn.token);
  expect(await client.tokenManager.getRefreshToken()).toBe(loggedIn.refreshToken);

  const oldId = loggedIn.token.split("|")[0];
  await fixture.admin.execute("UPDATE personal_access_tokens SET expires_at='2000-01-01 00:00:00' WHERE id=?", [oldId]);
  const restored = await Promise.all(Array.from({ length: 4 }, () => client.default.get("/profile")));
  expect(restored.every((response) => response.status === 200 && response.data.data.id === 801)).toBe(true);
  const current = await client.tokenManager.getToken();
  expect(current).not.toBe(loggedIn.token);
  expect(await client.tokenManager.getRefreshToken()).toBe(loggedIn.refreshToken);
  expect((await client.default.get("/profile")).data.data.firstName).toBe("Alice");

  const explicit = await service.refreshToken(loggedIn.refreshToken);
  expect(await client.tokenManager.getToken()).toBe(explicit.token);
  expect(explicit.refreshToken).toBe(loggedIn.refreshToken);
  await fixture.restart();
  expect((await client.default.get("/profile")).data.data.id).toBe(801);

  await service.logout();
  expect(await client.tokenManager.getToken()).toBeNull();
  expect(await client.tokenManager.getRefreshToken()).toBeNull();
  await expect(axios.post(`${fixture.base}/api/v1/auth/refresh`, { refreshToken: loggedIn.refreshToken })).rejects.toMatchObject({ response: { status: 401 } });
  await expect(axios.get(`${fixture.base}/api/v1/profile`, { headers: { Authorization: `Bearer ${explicit.token}` } })).rejects.toMatchObject({ response: { status: 401 } });
});
