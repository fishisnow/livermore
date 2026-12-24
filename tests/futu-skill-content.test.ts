import { describe, expect, it } from "vitest";
import { fetchFutuSkillContent } from "../src/market/futu-skill-content.js";

describe("Futu skill content fetch", () => {
  it("rejects hosts and paths outside the public content API", async () => {
    await expect(fetchFutuSkillContent({ path: "/orders" })).rejects.toThrow(/news_search/);
    await expect(fetchFutuSkillContent({ path: "https://example.com/news_search" })).rejects.toThrow(/news_search/);
  });
});
