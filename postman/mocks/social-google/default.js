// Postman's mock runtime loads this handler as CommonJS, including in ESM repos.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const http = require("node:http");
http.createServer((req, res) => {
  res.setHeader("Content-Type", "application/json");
  if (req.headers.authorization || req.headers.cookie) {
    res.writeHead(400).end(JSON.stringify({ error: "JWKS requests must be public" }));
    return;
  }
  if (req.method !== "GET" || req.url !== "/oauth2/v3/certs") {
    res.writeHead(501).end(JSON.stringify({ error: "Outside the modeled JWKS surface" }));
    return;
  }
  const value = pm.globals.get("social_google_jwks");
  if (!value) { res.writeHead(503).end(JSON.stringify({ error: "Ephemeral public JWKS globals required" })); return; }
  res.end(typeof value === "string" ? value : JSON.stringify(value));
}).listen(process.env.PORT);
