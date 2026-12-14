/**
 * Text shared from another app (e.g. the Amazon app) through the iOS Shortcut,
 * when there's no Safari page to run the capture script on. Usually a product
 * name plus a link, sometimes with boilerplate like "Check out this deal on Amazon".
 */

const URL_RE = /https?:\/\/[^\s<>"']+/i;
const SHORT_HOSTS = /^(a\.co|amzn\.to|amzn\.com|amzn\.eu|amzn\.asia)$/i;
const BOILERPLATE = /^(check (this|it) out|check out (this|the)\b.*|i found this\b.*|look what i found\b.*|.*\bon amazon[:!.]?)$/i;

/** Labels the Amazon app puts before the name, e.g. "Limited time deal: ", "Deal of the Day: ". */
const DEAL_LABEL = /^(?:(?:[\w'’-]+\s+){0,4}deals?|deal of the day|today'?s deals?|best seller)\s*:\s*/i;

export type SharedItem = { url?: string; title?: string };

/** Pulls the link and a likely product name out of shared text. */
export function parseSharedText(raw: string | undefined): SharedItem {
  if (!raw) return {};
  const text = raw.slice(0, 4000);
  const url = URL_RE.exec(text)?.[0]?.replace(/[).,!?]+$/, "");
  const lines = text
    .replace(new RegExp(URL_RE.source, "gi"), "\n")
    .split(/\n+/)
    .map((l) => l.replace(/\s+/g, " ").trim().replace(/^["“]|["”]$/g, "").replace(/[:\-–]\s*$/, "").trim())
    .filter((l) => l && !BOILERPLATE.test(l));
  let title = lines.sort((a, b) => b.length - a.length)[0];
  title = title?.replace(/^Amazon(\.[a-z.]+)?\s*:\s*/i, "").replace(DEAL_LABEL, "").slice(0, 200) || undefined;
  return { url: url && /^https?:\/\//.test(url) ? url : undefined, title };
}

/** The 10-character product ID in an Amazon product address, if any. */
export function amazonAsin(url: string): string | undefined {
  try {
    const u = new URL(url);
    if (!/(^|\.)amazon\.[a-z.]+$/i.test(u.hostname)) return undefined;
    return /\/(?:dp|gp\/product|gp\/aw\/d)\/([A-Z0-9]{10})(?:[/?]|$)/i.exec(u.pathname + "/")?.[1]?.toUpperCase();
  } catch {
    return undefined;
  }
}

/**
 * Follows an Amazon short link (a.co/d/…) one hop to the product address and
 * returns a clean amazon.com/dp/<ASIN> link. Only Amazon's own short-link hosts
 * are fetched, and only their redirect header is read, never a page body.
 * Anything else, or any failure, returns the link unchanged.
 */
export async function resolveShareUrl(
  url: string,
  fetcher: typeof fetch = fetch,
): Promise<{ url: string; asin?: string }> {
  let target = url;
  try {
    const u = new URL(url);
    if (u.protocol === "https:" && SHORT_HOSTS.test(u.hostname)) {
      const res = await fetcher(u.toString(), { method: "GET", redirect: "manual", signal: AbortSignal.timeout(4000) });
      const loc = res.headers.get("location");
      if (loc) target = new URL(loc, u).toString();
    }
  } catch {
    /* keep the short link */
  }
  const asin = amazonAsin(target);
  if (asin) return { url: `https://${new URL(target).hostname}/dp/${asin}`, asin };
  return { url: target === url ? url : target };
}
