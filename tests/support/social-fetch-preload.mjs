// Loaded only by the controlled HTTP test child's node --import argument.
const origin = process.env.SOCIAL_JWKS_FIXTURE_ORIGIN;
const parsed = new URL(origin ?? "invalid:");
if (parsed.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(parsed.hostname) ||
    parsed.origin !== origin || parsed.username || parsed.password) {
  throw new Error("Social JWKS fixture requires a loopback HTTP origin");
}

const destinations = new Map([
  ["https://www.googleapis.com/oauth2/v3/certs", `${origin}/google/oauth2/v3/certs`],
  ["https://appleid.apple.com/auth/keys", `${origin}/apple/auth/keys`],
]);
const originalFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const source = input instanceof Request ? input.url : String(input);
  const destination = destinations.get(source);
  const url = new URL(source);
  if (!destination && (url.protocol !== "http:" ||
      !["127.0.0.1", "localhost", "[::1]"].includes(url.hostname) || url.username || url.password)) {
    throw new Error("External fetch refused by social HTTP fixture");
  }
  const request = new Request(input, init);
  if (!destination) return originalFetch(request, { redirect: "manual" });
  if (request.method !== "GET") throw new Error("Social JWKS fixture only accepts GET");
  const headers = new Headers(request.headers);
  for (const name of ["authorization", "proxy-authorization", "cookie"]) headers.delete(name);
  return originalFetch(destination, {
    method: "GET", headers, signal: request.signal, credentials: "omit", redirect: "manual",
  });
};
