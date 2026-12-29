import type { Connection } from "mysql2/promise";

export declare function createAuthHttpFixture(): Promise<{
  base: string;
  admin: Connection;
  database: string;
  email: string;
  password: string;
  oldToken: string;
  restart(): Promise<void>;
  close(): Promise<void>;
}>;
