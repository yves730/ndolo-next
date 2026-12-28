import assert from "node:assert/strict";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import schema from "../contracts/auth-me-response.schema.json" with { type: "json" };
import profileSchema from "../contracts/profile-response.schema.json" with { type: "json" };
import openapi from "../contracts/openapi.json" with { type: "json" };
import { apiValidator } from "../tests/support/api-validator.mjs";
import { createAuthHttpFixture } from "./auth-http-fixture.mjs";

const validate = addFormats(new Ajv2020({ strict: true, allErrors: true })).compile(schema);
const validateLogin = apiValidator(openapi.paths["/api/v1/auth/login"].post.responses["200"].content["application/json"].schema);
const validateProfile = addFormats(new Ajv2020({ strict: true, allErrors: true }))
  .addSchema(schema, "auth-me-response.schema.json").compile(profileSchema);
const validateRefresh = apiValidator(openapi.paths["/api/v1/auth/refresh"].post.responses["200"].content["application/json"].schema);

const fixture = await createAuthHttpFixture();
const { base, admin, email, password, oldToken } = fixture;
const request = (path, options = {}) => fetch(`${base}/api/v1${path}`, { ...options, signal: AbortSignal.timeout(5000) });
const bearer = (token) => ({ Authorization: `Bearer ${token}` });
const call = (headers) => request("/auth/me", { headers });
const callLogin = (credential = password) => request("/auth/login", {
  method: "POST", headers: { "Content-Type": "application/json" },
  body: JSON.stringify({ email, password: credential }),
});
const refresh = (refreshToken, headers = {}) => request("/auth/refresh", {
  method: "POST", headers: { ...headers, "Content-Type": "application/json" },
  body: JSON.stringify({ refreshToken }),
});

try {
  assert.equal((await call()).status, 401);
  const [unmanaged] = await admin.query("SELECT COUNT(*) AS count FROM auth_refresh_sessions");
  assert.equal(Number(unmanaged[0].count), 0);
  const loggedIn = await callLogin();
  assert.equal(loggedIn.status, 200);
  const loginBody = await loggedIn.json();
  assert.ok(validateLogin(loginBody), "Login response must match OpenAPI");
  const initialToken = loginBody.data.token;
  const refreshToken = loginBody.data.refreshToken;
  assert.equal(typeof initialToken, "string");
  assert.equal(typeof refreshToken, "string");
  assert.ok(refreshToken.startsWith("r1."), "Login must issue a mobile refresh credential");
  assert.equal((await call(bearer(oldToken))).status, 401);
  let headers = bearer(initialToken);
  const response = await call(headers);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const body = await response.json();
  assert.ok(validate(body), "Me response must match its private schema");
  assert.equal(body.data.user.id, 501);
  assert.equal(body.data.profile.id, 801);
  const assertPrivate = (value) => {
    const serialized = JSON.stringify(value);
    for (const privateValue of [oldToken.split("|")[1], password, "SYNTHETIC_PASSWORD", "SYNTHETIC_OTP", "SYNTHETIC_PUSH", "syntheticsecret", "Bob Private"]) {
      assert.ok(!serialized.includes(privateValue), "Private fixture values must not leak");
    }
    assert.ok(!/"(?:password|hash|token|refreshToken)"\s*:/.test(serialized), "Private credential fields must not leak");
  };
  assertPrivate(body);
  console.log("HTTP login -> me: PHP bcrypt verified, previous token refused, private schema valid.");

  const callProfile = (accessHeaders = headers) => request("/profile", { headers: accessHeaders });
  let profileResponse = await callProfile();
  assert.equal(profileResponse.status, 200);
  let profileBody = await profileResponse.json();
  assert.ok(validateProfile(profileBody), "Profile response must match its schema");
  assertPrivate(profileBody);
  assert.equal(profileBody.data.profileImage, `${base}/profile-photos/main.jpg`);
  await fixture.restart();
  profileResponse = await callProfile();
  assert.equal(profileResponse.status, 200);
  profileBody = await profileResponse.json();
  assert.ok(validateProfile(profileBody), "Restored profile must match its schema");
  assert.equal(profileBody.data.id, 801);
  console.log("HTTP restoration: stored Bearer restores /profile after a real server restart, without cookies.");

  const sessionId = refreshToken.split(".")[1];
  const [familyBefore] = await admin.execute("SELECT expires_at FROM auth_refresh_sessions WHERE id=?", [sessionId]);
  assert.equal(familyBefore.length, 1);
  await admin.execute("UPDATE personal_access_tokens SET expires_at='2000-01-01 00:00:00' WHERE id=?", [initialToken.split("|")[0]]);
  assert.equal((await callProfile()).status, 401);
  const refreshed = await refresh(refreshToken);
  assert.equal(refreshed.status, 200);
  const refreshedBody = await refreshed.json();
  assert.ok(validateRefresh(refreshedBody), "Body-only refresh response must match OpenAPI");
  assert.equal(typeof refreshedBody.token, "string");
  assert.equal(refreshedBody.token_type, "Bearer");
  assert.ok(refreshedBody.refreshToken === refreshToken, "Refresh credential must be echoed without rotation");
  assert.ok(refreshedBody.token !== initialToken, "Refresh must issue a new access credential");
  headers = bearer(refreshedBody.token);
  assert.equal((await callProfile(bearer(initialToken))).status, 401);
  assert.equal((await callProfile()).status, 200);

  const completionOrder = [];
  await Promise.all(Array.from({ length: 3 }, async () => {
    const result = await refresh(refreshToken);
    assert.equal(result.status, 200);
    const payload = await result.json();
    assert.ok(validateRefresh(payload), "Concurrent refresh response must match OpenAPI");
    assert.ok(payload.refreshToken === refreshToken, "Concurrent refresh must echo the stable credential");
    completionOrder.push(payload.token);
  }));
  const siblings = [refreshedBody.token, ...completionOrder];
  assert.equal(new Set(siblings).size, 4);
  for (const access of siblings) assert.equal((await callProfile(bearer(access))).status, 200);
  // Keep the last completed response, as a client without single-flight would.
  headers = bearer(completionOrder.at(-1));
  const tokenId = completionOrder.at(-1).split("|")[0];
  const [familyAfter] = await admin.execute("SELECT expires_at FROM auth_refresh_sessions WHERE id=?", [sessionId]);
  assert.deepEqual(familyAfter, familyBefore, "Refresh must preserve the family's absolute deadline");
  assert.equal((await refresh(refreshedBody.token, headers)).status, 401);
  const mismatch = `${refreshToken.slice(0, -1)}${refreshToken.endsWith("0") ? "1" : "0"}`;
  assert.equal((await refresh(mismatch, headers)).status, 401);
  assert.equal((await callProfile()).status, 200);
  console.log("HTTP mobile refresh: expired access recovered without Bearer; stable refresh, absolute TTL and concurrent sibling access verified; invalid body cannot fall back to Bearer.");

  await admin.query("RENAME TABLE settings TO unavailable_settings");
  try {
    assert.equal((await callProfile()).status, 200);
    const [before] = await admin.execute("SELECT last_used_at FROM personal_access_tokens WHERE id=?", [tokenId]);
    const unavailable = await call(headers);
    assert.equal(unavailable.status, 503);
    assert.ok(JSON.stringify(await unavailable.json()) === JSON.stringify({ success: false, message: "Service temporarily unavailable" }), "Technical failure must return the safe response");
    const [after] = await admin.execute("SELECT last_used_at FROM personal_access_tokens WHERE id=?", [tokenId]);
    assert.deepEqual(after, before);
  } finally {
    await admin.query("RENAME TABLE unavailable_settings TO settings");
  }
  const loggedOut = await request("/auth/logout", { method: "POST", headers });
  assert.equal(loggedOut.status, 200);
  assert.ok(JSON.stringify(await loggedOut.json()) === JSON.stringify({ success: true, message: "D\u00e9connexion r\u00e9ussie" }), "Logout must return the expected success response");
  for (const access of [initialToken, ...siblings]) {
    assert.equal((await call(bearer(access))).status, 401);
    assert.equal((await callProfile(bearer(access))).status, 401);
  }
  assert.equal((await refresh(refreshToken)).status, 401);
  assert.equal((await refresh(refreshToken, headers)).status, 401);
  console.log("HTTP logout: all managed siblings and refresh replay refused; technical failure kept safe 503 without activity.");
  for (let attempt = 0; attempt < 4; attempt++) assert.equal((await callLogin("wrong-synthetic-password")).status, 401);
  const limited = await callLogin();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  console.log("HTTP login admission: one accepted plus four refused attempts produce 429 with Retry-After.");
} catch (error) {
  if (error instanceof assert.AssertionError) throw error;
  throw new Error("HTTP auth smoke failed; raw driver and response values suppressed");
} finally {
  await fixture.close();
}
