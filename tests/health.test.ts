import { describe, expect, it } from "vitest";
import { GET } from "@/app/api/health/route";

describe("GET /api/health", () => {
  it("returns the minimal liveness response", async () => {
    const response = GET();

    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toContain("application/json");
    expect(await response.json()).toEqual({ status: "ok" });
  });

  it("prevents a cached response from hiding an unavailable server", () => {
    expect(GET().headers.get("Cache-Control")).toBe("no-store");
  });
});
