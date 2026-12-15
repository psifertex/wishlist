import { and, asc, eq, isNull } from "drizzle-orm";
import { Hono, type Context } from "hono";
import { getCookie, setCookie } from "hono/cookie";
import { getDb } from "../db";
import { claims, hostnames, items, listItems, lists, LIST_LAYOUTS, people, type List, type ListLayout, type Person } from "../db/schema";
import type { AppEnv, Viewer } from "../env";
import { optionalViewer } from "../lib/auth";
import { newId, newToken, sha256Hex } from "../lib/ids";
import { ASSOCIATE_DISCLOSURE, associateTag, isTagged, outboundUrl } from "../lib/affiliate";
import { imageUrl } from "../lib/images";
import { claimedQuantity, insertClaimIfAvailable, isOwnerView, listItemViews, myOtherClaims, targetList, type ItemView } from "../lib/lists";
import { clientIp, consumeBudget, isRateLimited } from "../lib/limits";
import { formatCents } from "../lib/money";
import { formatEventDate, localDate } from "../lib/time";
import { BUYER_OK_COOKIE, checkBuyerOk, signBuyerOk, turnstileEnabled, verifyTurnstile } from "../lib/turnstile";
import { Flash, Layout, Message } from "../views/layout";
import { mainUrl, safeBack, tooMany } from "./util";

const BUYER_COOKIE = "wl_buyer";
const NAME_COOKIE = "wl_name";
const LAYOUT_COOKIE = "wl_layout";
const YEAR_S = 365 * 24 * 60 * 60;

export const publicRoutes = new Hono<AppEnv>();

/** Login cookies only exist on the main host, so person hostnames are always anonymous. */
async function viewerFor(c: Context<AppEnv>): Promise<Viewer | null> {
  return c.get("site").kind === "main" ? optionalViewer(c) : null;
}

function listPath(c: Context<AppEnv>, person: Person, list: List): string {
  return c.get("site").kind === "person" ? `/${list.slug}` : `/${person.slug}/${list.slug}`;
}

function isLayout(v: string | undefined): v is ListLayout {
  return (LIST_LAYOUTS as readonly string[]).includes(v ?? "");
}

/** A visitor's own choice (?layout=, remembered in a cookie) wins over the owner's default for the list. */
function chooseLayout(c: Context<AppEnv>, list: List): ListLayout {
  const asked = c.req.query("layout");
  if (isLayout(asked)) {
    setCookie(c, LAYOUT_COOKIE, asked, { ...cookieOpts(c), httpOnly: false });
    return asked;
  }
  const saved = getCookie(c, LAYOUT_COOKIE);
  return isLayout(saved) ? saved : list.layout;
}

const LAYOUT_LABELS: Record<ListLayout, string> = { list: "List", grid: "Grid", compact: "Compact" };

function LayoutIcon({ layout }: { layout: ListLayout }) {
  const d = {
    list: "M3 4h4v4H3zM9 5h8v2H9zM3 12h4v4H3zM9 13h8v2H9z",
    grid: "M3 3h6v6H3zM11 3h6v6h-6zM3 11h6v6H3zM11 11h6v6h-6z",
    compact: "M3 4h14v2H3zM3 9h14v2H3zM3 14h14v2H3z",
  }[layout];
  return (
    <svg viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

function cookieOpts(c: Context<AppEnv>) {
  return { path: "/", httpOnly: true, sameSite: "Lax" as const, secure: new URL(c.req.url).protocol === "https:", maxAge: YEAR_S };
}

publicRoutes.get("/", async (c) => {
  const site = c.get("site");
  if (site.kind === "person") return renderPersonList(c, site.person, null);
  const viewer = await optionalViewer(c);
  if (viewer) return c.redirect("/app");
  if (await isRateLimited(c.env.RL_PUBLIC, `page:${clientIp(c)}`)) return tooMany(c);
  const db = getDb(c.env.DB);
  const [rows, hosts] = await Promise.all([
    db
      .select({ person: people, list: lists })
      .from(lists)
      .innerJoin(people, eq(people.id, lists.personId))
      .where(and(isNull(lists.archivedAt), eq(lists.unlisted, false)))
      .orderBy(asc(people.displayName), asc(lists.createdAt))
      .all(),
    db.select().from(hostnames).all(),
  ]);
  // A person with their own hostname gets links there; everyone else on this host.
  const u = new URL(c.req.url);
  const port = u.port && c.env.ENVIRONMENT === "development" ? `:${u.port}` : "";
  const hostFor = new Map(hosts.map((h) => [h.personId, `${u.protocol}//${h.hostname}${port}`]));
  const href = (person: Person, list: List) =>
    hostFor.has(person.id) ? `${hostFor.get(person.id)}/${list.slug}` : `/${person.slug}/${list.slug}`;
  const byPerson = new Map<string, { person: Person; lists: List[] }>();
  for (const r of rows) {
    const g = byPerson.get(r.person.id) ?? { person: r.person, lists: [] };
    g.lists.push(r.list);
    byPerson.set(r.person.id, g);
  }

  return c.html(
    <Layout title="Family wishlists">
      <h1>Family wishlists</h1>
      <div class="banner hero-banner">
        <p>Want to add to or manage your own list?</p>
        <a class="btn primary" href="/app">
          Log in
        </a>
      </div>
      {byPerson.size === 0 ? (
        <p class="empty">
          <span class="big">🎁</span>
          No lists yet.
        </p>
      ) : (
        [...byPerson.values()].map(({ person, lists: ls }) => (
          <section class="card">
            <h2>{person.displayName}</h2>
            <ul class="listrows">
              {ls.map((l) => (
                <li>
                  <a href={href(person, l)}>
                    <span class="name">{l.name}</span>
                    {l.eventDate && <span class="when">{formatEventDate(l.eventDate)}</span>}
                    <span class="chev" aria-hidden="true">
                      ›
                    </span>
                  </a>
                </li>
              ))}
            </ul>
          </section>
        ))
      )}
    </Layout>,
  );
});

publicRoutes.get("/img/:key{.+}", async (c) => {
  const obj = await c.env.IMAGES?.get(c.req.param("key"));
  if (!obj) return c.notFound();
  const headers = new Headers();
  obj.writeHttpMetadata(headers);
  headers.set("etag", obj.httpEtag);
  return new Response(obj.body, { headers });
});

publicRoutes.post("/api/buying", async (c) => {
  const form = await c.req.parseBody();
  const back = safeBack(String(form.back ?? "/"));
  if (await isRateLimited(c.env.RL_CLAIM, `buying:${clientIp(c)}`)) return tooMany(c);
  const ok = await verifyTurnstile(c.env, String(form["cf-turnstile-response"] ?? ""), clientIp(c));
  if (!ok) return c.redirect(back);
  setCookie(c, BUYER_OK_COOKIE, await signBuyerOk(c.env), { ...cookieOpts(c), maxAge: 24 * 60 * 60 });
  return c.redirect(back);
});

publicRoutes.post("/api/claim", async (c) => {
  if (await isRateLimited(c.env.RL_CLAIM, `claim:${clientIp(c)}`)) return tooMany(c);
  const form = await c.req.parseBody();
  const back = safeBack(String(form.back ?? "/"));
  const fail = (msg: string) => c.redirect(`${withParam(back, "err", msg)}`);
  if (!(await checkBuyerOk(c.env, getCookie(c, BUYER_OK_COOKIE)))) return c.redirect(back);

  const buyerName = String(form.name ?? "").trim().slice(0, 60);
  const quantity = Math.max(1, Math.min(99, Number.parseInt(String(form.quantity ?? "1"), 10) || 1));
  if (!buyerName) return fail("Please enter your name so others know who's getting it.");

  const db = getDb(c.env.DB);
  const listId = String(form.list ?? "");
  const itemId = String(form.item ?? "");
  const row = await db
    .select({ item: items, list: lists })
    .from(listItems)
    .innerJoin(items, eq(items.id, listItems.itemId))
    .innerJoin(lists, eq(lists.id, listItems.listId))
    .where(and(eq(listItems.listId, listId), eq(listItems.itemId, itemId)))
    .get();
  if (!row || row.list.archivedAt || row.item.receivedAt || row.item.ownerHiddenAt) {
    return fail("That item isn't available any more.");
  }
  const site = c.get("site");
  if (site.kind === "person" && site.person.id !== row.list.personId) return fail("That item isn't on this list.");
  const viewer = await viewerFor(c);
  if (viewer && viewer.person.id === row.list.personId) return fail("You can't claim items on your own list.");

  if ((await claimedQuantity(db, itemId)) >= row.item.quantity) return fail("Someone else is already getting that one.");
  if (!(await consumeBudget(c.env.DB, "claim"))) return fail("Too many claims today; please try again tomorrow.");

  let token = getCookie(c, BUYER_COOKIE);
  if (!token || token.length < 20) {
    token = newToken();
    setCookie(c, BUYER_COOKIE, token, cookieOpts(c));
  }
  setCookie(c, NAME_COOKIE, encodeURIComponent(buyerName), { ...cookieOpts(c), httpOnly: false });
  const inserted = await insertClaimIfAvailable(c.env.DB, {
    id: newId(),
    itemId,
    listId,
    quantity,
    buyerName,
    buyerPersonId: viewer?.person.id ?? null,
    anonTokenHash: await sha256Hex(token),
    createdAt: Date.now(),
  });
  if (!inserted) return fail("Someone else just claimed that one.");
  return c.redirect(`${back}#item-${itemId}`);
});

publicRoutes.post("/api/claim/:id/undo", async (c) => {
  if (await isRateLimited(c.env.RL_CLAIM, `claim:${clientIp(c)}`)) return tooMany(c);
  const form = await c.req.parseBody();
  const back = safeBack(String(form.back ?? "/"));
  const db = getDb(c.env.DB);
  const claim = await db.select().from(claims).where(eq(claims.id, c.req.param("id"))).get();
  if (!claim || claim.revokedAt) return c.redirect(back);
  const token = getCookie(c, BUYER_COOKIE);
  const viewer = await viewerFor(c);
  const mine =
    (!!token && claim.anonTokenHash === (await sha256Hex(token))) ||
    (!!viewer && claim.buyerPersonId === viewer.person.id);
  if (!mine) return c.redirect(withParam(back, "err", "Only the person who claimed it can undo that."));
  await db.update(claims).set({ revokedAt: Date.now() }).where(eq(claims.id, claim.id));
  return c.redirect(`${back}#item-${claim.itemId}`);
});

/**
 * Who's logged in, for person-hostname pages (public/nav.js). Those pages are
 * same-site with the main host, so the browser sends the login cookie with a
 * credentialed request; CORS allows only this site's own hostnames.
 */
publicRoutes.get("/api/whoami", async (c) => {
  if (c.get("site").kind !== "main") return c.notFound();
  const origin = c.req.header("origin");
  if (origin) {
    let host = "";
    try {
      host = new URL(origin).hostname.toLowerCase();
    } catch {
      /* ignore */
    }
    const known =
      host === c.env.MAIN_HOST ||
      !!(await getDb(c.env.DB).select().from(hostnames).where(eq(hostnames.hostname, host)).get());
    if (!known) return c.json({ error: "unknown origin" }, 403);
    c.header("access-control-allow-origin", origin);
    c.header("access-control-allow-credentials", "true");
    c.header("vary", "Origin");
  }
  c.header("cache-control", "no-store");
  if (await isRateLimited(c.env.RL_PUBLIC, `whoami:${clientIp(c)}`)) return c.json({ loggedIn: false }, 429);
  const viewer = await optionalViewer(c);
  return c.json(
    viewer
      ? { loggedIn: true, name: viewer.person.displayName, slug: viewer.person.slug, isAdmin: viewer.isAdmin }
      : { loggedIn: false },
  );
});

// Person hostname: /<list-slug>. Main host: /<person-slug> and /<person-slug>/<list-slug>.
publicRoutes.get("/:a/:b?", async (c) => {
  const site = c.get("site");
  const db = getDb(c.env.DB);
  const a = c.req.param("a");
  const b = c.req.param("b");
  if (site.kind === "person") {
    if (b) return c.notFound();
    return renderPersonList(c, site.person, a);
  }
  const person = await db.select().from(people).where(eq(people.slug, a)).get();
  if (!person) return c.notFound();
  return renderPersonList(c, person, b ?? null);
});

function withParam(path: string, key: string, value: string): string {
  const u = new URL(path, "http://x");
  u.searchParams.set(key, value);
  return `${u.pathname}${u.search}`;
}

async function renderPersonList(c: Context<AppEnv>, person: Person, listSlug: string | null) {
  if (await isRateLimited(c.env.RL_PUBLIC, `page:${clientIp(c)}`)) return tooMany(c);
  const db = getDb(c.env.DB);
  const now = Date.now();
  const list = listSlug
    ? await db
        .select()
        .from(lists)
        .where(and(eq(lists.personId, person.id), eq(lists.slug, listSlug), isNull(lists.archivedAt)))
        .get()
    : await targetList(db, person.id, localDate(now, c.env.TIMEZONE));
  if (!list) {
    return c.html(<Message title={`${person.displayName}'s wishlist`}>Nothing here yet.</Message>, 404);
  }

  const viewer = await viewerFor(c);
  const token = getCookie(c, BUYER_COOKIE);
  const perspective = {
    viewer,
    anonTokenHash: token ? await sha256Hex(token) : null,
    now,
    timeZone: c.env.TIMEZONE,
  };
  const owner = isOwnerView(person.id, perspective);
  const here = listPath(c, person, list);
  const main = mainUrl(c);
  // Buying mode only runs on the main host, where the login cookie is visible,
  // so a logged-in owner is always recognised and never shown their purchases.
  // Person hostnames can't see that cookie, so they hand off to the main host.
  const buyUrl = `${main}/${person.slug}/${list.slug}?buying=1`;
  if (c.req.query("buying") === "1" && c.get("site").kind === "person") return c.redirect(buyUrl);
  const wantsBuying = c.req.query("buying") === "1" && !owner;

  if (wantsBuying && !(await checkBuyerOk(c.env, getCookie(c, BUYER_OK_COOKIE)))) {
    return c.html(
      <Layout
        title={`${person.displayName}: ${list.name}`}
        mainUrl={main}
        head={<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>}
      >
        <section class="card narrow">
          <h1>Buying for {person.displayName}?</h1>
          <p>One quick check that you're a person, then you'll see what's already taken.</p>
          <form method="post" action="/api/buying">
            <input type="hidden" name="back" value={`${here}?buying=1`} />
            <div class="cf-turnstile" data-sitekey={c.env.TURNSTILE_SITE_KEY}></div>
            <p>
              <button class="primary" type="submit">
                Continue
              </button>
            </p>
          </form>
        </section>
      </Layout>,
    );
  }

  const [allViews, personLists] = await Promise.all([
    listItemViews(db, list, perspective),
    db
      .select()
      .from(lists)
      .where(and(eq(lists.personId, person.id), isNull(lists.archivedAt)))
      .orderBy(asc(lists.createdAt))
      .all(),
  ]);
  // Unlisted lists only show up in the tabs while you're on them.
  const otherLists = personLists.filter((l) => !l.unlisted || l.id === list.id);
  // A fully bought item shouldn't look available and invite a duplicate, so for
  // anyone but the owner it moves to a collapsed section at the bottom, with or
  // without buying mode. Items this buyer is getting stay in place so they can
  // undo. The owner view follows the reveal rule instead.
  const taken = (v: ItemView) => v.remainingQty === 0 && !v.claims.some((cl) => cl.mine);
  const views = owner ? allViews : allViews.filter((v) => !taken(v));
  const purchased = owner ? [] : allViews.filter(taken);
  const savedName = decodeURIComponent(getCookie(c, NAME_COOKIE) ?? "");
  const elsewhere = wantsBuying ? await myOtherClaims(db, person.id, views.map((v) => v.item.id), perspective) : [];
  const back = wantsBuying ? `${here}?buying=1` : here;
  const layout = chooseLayout(c, list);
  const layoutHref = (l: ListLayout) => `${here}?${wantsBuying ? "buying=1&" : ""}layout=${l}`;

  return c.html(
    <Layout
      title={`${person.displayName}: ${list.name}`}
      viewer={viewer}
      mainUrl={main}
      checkLogin={c.get("site").kind === "person"}
    >
      <p class="eyebrow">{person.displayName}'s wishlist</p>
      <h1>{list.name}</h1>
      {list.eventDate && <p class="lede">For {formatEventDate(list.eventDate)}</p>}
      {otherLists.length > 1 && (
        <nav class="tabs">
          {otherLists.map((l) => (
            <a class={l.id === list.id ? "current" : ""} href={listPath(c, person, l) + (wantsBuying ? "?buying=1" : "")}>
              {l.name}
            </a>
          ))}
        </nav>
      )}
      <Flash msg={c.req.query("err")} kind="error" />
      {owner ? (
        <div class="banner">
          This is your list. Things people have bought for you stay hidden until{" "}
          {list.eventDate ? formatEventDate(list.eventDate) : "about two months after they're bought"}.{" "}
          <a href={`${main}/app/lists/${list.id}`}>Edit this list</a>
        </div>
      ) : wantsBuying ? (
        <div class="banner">
          You're seeing what's already been bought. If this is <strong>your</strong> list, you'll spoil your surprises:{" "}
          <a href={here}>go back</a>.
        </div>
      ) : (
        <div class="banner hero-banner" data-buy-banner data-owner-slug={person.slug} data-edit-url={`${main}/app/lists/${list.id}`}>
          <p>🎁 Want to get something from this list?</p>
          <div class="actions">
            <a class="btn primary" href={buyUrl}>
              I'm buying a gift
            </a>
            <a class="btn" href={`${main}/app`} data-login-link>
              Log in
            </a>
          </div>
        </div>
      )}
      {views.length === 0 && purchased.length === 0 ? (
        <p class="empty">
          <span class="big">🎁</span>
          Nothing on this list yet.
        </p>
      ) : (
        <>
          <div class="toolbar">
            <span class="count">
              {views.length} {views.length === 1 ? "item" : "items"}
            </span>
            <nav class="seg" aria-label="Layout">
              {LIST_LAYOUTS.map((l) => (
                <a href={layoutHref(l)} class={l === layout ? "current" : ""} aria-current={l === layout ? "true" : undefined}>
                  <LayoutIcon layout={l} />
                  {LAYOUT_LABELS[l]}
                </a>
              ))}
            </nav>
          </div>
          <ul class={`items layout-${layout}`}>
            {views.map((v) => (
              <ItemCard c={c} v={v} list={list} buying={wantsBuying} owner={owner} back={back} savedName={savedName} />
            ))}
          </ul>
          {purchased.length > 0 && (
            <details class="purchased">
              <summary>
                Already purchased ({purchased.length})
              </summary>
              <ul class={`items layout-${layout}`}>
                {purchased.map((v) => (
                  <ItemCard c={c} v={v} list={list} buying={wantsBuying} owner={false} back={back} savedName={savedName} />
                ))}
              </ul>
            </details>
          )}
        </>
      )}
      {elsewhere.length > 0 && (
        <>
          <h2>Also getting for {person.displayName}</h2>
          <p class="muted">These aren't on this list any more, but you said you're getting them.</p>
          <ul class={`items layout-${layout}`}>
            {elsewhere.map((v) => (
              <ItemCard c={c} v={v} list={list} buying={wantsBuying} owner={false} back={back} savedName={savedName} offList />
            ))}
          </ul>
        </>
      )}
      {[...views, ...elsewhere].some((v) => isTagged(v.item.url, associateTag(c.env.AMAZON_ASSOCIATE_TAG))) && (
        <p class="muted disclosure">{ASSOCIATE_DISCLOSURE}</p>
      )}
    </Layout>,
  );
}

function ItemCard(props: {
  c: Context<AppEnv>;
  v: ItemView;
  list: List;
  buying: boolean;
  owner: boolean;
  back: string;
  savedName: string;
  /** Shown only because this buyer has a claim on it; can't be claimed from here. */
  offList?: boolean;
}) {
  const { c, v, list, buying, owner, back, savedName, offList } = props;
  const { item } = v;
  const img = imageUrl(c.env, item.imageKey, item.sourceImageUrl);
  const done = v.remainingQty === 0;
  const showStatus = buying || owner;
  const details = [
    item.format && item.format !== "any" ? item.format : null,
    item.variantText,
    item.quantity > 1 ? `wants ${item.quantity}` : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <li class={`item${buying && done ? " claimed" : ""}`} id={`item-${item.id}`}>
      <div class="thumb">
        {img ? <img src={img} alt="" loading="lazy" /> : <div class="noimg">🎁</div>}
        {item.priority > 0 && <span class="flag">★ Top pick</span>}
      </div>
      <div class="body">
        <h3>
          {item.url ? (
            <a href={outboundUrl(item.url, associateTag(c.env.AMAZON_ASSOCIATE_TAG))} rel="noopener noreferrer nofollow" target="_blank">
              {item.title}
            </a>
          ) : (
            item.title
          )}
        </h3>
        {item.priceCents != null && (
          <div class="meta">
            <span class="price">{formatCents(item.priceCents, item.currency)}</span>
            {item.priceCapturedAt && (
              <span class="asof"> when added ({new Date(item.priceCapturedAt).toLocaleDateString("en-US")})</span>
            )}
          </div>
        )}
        {details && <div class="meta">{details}</div>}
        {item.notes && <p class="notes">{item.notes}</p>}
        <div class="actions status">
          {item.priority > 0 && <span class="pill hot">★ Really wants this</span>}
          {showStatus && done && (
            <span class="pill ok">
              {!owner ? "Already taken" : v.claims.every((cl) => cl.mine) ? "Marked purchased" : "Bought for you"}
            </span>
          )}
          {showStatus && !done && v.claimedQty > 0 && (
            <span class="pill">
              {v.claimedQty} of {item.quantity} taken
            </span>
          )}
        </div>
        {buying &&
          v.claims
            .filter((cl) => cl.mine)
            .map((cl) => (
              <form class="inline" method="post" action={`/api/claim/${cl.claim.id}/undo`}>
                <input type="hidden" name="back" value={back} />
                <span class="mine">
                  ✓ {cl.claim.buyerName} is getting {cl.claim.quantity > 1 ? `${cl.claim.quantity} of these` : "this"}.
                </span>
                <button class="small" type="submit">
                  Undo
                </button>
              </form>
            ))}
        {buying && !done && !item.ownerHiddenAt && !offList && (
          <form class="inline" method="post" action="/api/claim">
            <input type="hidden" name="back" value={back} />
            <input type="hidden" name="list" value={list.id} />
            <input type="hidden" name="item" value={item.id} />
            <input type="text" name="name" placeholder="Your name" value={savedName} required maxlength={60} />
            {v.remainingQty > 1 && (
              <input type="number" name="quantity" min={1} max={v.remainingQty} value={1} aria-label="How many" />
            )}
            <button class="primary small" type="submit">
              I'm getting this
            </button>
          </form>
        )}
      </div>
    </li>
  );
}
