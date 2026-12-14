import { beforeEach, describe, expect, it } from "vitest";
import { lookupAmazonItem, pickPrice, resetAmazonTokenCache } from "../src/lib/amazon-api";

const cfg = { credentialId: "id", credentialSecret: "secret", partnerTag: "tag-20" };

// Shaped like the Creators API docs' GetItems response.
const item = {
  asin: "B0FRF3XGQ4",
  itemInfo: { title: { displayValue: "Divoom MiniToo Retro PC-Style Computer Speaker" } },
  images: { primary: { large: { url: "https://m.media-amazon.com/images/I/41abc.jpg", height: 500, width: 500 } } },
  offersV2: {
    listings: [
      { isBuyBoxWinner: false, type: "SUBSCRIBE_AND_SAVE", price: { money: { amount: 39.99, currency: "USD" } } },
      { isBuyBoxWinner: true, type: null, price: { money: { amount: 49.99, currency: "USD", displayAmount: "$49.99" } } },
    ],
  },
};

function fakeAmazon(getItems: () => Response) {
  const calls: { url: string; body: any; auth?: string }[] = [];
  const fetcher = (async (url: string, init: RequestInit) => {
    const body = JSON.parse(String(init.body));
    calls.push({ url, body, auth: (init.headers as Record<string, string>).authorization });
    if (url.endsWith("/auth/o2/token")) return Response.json({ access_token: "tok", token_type: "bearer", expires_in: 3600 });
    return getItems();
  }) as unknown as typeof fetch;
  return { fetcher, calls };
}

describe("Amazon Creators API lookup", () => {
  beforeEach(async () => resetAmazonTokenCache());

  it("gets a token, then reads title, buy-box price and picture", async () => {
    const { fetcher, calls } = fakeAmazon(() => Response.json({ itemsResult: { items: [item] } }));
    const got = await lookupAmazonItem("B0FRF3XGQ4", cfg, fetcher);
    expect(got).toEqual({
      title: "Divoom MiniToo Retro PC-Style Computer Speaker",
      priceCents: 4999,
      currency: "USD",
      image: "https://m.media-amazon.com/images/I/41abc.jpg",
    });
    expect(calls[0]!.url).toBe("https://api.amazon.com/auth/o2/token");
    expect(calls[0]!.body).toMatchObject({ grant_type: "client_credentials", client_id: "id", scope: "creatorsapi::default" });
    expect(calls[1]!.url).toBe("https://creatorsapi.amazon/catalog/v1/getItems");
    expect(calls[1]!.auth).toBe("Bearer tok");
    expect(calls[1]!.body).toMatchObject({ itemIds: ["B0FRF3XGQ4"], partnerTag: "tag-20", marketplace: "www.amazon.com" });

    // The token is reused for the next lookup.
    await lookupAmazonItem("B0FRF3XGQ4", cfg, fetcher);
    expect(calls.filter((c) => c.url.endsWith("/auth/o2/token"))).toHaveLength(1);
  });

  it("does nothing without credentials or a tag", async () => {
    const { fetcher, calls } = fakeAmazon(() => Response.json({}));
    expect(await lookupAmazonItem("B0FRF3XGQ4", { ...cfg, credentialSecret: undefined }, fetcher)).toBeNull();
    expect(await lookupAmazonItem("B0FRF3XGQ4", { ...cfg, partnerTag: undefined }, fetcher)).toBeNull();
    expect(calls).toHaveLength(0);
  });

  it("returns null on API errors and missing items", async () => {
    const denied = fakeAmazon(() => Response.json({ type: "AccessDeniedException", reason: "AssociateNotEligible" }, { status: 403 }));
    expect(await lookupAmazonItem("B0FRF3XGQ4", cfg, denied.fetcher)).toBeNull();
    await resetAmazonTokenCache(); // the 403 above pauses lookups
    const other = fakeAmazon(() => Response.json({ itemsResult: { items: [{ ...item, asin: "B000000000" }] } }));
    expect(await lookupAmazonItem("B0FRF3XGQ4", cfg, other.fetcher)).toBeNull();
  });

  it("pauses lookups after AssociateNotEligible instead of calling again", async () => {
    const notEligible = () => Response.json({ type: "AccessDeniedException", reason: "AssociateNotEligible" }, { status: 403 });
    const first = fakeAmazon(notEligible);
    expect(await lookupAmazonItem("B0FRF3XGQ4", cfg, first.fetcher)).toBeNull();
    const again = fakeAmazon(() => Response.json({ itemsResult: { items: [item] } }));
    expect(await lookupAmazonItem("B0FRF3XGQ4", cfg, again.fetcher)).toBeNull();
    expect(again.calls).toHaveLength(0);
    // Other errors don't pause lookups.
    await resetAmazonTokenCache();
    const throttled = fakeAmazon(() => Response.json({ type: "ThrottleException" }, { status: 429 }));
    await lookupAmazonItem("B0FRF3XGQ4", cfg, throttled.fetcher);
    const after = fakeAmazon(() => Response.json({ itemsResult: { items: [item] } }));
    expect((await lookupAmazonItem("B0FRF3XGQ4", cfg, after.fetcher))?.priceCents).toBe(4999);
  });

  it("only uses regular listings for the price", () => {
    expect(pickPrice([{ type: "LIGHTNING_DEAL", isBuyBoxWinner: true, price: { money: { amount: 10, currency: "USD" } } }])).toBeUndefined();
    expect(pickPrice([{ price: { money: { amount: 12.5, currency: "USD" } } }])).toEqual({ cents: 1250, currency: "USD" });
    expect(pickPrice(null)).toBeUndefined();
  });
});
