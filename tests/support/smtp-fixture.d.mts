export type SmtpMessage = { from: string; to: string[]; raw: string; text: string };
export declare function createSmtpFixture(options?: {
  reject?: boolean | "data" | "recipient";
  hang?: boolean | "greeting" | "data";
  onData?: (message: SmtpMessage) => void;
}): Promise<{ host: string; port: number; messages: SmtpMessage[]; close(): Promise<void> }>;
