export function mysqlConfig(env = process.env) {
  if (env.DB_CONNECTION !== "mysql") {
    throw new Error("DB_CONNECTION must be mysql.");
  }
  if (env.DB_URL !== undefined) {
    throw new Error("DB_URL is not supported.");
  }
  if (!env.DB_DATABASE || /[^A-Za-z0-9_]/.test(env.DB_DATABASE)) {
    throw new Error("DB_DATABASE must be a nonempty alphanumeric/underscore identifier.");
  }
  const portText = env.DB_PORT ?? "3306";
  if (!portText || /[^0-9]/.test(portText) || Number(portText) < 1 || Number(portText) > 65535) {
    throw new Error("DB_PORT must be an integer between 1 and 65535.");
  }
  return {
    database: env.DB_DATABASE,
    host: env.DB_HOST ?? "127.0.0.1",
    port: Number(portText),
    user: env.DB_USERNAME ?? "root",
    password: env.DB_PASSWORD ?? "",
    supportBigNumbers: true,
    bigNumberStrings: true,
    dateStrings: true,
    timezone: "Z",
    charset: "utf8mb4",
    multipleStatements: false,
    flags: ["FOUND_ROWS"],
  };
}
