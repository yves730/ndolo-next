import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import assert from "node:assert/strict";
import nextEnv from "@next/env";
import { createConnection } from "mysql2/promise";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import { mysqlConfig } from "./mysql-config.mjs";
import first from "../migrations/mysql/001-reference-pilot.json" with { type: "json" };
import second from "../migrations/mysql/002-auth-me.json" with { type: "json" };
import third from "../migrations/mysql/003-login-attempts.json" with { type: "json" };
import references from "../tests/fixtures/public-references.json" with { type: "json" };
import accounts from "../tests/fixtures/auth-me.json" with { type: "json" };
import schema from "../contracts/auth-me-response.schema.json" with { type: "json" };
import profileSchema from "../contracts/profile-response.schema.json" with { type: "json" };
import passwords from "../tests/fixtures/php-passwords.json" with { type: "json" };
import openapi from "../contracts/openapi.json" with { type: "json" };

nextEnv.loadEnvConfig(process.cwd());
const config = mysqlConfig();
if (config.database !== "ndolo_next_recipe" || !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
  throw new Error("HTTP smoke test requires the dedicated local recipe configuration");
}
const database = `ndolo_next_http_${process.pid}_${randomBytes(5).toString("hex")}`;
const secret = `synthetic-http-only-${randomBytes(16).toString("hex")}`;
const validate = addFormats(new Ajv2020({ strict: true, allErrors: true })).compile(schema);
const validateLogin = addFormats(new Ajv2020({ strict: true, allErrors: true }))
  .addSchema(schema, "auth-me-response.schema.json")
  .compile(openapi.paths["/api/v1/auth/login"].post.responses["200"].content["application/json"].schema);
const validateProfile = addFormats(new Ajv2020({ strict: true, allErrors: true }))
  .addSchema(schema, "auth-me-response.schema.json").compile(profileSchema);
const validateRefresh = new Ajv2020({ strict: true }).compile(openapi.paths["/api/v1/auth/refresh"].post.responses["200"].content["application/json"].schema);
const admin = await createConnection({ ...config, database: undefined });
let created = false;
let child;

async function stopServer() {
  const running = child;
  child = undefined;
  if (running && running.exitCode === null && running.signalCode === null) {
    running.kill();
    await once(running, "exit", { signal: AbortSignal.timeout(5000) });
  }
}

try {
  await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${database}\``);
  for (const sql of [...first, ...second, ...third]) await admin.query(sql);
  await admin.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.data, ...accounts.data]) await admin.query(sql);
  await admin.execute("UPDATE users SET password=? WHERE id=501", [passwords.fixtures[0].hash]);
  await admin.execute(`INSERT INTO personal_access_tokens
    (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
    VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
    ["Modules\\Core\\Models\\User", createHash("sha256").update(secret).digest("hex")]);

  const listener = createServer();
  listener.listen(0, "127.0.0.1");
  await once(listener, "listening");
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
  const base = `http://127.0.0.1:${port}`;
  const startServer = async () => {
    child = spawn(process.execPath, ["node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
      stdio: "ignore",
      env: { ...process.env, DB_DATABASE: database, APP_URL: base },
    });
    let ready = false;
    for (let attempt = 0; attempt < 40; attempt++) {
      if (child.exitCode !== null) break;
      try {
        ready = (await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })).status === 200;
        if (ready) break;
      } catch { /* Wait for the local production server to bind. */ }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    assert.ok(ready, "Production server did not start; run npm run build first");
  };
  await startServer();
  const url = `${base}/api/v1/auth/me`;
  const call = (headers) => fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal((await call()).status, 401);
  const callLogin = (password = passwords.fixtures[0].password) => fetch(`${base}/api/v1/auth/login`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ email: "alice@example.invalid", password }), signal: AbortSignal.timeout(5000),
  });
  const loggedIn = await callLogin();
  const loginBody = await loggedIn.json();
  assert.equal(loggedIn.status, 200);
  assert.ok(validateLogin(loginBody), JSON.stringify(validateLogin.errors));
  let token = loginBody.data.token;
  let tokenId = token.split("|")[0];
  assert.equal((await call({ Authorization: `Bearer 101|${secret}` })).status, 401);
  let headers = { Authorization: `Bearer ${token}` };
  const response = await call(headers);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.ok(validate(body), JSON.stringify(validate.errors));
  assert.equal(body.data.user.id, 501);
  assert.equal(body.data.profile.id, 801);
  for (const privateValue of [secret, "SYNTHETIC_PASSWORD", "SYNTHETIC_OTP", "SYNTHETIC_PUSH", "syntheticsecret", "Bob Private"]) {
    assert.ok(!JSON.stringify(body).includes(privateValue));
  }
  console.log("HTTP login -> me: PHP bcrypt verified, opaque token issued, previous token refused, complete private schema valid.");

  const callProfile = () => fetch(`${base}/api/v1/profile`, { headers, signal: AbortSignal.timeout(5000) });
  let profileResponse = await callProfile();
  let profileBody = await profileResponse.json();
  assert.equal(profileResponse.status, 200);
  assert.ok(validateProfile(profileBody), JSON.stringify(validateProfile.errors));
  assert.equal(profileBody.data.profileImage, `${base}/profile-photos/main.jpg`);
  await stopServer();
  await startServer();
  profileResponse = await callProfile();
  profileBody = await profileResponse.json();
  assert.equal(profileResponse.status, 200);
  assert.ok(validateProfile(profileBody), JSON.stringify(validateProfile.errors));
  assert.equal(profileBody.data.id, 801);
  console.log("HTTP restoration: stored Bearer restores /profile after a real server restart, without cookies.");

  const refreshUrl = `${base}/api/v1/auth/refresh`;
  assert.equal((await fetch(refreshUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ refreshToken: token }) })).status, 401);
  const rotated = await fetch(refreshUrl, { method: "POST", headers, signal: AbortSignal.timeout(5000) });
  const rotation = await rotated.json();
  assert.equal(rotated.status, 200);
  assert.ok(validateRefresh(rotation), JSON.stringify(validateRefresh.errors));
  const previous = token;
  token = rotation.data.token;
  tokenId = token.split("|")[0];
  headers = { Authorization: `Bearer ${token}` };
  assert.equal((await call({ Authorization: `Bearer ${previous}` })).status, 401);
  assert.equal((await callProfile()).status, 200);
  console.log("HTTP rotation: valid Bearer replaced atomically; body-only refreshToken refused and old credential invalidated.");

  await admin.query("RENAME TABLE settings TO unavailable_settings");
  try {
    assert.equal((await callProfile()).status, 200);
    const [before] = await admin.execute("SELECT last_used_at FROM personal_access_tokens WHERE id=?", [tokenId]);
    const unavailable = await call(headers);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { success: false, message: "Service temporarily unavailable" });
    const [after] = await admin.execute("SELECT last_used_at FROM personal_access_tokens WHERE id=?", [tokenId]);
    assert.deepEqual(after, before);
  } finally {
    await admin.query("RENAME TABLE unavailable_settings TO settings");
  }
  const loggedOut = await fetch(`${base}/api/v1/auth/logout`, { method: "POST", headers, signal: AbortSignal.timeout(5000) });
  assert.equal(loggedOut.status, 200);
  assert.deepEqual(await loggedOut.json(), { success: true, message: "D\u00e9connexion r\u00e9ussie" });
  assert.equal((await call(headers)).status, 401);
  console.log("HTTP logout -> me: current token deleted, replay 401; technical failure kept the safe 503 without activity.");
  for (let attempt = 0; attempt < 4; attempt++) assert.equal((await callLogin("wrong-synthetic-password")).status, 401);
  const limited = await callLogin();
  assert.equal(limited.status, 429);
  assert.ok(Number(limited.headers.get("retry-after")) > 0);
  console.log("HTTP login admission: shared account limit 429 with Retry-After.");
} finally {
  try {
    await stopServer();
  } finally {
    try {
      if (created) await admin.query(`DROP DATABASE \`${database}\``);
    } finally {
      await admin.end();
    }
  }
}
