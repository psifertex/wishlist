import { Hono } from "hono";
import type { AppEnv } from "../env";
import { optionalViewer } from "../lib/auth";
import { Layout } from "../views/layout";
import { mainUrl } from "./util";

export const installRoutes = new Hono<AppEnv>();

/**
 * The signed iOS Shortcut, built for this site by scripts/build-shortcut.py and
 * uploaded to R2 (it carries this site's address, so it isn't in the repo).
 */
export const SHORTCUT_KEY = "shortcuts/AddToWishlist.shortcut";

installRoutes.get("/AddToWishlist.shortcut", async (c) => {
  const obj = await c.env.IMAGES?.get(SHORTCUT_KEY);
  if (!obj) return c.notFound();
  return c.body(obj.body, 200, {
    "content-type": "application/octet-stream",
    // The file name becomes the shortcut's name, which is also what Siri listens for.
    "content-disposition": 'attachment; filename="Add To Wishlist.shortcut"',
    "cache-control": "no-cache",
  });
});

/**
 * The bookmarklet is a tiny loader (R22): it pulls the current capture.js from
 * this site, so fixes reach everyone without reinstalling. If the store's
 * security policy blocks the script, it falls back to sending just the page
 * address and title.
 */
export function bookmarklet(origin: string): string {
  const o = JSON.stringify(origin);
  return (
    "javascript:(function(){var o=" +
    o +
    ",s=document.createElement('script');s.src=o+'/capture.js?t='+Date.now();" +
    "s.onerror=function(){var u=o+'/add?url='+encodeURIComponent(location.href)+'&title='+encodeURIComponent(document.title);" +
    "if(!window.open(u,'_blank'))location.href=u};document.body.appendChild(s)})();"
  );
}

installRoutes.get("/install", async (c) => {
  if (c.get("site").kind !== "main") return c.redirect(`${mainUrl(c)}/install`);
  const origin = mainUrl(c);
  const code = bookmarklet(origin);
  const hasShortcut = !!(await c.env.IMAGES?.head(SHORTCUT_KEY));
  return c.html(
    <Layout title="Install the Add to Wishlist button" viewer={await optionalViewer(c)}>
      <h1>Add things from any store</h1>
      <p>
        Open a product page, tap <strong>Add to Wishlist</strong>, and the price, picture and options you picked are
        filled in for you. You check them, choose a list, and save.
      </p>

      {hasShortcut && (
        <section class="card">
          <h2 style="margin-top:0">On iPhone or iPad: get the Shortcut</h2>
          <p>
            <a class="btn primary" href={`${origin}/AddToWishlist.shortcut`}>
              Get the Add To Wishlist Shortcut
            </a>
          </p>
          <ol class="steps">
            <li>Open this page in Safari on your iPhone, tap the button, then tap <strong>Download</strong>.</li>
            <li>
              Open <strong>Downloads</strong> (the arrow icon by Safari's address bar, or Files → Downloads), tap{" "}
              <strong>Add To Wishlist</strong>, then tap <strong>Add Shortcut</strong>.
            </li>
          </ol>
          <p>To use it:</p>
          <ul>
            <li>
              <strong>In Safari:</strong> on a product page, tap Share, then <strong>Add To Wishlist</strong>.
            </li>
            <li>
              <strong>In the Amazon app</strong> (its Share button only copies a link): copy the link, then run{" "}
              <strong>Add To Wishlist</strong> from the Shortcuts app, or say “Hey Siri, Add to Wishlist”.
            </li>
          </ul>
          <p class="muted">The first time, iOS asks to allow it to run on the page and to open this site. Tap Allow.</p>
        </section>
      )}

      <section class="card">
        <h2 style="margin-top:0">On a computer</h2>
        <p>Show your bookmarks bar, then drag this button onto it:</p>
        <p>
          <a class="btn primary" href={code} onclick="return false;" title="Drag me to your bookmarks bar">
            Add to Wishlist
          </a>
        </p>
        <p class="muted">
          On a Mac, Safari bookmarks sync to your iPhone and iPad through iCloud, so this also installs it there.
        </p>
      </section>

      <section class="card">
        <h2 style="margin-top:0">On iPhone or iPad: build the Share sheet shortcut yourself</h2>
        <p>
          {hasShortcut ? "The download above is easier. To build it by hand instead: " : ""}This puts “Add to Wishlist” in
          Safari's Share menu.
        </p>
        <ol class="steps">
          <li>
            Open the <strong>Shortcuts</strong> app, tap <strong>+</strong>, and name the shortcut “Add to Wishlist”.
          </li>
          <li>
            Set the first action to <strong>Receive Safari web pages from Share Sheet</strong>. Turn off every other
            input type. (Older versions: tap <strong>ⓘ</strong>, turn on <strong>Show in Share Sheet</strong>, and
            choose <strong>Safari web pages</strong>.)
          </li>
          <li>
            Add the action <strong>Get Contents of URL</strong> with this address:
            <pre class="code">{`${origin}/shortcut.js`}</pre>
          </li>
          <li>
            Add the action <strong>Run JavaScript on Web Page</strong>. Shortcuts fills its first slot in for you with{" "}
            <strong>Contents of URL</strong>. Tap it and change it to <strong>Shortcut Input</strong>. Then delete
            the sample script and insert the <strong>Contents of URL</strong> variable as the whole script.
          </li>
          <li>
            Add the action <strong>URL</strong>, and make its address only the <strong>JavaScript Result</strong>{" "}
            variable. This step matters: without it, Shortcuts drops the captured details.
          </li>
          <li>
            Add the action <strong>Open URLs</strong>. It should fill in <strong>URL</strong> by itself; if not, tap
            the field and insert that variable. Nothing else goes in the field.
          </li>
        </ol>
      </section>

      <section class="card">
        <h2 style="margin-top:0">On iPhone or iPad: bookmark</h2>
        <ol class="steps">
          <li>Bookmark any page in Safari.</li>
          <li>
            Open your bookmarks, tap <strong>Edit</strong>, then the new bookmark. Rename it “Add to Wishlist”.
          </li>
          <li>Replace its address with this text:</li>
        </ol>
        <pre class="code" id="bm">{code}</pre>
        <p>
          <button type="button" onclick="navigator.clipboard.writeText(document.getElementById('bm').textContent).then(function(){this.textContent='Copied'}.bind(this))">
            Copy
          </button>
        </p>
        <p class="muted">To use it, open a product page, tap the address bar, and choose the bookmark.</p>
      </section>

      <section class="card">
        <h2 style="margin-top:0">Shopping in the Amazon app?</h2>
        <p>
          {hasShortcut
            ? "Copy the link from its Share button, then run the Add To Wishlist Shortcut (above). "
            : ""}
          Or paste the link into the <a href={`${origin}/add`}>Add an item</a> page. You may need to type the price
          yourself.
        </p>
      </section>
    </Layout>,
  );
});
