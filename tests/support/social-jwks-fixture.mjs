import { createServer } from "node:http";
import { exportJWK, generateKeyPair, SignJWT } from "jose";

export async function createSocialJwksFixture() {
  const requests = [];
  const keys = {};
  let mode = "ok";
  let revision = 0;
  async function rotate(provider) {
    if (provider !== "google" && provider !== "apple") throw new Error("Unknown fixture provider");
    const pair = await generateKeyPair("RS256");
    keys[provider] = { ...pair, jwk: { ...await exportJWK(pair.publicKey), kid: `${provider}-${++revision}`, alg: "RS256", use: "sig" } };
  }
  await Promise.all([rotate("google"), rotate("apple")]);
  const server = createServer((request, response) => {
    requests.push({ path: request.url, ...(request.headers.authorization === undefined ? {} : { authorization: request.headers.authorization }) });
    const provider = request.url === "/google/oauth2/v3/certs" ? "google" : request.url === "/apple/auth/keys" ? "apple" : undefined;
    if (!provider) { response.writeHead(404).end(); return; }
    if (mode === "failure") { response.writeHead(503).end("Fixture unavailable"); return; }
    if (mode === "redirect") { response.writeHead(302, { Location: "/unexpected-redirect" }).end(); return; }
    if (mode === "hang") return;
    response.setHeader("Content-Type", "application/json");
    if (mode === "oversize") { response.end(" ".repeat(65537)); return; }
    if (mode === "oversize-stream") { response.write(" ".repeat(32768)); response.end(" ".repeat(32769)); return; }
    if (mode === "malformed") { response.end("{"); return; }
    if (mode === "slow-body") { response.write("{"); return; }
    let publicKeys = [keys[provider].jwk];
    if (mode === "too-many-keys") publicKeys = Array.from({ length: 17 }, (_, i) => ({ ...keys[provider].jwk, kid: `key-${i}` }));
    if (mode === "private-key") publicKeys = [{ ...keys[provider].jwk, d: "not-public" }];
    if (mode === "non-rsa") publicKeys = [{ kty: "oct", kid: keys[provider].jwk.kid, k: "secret" }];
    response.end(JSON.stringify({ keys: publicKeys }));
  });
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve); });
  const origin = `http://127.0.0.1:${server.address().port}`;
  return {
    origin, requests, rotate,
    setMode(value) { mode = value; },
    async sign(provider, claims = {}) {
      if (provider !== "google" && provider !== "apple") throw new Error("Unknown fixture provider");
      const now = Math.floor(Date.now() / 1000);
      const payload = {
        iss: provider === "google" ? "https://accounts.google.com" : "https://appleid.apple.com",
        aud: provider === "google" ? "google-client.apps.googleusercontent.com" : "com.ndolo.fixture",
        sub: `${provider}-fixture-subject`, iat: now, exp: now + 300,
        email: `${provider}@example.invalid`, email_verified: true, name: "Fixture User",
        ...claims,
      };
      // Undefined explicitly removes a default claim, useful for required-claim tests.
      return new SignJWT(payload).setProtectedHeader({ alg: "RS256", kid: keys[provider].jwk.kid }).sign(keys[provider].privateKey);
    },
    async close() {
      await new Promise((resolve, reject) => {
        server.close((error) => error ? reject(error) : resolve());
        server.closeAllConnections();
      });
    },
  };
}
