import { createHash, randomBytes } from "node:crypto";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:net";
import { fileURLToPath } from "node:url";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import nextEnv from "@next/env";
import { createConnection } from "mysql2/promise";
import { mysqlConfig } from "./mysql-config.mjs";
import first from "../migrations/mysql/001-reference-pilot.json" with { type: "json" };
import second from "../migrations/mysql/002-auth-me.json" with { type: "json" };
import third from "../migrations/mysql/003-login-attempts.json" with { type: "json" };
import fourth from "../migrations/mysql/004-mobile-refresh-sessions.json" with { type: "json" };
import fifth from "../migrations/mysql/005-registration-otp.json" with { type: "json" };
import sixth from "../migrations/mysql/006-profile-personality-traits.json" with { type: "json" };
import seventh from "../migrations/mysql/007-profile-photos.json" with { type: "json" };
import eighth from "../migrations/mysql/008-password-recovery.json" with { type: "json" };
import ninth from "../migrations/mysql/009-account-deletion.json" with { type: "json" };
import tenth from "../migrations/mysql/010-social-auth.json" with { type: "json" };
import eleventh from "../migrations/mysql/011-matching.json" with { type: "json" };
import twelfth from "../migrations/mysql/012-messaging.json" with { type: "json" };
import references from "../tests/fixtures/public-references.json" with { type: "json" };
import accounts from "../tests/fixtures/auth-me.json" with { type: "json" };
import passwords from "../tests/fixtures/php-passwords.json" with { type: "json" };

export async function createAuthHttpFixture({ socialJwksOrigin } = {}) {
  if (socialJwksOrigin !== undefined) {
    const origin = new URL(socialJwksOrigin);
    if (origin.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(origin.hostname) ||
        origin.origin !== socialJwksOrigin || origin.username || origin.password) {
      throw new Error("Social JWKS fixture requires a loopback HTTP origin");
    }
  }
  const root = fileURLToPath(new URL("../", import.meta.url));
  // Next's cached initial environment must not overwrite a Vitest caller's configuration.
  const explicit = { ...process.env };
  try {
    nextEnv.loadEnvConfig(root, false, { info() {}, error() {} });
  } finally {
    Object.assign(process.env, explicit);
  }
  const config = mysqlConfig();
  if (config.database !== "ndolo_next_recipe" || !["127.0.0.1", "localhost", "::1"].includes(config.host)) {
    throw new Error("HTTP fixture requires the dedicated local recipe configuration");
  }
  const database = `ndolo_next_http_${process.pid}_${randomBytes(5).toString("hex")}`;
  const secret = `synthetic-http-only-${randomBytes(16).toString("hex")}`;
  let admin;
  let created = false;
  let schemaReady = false;
  let child;
  let closing;
  let base;
  let port;

  async function stopServer() {
    const running = child;
    if (!running) return;
    if (running.exitCode === null && running.signalCode === null && running.pid) {
      const exited = new Promise((resolve) => running.once("exit", resolve));
      running.kill();
      try {
        await Promise.race([exited, new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("Server shutdown timed out")), 5000);
          timer.unref();
          exited.then(() => clearTimeout(timer));
        })]);
      } catch {
        running.kill("SIGKILL");
        await Promise.race([exited, new Promise((_, reject) => {
          const timer = setTimeout(() => reject(new Error("Server shutdown failed")), 5000);
          timer.unref();
          exited.then(() => clearTimeout(timer));
        })]);
      }
    }
    child = undefined;
  }

  async function startServer() {
    let failed = false;
    const env = { ...process.env, NODE_ENV: "production", DB_DATABASE: database, APP_URL: base, ACCOUNT_DELETION_ENABLED: "true" };
    delete env.SOCIAL_JWKS_FIXTURE_ORIGIN;
    const imports = socialJwksOrigin === undefined ? [] : ["--import", new URL("../tests/support/social-fetch-preload.mjs", import.meta.url).href];
    if (socialJwksOrigin !== undefined) env.SOCIAL_JWKS_FIXTURE_ORIGIN = socialJwksOrigin;
    child = spawn(process.execPath, [...imports, "node_modules/next/dist/bin/next", "start", "--hostname", "127.0.0.1", "--port", String(port)], {
      cwd: root,
      stdio: "ignore",
      env,
    });
    child.on("error", () => { failed = true; });
    for (let attempt = 0; attempt < 80; attempt++) {
      if (failed || child.exitCode !== null || child.signalCode !== null) break;
      try {
        if ((await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(1000) })).status === 200) return;
      } catch { /* Wait for the production server to bind. */ }
      await new Promise((resolve) => setTimeout(resolve, 150));
    }
    throw new Error("Production server did not start; a successful caller build is required");
  }

  async function close() {
    if (!closing) closing = (async () => {
      let failed = false;
      try { await stopServer(); } catch { failed = true; }
      try {
        if (created && schemaReady) {
          const [rows] = await admin.query(`SELECT p.path,p.thumbnail_path FROM profile_photos p
            JOIN profiles f ON f.id=p.profile_id JOIN auth_registration_operations o ON o.user_id=f.user_id`);
          for (const row of rows) for (const path of [row.path, row.thumbnail_path]) {
            if (typeof path === "string" && /^profile-photos\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?:-thumb)?\.jpg$/.exec(path)?.[0] === path) {
              await rm(join(root, "var", "uploads", path), { force: true });
            }
          }
        }
      } catch { failed = true; }
      try {
        if (created) {
          await admin.query(`DROP DATABASE \`${database}\``);
          created = false;
        }
      } catch { failed = true; }
      try { if (admin) await admin.end(); } catch {
        failed = true;
        try { admin.destroy(); } catch { /* Continue with a sanitized cleanup error. */ }
      }
      if (failed) throw new Error("HTTP fixture cleanup failed");
    })();
    return closing;
  }

  try {
    admin = await createConnection({ ...config, database: undefined });
    await admin.query(`CREATE DATABASE \`${database}\` CHARACTER SET utf8mb4 COLLATE utf8mb4_bin`);
    created = true;
    await admin.query(`USE \`${database}\``);
    for (const sql of [...first, ...second, ...third, ...fourth, ...fifth, ...sixth, ...seventh, ...eighth, ...ninth, ...tenth, ...eleventh, ...twelfth]) await admin.query(sql);
    schemaReady = true;
    await admin.query("INSERT INTO professions (id,name) VALUES (42,'Architecte')");
    for (const sql of [...references.data, ...accounts.data]) await admin.query(sql);
    await admin.execute("UPDATE users SET password=? WHERE id=501", [passwords.fixtures[0].hash]);
    await admin.execute(`INSERT INTO personal_access_tokens
      (id,tokenable_type,tokenable_id,name,token,abilities,created_at)
      VALUES (101,?,501,'auth_token',?,'["*"]','2026-01-01 00:00:00')`,
    ["Modules\\Core\\Models\\User", createHash("sha256").update(secret).digest("hex")]);

    const listener = createServer();
    try {
      listener.listen(0, "127.0.0.1");
      await once(listener, "listening");
      port = listener.address().port;
    } finally {
      if (listener.listening) await new Promise((resolve, reject) => listener.close((error) => error ? reject(error) : resolve()));
    }
    base = `http://127.0.0.1:${port}`;
    await startServer();
    return {
      base, admin, database, email: "alice@example.invalid", password: passwords.fixtures[0].password,
      oldToken: `101|${secret}`,
      async restart() {
        if (closing) throw new Error("HTTP fixture is closed");
        try {
          await stopServer();
          await startServer();
        } catch {
          await close();
          throw new Error("HTTP fixture restart failed");
        }
      },
      close,
    };
  } catch {
    await close();
    // Driver errors may embed SQL parameters, credentials or connection details.
    throw new Error("HTTP fixture setup failed; check the local recipe configuration and production build");
  }
}
