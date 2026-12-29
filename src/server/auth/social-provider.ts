import "server-only";
import { createRemoteJWKSet, customFetch, decodeProtectedHeader, jwtVerify, type FetchImplementation } from "jose";
import { z } from "zod";

export type SocialProvider = "google" | "apple";
export type VerifiedSocialProof = {
  provider: SocialProvider;
  subject: string;
  email?: string;
  emailVerified: boolean;
  displayName?: string;
  nonce: string;
  issuedAt: number;
  expiresAt: number;
};

export class SocialProofError extends Error {
  readonly status = 401;
  constructor() { super("Invalid social proof"); }
}

export class SocialProviderUnavailableError extends Error {
  readonly status = 503;
  constructor() { super("Social provider unavailable"); }
}

const providers = {
  google: { env: "GOOGLE_CLIENT_IDS", issuer: ["https://accounts.google.com", "accounts.google.com"], jwksUrl: "https://www.googleapis.com/oauth2/v3/certs" },
  apple: { env: "APPLE_CLIENT_IDS", issuer: ["https://appleid.apple.com"], jwksUrl: "https://appleid.apple.com/auth/keys" },
} as const;
const printable = (value: unknown, min: number, max: number): value is string =>
  typeof value === "string" && value.length >= min && value.length <= max && /^[\x20-\x7e]+$/.test(value) && value.trim().length > 0;

export function getSocialProviderConfig(provider: SocialProvider) {
  if (provider !== "google" && provider !== "apple") throw new SocialProviderUnavailableError();
  const fixed = providers[provider];
  const raw = process.env[fixed.env];
  if (!raw || raw.length > 2569) throw new SocialProviderUnavailableError();
  const clientIds = raw.split(",").map((value) => value.trim());
  if (clientIds.length > 10 || clientIds.some((value) => !printable(value, 1, 255) || /\s/.test(value))) {
    throw new SocialProviderUnavailableError();
  }
  return { clientIds, issuer: [...fixed.issuer], jwksUrl: fixed.jwksUrl };
}

const boundedFetch: FetchImplementation = async (url, options) => {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const controller = new AbortController();
  try {
    if (url !== providers.google.jwksUrl && url !== providers.apple.jwksUrl) throw new Error();
    const work = async () => {
      const response = await fetch(url, {
        method: "GET", redirect: "manual", credentials: "omit",
        headers: { Accept: "application/json, application/jwk-set+json" },
        signal: AbortSignal.any([options.signal, controller.signal]),
      });
      reader = response.body?.getReader();
      if (response.status !== 200 || response.redirected || !reader || Number(response.headers.get("content-length")) > 65536) throw new Error();
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > 65536) throw new Error();
        chunks.push(value);
      }
      const jwks = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks, size)));
      if (!jwks || !Array.isArray(jwks.keys) || jwks.keys.length < 1 || jwks.keys.length > 16) throw new Error();
      for (const key of jwks.keys) {
        if (!key || key.kty !== "RSA" || typeof key.n !== "string" || typeof key.e !== "string" ||
          !/^[A-Za-z0-9_-]+$/.test(key.n) || !/^[A-Za-z0-9_-]+$/.test(key.e) ||
          !printable(key.kid, 1, 255) || (key.alg !== undefined && key.alg !== "RS256") ||
          (key.use !== undefined && key.use !== "sig") ||
          (key.key_ops !== undefined && (!Array.isArray(key.key_ops) || key.key_ops.length !== 1 || key.key_ops[0] !== "verify")) ||
          ["d", "p", "q", "dp", "dq", "qi", "oth", "k"].some((field) => Object.hasOwn(key, field))) throw new Error();
      }
      return Response.json(jwks);
    };
    return await Promise.race([work(), new Promise<never>((_, reject) => {
      timer = setTimeout(() => { controller.abort(); reject(new SocialProviderUnavailableError()); }, 5000);
    })]);
  } catch {
    throw new SocialProviderUnavailableError();
  } finally {
    clearTimeout(timer);
    controller.abort();
    if (reader) {
      void reader.cancel().catch(() => {});
      reader.releaseLock();
    }
  }
};

const keySets = new Map<SocialProvider, ReturnType<typeof createRemoteJWKSet>>();
const emailSchema = z.string().email().max(255);

export async function verifySocialIdToken(provider: SocialProvider, token: string, now = new Date()): Promise<VerifiedSocialProof> {
  const config = getSocialProviderConfig(provider);
  try {
    if (typeof token !== "string" || token.length > 16384 || !Number.isFinite(now.getTime())) throw new SocialProofError();
    const header = decodeProtectedHeader(token);
    if (header.alg !== "RS256" || !printable(header.kid, 1, 255) ||
      ["jku", "x5u", "crit", "b64"].some((field) => Object.hasOwn(header, field))) throw new SocialProofError();
    let keys = keySets.get(provider);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(config.jwksUrl), {
        [customFetch]: boundedFetch, timeoutDuration: 5000, cooldownDuration: 30000, cacheMaxAge: 600000,
      });
      keySets.set(provider, keys);
    }
    const { payload } = await jwtVerify(token, keys, {
      algorithms: ["RS256"], issuer: config.issuer, audience: config.clientIds,
      requiredClaims: ["exp", "iat", "sub", "nonce"], maxTokenAge: 600, clockTolerance: 0, currentDate: now,
    });
    if (!Number.isSafeInteger(payload.iat) || !Number.isSafeInteger(payload.exp) ||
      payload.exp! <= payload.iat! || !printable(payload.sub, 1, 255) || !printable(payload.nonce, 32, 256)) throw new SocialProofError();
    if (Array.isArray(payload.aud) && payload.aud.some((audience) => typeof audience !== "string" || !audience.trim())) throw new SocialProofError();
    if ((payload.azp !== undefined && (typeof payload.azp !== "string" || !config.clientIds.includes(payload.azp))) ||
      (Array.isArray(payload.aud) && payload.aud.length > 1 && payload.azp === undefined)) throw new SocialProofError();
    if (payload.email !== undefined && !emailSchema.safeParse(payload.email).success) throw new SocialProofError();
    if (payload.name !== undefined && (typeof payload.name !== "string" || !payload.name.trim() ||
      payload.name.length > 255 || /[\x00-\x1f\x7f]/.test(payload.name))) throw new SocialProofError();
    return {
      provider, subject: payload.sub,
      ...(payload.email === undefined ? {} : { email: payload.email as string }),
      emailVerified: payload.email_verified === true || payload.email_verified === "true",
      ...(payload.name === undefined ? {} : { displayName: payload.name as string }),
      nonce: payload.nonce, issuedAt: payload.iat!, expiresAt: payload.exp!,
    };
  } catch (error) {
    if (error instanceof SocialProviderUnavailableError) throw error;
    throw new SocialProofError();
  }
}
