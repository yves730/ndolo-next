import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import axios, { type AxiosInstance, type InternalAxiosRequestConfig } from "axios";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { createAuthHttpFixture } from "../../scripts/auth-http-fixture.mjs";
import storage from "../support/mobile-storage";
import sharp from "sharp";
import { createSmtpFixture } from "../support/smtp-fixture.mjs";

vi.mock("server-only", () => ({}));

type Pair = { token: string; refreshToken: string };
type MobileAuthService = {
  login(input: { email: string; password: string }): Promise<Pair>;
  refreshToken(value: string): Promise<Pair>;
  logout(): Promise<void>;
  forgotPassword(email: string): Promise<void>;
  resetPassword(token: string, password: string): Promise<void>;
  loginWithGoogle(): Promise<unknown>;
  loginWithApple(): Promise<unknown>;
  register(input: Record<string, unknown>): Promise<Pair & {
    user: { id: number; email_verified_at: null };
    profile: { id: number; firstName: string; isVerified: boolean; locationDisplay: string; photos: { url: string }[] };
  }>;
};
type MobileClient = {
  default: AxiosInstance;
  tokenManager: { getToken(): Promise<string | null>; getRefreshToken(): Promise<string | null> };
};
type MobileProfile = {
  id: number; firstName: string; lastName: string; bio: string | null; churchName: string | null;
  location: unknown; locationDisplay: string; locationPrecise: boolean; photoCount: number;
  interests: { id: number }[]; personalityTraits: { id: number }[];
  photos: MobilePhoto[]; profileImage: string | null;
};
type MobilePhoto = { id: number; url: string; thumbnailUrl: string | null; isMain: boolean; order: number };
type MobileProfileService = {
  getProfile(): Promise<MobileProfile>;
  updateProfile(data: Record<string, unknown>): Promise<MobileProfile>;
  updatePreferences(data: Record<string, unknown>): Promise<MobileProfile>;
  updateLocation(data: Record<string, unknown>): Promise<MobileProfile>;
  uploadPhoto(uri: string): Promise<MobilePhoto>;
  deletePhoto(id: number): Promise<void>;
};
type MobileDiscoverService = {
  getProfiles(limit?: number): Promise<{
    id: string; firstName: string; lastName: string; age: number; bio: string;
    photos: { url: string }[]; interests: string[]; verified: boolean; matchScore?: number;
  }[]>;
  likeProfile(id: string): Promise<MobileLikeResult>;
  passProfile(id: string): Promise<void>;
  getProfileDetails(id: string): Promise<{
    id: string; firstName: string; lastName: string; age: number; bio: string;
    photos: { url: string }[]; interests: string[]; occupation?: string; education?: string;
    height?: string; location: string; churchName?: string; ageRange?: string; favoriteVerse?: unknown;
  }>;
};
type MobileLikeResult = {
  success: boolean; message: string; data: { status: string; is_match?: boolean };
  matched: boolean; matchId: string;
};
type MobileMatch = {
  id: number; profile: { id: number; firstName: string }; matchedProfile: { id: number; firstName: string };
  status: string; matchScore: number; matchedAt: string | null;
  isAccepted: boolean; isPending: boolean; isDeclined: boolean; isBlocked: boolean;
};
type MobileLikesService = { likeBack(id: string): Promise<MobileLikeResult> };
type MobileMessagesService = {
  getConversations(): Promise<MobileConversation[]>;
  getConversationMessages(id: string, page?: number, perPage?: number): Promise<{ success: boolean; messages: MobileHistoryMessage[] }>;
  sendMessage(input: { match_id: string; receiver_profile_id: string; content: string;
    message_type?: "text" | "image" | "audio"; attachments?: string[] }): Promise<MobileSendResult>;
  getRecentMatches(): Promise<MobileMatch[]>;
  getMessageRequests(): Promise<MobileMatch[]>;
  acceptMessageRequest(id: string): Promise<void>;
  declineMessageRequest(id: string): Promise<void>;
};
type MobileConversation = Omit<MobileMatch, "id"> & {
  id: string; content: string | null; lastMessage: string; timestamp: string; unreadCount: number; isToday: boolean;
  user: { id: string; firstName: string; lastName: string; profileImage: string | null; isOnline: boolean };
};
type MobileHistoryMessage = {
  id: number; content: string; sender_id: number; receiver_id: number; is_blocked: false;
  is_read: boolean; message_type: string; created_at: string;
};
type MobileSendResult = {
  success: boolean; message: Record<string, unknown>;
  data: { id: number; content: string; is_blocked: false; created_at: string };
};

let fixture: Awaited<ReturnType<typeof createAuthHttpFixture>>;
let client: MobileClient;
let service: MobileAuthService;
let profileService: MobileProfileService;
let discoverService: MobileDiscoverService;
let likesService: MobileLikesService;
let messagesService: MobileMessagesService;
let globalGuard: number | undefined;
let smtp: Awaited<ReturnType<typeof createSmtpFixture>>;

beforeAll(async () => {
  const authFile = fileURLToPath(new URL("../../../Ndolo-Mobile/services/auth/authService.ts", import.meta.url));
  const clientFile = fileURLToPath(new URL("../../../Ndolo-Mobile/services/api/client.ts", import.meta.url));
  const profileFile = fileURLToPath(new URL("../../../Ndolo-Mobile/services/profile/profileService.ts", import.meta.url));
  const discoverFile = fileURLToPath(new URL("../../../Ndolo-Mobile/services/matches/discoverService.ts", import.meta.url));
  const likesFile = fileURLToPath(new URL("../../../Ndolo-Mobile/services/matches/likesService.ts", import.meta.url));
  const messagesFile = fileURLToPath(new URL("../../../Ndolo-Mobile/services/messages/messagesService.ts", import.meta.url));
  if (![authFile, clientFile, profileFile, discoverFile, likesFile, messagesFile].every(existsSync)) throw new Error("The unchanged sibling Ndolo-Mobile checkout is required for this opt-in test");
  vi.spyOn(console, "log").mockImplementation(() => {});
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.spyOn(console, "error").mockImplementation(() => {});
  await storage.clear();
  smtp = await createSmtpFixture();
  for (const [key, value] of Object.entries({ MAIL_MAILER: "smtp", MAIL_HOST: smtp.host, MAIL_PORT: String(smtp.port),
    MAIL_ENCRYPTION: "none", MAIL_FROM_ADDRESS: "fixture@example.invalid", PASSWORD_RESET_URL: "http://127.0.0.1/reset-fixture",
    PASSWORD_RESET_ENCRYPTION_KEY: "c".repeat(64) })) vi.stubEnv(key, value);
  vi.stubEnv("MAIL_USERNAME", "");
  vi.stubEnv("MAIL_PASSWORD", "");
  fixture = await createAuthHttpFixture();
  vi.stubEnv("EXPO_PUBLIC_API_URL", `${fixture.base}/api/v1`);
  client = await vi.importActual<MobileClient>(clientFile);
  service = (await vi.importActual<{ default: MobileAuthService }>(authFile)).default;
  profileService = (await vi.importActual<{ default: MobileProfileService }>(profileFile)).default;
  discoverService = (await vi.importActual<{ default: MobileDiscoverService }>(discoverFile)).default;
  likesService = (await vi.importActual<{ default: MobileLikesService }>(likesFile)).default;
  messagesService = await vi.importActual<MobileMessagesService>(messagesFile);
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

async function registerMatchingAccount(name: string, gender: "male" | "female", dateOfBirth = "1994-06-15") {
  const email = `mobile-matching-${name.toLowerCase()}@example.invalid`;
  const password = "Synthetic-Matching-Only!";
  const account = await service.register({ email, password, password_confirmation: password,
    first_name: name, last_name: "MatchingFixture", gender, date_of_birth: dateOfBirth,
    denomination_id: 30, profession_id: 42, faith_level: "mature", education_level: "bachelor",
    interests: [8, 42], relationship_goals: "within-year", min_age_preference: 25, max_age_preference: 45,
    looking_for_gender: gender === "male" ? "female" : "male" });
  expect(account.user.id).not.toBe(account.profile.id);
  await service.logout();
  return { ...account, email, password };
}

afterAll(async () => {
  try { if (fixture) await fixture.close(); } finally {
    if (smtp) await smtp.close();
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

it("persists unchanged mobile profile edits, preferences and location through restart", async () => {
  await service.login({ email: fixture.email, password: fixture.password });
  const initial = await profileService.getProfile();
  expect(initial.id).toBe(801);
  await fixture.admin.execute("INSERT INTO professions (id,name) VALUES (43,'Synthetic teacher')");
  const edits: [Record<string, unknown>, Record<string, unknown>][] = [
    [{ firstName: "Diane" }, { firstName: "Diane" }],
    [{ lastName: "Fixture" }, { lastName: "Fixture" }],
    [{ bio: "Mobile updated bio" }, { bio: "Mobile updated bio" }],
    [{ dateOfBirth: "1994-06-15" }, { dateOfBirth: "1994-06-15T00:00:00.000000Z" }],
    [{ height: "172" }, { height: 172 }],
    [{ education: "master" }, { educationLevel: "master" }],
    [{ faithLevel: "leader" }, { faithLevel: "leader" }],
    [{ churchName: "Mobile church" }, { churchName: "Mobile church" }],
    [{ denominationId: 12 }, { denomination: { id: 12 } }],
    [{ professionId: 43 }, { profession: { id: 43 } }],
    [{ marriageIntention: "few-years" }, { marriageIntention: "few-years" }],
    [{ interests: [71] }, { interests: [{ id: 71 }] }],
    [{ personalityTraits: [7, 41] }, { personalityTraits: [{ id: 7 }, { id: 41 }] }],
  ];
  for (const [input, expected] of edits) {
    const updated = await profileService.updateProfile(input);
    expect(updated).toMatchObject(expected);
    expect(updated.photoCount).toBe(initial.photoCount);
    expect(await profileService.getProfile()).toEqual(updated);
  }
  expect(await profileService.updatePreferences({ minAgePreference: 30, maxAgePreference: 45,
    lookingForGender: "male", relationshipGoals: "friendship" })).toMatchObject({
    minAgePreference: 30, maxAgePreference: 45, lookingForGender: "male", relationshipGoals: "friendship", marriageIntention: "few-years",
  });
  const located = await profileService.updateLocation({ locationDisplay: "Yaounde, Cameroon" });
  expect(located).toMatchObject({ id: 801, location: null, locationDisplay: "Yaounde, Cameroon", locationPrecise: false });
  await expect(profileService.updateLocation({ locationId: 51 })).rejects.toMatchObject({ statusCode: 422 });
  await expect(profileService.updateProfile({ minAgePreference: 99 })).rejects.toMatchObject({ statusCode: 422 });
  expect(await profileService.getProfile()).toEqual(located);
  await Promise.all([profileService.updateProfile({ bio: "Concurrent mobile bio" }), profileService.updateProfile({ churchName: "Concurrent mobile church" })]);
  const persisted = await profileService.getProfile();
  expect(persisted).toMatchObject({ bio: "Concurrent mobile bio", churchName: "Concurrent mobile church" });
  const [stored] = await fixture.admin.execute(`SELECT first_name,profession_id,location_display,profile_location_id,
    (SELECT COUNT(*) FROM personality_trait_profile WHERE profile_id=p.id) AS traits
    FROM profiles p WHERE id=801 AND user_id=501`);
  expect(stored).toEqual([expect.objectContaining({ first_name: "Diane", location_display: "Yaounde, Cameroon", profile_location_id: null })]);
  const row = (stored as Record<string, unknown>[])[0];
  expect(Number(row.profession_id)).toBe(43);
  expect(Number(row.traits)).toBe(2);
  const [other] = await fixture.admin.execute("SELECT first_name,profile_location_id FROM profiles WHERE id=802 AND user_id=702");
  expect(other).toEqual([expect.objectContaining({ first_name: "Bob" })]);
  await fixture.restart();
  expect(await profileService.getProfile()).toEqual(persisted);
  await service.logout();
});

it("uploads and deletes with the unchanged native photo service over real multipart HTTP", async () => {
  const png = await sharp({ create: { width: 600, height: 500, channels: 3, background: "#825f42" } }).png().toBuffer();
  const nativeForm = globalThis.FormData;
  type NativeFile = { uri: string; name: string; type: string };
  // React Native turns a {uri,name,type} part into file bytes. Node needs this explicit native-boundary adapter.
  class NativePhotoForm extends nativeForm {
    override append(name: string, value: string | Blob | NativeFile, filename?: string) {
      if (typeof value === "object" && !(value instanceof Blob)) {
        if (!["file:///synthetic-camera-1.png", "file:///synthetic-camera-2.png"].includes(value.uri)) throw new Error("Unexpected native photo URI");
        super.append(name, new Blob([new Uint8Array(png)], { type: value.type }), value.name);
      } else if (typeof value === "string") super.append(name, value);
      else super.append(name, value, filename);
    }
  }
  vi.stubGlobal("FormData", NativePhotoForm);
  try {
    const account = await service.register({ email: "mobile-photos@example.invalid", password: "Synthetic-Photos-Only!",
      password_confirmation: "Synthetic-Photos-Only!", first_name: "Photo", last_name: "Fixture", gender: "female",
      date_of_birth: "1994-06-15", profession_id: 42 });
    expect((await profileService.getProfile()).photos).toEqual([]);
    const first = await profileService.uploadPhoto("file:///synthetic-camera-1.png");
    const second = await profileService.uploadPhoto("file:///synthetic-camera-2.png");
    expect(first).toMatchObject({ isMain: true, order: 0 });
    expect(second).toMatchObject({ isMain: false, order: 1 });
    expect(second.id).not.toBe(first.id);
    expect((await profileService.getProfile()).photos.map((photo) => photo.id)).toEqual([first.id, second.id]);
    for (const photo of [first, second]) {
      expect(photo.thumbnailUrl).toEqual(expect.any(String));
      for (const url of [photo.url, photo.thumbnailUrl!]) {
        const response = await axios.get(url, { responseType: "arraybuffer" });
        expect(response.status).toBe(200);
        expect(response.headers["content-type"]).toBe("image/jpeg");
        expect(await sharp(Buffer.from(response.data)).metadata()).toMatchObject({ format: "jpeg" });
      }
    }
    const main = await client.default.put(`/profile/photos/${second.id}/set-main`);
    expect(main.data.data.photos.map((photo: MobilePhoto) => photo.id)).toEqual([first.id, second.id]);
    expect(main.data.data.photos.filter((photo: MobilePhoto) => photo.isMain).map((photo: MobilePhoto) => photo.id)).toEqual([second.id]);
    const reordered = await client.default.put("/profile/photos/reorder", { photo_ids: [second.id, first.id] });
    expect(reordered.data.data.photos.map((photo: MobilePhoto) => photo.id)).toEqual([second.id, first.id]);
    const stored = await profileService.getProfile();
    const [sql] = await fixture.admin.execute("SELECT user_id,(SELECT COUNT(*) FROM profile_photos WHERE profile_id=p.id) AS photos FROM profiles p WHERE id=?", [account.profile.id]);
    const record = (sql as Record<string, unknown>[])[0];
    expect(Number(record.user_id)).toBe(account.user.id);
    expect(Number(record.photos)).toBe(2);
    await fixture.restart();
    expect(await profileService.getProfile()).toEqual(stored);
    await expect(profileService.deletePhoto(9001)).rejects.toMatchObject({ statusCode: 404 });
    await profileService.deletePhoto(second.id);
    expect((await profileService.getProfile()).photos).toMatchObject([{ id: first.id, order: 0, isMain: true }]);
    await expect(axios.get(second.url)).rejects.toMatchObject({ response: { status: 404 } });
    await profileService.deletePhoto(first.id);
    expect(await profileService.getProfile()).toMatchObject({ photos: [], photoCount: 0, profileImage: null });
    await expect(axios.get(first.url)).rejects.toMatchObject({ response: { status: 404 } });
    await service.logout();
  } finally { vi.unstubAllGlobals(); }
});

it("changes password and resets via the unchanged helpers after real queued SMTP acceptance", async () => {
  const email = "mobile-password@example.invalid";
  const original = "Synthetic-Password-Original!";
  const changed = "Synthetic-Password-Changed!";
  const recovered = "Synthetic-Password-Recovered!";
  const registered = await service.register({ email, password: original, password_confirmation: original,
    first_name: "Password", last_name: "Fixture", gender: "female", date_of_birth: "1994-06-15" });
  const response = await client.default.post("/profile/change-password", {
    current_password: original, new_password: changed, new_password_confirmation: changed,
  });
  expect(response.data).toEqual({ success: true, message: expect.any(String) });
  // The old screen does not clear storage on success; the backend must still revoke both credentials.
  expect(await client.tokenManager.getToken()).toBe(registered.token);
  await expect(axios.get(`${fixture.base}/api/v1/profile`, { headers: { Authorization: `Bearer ${registered.token}` } })).rejects.toMatchObject({ response: { status: 401 } });
  await expect(axios.post(`${fixture.base}/api/v1/auth/refresh`, { refreshToken: registered.refreshToken })).rejects.toMatchObject({ response: { status: 401 } });
  const pair = await service.login({ email, password: changed });
  expect((await profileService.getProfile()).id).toBe(registered.profile.id);
  await service.forgotPassword(email);
  await service.forgotPassword("mobile-unknown-password@example.invalid");
  expect(smtp.messages).toHaveLength(0);
  const previousDatabase = process.env.DB_DATABASE;
  vi.stubEnv("DB_DATABASE", fixture.database);
  try {
    const { deliverPasswordResetMail } = await import("../../src/server/auth/password-mail");
    expect(await deliverPasswordResetMail()).toEqual({ accepted: 1, failed: 0, skipped: 1 });
  } finally { vi.stubEnv("DB_DATABASE", previousDatabase); }
  expect(smtp.messages).toHaveLength(1);
  const text = smtp.messages[0].text as string;
  const token = text.match(/pr1\.[0-9a-f-]{36}\.[0-9a-f]{64}/)?.[0];
  expect(token).toEqual(expect.any(String));
  expect(text).toContain("#token=");
  const [queue] = await fixture.admin.execute("SELECT encrypted_token,sent_at FROM auth_password_mail");
  expect(queue).toEqual([expect.objectContaining({ encrypted_token: "", sent_at: expect.any(String) })]);
  await service.resetPassword(token!, recovered);
  await expect(axios.get(`${fixture.base}/api/v1/profile`, { headers: { Authorization: `Bearer ${pair.token}` } })).rejects.toMatchObject({ response: { status: 401 } });
  await expect(axios.post(`${fixture.base}/api/v1/auth/refresh`, { refreshToken: pair.refreshToken })).rejects.toMatchObject({ response: { status: 401 } });
  await expect(service.resetPassword(token!, "Synthetic-Password-Replayed!")).rejects.toMatchObject({ statusCode: 400 });
  const finalPair = await service.login({ email, password: recovered });
  expect(finalPair.token).not.toBe(pair.token);
  expect((await profileService.getProfile()).id).toBe(registered.profile.id);
  const [proofs] = await fixture.admin.execute("SELECT id FROM auth_password_resets");
  expect(proofs).toEqual([]);
  await service.logout();
});

it("deletes with the historical web payload and revokes credentials used by the unchanged mobile", async () => {
  const password = "Synthetic-Delete-Account!";
  const email = "mobile-deletion@example.invalid";
  const image = await sharp({ create: { width: 600, height: 500, channels: 3, background: "#42768d" } }).png().toBuffer();
  const account = await service.register({ email, password, password_confirmation: password,
    first_name: "Deletion", last_name: "Fixture", gender: "female", date_of_birth: "1994-06-15",
    interests: [8], photos: [{ data: image.toString("base64"), is_main: true }] });
  const profile = await profileService.getProfile();
  expect(profile.id).toBe(account.profile.id);
  await service.forgotPassword(email);
  const [queued] = await fixture.admin.execute(`SELECT m.reset_id,m.encrypted_token FROM auth_password_mail m
    JOIN auth_password_resets r ON r.id=m.reset_id WHERE r.user_id=?`, [account.user.id]);
  const row = (queued as { reset_id: string; encrypted_token: string }[])[0];
  const { openPasswordResetToken } = await import("../../src/server/auth/password-mail");
  const resetToken = openPasswordResetToken(row.encrypted_token, row.reset_id);
  const sentBefore = smtp.messages.length;
  // The existing mobile has no deletion helper/UI. This request reproduces the historical web payload only.
  const deleted = await axios.delete(`${fixture.base}/api/v1/auth/delete-account`, {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` }, data: { password },
  });
  expect(deleted.status).toBe(200);
  expect(deleted.headers["cache-control"]).toBe("private, no-store");
  expect(deleted.data).toEqual({ success: true, message: "Compte supprim\u00e9 avec succ\u00e8s." });
  const [users] = await fixture.admin.execute("SELECT id FROM users WHERE id=?", [account.user.id]);
  const [profiles] = await fixture.admin.execute("SELECT id FROM profiles WHERE user_id=?", [account.user.id]);
  const [mail] = await fixture.admin.execute("SELECT reset_id FROM auth_password_mail WHERE reset_id=?", [row.reset_id]);
  expect(users).toEqual([]);
  expect(profiles).toEqual([]);
  expect(mail).toEqual([]);
  expect(smtp.messages).toHaveLength(sentBefore);
  for (const url of [profile.photos[0].url, profile.photos[0].thumbnailUrl!]) {
    await expect(axios.get(url)).rejects.toMatchObject({ response: { status: 404 } });
  }
  await expect(axios.post(`${fixture.base}/api/v1/auth/reset-password`, { token: resetToken, password: "Synthetic-Deleted-Reset!" })).rejects.toMatchObject({ response: { status: 400 } });
  await expect(profileService.getProfile()).rejects.toMatchObject({ response: { status: 401 } });
  expect(await client.tokenManager.getToken()).toBeNull();
  expect(await client.tokenManager.getRefreshToken()).toBeNull();
  await fixture.restart();
  await expect(axios.post(`${fixture.base}/api/v1/auth/refresh`, { refreshToken: account.refreshToken })).rejects.toMatchObject({ response: { status: 401 } });
  await expect(axios.delete(`${fixture.base}/api/v1/auth/delete-account`, {
    headers: { "Content-Type": "application/json", Authorization: `Bearer ${account.token}` }, data: { password },
  })).rejects.toMatchObject({ response: { status: 401 } });
  await service.login({ email: fixture.email, password: fixture.password });
  expect((await profileService.getProfile()).id).toBe(801);
  await service.logout();
});

it("refuses the unchanged bodyless social helper stubs without creating users or credentials", async () => {
  const [before] = await fixture.admin.execute("SELECT COUNT(*) AS users FROM users");
  for (const login of [() => service.loginWithGoogle(), () => service.loginWithApple()]) {
    const failure = await login().then(() => null, (error: { statusCode?: number }) => error.statusCode);
    expect([400, 422]).toContain(failure);
  }
  expect(await client.tokenManager.getToken()).toBeNull();
  expect(await client.tokenManager.getRefreshToken()).toBeNull();
  const [after] = await fixture.admin.execute("SELECT COUNT(*) AS users FROM users");
  expect(after).toEqual(before);
  const existing = await service.login({ email: fixture.email, password: fixture.password });
  for (const login of [() => service.loginWithGoogle(), () => service.loginWithApple()]) {
    const failure = await login().then(() => null, (error: { statusCode?: number }) => error.statusCode);
    expect([400, 422]).toContain(failure);
  }
  expect(await client.tokenManager.getToken()).toBe(existing.token);
  expect(await client.tokenManager.getRefreshToken()).toBe(existing.refreshToken);
  await service.logout();
});

it("serves the existing profile-details adapter without changing source fields or visibility", async () => {
  await service.login({ email: fixture.email, password: fixture.password });
  const [stored] = await fixture.admin.execute("SELECT id,user_id,is_active,date_of_birth,deleted_at FROM profiles WHERE id IN (801,802)");
  const snapshots = stored as { id: string; user_id: string | null; is_active: number; date_of_birth: string; deleted_at: string | null }[];
  try {
    for (const id of ["802", "801"]) {
      const raw = (await client.default.get(`/profiles/${id}`)).data.data;
      const details = await discoverService.getProfileDetails(id);
      expect(details).toMatchObject({ id, firstName: raw.firstName, lastName: raw.lastName,
        age: raw.age, bio: raw.bio, occupation: raw.profession?.name, education: raw.educationLevelLabel,
        height: `${raw.height} cm`, location: raw.location ? raw.locationDisplay : "", churchName: raw.churchName,
        ageRange: `${raw.minAgePreference} - ${raw.maxAgePreference}` });
      expect(details.photos).toEqual(raw.photos.map((photo: { url: string }) => ({ url: photo.url })));
      expect(details.interests).toEqual(raw.interests.map((interest: { name: string }) => interest.name));
      expect(raw).toMatchObject({ dateOfBirth: expect.any(String), fullName: `${raw.firstName} ${raw.lastName}`, locationPrecise: false });
      if (id === "802") expect(raw.location).toMatchObject({ latitude: 4.0511, longitude: 9.7679 });
      expect(raw).not.toHaveProperty("personalityTraits");
      expect(raw).not.toHaveProperty("user");
      expect(raw).not.toHaveProperty("email");
      expect(details.favoriteVerse).toBeUndefined();
    }
    await expect(discoverService.getProfileDetails("702")).rejects.toMatchObject({ statusCode: 404 });
    const minorDob = `${new Date().getUTCFullYear() - 16}-01-01`;
    await fixture.admin.execute("UPDATE profiles SET is_active=0,date_of_birth=? WHERE id=802", [minorDob]);
    await fixture.admin.execute("UPDATE profiles SET user_id=NULL WHERE id=801");
    const legacy = await discoverService.getProfileDetails("802");
    expect(legacy).toMatchObject({ id: "802", firstName: "Bob", lastName: "Private", age: 16, ageRange: "25 - 40" });
    await fixture.admin.execute("UPDATE profiles SET profile_location_id=NULL,location_display='Private raw location' WHERE id=802");
    const rawFallback = (await client.default.get("/profiles/802")).data.data;
    expect(rawFallback).toMatchObject({ location: null, locationDisplay: "Non sp\u00e9cifi\u00e9e" });
    expect((await discoverService.getProfileDetails("802")).location).toBe("");
    await fixture.admin.execute("UPDATE profiles SET deleted_at='2026-01-01 00:00:00' WHERE id=802");
    await expect(discoverService.getProfileDetails("802")).rejects.toMatchObject({ statusCode: 404 });
  } finally {
    for (const row of snapshots) await fixture.admin.execute("UPDATE profiles SET user_id=?,is_active=?,date_of_birth=?,deleted_at=? WHERE id=?",
      [row.user_id, row.is_active, row.date_of_birth, row.deleted_at, row.id]);
    await fixture.admin.execute("UPDATE profiles SET profile_location_id=51,location_display=NULL WHERE id=802");
    await service.logout();
  }
});

it("discovers opposite-gender profiles and records likes/passes through unchanged mobile helpers", async () => {
  const actor = await registerMatchingAccount("DiscoverActor", "male");
  const liked = await registerMatchingAccount("DiscoverLiked", "female");
  const passed = await registerMatchingAccount("DiscoverPassed", "female");
  const sameGender = await registerMatchingAccount("DiscoverSameGender", "male");
  const tooOld = await registerMatchingAccount("DiscoverTooOld", "female", "1960-06-15");
  await service.login({ email: actor.email, password: actor.password });
  try {
    // Discovery follows the actor's gender, not lookingForGender; avoid age-boundary ambiguity.
    await profileService.updatePreferences({ lookingForGender: "male", minAgePreference: 25, maxAgePreference: 45 });
    const cards = await discoverService.getProfiles(1000);
    const ids = cards.map((card) => card.id);
    for (const target of [liked, passed]) {
      expect(cards.find((card) => card.id === String(target.profile.id))).toMatchObject({
        id: String(target.profile.id), firstName: target.profile.firstName, lastName: "MatchingFixture",
        age: expect.any(Number), bio: "", photos: [], interests: expect.any(Array), verified: false,
        matchScore: expect.any(Number),
      });
      expect(ids).not.toContain(String(target.user.id));
    }
    for (const excluded of [actor, sameGender, tooOld]) expect(ids).not.toContain(String(excluded.profile.id));
    const raw = (await client.default.get("/matches", { params: { limit: 1000 } })).data;
    expect(raw).toMatchObject({ success: true, meta: { limit: "1000", count: raw.data.length } });
    expect(raw.data.map((card: { id: number }) => String(card.id)).sort()).toEqual([...ids].sort());
    expect(await discoverService.getProfiles(0)).toEqual([]);

    const like = await discoverService.likeProfile(String(liked.profile.id));
    expect(like).toEqual({ success: true, message: expect.any(String),
      data: { status: "pending", is_match: false }, matched: false, matchId: expect.any(String) });
    expect(like.matchId).toMatch(/^\d+$/);
    const repeat = await discoverService.likeProfile(String(liked.profile.id));
    expect(repeat).toEqual({ success: true, message: expect.any(String),
      data: { status: "pending" }, matched: false, matchId: like.matchId });
    const sent = (await client.default.get("/matches/sent")).data.data as MobileMatch[];
    expect(sent.find((match) => String(match.id) === like.matchId)).toMatchObject({
      profile: { id: actor.profile.id }, matchedProfile: { id: liked.profile.id }, status: "pending", isPending: true,
    });
    await discoverService.passProfile(String(passed.profile.id));
    expect((await client.default.get("/matches/sent")).data.data.some((match: MobileMatch) =>
      match.matchedProfile.id === passed.profile.id)).toBe(false);
    const after = await discoverService.getProfiles(1000);
    // The source retains pending/declined cards. Do not invent server-side swipe hiding or client cache behavior.
    for (const target of [liked, passed]) expect(after.some((card) => card.id === String(target.profile.id))).toBe(true);
    const passedLike = await discoverService.likeProfile(String(passed.profile.id));
    expect(passedLike).toEqual({ success: true, message: expect.any(String),
      data: { status: "declined" }, matched: false, matchId: expect.any(String) });
    await expect(discoverService.likeProfile(String(actor.profile.id))).rejects.toMatchObject({ statusCode: 400 });
  } finally { await service.logout(); }
});

it("matches reciprocal likes with unchanged likeBack and preserves legacy profile orientation", async () => {
  const sender = await registerMatchingAccount("ReciprocalSender", "male");
  const recipient = await registerMatchingAccount("ReciprocalRecipient", "female");
  await service.login({ email: sender.email, password: sender.password });
  const pending = await discoverService.likeProfile(String(recipient.profile.id));
  await service.logout();
  await service.login({ email: recipient.email, password: recipient.password });
  try {
    expect((await messagesService.getMessageRequests()).find((match) => String(match.id) === pending.matchId)).toMatchObject({
      status: "pending", profile: { id: sender.profile.id }, matchedProfile: { id: recipient.profile.id },
    });
    // Who-liked-me is still a legacy list, not the helper's incompatible likes/count/isPremium object.
    const whoLiked = (await client.default.get("/matches/who-liked-me")).data;
    expect(Array.isArray(whoLiked.data)).toBe(true);
    expect(whoLiked.data.find((match: MobileMatch) => String(match.id) === pending.matchId)).toMatchObject({ status: "pending" });
    expect(whoLiked.meta.count).toBe(whoLiked.data.length);
    expect(whoLiked).not.toHaveProperty("isPremium");
    expect(whoLiked.data).not.toHaveProperty("isPremium");
    const accepted = await likesService.likeBack(String(sender.profile.id));
    expect(accepted).toEqual({ success: true, message: expect.any(String),
      data: { status: "accepted", is_match: true }, matched: true, matchId: pending.matchId });
    expect((await messagesService.getMessageRequests()).some((match) => String(match.id) === pending.matchId)).toBe(false);
    const recent = (await messagesService.getRecentMatches()).find((match) => String(match.id) === accepted.matchId);
    expect(recent).toMatchObject({ status: "accepted", isAccepted: true, isPending: false,
      profile: { id: sender.profile.id, firstName: "ReciprocalSender" },
      matchedProfile: { id: recipient.profile.id, firstName: "ReciprocalRecipient" },
      matchedAt: expect.any(String), matchScore: expect.any(Number) });
    await fixture.restart();
    expect((await messagesService.getRecentMatches()).find((match) => String(match.id) === accepted.matchId)).toEqual(recent);
    for (const path of ["/matches/my-matches", "/my-matches"]) {
      const matches = (await client.default.get(path)).data.data as MobileMatch[];
      expect(matches.find((match) => String(match.id) === accepted.matchId)).toEqual(recent);
    }
    await client.default.post(`/matches/${accepted.matchId}/block`);
    expect((await discoverService.getProfiles(1000)).some((card) => card.id === String(sender.profile.id))).toBe(false);
    await service.logout();
    await service.login({ email: sender.email, password: sender.password });
    expect((await messagesService.getRecentMatches()).some((match) => String(match.id) === accepted.matchId)).toBe(false);
    expect((await discoverService.getProfiles(1000)).some((card) => card.id === String(recipient.profile.id))).toBe(false);
  } finally { await service.logout(); }
});

it("accepts and declines incoming requests through unchanged message helpers over HTTP", async () => {
  const sender = await registerMatchingAccount("RequestSender", "male");
  const otherSender = await registerMatchingAccount("RequestOtherSender", "male");
  const recipient = await registerMatchingAccount("RequestRecipient", "female");
  await service.login({ email: sender.email, password: sender.password });
  const toAccept = await discoverService.likeProfile(String(recipient.profile.id));
  await expect(messagesService.acceptMessageRequest(toAccept.matchId)).rejects.toMatchObject({ statusCode: 403 });
  await service.logout();
  await service.login({ email: otherSender.email, password: otherSender.password });
  const toDecline = await discoverService.likeProfile(String(recipient.profile.id));
  await service.logout();
  await service.login({ email: recipient.email, password: recipient.password });
  try {
    const requests = await messagesService.getMessageRequests();
    const pending = requests.find((match) => String(match.id) === toAccept.matchId);
    expect(pending).toMatchObject({ status: "pending", isPending: true, isAccepted: false,
      profile: { id: sender.profile.id }, matchedProfile: { id: recipient.profile.id } });
    expect(requests.find((match) => String(match.id) === toDecline.matchId)).toMatchObject({
      status: "pending", profile: { id: otherSender.profile.id }, matchedProfile: { id: recipient.profile.id },
    });
    await messagesService.acceptMessageRequest(toAccept.matchId);
    await messagesService.acceptMessageRequest(toAccept.matchId);
    await messagesService.declineMessageRequest(toDecline.matchId);
    await expect(messagesService.acceptMessageRequest(toDecline.matchId)).rejects.toMatchObject({ statusCode: 400 });
    const remaining = await messagesService.getMessageRequests();
    for (const result of [toAccept, toDecline]) expect(remaining.some((match) => String(match.id) === result.matchId)).toBe(false);
    const recent = await messagesService.getRecentMatches();
    expect(recent.find((match) => String(match.id) === toAccept.matchId)).toMatchObject({
      status: "accepted", isAccepted: true, matchScore: pending!.matchScore, matchedAt: expect.any(String),
      profile: { id: sender.profile.id }, matchedProfile: { id: recipient.profile.id },
    });
    expect(recent.some((match) => String(match.id) === toDecline.matchId)).toBe(false);
    await client.default.delete(`/matches/${toAccept.matchId}`);
    expect((await messagesService.getRecentMatches()).some((match) => String(match.id) === toAccept.matchId)).toBe(false);
    await expect(messagesService.acceptMessageRequest(toAccept.matchId)).rejects.toMatchObject({ statusCode: 404 });
  } finally { await service.logout(); }
});

it("sends and reads durable conversations through the unchanged mobile messaging helpers", async () => {
  const actor = await registerMatchingAccount("MessageActor", "male");
  const recipient = await registerMatchingAccount("MessageRecipient", "female");
  const intruder = await registerMatchingAccount("MessageIntruder", "female");
  await service.login({ email: actor.email, password: actor.password });
  try {
    const pending = await discoverService.likeProfile(String(recipient.profile.id));
    const matchId = pending.matchId;
    const input = { match_id: matchId, receiver_profile_id: String(recipient.profile.id), content: "Peace and joy today" };
    expect((await messagesService.getConversations()).some((row) => row.id === matchId)).toBe(false);
    expect(await messagesService.getConversationMessages(matchId)).toEqual({ success: true, messages: [] });

    const first = await messagesService.sendMessage(input);
    expect(first).toEqual({ success: true, message: {
      id: expect.any(Number), sender_profile_id: actor.profile.id, receiver_profile_id: recipient.profile.id,
      match_id: Number(matchId), content: input.content, message_type: "text", attachments: [],
      is_read: false, is_blocked: false, delivery_status: "sent", read_at: null, delivered_at: null,
      created_at: expect.any(String), updated_at: expect.any(String), deleted_at: null,
    }, data: { id: expect.any(Number), content: input.content, is_blocked: false, created_at: expect.any(String) } });
    expect(first.message.id).toBe(first.data.id);
    expect(first.message.created_at).toBe(first.data.created_at);
    // Identical intentional posts are not an idempotency key.
    const second = await messagesService.sendMessage(input);
    expect(second.data.id).not.toBe(first.data.id);
    const expected = [first, second].map((result) => ({ id: result.data.id, content: input.content,
      sender_id: actor.profile.id, receiver_id: recipient.profile.id, is_blocked: false,
      is_read: false, message_type: "text", created_at: result.data.created_at }));
    expect(await messagesService.getConversationMessages(matchId, 99, 1)).toEqual({ success: true, messages: expected });
    const outgoing = (await messagesService.getConversations()).find((row) => row.id === matchId);
    expect(outgoing).toMatchObject({ id: matchId, status: "pending", isPending: true, isAccepted: false,
      isDeclined: false, isBlocked: false, matchScore: expect.any(Number),
      profile: { id: actor.profile.id, firstName: "MessageActor" },
      matchedProfile: { id: recipient.profile.id, firstName: "MessageRecipient" },
      user: { id: String(recipient.profile.id), firstName: "MessageRecipient", lastName: "MatchingFixture",
        profileImage: null, isOnline: expect.any(Boolean) },
      content: input.content, lastMessage: input.content, timestamp: expect.any(String), unreadCount: 0, isToday: expect.any(Boolean),
      statusLabel: expect.any(String), message: null, matchedAt: null, createdAt: expect.any(String), updatedAt: expect.any(String),
    });
    expect((await client.default.get("/messages/conversations")).data).toEqual({ success: true, data: [outgoing] });

    for (const receiver of [intruder.profile.id, recipient.user.id, actor.profile.id]) {
      await expect(messagesService.sendMessage({ ...input, receiver_profile_id: String(receiver) })).rejects.toMatchObject({ statusCode: 422 });
    }
    // Use digits unaffected by the source's substitutions; known filter bypasses are preserved.
    for (const content of ["synthetic@example.invalid", "+22677788899", "contact", "appel"]) {
      await expect(messagesService.sendMessage({ ...input, content })).rejects.toMatchObject({ statusCode: 422 });
    }
    for (const message_type of ["image", "audio"] as const) {
      await expect(messagesService.sendMessage({ ...input, message_type })).rejects.toMatchObject({ statusCode: 422 });
    }
    await expect(messagesService.sendMessage({ ...input, attachments: ["synthetic-image.jpg"] })).rejects.toMatchObject({ statusCode: 422 });

    await service.logout();
    await service.login({ email: intruder.email, password: intruder.password });
    expect(await messagesService.getConversations()).toEqual([]);
    await expect(messagesService.getConversationMessages(matchId)).rejects.toMatchObject({ statusCode: 403 });
    await expect(messagesService.sendMessage(input)).rejects.toMatchObject({ statusCode: 422 });
    await service.logout();
    await service.login({ email: recipient.email, password: recipient.password });
    expect(await messagesService.getConversationMessages(matchId, 2, 1)).toEqual({ success: true, messages: expected });
    expect((await messagesService.getConversations()).find((row) => row.id === matchId)).toMatchObject({
      id: matchId, profile: { id: actor.profile.id }, matchedProfile: { id: recipient.profile.id },
      user: { id: String(actor.profile.id), firstName: "MessageActor" }, content: input.content, unreadCount: 2, isPending: true,
    });
    const reply = await messagesService.sendMessage({ ...input, receiver_profile_id: String(actor.profile.id), content: "A peaceful evening" });
    expected.push({ id: reply.data.id, content: reply.data.content, sender_id: recipient.profile.id,
      receiver_id: actor.profile.id, is_blocked: false, is_read: false, message_type: "text", created_at: reply.data.created_at });
    for (let index = 0; index < 3; index++) {
      const pendingReply = await messagesService.sendMessage({ ...input, receiver_profile_id: String(actor.profile.id), content: "A bright morning" });
      expected.push({ id: pendingReply.data.id, content: pendingReply.data.content, sender_id: recipient.profile.id,
        receiver_id: actor.profile.id, is_blocked: false, is_read: false, message_type: "text", created_at: pendingReply.data.created_at });
    }
    await messagesService.acceptMessageRequest(matchId);
    // Regular sends have no three-message quota or Premium gate. The mobile union lacks prayer/verse,
    // so exercise those wire values directly rather than changing or misrepresenting its source.
    for (const message_type of ["text", "prayer", "verse"] as const) {
      const response = await client.default.post("/messages", { ...input, receiver_profile_id: String(actor.profile.id),
        content: "May your day be bright", message_type });
      expect(response.status).toBe(201);
      const sent = response.data as MobileSendResult;
      expect(sent).toMatchObject({ success: true, message: { message_type, delivered_at: null, read_at: null },
        data: { id: expect.any(Number), content: "May your day be bright", is_blocked: false, created_at: expect.any(String) } });
      expected.push({ id: sent.data.id, content: sent.data.content, sender_id: recipient.profile.id,
        receiver_id: actor.profile.id, is_blocked: false, is_read: false, message_type, created_at: sent.data.created_at });
    }
    expect(await messagesService.getConversationMessages(matchId, 99, 1)).toEqual({ success: true, messages: expected });
    const [state] = await fixture.admin.execute(`SELECT id,is_read,read_at,delivered_at,delivery_status FROM messages
      WHERE match_id=? ORDER BY created_at,id`, [matchId]);
    expect(state).toHaveLength(expected.length);
    for (const row of state as Record<string, unknown>[]) expect(row).toMatchObject({
      is_read: 0, read_at: null, delivered_at: null, delivery_status: "sent",
    });
    const [events] = await fixture.admin.execute(`SELECT e.id,e.event_type,e.message_id,e.recipient_user_id,e.available_at,e.processed_at
      FROM message_events e JOIN messages m ON m.id=e.message_id WHERE m.match_id=? ORDER BY e.id`, [matchId]);
    expect(events).toHaveLength(expected.length * 3);
    for (const message of expected) {
      const queued = (events as Record<string, unknown>[]).filter((event) => Number(event.message_id) === message.id);
      expect(queued.map((event) => event.event_type).sort()).toEqual(["broadcast", "notification", "reminder"]);
      for (const event of queued) {
        expect(event.processed_at).toBeNull();
        expect(event.recipient_user_id === null ? null : Number(event.recipient_user_id)).toBe(event.event_type === "broadcast"
          ? null : message.receiver_id === actor.profile.id ? actor.user.id : recipient.user.id);
      }
    }
    await fixture.restart();
    expect(await messagesService.getConversationMessages(matchId)).toEqual({ success: true, messages: expected });
    const [persisted] = await fixture.admin.execute(`SELECT id,is_read,read_at,delivered_at,delivery_status FROM messages
      WHERE match_id=? ORDER BY created_at,id`, [matchId]);
    const [persistedEvents] = await fixture.admin.execute(`SELECT e.id,e.event_type,e.message_id,e.recipient_user_id,e.available_at,e.processed_at
      FROM message_events e JOIN messages m ON m.id=e.message_id WHERE m.match_id=? ORDER BY e.id`, [matchId]);
    expect(persisted).toEqual(state);
    expect(persistedEvents).toEqual(events);
    expect((await messagesService.getConversations()).find((row) => row.id === matchId)).toMatchObject({
      status: "accepted", isAccepted: true, isPending: false, content: expected.at(-1)!.content, unreadCount: 2,
    });
    const tokenBeforeDeletion = await client.tokenManager.getToken();
    await expect(client.default.delete("/auth/delete-account", { data: { password: recipient.password } })).rejects.toMatchObject({ statusCode: 503 });
    expect(await client.tokenManager.getToken()).toBe(tokenBeforeDeletion);
    expect((await profileService.getProfile()).id).toBe(recipient.profile.id);
    await client.default.post(`/matches/${matchId}/block`);
    await expect(messagesService.sendMessage({ ...input, receiver_profile_id: String(actor.profile.id) })).rejects.toMatchObject({ statusCode: 422 });
    expect(await messagesService.getConversationMessages(matchId)).toEqual({ success: true, messages: expected });
    await service.logout();
    await service.login({ email: actor.email, password: actor.password });
    await expect(messagesService.sendMessage(input)).rejects.toMatchObject({ statusCode: 422 });
    expect(await messagesService.getConversationMessages(matchId)).toEqual({ success: true, messages: expected });
    await client.default.delete(`/matches/${matchId}`);
    await expect(messagesService.getConversationMessages(matchId)).rejects.toMatchObject({ statusCode: 403 });
    expect((await messagesService.getConversations()).some((row) => row.id === matchId)).toBe(false);
    // This is service/HTTP coverage, not Expo/UI coverage: the audited screen compares auth user IDs with profile IDs.
  } finally { await service.logout(); }
});
