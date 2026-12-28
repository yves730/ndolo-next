import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from "axios";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createAuthHttpFixture } from "../../scripts/auth-http-fixture.mjs";
import storage from "../support/mobile-storage";
import sharp from "sharp";

type Pair = { token: string; refreshToken: string };
type MobileAuthService = {
  login(input: { email: string; password: string }): Promise<Pair>;
  refreshToken(value: string): Promise<Pair>;
  logout(): Promise<void>;
  register(input: Record<string, unknown>): Promise<Pair & {
    user: { id: number; email_verified_at: null };
    profile: { id: number; firstName: string; isVerified: boolean; locationDisplay: string; photos: { url: string }[] };
  }>;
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

it("serves the unchanged register service with the actual onboarding payload and usable media", async () => {
  const image = await sharp({ create: { width: 600, height: 600, channels: 3, background: "#516c83" } }).png().toBuffer();
  const registered = await service.register({
    email: "mobile-registration@example.invalid", password: "Synthetic-Registration-Only!", password_confirmation: "Synthetic-Registration-Only!",
    name: "Clara Fixture", first_name: "Clara", last_name: "Fixture", gender: "female", date_of_birth: "1994-06-15",
    denomination_id: 30, profession_id: 42, faith_level: "mature", education_level: "bachelor",
    location_display: "Douala, Cameroon", interests: [8, 42], relationship_goals: "within-year",
    photos: [{ data: image.toString("base64"), is_main: true }],
  });
  expect(registered.user.email_verified_at).toBeNull();
  expect(registered.profile.isVerified).toBe(false);
  expect(registered.profile.firstName).toBe("Clara");
  expect(registered.profile.locationDisplay).toBe("Douala, Cameroon");
  expect(registered.user.id).not.toBe(registered.profile.id);
  expect(await client.tokenManager.getToken()).toBe(registered.token);
  expect(await client.tokenManager.getRefreshToken()).toBe(registered.refreshToken);
  const [stored] = await fixture.admin.execute(`SELECT u.email,u.email_verified_at,
    CAST(p.id AS CHAR) AS profile_id,CAST(p.user_id AS CHAR) AS profile_owner,p.first_name,
    (SELECT COUNT(*) FROM profile_photos WHERE profile_id=p.id) AS photo_count,
    (SELECT COUNT(*) FROM interest_profile WHERE profile_id=p.id) AS interest_count,
    (SELECT COUNT(*) FROM auth_registration_operations WHERE user_id=u.id) AS operation_count
    FROM users u JOIN profiles p ON p.user_id=u.id WHERE u.id=? AND p.id=?`,
    [registered.user.id, registered.profile.id]);
  expect(stored).toEqual([expect.objectContaining({
    email: "mobile-registration@example.invalid", email_verified_at: null,
    profile_id: String(registered.profile.id), profile_owner: String(registered.user.id), first_name: "Clara",
  })]);
  const record = (stored as Record<string, unknown>[])[0];
  expect(Number(record.photo_count)).toBe(1);
  expect(Number(record.interest_count)).toBe(2);
  expect(Number(record.operation_count)).toBe(1);
  await fixture.restart();
  const profile = (await client.default.get("/profile")).data.data;
  expect(profile.id).toBe(registered.profile.id);
  for (const url of [profile.photos[0].url, profile.photos[0].thumbnailUrl, profile.profileImage]) {
    const response = await axios.get(url, { responseType: "arraybuffer" });
    expect(response.status).toBe(200);
    expect(response.headers["content-type"]).toBe("image/jpeg");
    expect(Buffer.from(response.data).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
  }
  await service.logout();
  expect(await client.tokenManager.getToken()).toBeNull();
  const relogged = await service.login({ email: "mobile-registration@example.invalid", password: "Synthetic-Registration-Only!" });
  expect(relogged.token).toContain("|");
  expect((await client.default.get("/profile")).data.data.id).toBe(registered.profile.id);
  await service.logout();
});
