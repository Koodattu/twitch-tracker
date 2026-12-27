import { expect, it, vi } from "vitest";
import { createCategoryArt } from "./category-art.js";

const answer = (available: string[]) => vi.fn<typeof fetch>(async (url) => new Response(null, available.some((name) => String(url).includes(`/${name}-`)) ? { status: 200 } : { status: 302, headers: { Location: "https://static-cdn.jtvnw.net/ttv-static/404_boxart-285x380.jpg" } }));

it("finds either box art name and remembers it", async () => {
  const request = answer(["10_IGDB", "20"]);
  const getArt = createCategoryArt(request);
  expect(await getArt("10")).toContain("/10_IGDB-");
  expect(await getArt("20")).toContain("/20-");
  expect(await getArt("20", "large")).toContain("/20-285x380.jpg");
  expect(request).toHaveBeenCalledTimes(3);
});

it("reports a missing picture instead of Twitch's placeholder", async () => {
  expect(await createCategoryArt(answer([]))("30")).toBeNull();
});

it("tries again after a connection failure", async () => {
  const request = answer(["40_IGDB"]);
  request.mockRejectedValueOnce(new Error("offline"));
  const getArt = createCategoryArt(request);
  expect(await getArt("40")).toBeNull();
  expect(await getArt("40")).toContain("/40_IGDB-");
});
