import { env } from "cloudflare:workers";
import { describe, expect, it } from "vitest";
import { runDaily } from "../src/cron";
import { ADMIN, Client, q } from "./helpers";

type Row = Record<string, any>;

async function bootstrap() {
  const admin = new Client(ADMIN);
  const res = await admin.get("/app");
  expect(res.status).toBe(200);
  const [person] = await q<Row>("SELECT p.* FROM people p JOIN users u ON u.person_id = p.id WHERE u.email = ?", ADMIN);
  const [list] = await q<Row>("SELECT * FROM lists WHERE person_id = ? AND is_default = 1", person!.id);
  return { admin, person: person!, list: list! };
}

/** A new login confirms their name, which records the pending request. */
async function ask(email: string, name = "Someone") {
  const res = await new Client(email).post("/app/request", { name });
  expect(res.status).toBe(302);
}

async function approve(admin: Client, email: string, name: string, manages = "") {
  const res = await admin.post("/app/admin/approve", { email, person: "new", name, manages });
  expect(res.status).toBe(302);
  const [p] = await q<Row>("SELECT p.* FROM people p JOIN users u ON u.person_id = p.id WHERE u.email = ?", email);
  const [l] = await q<Row>("SELECT * FROM lists WHERE person_id = ? AND is_default = 1", p!.id);
  return { person: p!, list: l! };
}

async function addItem(c: Client, listId: string, title: string, extra: Record<string, string> = {}) {
  const res = await c.post("/add", { list: listId, title, price: "$19.29", quantity: "1", ...extra });
  expect(res.status).toBe(302);
  const [item] = await q<Row>("SELECT * FROM items WHERE title = ? ORDER BY created_at DESC LIMIT 1", title);
  return item!;
}

describe("login and approval (R4a, R4b)", () => {
  it("bootstraps the first admin, queues unknown logins, and approves them", async () => {
    const { admin, person } = await bootstrap();
    expect(person.is_admin).toBe(1);

    const stranger = new Client("kid@example.com");
    let res = await stranger.get("/app");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("Request access");
    // Just signing in records nothing, and a blank name doesn't either.
    expect(await q<Row>("SELECT * FROM users WHERE email = ?", "kid@example.com")).toHaveLength(0);
    await stranger.post("/app/request", { name: "  " });
    expect(await q<Row>("SELECT * FROM users WHERE email = ?", "kid@example.com")).toHaveLength(0);

    await stranger.post("/app/request", { name: "Kid" });
    expect((await q<Row>("SELECT * FROM users WHERE email = ?", "kid@example.com"))[0]!.requested_name).toBe("Kid");
    expect(await stranger.html("/app")).toContain("waiting for an admin");

    expect(await admin.html("/app/admin")).toContain("kid@example.com");
    await approve(admin, "kid@example.com", "Kid");
    res = await stranger.get("/app");
    expect(res.status).toBe(200);

    // The bootstrap email doesn't grant admin once an admin exists.
    const late = new Client("late@example.com");
    expect((await late.get("/app")).status).toBe(403);
  });

  it("rejects, blocks non-admins from admin pages, and protects the last admin", async () => {
    const { admin, person } = await bootstrap();
    await ask("spam@example.com");
    await admin.post("/app/admin/reject", { email: "spam@example.com" });
    const res = await new Client("spam@example.com").get("/app");
    expect(res.status).toBe(403);
    expect(await res.text()).toContain("been approved");

    await ask("kid@example.com");
    await approve(admin, "kid@example.com", "Kid");
    expect((await new Client("kid@example.com").get("/app/admin")).status).toBe(403);

    await admin.post(`/app/admin/people/${person.id}/admin`, { value: "0" });
    expect((await q<Row>("SELECT is_admin FROM people WHERE id = ?", person.id))[0]!.is_admin).toBe(1);
  });

  it("rejects cross-site form posts", async () => {
    const { list } = await bootstrap();
    const body = new FormData();
    body.append("list", list.id);
    body.append("title", "x");
    const { app } = await import("../src/index");
    const res = await app.request(
      "http://gifts.test/add",
      { method: "POST", body, headers: { origin: "https://evil.example", "x-dev-email": ADMIN } },
      env,
    );
    expect(res.status).toBe(403);
  });
});

describe("lists, claims and secrecy", () => {
  it("hides claims from the owner, shows them to buyers and managers, and lets buyers undo", async () => {
    const { admin } = await bootstrap();
    const kidLogin = new Client("kid@example.com");
    await ask("kid@example.com");
    const kid = await approve(admin, "kid@example.com", "Kid");
    // A parent who manages the kid.
    await ask("parent@example.com");
    const parent = await approve(admin, "parent@example.com", "Parent", kid.person.id);
    const parentLogin = new Client("parent@example.com");

    // Parent adds to the kid's list (R3).
    const item = await addItem(parentLogin, kid.list.id, "Project Hail Mary", { format: "hardcover" });
    expect(item.person_id).toBe(kid.person.id);
    expect(item.price_cents).toBe(1929);

    // Anonymous buyer: first view has no status, buying mode has the claim form.
    const buyer = new Client(null);
    let html = await buyer.html(`/${kid.person.slug}`);
    expect(html).toContain("Project Hail Mary");
    expect(html).toContain("I&#39;m buying a gift");
    expect(html).not.toContain("I&#39;m getting this");
    html = await buyer.html(`/${kid.person.slug}?buying=1`);
    expect(html).toContain("I&#39;m getting this");

    const back = `/${kid.person.slug}/${kid.list.slug}?buying=1`;
    let res = await buyer.post("/api/claim", { list: kid.list.id, item: item.id, name: "Grandma", back });
    expect(res.status).toBe(302);
    expect(await q("SELECT * FROM claims WHERE item_id = ?", item.id)).toHaveLength(1);

    // Another buyer sees it taken and can't claim it.
    const other = new Client(null);
    expect(await other.html(back)).toContain("Already taken");
    res = await other.post("/api/claim", { list: kid.list.id, item: item.id, name: "Uncle", back });
    expect(res.headers.get("location")).toContain("err=");

    // The owner (logged in on the main host) doesn't see it.
    html = await kidLogin.html(`/${kid.person.slug}/${kid.list.slug}?buying=1`);
    expect(html).toContain("This is your list");
    expect(html).not.toContain("Bought for you");
    expect(html).not.toContain("Grandma");
    html = await kidLogin.html(`/app/lists/${kid.list.id}`);
    expect(html).not.toContain("Grandma");

    // The manager does.
    expect(await parentLogin.html(`/app/lists/${kid.list.id}`)).toContain("Grandma is getting it");

    // Only the original browser can undo.
    const [claim] = await q<Row>("SELECT * FROM claims WHERE item_id = ?", item.id);
    await other.post(`/api/claim/${claim!.id}/undo`, { back });
    expect((await q<Row>("SELECT revoked_at FROM claims WHERE id = ?", claim!.id))[0]!.revoked_at).toBeNull();
    await buyer.post(`/api/claim/${claim!.id}/undo`, { back });
    expect((await q<Row>("SELECT revoked_at FROM claims WHERE id = ?", claim!.id))[0]!.revoked_at).not.toBeNull();
    expect(parent.person.id).toBeTruthy();
  });

  it("deleting a claimed item only hides it from the owner (R15)", async () => {
    const { admin, person, list } = await bootstrap();
    const item = await addItem(admin, list.id, "Lego set");
    const buyer = new Client(null);
    const back = `/${person.slug}/${list.slug}?buying=1`;
    await buyer.post("/api/claim", { list: list.id, item: item.id, name: "Aunt", back });
    await admin.post(`/app/items/${item.id}/delete`, {});
    expect((await q<Row>("SELECT owner_hidden_at FROM items WHERE id = ?", item.id))[0]!.owner_hidden_at).not.toBeNull();
    expect(await admin.html(`/app/lists/${list.id}`)).not.toContain("Lego set");
    expect(await buyer.html(back)).toContain("Lego set");
    expect(await new Client(null).html(back)).not.toContain("Lego set");
  });

  it("new lists can include existing items, and a claim shows on every list (R6, R11)", async () => {
    const { admin, person, list } = await bootstrap();
    const a = await addItem(admin, list.id, "Book A");
    await addItem(admin, list.id, "Book B");
    const res = await admin.post("/app/lists", { person: person.id, name: "Birthday", event_date: "2099-05-01", items: [a.id] });
    const newListId = res.headers.get("location")!.split("/").pop()!;
    const items = await q<Row>("SELECT item_id FROM list_items WHERE list_id = ?", newListId);
    expect(items.map((r) => r.item_id)).toEqual([a.id]);

    const buyer = new Client(null);
    await buyer.post("/api/claim", { list: newListId, item: a.id, name: "Friend", back: "/" });
    expect(await new Client(null).html(`/${person.slug}/${list.slug}?buying=1`)).toContain("Already taken");
  });
});

describe("hostnames and reveal", () => {
  it("a person's hostname opens their next upcoming event list (R19)", async () => {
    const { admin, person, list } = await bootstrap();
    await admin.post("/app/admin/hostnames", { op: "add", person: person.id, hostname: "me.example" });
    await addItem(admin, list.id, "Default thing");
    let html = await new Client(null, "http://me.example").html("/");
    expect(html).toContain("Default thing");

    await admin.post("/app/lists", { person: person.id, name: "Far event", event_date: "2099-12-25" });
    await admin.post("/app/lists", { person: person.id, name: "Soon event", event_date: "2098-01-01" });
    await admin.post("/app/lists", { person: person.id, name: "Past event", event_date: "2001-01-01" });
    html = await new Client(null, "http://me.example").html("/");
    expect(html).toContain("Soon event");

    expect((await new Client(null, "http://unknown.example").get("/")).status).toBe(404);
  });

  it("the daily job moves revealed, fully claimed items to Received (R14)", async () => {
    const { admin, person, list } = await bootstrap();
    const item = await addItem(admin, list.id, "Socks");
    await env.DB.prepare("UPDATE lists SET event_date = '2001-01-01' WHERE id = ?").bind(list.id).run();
    await new Client(null).post("/api/claim", { list: list.id, item: item.id, name: "Mom", back: "/" });

    // Revealed immediately (event in the past): the owner sees it as bought.
    expect(await admin.html(`/${person.slug}/${list.slug}`)).toContain("Bought for you");
    const r = await runDaily(env);
    expect(r.received).toBe(1);
    expect(await admin.html(`/app/lists/${list.id}`)).not.toContain("Socks");
    expect(await admin.html(`/app/received`)).toContain("Mom");
  });
});

describe("logout", () => {
  it("clears the site login cookie and redirects", async () => {
    const res = await new Client(ADMIN).get("/logout");
    expect(res.status).toBe(302);
    const cookies = res.headers.getSetCookie().join("\n");
    expect(cookies).toMatch(/CF_Authorization=;.*Max-Age=0/);
    // Person hostnames send you to the main site's logout.
    const { person } = await bootstrap();
    const admin = new Client(ADMIN);
    await admin.post("/app/admin/hostnames", { op: "add", person: person.id, hostname: "me.example" });
    const r2 = await new Client(null, "http://me.example").get("/logout");
    expect(r2.headers.get("location")).toBe("http://gifts.test/logout");
  });

  it("offers a way to switch accounts before and while waiting for approval", async () => {
    await bootstrap();
    const someone = new Client("someone@example.com");
    expect(await someone.html("/app")).toContain('href="/logout"');
    expect(await new Client(ADMIN).html("/app")).toContain("Log out");

    // A pending request can be withdrawn by its owner, which also logs out.
    await ask("someone@example.com");
    expect(await someone.html("/app")).toContain("/app/request/cancel");
    const res = await someone.post("/app/request/cancel", {});
    expect(res.headers.get("location")).toBe("/logout");
    expect(await q<Row>("SELECT * FROM users WHERE email = ?", "someone@example.com")).toHaveLength(0);
  });
});

describe("login state on person hostnames", () => {
  it("person pages load nav.js, and /api/whoami answers only the site's own hostnames", async () => {
    const { admin, person } = await bootstrap();
    await admin.post("/app/admin/hostnames", { op: "add", person: person.id, hostname: "me.example" });
    const page = await new Client(null, "http://me.example").html("/");
    expect(page).toContain('src="/nav.js" data-main="http://gifts.test"');
    expect(page).toContain("data-login-link");

    const ask = (who: string | null, origin: string) =>
      new Client(who).fetch("/api/whoami", { headers: { origin } });
    let res = await ask(ADMIN, "http://me.example");
    expect(res.headers.get("access-control-allow-origin")).toBe("http://me.example");
    expect(res.headers.get("access-control-allow-credentials")).toBe("true");
    expect(await res.json()).toMatchObject({ loggedIn: true, slug: person.slug, isAdmin: true });

    res = await ask(null, "http://me.example");
    expect(await res.json()).toEqual({ loggedIn: false });

    res = await ask(ADMIN, "https://evil.example");
    expect(res.status).toBe(403);
    expect(res.headers.get("access-control-allow-origin")).toBeNull();
  });
});

describe("spoiler protection on person hostnames", () => {
  it("hands buying mode to the main host, where a logged-in owner is recognised", async () => {
    const { admin, person, list } = await bootstrap();
    await admin.post("/app/admin/hostnames", { op: "add", person: person.id, hostname: "me.example" });
    const item = await addItem(admin, list.id, "Secret present");
    await new Client(null).post("/api/claim", { list: list.id, item: item.id, name: "Aunt", back: "/" });

    // Person hostname never renders purchase status; it redirects.
    const res = await new Client(null, "http://me.example").get("/?buying=1");
    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(`http://gifts.test/${person.slug}/${list.slug}?buying=1`);
    const plain = await new Client(null, "http://me.example").html("/");
    expect(plain).toContain(`href="http://gifts.test/${person.slug}/${list.slug}?buying=1"`);
    expect(plain).not.toContain("Already taken");
    // Even without buying mode, a fully bought item is tucked into a collapsed
    // section after what's still wanted, so nobody buys it twice.
    await addItem(admin, list.id, "Still wanted");
    for (const page of [
      await new Client(null, "http://me.example").html("/"),
      await new Client(null).html(`/${person.slug}/${list.slug}`),
    ]) {
      const at = page.indexOf('<details class="purchased">');
      expect(at).toBeGreaterThan(page.indexOf("Still wanted"));
      expect(page.indexOf("Secret present")).toBeGreaterThan(at);
    }

    // On the main host the owner (logged in) gets the owner view, not purchases.
    const html = await admin.html(`/${person.slug}/${list.slug}?buying=1`);
    expect(html).toContain("This is your list");
    expect(html).not.toContain("Already taken");
    expect(html).not.toContain("Aunt");
    // Someone else sees it's taken, tucked into a collapsed section after what's still wanted.
    const buying = await new Client(null).html(`/${person.slug}/${list.slug}?buying=1`);
    expect(buying).toContain("Already taken");
    const section = buying.indexOf('<details class="purchased">');
    expect(section).toBeGreaterThan(buying.indexOf("Still wanted"));
    expect(buying.indexOf("Secret present")).toBeGreaterThan(section);
  });
});

describe("moving items between lists", () => {
  it("moves or also adds items to another of the owner's lists", async () => {
    const { admin, person, list } = await bootstrap();
    const a = await addItem(admin, list.id, "Alpha");
    const b = await addItem(admin, list.id, "Bravo");
    const res = await admin.post("/app/lists", { person: person.id, name: "Birthday" });
    const bday = res.headers.get("location")!.split("/").pop()!;
    const kid = await ask("kid@example.com").then(() => approve(admin, "kid@example.com", "Kid"));

    const members = async (listId: string) =>
      (await q<Row>("SELECT item_id FROM list_items WHERE list_id = ? ORDER BY position", listId)).map((r) => r.item_id);

    // Someone else's list is refused.
    await admin.post(`/app/lists/${list.id}/move-items`, { items: [a.id], to: kid.list.id, mode: "move" });
    expect(await members(list.id)).toEqual([a.id, b.id]);
    expect(await members(kid.list.id)).toEqual([]);

    await admin.post(`/app/lists/${list.id}/move-items`, { items: [b.id], to: bday, mode: "copy" });
    expect(await members(list.id)).toEqual([a.id, b.id]);
    expect(await members(bday)).toEqual([b.id]);

    const move = await admin.post(`/app/lists/${list.id}/move-items`, { items: [a.id, b.id], to: bday, mode: "move" });
    expect(decodeURIComponent(move.headers.get("location")!)).toContain("Moved 2 items to Birthday");
    expect(await members(list.id)).toEqual([]);
    expect(await members(bday)).toEqual([b.id, a.id]);

    // Only items actually on the source list move.
    await admin.post(`/app/lists/${list.id}/move-items`, { items: [a.id], to: bday, mode: "move" });
    expect(await members(bday)).toEqual([b.id, a.id]);
  });

  it("shows move controls only when there's another list", async () => {
    const { admin, person, list } = await bootstrap();
    await addItem(admin, list.id, "Alpha");
    expect(await admin.html(`/app/lists/${list.id}`)).not.toContain("move-items");
    await admin.post("/app/lists", { person: person.id, name: "Birthday" });
    expect(await admin.html(`/app/lists/${list.id}`)).toContain("move-items");
  });
});

describe("public layouts", () => {
  it("uses the owner's layout, lets visitors switch, and remembers their choice", async () => {
    const { admin, person, list } = await bootstrap();
    await addItem(admin, list.id, "Alpha");
    const path = `/${person.slug}/${list.slug}`;
    const visitor = new Client(null);
    expect(await visitor.html(path)).toContain("items layout-list");

    await admin.post(`/app/lists/${list.id}`, { name: list.name, layout: "grid", is_default: "1" });
    expect((await q<Row>("SELECT layout FROM lists WHERE id = ?", list.id))[0]!.layout).toBe("grid");
    expect(await visitor.html(path)).toContain("items layout-grid");

    expect(await visitor.html(`${path}?layout=compact`)).toContain("items layout-compact");
    expect(await visitor.html(path)).toContain("items layout-compact");
    expect(await new Client(null).html(`${path}?layout=bogus`)).toContain("items layout-grid");
  });
});

describe("marking items purchased", () => {
  it("lets the owner mark an item bought: it stays listed, buyers see it taken, and it can be undone", async () => {
    const { admin, person, list } = await bootstrap();
    const item = await addItem(admin, list.id, "Socks", { quantity: "3" });
    const pub = `/${person.slug}/${list.slug}`;

    await admin.post(`/app/lists/${list.id}/purchased/${item.id}`, { quantity: "2" });
    let manage = await admin.html(`/app/lists/${list.id}`);
    expect(manage).toContain("Marked purchased (2)");
    expect(manage).toContain("2 of 3 taken");
    expect(await q<Row>("SELECT * FROM list_items WHERE item_id = ?", item.id)).toHaveLength(1);

    await admin.post(`/app/lists/${list.id}/purchased/${item.id}`, {});
    expect(await admin.html(pub)).toContain("Marked purchased");
    const live = await q<Row>("SELECT quantity FROM claims WHERE item_id = ? AND revoked_at IS NULL", item.id);
    expect(live.reduce((n, r) => n + r.quantity, 0)).toBe(3);
    expect(await new Client(null).html(`${pub}?buying=1`)).toContain("Already taken");

    // Nothing left to mark.
    manage = await admin.html(`/app/lists/${list.id}`);
    expect(manage).not.toContain(`/purchased/${item.id}`);

    const [claim] = await q<Row>("SELECT id FROM claims WHERE item_id = ? AND revoked_at IS NULL LIMIT 1", item.id);
    await admin.post(`/app/claims/${claim!.id}/undo`, { list: list.id });
    expect(await admin.html(`/app/lists/${list.id}`)).toContain(`/purchased/${item.id}`);
  });

  it("only the person who marked it can undo, and only list editors can mark", async () => {
    const { admin, person, list } = await bootstrap();
    const item = await addItem(admin, list.id, "Lamp");
    await ask("kid@example.com");
    await approve(admin, "kid@example.com", "Kid");
    const kid = new Client("kid@example.com");

    expect((await kid.post(`/app/lists/${list.id}/purchased/${item.id}`, {})).status).toBe(404);
    expect(await q<Row>("SELECT * FROM claims")).toHaveLength(0);

    await admin.post(`/app/lists/${list.id}/purchased/${item.id}`, {});
    const [claim] = await q<Row>("SELECT * FROM claims");
    expect(claim!.buyer_person_id).toBe(person.id);
    await kid.post(`/app/claims/${claim!.id}/undo`, {});
    expect((await q<Row>("SELECT revoked_at FROM claims"))[0]!.revoked_at).toBeNull();
  });
});

describe("Amazon Associates tag on outgoing links", () => {
  it("tags amazon.com links when shown, keeps the stored link, and shows the disclosure", async () => {
    const { admin, person, list } = await bootstrap();
    await addItem(admin, list.id, "Tagged thing", { url: "https://www.amazon.com/dp/B0DCBB2YTR?tag=someone-20" });
    const html = await new Client(null).html(`/${person.slug}/${list.slug}`);
    expect(html).toContain('href="https://www.amazon.com/dp/B0DCBB2YTR?tag=vect35-20"');
    expect(html).toContain("As an Amazon Associate I earn from qualifying purchases.");
    const [stored] = await q<Row>("SELECT url FROM items WHERE title = ?", "Tagged thing");
    expect(stored!.url).toBe("https://www.amazon.com/dp/B0DCBB2YTR?tag=someone-20");
  });

  it("leaves other stores alone and shows no disclosure for them", async () => {
    const { admin, person, list } = await bootstrap();
    await addItem(admin, list.id, "Elsewhere", { url: "https://shop.example/p/1" });
    const html = await new Client(null).html(`/${person.slug}/${list.slug}`);
    expect(html).toContain('href="https://shop.example/p/1"');
    expect(html).not.toContain("Amazon Associate");
  });
});
