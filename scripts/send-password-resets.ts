import nextEnv from "@next/env";
import { mysqlConfig } from "./mysql-config.mjs";

async function main() {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === "--help") {
    console.log("Usage: node --conditions=react-server --import=tsx scripts/send-password-resets.ts [--limit=1..1000]. Local ndolo_next_recipe database and loopback SMTP only; production is blocked.");
    return;
  }
  if (args.length > 1 || (args.length === 1 && !/^--limit=[0-9]{1,4}$/.test(args[0]))) throw new Error();
  const limit = args.length ? Number(args[0].slice(8)) : 20;
  if (limit < 1 || limit > 1000) throw new Error();
  const explicit = { ...process.env };
  try { nextEnv.loadEnvConfig(process.cwd(), false, { info() {}, error() {} }); }
  finally { Object.assign(process.env, explicit); }
  if (process.env.NODE_ENV === "production") throw new Error();
  const config = mysqlConfig();
  if (!["127.0.0.1", "localhost", "::1"].includes(config.host) || config.database !== "ndolo_next_recipe" ||
    !["127.0.0.1", "localhost", "::1"].includes(process.env.MAIL_HOST ?? "")) throw new Error();
  const { deliverPasswordResetMail } = await import("../src/server/auth/password-mail");
  console.log(JSON.stringify(await deliverPasswordResetMail({ limit })));
}

main().catch(() => {
  console.error("Password mail delivery unavailable; check local recipe configuration and migration 008.");
  process.exitCode = 1;
});
