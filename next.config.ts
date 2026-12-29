import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  poweredByHeader: false,
  serverExternalPackages: ["bcrypt", "argon2", "better-sqlite3", "sharp", "twilio", "nodemailer"],
};

export default nextConfig;
