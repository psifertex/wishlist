import { describe, expect, it } from "vitest";
import { amazonAsin, parseSharedText, resolveShareUrl } from "../src/lib/share";

describe("shared text", () => {
  it("finds the link and the product name, skipping boilerplate", () => {
    expect(parseSharedText("Check out this deal on Amazon\n\nLodge Dutch Oven, 6 Quart\n\nhttps://a.co/d/abc123")).toEqual({
      url: "https://a.co/d/abc123",
      title: "Lodge Dutch Oven, 6 Quart",
    });
    expect(parseSharedText("Amazon.com: Hoax https://a.co/d/xyz.")).toEqual({ url: "https://a.co/d/xyz", title: "Hoax" });
    expect(parseSharedText("https://www.amazon.com/dp/B0DCBB2YTR")).toEqual({ url: "https://www.amazon.com/dp/B0DCBB2YTR", title: undefined });
    expect(parseSharedText(undefined)).toEqual({});
  });

  it("reads the Amazon app's copied link, without its deal label", () => {
    // As copied from the Amazon app (Share > Copy link), Dec 2026.
    const copied =
      "Limited time deal: Divoom MiniToo Retro PC-Style Computer Speaker, Pixel Screen with DIY Faces | Bluetooth & USB Audio https://a.co/d/0d5g1WGa\nhttps://a.co/d/0d5g1WGa";
    expect(parseSharedText(copied)).toEqual({
      url: "https://a.co/d/0d5g1WGa",
      title: "Divoom MiniToo Retro PC-Style Computer Speaker, Pixel Screen with DIY Faces | Bluetooth & USB Audio",
    });
    expect(parseSharedText("Deal of the Day: Hoax https://a.co/d/x").title).toBe("Hoax");
    expect(parseSharedText("Prime Big Deal Days deal: Hoax https://a.co/d/x").title).toBe("Hoax");
    // A colon in a real product name stays.
    expect(parseSharedText("Design for Hackers: Reverse Engineering Beauty https://a.co/d/x").title).toBe(
      "Design for Hackers: Reverse Engineering Beauty",
    );
  });

  it("reads ASINs only from Amazon hosts", () => {
    expect(amazonAsin("https://www.amazon.com/Anker-Laptop/dp/B0DCBB2YTR/ref=x")).toBe("B0DCBB2YTR");
    expect(amazonAsin("https://evil.example/dp/B0DCBB2YTR")).toBeUndefined();
  });

  it("follows Amazon short links one hop, and nothing else", async () => {
    const seen: string[] = [];
    const fake = (async (u: string) => {
      seen.push(u);
      return new Response(null, { status: 301, headers: { location: "https://www.amazon.com/dp/B00U1OCPWQ?ref_=cm_sw_r" } });
    }) as unknown as typeof fetch;
    expect(await resolveShareUrl("https://a.co/d/abc123", fake)).toEqual({ url: "https://www.amazon.com/dp/B00U1OCPWQ", asin: "B00U1OCPWQ" });
    expect(await resolveShareUrl("https://shop.example/p/1", fake)).toEqual({ url: "https://shop.example/p/1" });
    expect(seen).toEqual(["https://a.co/d/abc123"]);
  });

  it("keeps the short link when it can't be followed", async () => {
    const failing = (async () => { throw new Error("offline"); }) as unknown as typeof fetch;
    expect(await resolveShareUrl("https://a.co/d/abc123", failing)).toEqual({ url: "https://a.co/d/abc123" });
  });
});
