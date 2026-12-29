type Provider = "google" | "apple";
export type SocialJwksMode = "ok" | "failure" | "redirect" | "oversize" | "oversize-stream" | "malformed" | "hang" | "slow-body" | "too-many-keys" | "private-key" | "non-rsa";
export declare function createSocialJwksFixture(): Promise<{
  origin: string;
  requests: { path: string; authorization?: string }[];
  sign(provider: Provider, claims?: Record<string, unknown>): Promise<string>;
  rotate(provider: Provider): Promise<void>;
  setMode(mode: SocialJwksMode): void;
  close(): Promise<void>;
}>;
