/**
 * The project author's Amazon Associates tag, used unless the deployment sets
 * AMAZON_ASSOCIATE_TAG: to its own tag, or to "none" to add no tag. See README.
 */
export const DEFAULT_ASSOCIATE_TAG = "vect35-20";

/** The tag to use for this deployment, or undefined for none. */
export function associateTag(configured: string | undefined): string | undefined {
  const t = (configured ?? DEFAULT_ASSOCIATE_TAG).trim();
  return t && t.toLowerCase() !== "none" ? t : undefined;
}

/**
 * The Associates tag on outgoing store links. Applied only when a link is
 * shown, never to the stored URL. A tag belongs to one marketplace (a "-20"
 * tag is amazon.com), so other Amazon sites are left alone.
 */
export function outboundUrl(url: string, tag: string | undefined): string {
  if (!tag || !/^[\w-]{1,64}$/.test(tag)) return url;
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return url;
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") return url;
  if (!/^(www\.|smile\.)?amazon\.com$/i.test(u.hostname)) return url;
  u.searchParams.set("tag", tag);
  return u.toString();
}

/** Whether a link would carry the tag (decides if the disclosure is shown). */
export function isTagged(url: string | null | undefined, tag: string | undefined): boolean {
  return !!url && outboundUrl(url, tag) !== url;
}

/** Required by the Amazon Associates Program Operating Agreement wherever tagged links appear. */
export const ASSOCIATE_DISCLOSURE = "As an Amazon Associate I earn from qualifying purchases.";
