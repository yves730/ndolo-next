import type { ConnectionOptions } from "mysql2/promise";

export declare function mysqlConfig(env?: NodeJS.ProcessEnv): ConnectionOptions & {
  database: string;
  host: string;
  port: number;
};
