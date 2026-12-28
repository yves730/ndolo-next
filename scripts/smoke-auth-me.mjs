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
import references from "../tests/fixtures/public-references.json" with { type: "json" };
import accounts from "../tests/fixtures/auth-me.json" with { type: "json" };
import schema from "../contracts/auth-me-response.schema.json" with { type: "json" };

nextEnv.loadEnvConfig(process.cwd());
const config = mysqlConfig();
if (config.database !== "ndolo_next_recipe" || !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
  throw new Error("HTTP smoke test requires the dedicated local recipe configuration");
}
const database = `ndolo_next_http_${process.pid}_${randomBytes(5).toString("hex")}`;
const secret = `synthetic-http-only-${randomBytes(16).toString("hex")}`;
const validate = addFormats(new Ajv2020({ strict: true, allErrors: true })).compile(schema);
const admin = await createConnection({ ...config, database: undefined });
let created = false;
let child;

try {
  await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
  created = true;
  await admin.query(`USE \`${database}\``);
  for (const sql of [...first, ...second]) await admin.query(sql);
  await admin.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
  for (const sql of [...references.data, ...accounts.data]) await admin.query(sql);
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
  const url = `${base}/api/v1/auth/me`;
  const call = (headers) => fetch(url, { headers, signal: AbortSignal.timeout(5000) });
  assert.equal((await call()).status, 401);
  const headers = { Authorization: `Bearer 101|${secret}` };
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
  console.log("HTTP auth/me: anonymous 401, valid synthetic token 200, complete private schema verified.");

  const [before] = await admin.query("SELECT last_used_at FROM personal_access_tokens WHERE id=101");
  await admin.query("RENAME TABLE settings TO unavailable_settings");
  try {
    const unavailable = await call(headers);
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { success: false, message: "Service temporarily unavailable" });
    const [after] = await admin.query("SELECT last_used_at FROM personal_access_tokens WHERE id=101");
    assert.deepEqual(after, before);
  } finally {
    await admin.query("RENAME TABLE unavailable_settings TO settings");
  }
  await admin.query("DELETE FROM personal_access_tokens WHERE id=101");
  assert.equal((await call(headers)).status, 401);
  console.log("HTTP auth/me: technical failure 503 without activity; revoked synthetic token 401.");
} finally {
  if (child && child.exitCode === null) {
    child.kill();
    await once(child, "exit", { signal: AbortSignal.timeout(5000) }).catch(() => {});
  }
  try {
    if (created) await admin.query(`DROP DATABASE \`${database}\``);
  } finally {
    await admin.end();
  }
}
