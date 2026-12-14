/**
 * Amazon Creators API (the Associates product API that replaced PA-API 5):
 * looks up an item's title, price and main picture by ASIN. Used when the
 * store page itself couldn't be read, e.g. a link copied from the Amazon app.
 *
 * Needs AMAZON_CREDENTIAL_ID and AMAZON_CREDENTIAL_SECRET from Associates
 * Central, and an Associates tag from the same account. Without them, or on
 * any error, lookups return null and the add form just asks for the price.
 *
 * Docs: https://affiliate-program.amazon.com/creatorsapi/docs/en-us/
 */

export type AmazonItem = { title?: string; priceCents?: number; currency?: string; image?: string };

export type AmazonApiConfig = {
  credentialId?: string;
  credentialSecret?: string;
  /** "3.1" (North America, default), "3.2" (Europe) or "3.3" (Far East): picks the token endpoint. */
  credentialVersion?: string;
  partnerTag?: string;
};

const TOKEN_HOSTS: Record<string, string> = { "3.1": "api.amazon.com", "3.2": "api.amazon.co.uk", "3.3": "api.amazon.co.jp" };
const GET_ITEMS = "https://creatorsapi.amazon/catalog/v1/getItems";

// Tokens last an hour; reuse one per Worker instance until a minute before it expires.
let cached: { key: string; token: string; expires: number } | undefined;

async function token(cfg: Required<Pick<AmazonApiConfig, "credentialId" | "credentialSecret">> & AmazonApiConfig, fetcher: typeof fetch) {
  const key = cfg.credentialId;
  if (cached && cached.key === key && cached.expires > Date.now()) return cached.token;
  const host = TOKEN_HOSTS[cfg.credentialVersion ?? "3.1"] ?? TOKEN_HOSTS["3.1"];
  const res = await fetcher(`https://${host}/auth/o2/token`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      grant_type: "client_credentials",
      client_id: cfg.credentialId,
      client_secret: cfg.credentialSecret,
      scope: "creatorsapi::default",
    }),
    signal: AbortSignal.timeout(5000),
  });
  if (!res.ok) {
    console.log("amazon-api", "token", res.status);
    return undefined;
  }
  const body = (await res.json()) as { access_token?: string; expires_in?: number };
  if (!body.access_token) return undefined;
  cached = { key, token: body.access_token, expires: Date.now() + Math.max(60, (body.expires_in ?? 3600) - 60) * 1000 };
  return body.access_token;
}

type Listing = {
  isBuyBoxWinner?: boolean;
  type?: string | null;
  price?: { money?: { amount?: number; currency?: string } };
};

/** The regular buy-box offer: not a lightning deal or Subscribe & Save listing. */
export function pickPrice(listings: Listing[] | null | undefined): { cents: number; currency?: string } | undefined {
  const regular = (listings ?? []).filter((l) => !l.type && typeof l.price?.money?.amount === "number" && l.price.money.amount > 0);
  const l = regular.find((x) => x.isBuyBoxWinner) ?? regular[0];
  const amount = l?.price?.money?.amount;
  if (amount == null) return undefined;
  const cents = Math.round(amount * 100);
  const currency = l?.price?.money?.currency;
  return { cents, currency: currency && /^[A-Z]{3}$/.test(currency) ? currency : undefined };
}

/** Looks up one amazon.com item. Returns null when not configured or on any failure. */
export async function lookupAmazonItem(asin: string, cfg: AmazonApiConfig, fetcher: typeof fetch = fetch): Promise<AmazonItem | null> {
  const { credentialId, credentialSecret, partnerTag } = cfg;
  if (!credentialId || !credentialSecret || !partnerTag || !/^[A-Z0-9]{10}$/.test(asin)) return null;
  try {
    const bearer = await token({ ...cfg, credentialId, credentialSecret }, fetcher);
    if (!bearer) return null;
    const res = await fetcher(GET_ITEMS, {
      method: "POST",
      headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json", "x-marketplace": "www.amazon.com" },
      body: JSON.stringify({
        itemIds: [asin],
        itemIdType: "ASIN",
        marketplace: "www.amazon.com",
        partnerTag,
        resources: ["itemInfo.title", "images.primary.large", "offersV2.listings.price", "offersV2.listings.isBuyBoxWinner", "offersV2.listings.type"],
      }),
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 401) cached = undefined;
    if (!res.ok) {
      const err = (await res.json().catch(() => ({}))) as { type?: string; reason?: string };
      console.log("amazon-api", "getItems", res.status, err.type ?? "", err.reason ?? "");
      return null;
    }
    const body = (await res.json()) as Record<string, { items?: unknown[] } | undefined>;
    const items = (body.itemsResult ?? body.itemResults)?.items ?? [];
    const item = (items as Array<Record<string, any>>).find((x) => x?.asin === asin);
    if (!item) return null;
    const title = typeof item.itemInfo?.title?.displayValue === "string" ? item.itemInfo.title.displayValue.trim().slice(0, 200) : undefined;
    const image = item.images?.primary?.large?.url;
    const price = pickPrice(item.offersV2?.listings);
    return {
      title: title || undefined,
      image: typeof image === "string" && image.startsWith("https://") ? image : undefined,
      priceCents: price?.cents,
      currency: price?.currency,
    };
  } catch (e) {
    console.log("amazon-api", "error", e instanceof Error ? e.name : "unknown");
    return null;
  }
}

/** For tests: forget the cached token. */
export function resetAmazonTokenCache() {
  cached = undefined;
}
