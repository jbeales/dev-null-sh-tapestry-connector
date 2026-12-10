// Reading a log into the timeline: what a commit becomes, how far a load reads, and signing in on the way.

import assert from "node:assert/strict";
import test from "node:test";

import { loadConnector } from "../tools/tapestry.mjs";
import { account, answer, approvalLinkFor, commit, connectorWith, notApproved, otherAccount, page, plain, remembered, requested, verifySignedRequest } from "./helpers.mjs";

const html = (body, guilds, mentions) => loadConnector().evaluate("htmlForBody")(body, guilds, mentions);
const item = (changes) => plain(loadConnector().evaluate("itemForCommit")(commit(changes)));

test("a body is paragraphs, with its line breaks kept", () => {
    assert.equal(html("one line"), "<p>one line</p>");
    assert.equal(html("first\nsecond\n\nthird\n\n\n\nfourth"), "<p>first<br>second</p><p>third</p><p>fourth</p>");
    assert.equal(html("windows\r\nline endings"), "<p>windows<br>line endings</p>");
    assert.equal(html(""), "");
    assert.equal(html(null), "");
});

test("a body is text, never markup", () => {
    assert.equal(html(`<script>alert("x")</script> & co`), "<p>&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; co</p>");
    assert.equal(html("`<b>` is bold"), "<p><code>&lt;b&gt;</code> is bold</p>");
    assert.equal(html(`https://example.com/?a="><img src=x>`), `<p><a href="https://example.com/?a=">https://example.com/?a=</a>&quot;&gt;&lt;img src=x&gt;</p>`);
});

test("addresses and mentions are links", () => {
    assert.equal(html("see https://example.com/a?b=1&c=2."), `<p>see <a href="https://example.com/a?b=1&amp;c=2">https://example.com/a?b=1&amp;c=2</a>.</p>`);
    assert.equal(html("(https://example.com/path)"), `<p>(<a href="https://example.com/path">https://example.com/path</a>)</p>`);
    assert.equal(html("thanks @nunomaduro!"), `<p>thanks <a href="https://dev-null.sh/@nunomaduro">@nunomaduro</a>!</p>`);
    assert.equal(html("@a-b and @c"), `<p><a href="https://dev-null.sh/@a-b">@a-b</a> and <a href="https://dev-null.sh/@c">@c</a></p>`);
});

test("an address ends where the web ends it", () => {
    const linked = (body) => [...html(body).matchAll(/href="([^"]+)"/g)].map((match) => match[1].replaceAll("&amp;", "&"));

    // A closing bracket that pairs with one inside the address belongs to it. One that doesn't, doesn't.
    assert.deepEqual(linked("see https://example.org/wiki/Foo_(bar)"), ["https://example.org/wiki/Foo_(bar)"]);
    assert.deepEqual(linked("(see https://example.org/wiki/Foo_(bar))."), ["https://example.org/wiki/Foo_(bar)"]);
    assert.deepEqual(linked("[https://example.org/a]"), ["https://example.org/a"]);
    // The punctuation of the sentence around it doesn't.
    assert.deepEqual(linked("is it https://example.org/a?b=1?!"), ["https://example.org/a?b=1"]);
    assert.deepEqual(linked("“https://example.org/a”…"), ["https://example.org/a"]);
    assert.equal(html("go to https://example.org/a."), `<p>go to <a href="https://example.org/a">https://example.org/a</a>.</p>`);
    // The scheme counts in either case, and alone it is no address.
    assert.deepEqual(linked("HTTPS://EXAMPLE.ORG/A and Http://example.org/b"), ["HTTPS://EXAMPLE.ORG/A", "Http://example.org/b"]);
    assert.deepEqual(linked("the scheme is https:// and then"), []);
    assert.deepEqual(linked("nothttps://example.org"), []);
});

test("a mention leads to whoever it named, even after they changed their handle", () => {
    const mentions = [
        { handle: "Someone", offset: 7, length: 8, kind: "user", id: "01a13fa8-0000-7000-8000-000000000001" },
        { handle: "acme", offset: 20, length: 5, kind: "organization", id: "01a13fa8-0000-7000-8000-000000000002" },
        // Nobody's on /dev/null when it was written: then the handle is all there is to go by.
        { handle: "ghost", offset: 30, length: 6, kind: "user", id: null }
    ];

    assert.equal(
        html("thanks @someone and @acme and @ghost and @unlisted", [], mentions),
        `<p>thanks <a href="https://dev-null.sh/mentions/01a13fa8-0000-7000-8000-000000000001">@someone</a>`
        + ` and <a href="https://dev-null.sh/mentions/organizations/01a13fa8-0000-7000-8000-000000000002">@acme</a>`
        + ` and <a href="https://dev-null.sh/@ghost">@ghost</a>`
        + ` and <a href="https://dev-null.sh/@unlisted">@unlisted</a></p>`
    );
    assert.match(item({ body: "hi @Someone", mentions }).body, /mentions\/01a13fa8-0000-7000-8000-000000000001/);
});

test("a hashtag leads to the guild it names, or to a search for it", () => {
    const guilds = { rust: { handle: "rust", name: "Rust", emoji: "🦀", icon_url: null } };

    assert.equal(html("learning #Rust and #php", guilds), `<p>learning <a href="https://dev-null.sh/guilds/rust">#Rust</a> and <a href="https://dev-null.sh/search?q=%23php">#php</a></p>`);
    // With no guilds named, the API sends an empty list, whose own "length" is no guild.
    assert.equal(html("#length", []), `<p><a href="https://dev-null.sh/search?q=%23length">#length</a></p>`);
    assert.equal(html("#ünïcode_1"), `<p><a href="https://dev-null.sh/search?q=%23%C3%BCn%C3%AFcode_1">#ünïcode_1</a></p>`);

    for (const body of ["issue #42", "a#b", "C# is fine", "&#x27;", "`#notatag`", "##heading"]) {
        assert.ok(!html(body).includes("<a "), body);
    }
    // An address keeps its own # too.
    assert.equal(html("https://example.com/page#part"), `<p><a href="https://example.com/page#part">https://example.com/page#part</a></p>`);

    assert.equal(item({ body: "#rust", guild_mentions: guilds }).body, `<p><a href="https://dev-null.sh/guilds/rust">#rust</a></p>`);
});

test("what only looks like a mention stays text", () => {
    for (const body of ["mail me@example.com", "npm i @inertiajs/react", "try @vue.js", "a@b", "@", "x/@y"]) {
        assert.ok(!html(body).includes("<a "), body);
    }
    assert.equal(html("in code `@Override` no"), "<p>in code <code>@Override</code> no</p>");
    // An address keeps its own @ too.
    assert.equal(html("https://dev-null.sh/@someone"), `<p><a href="https://dev-null.sh/@someone">https://dev-null.sh/@someone</a></p>`);
});

test("code keeps its lines and nothing in it is a link", () => {
    assert.equal(
        html("before\n```php\n<?php\n\necho '@you https://x.test';\n```\nafter"),
        "<p>before</p><pre><code>&lt;?php\n\necho '@you https://x.test';</code></pre><p>after</p>"
    );
    assert.equal(html("```\nonly code\n```"), "<pre><code>only code</code></pre>");
    // A fence that never closes is text, as on the web.
    assert.equal(html("```\nnever closed"), "<p>```<br>never closed</p>");
});

test("lines starting with > are a quote", () => {
    assert.equal(html("> quoted\n> again\nreply"), "<blockquote><p>quoted<br>again</p></blockquote><p>reply</p>");
    assert.equal(html("a > b"), "<p>a &gt; b</p>");
});

test("a commit becomes an item by its author", () => {
    const result = item({ body: "hi @there" });

    assert.equal(result.uri, "https://dev-null.sh/@someone/commits/01a25c4a-ad5a-7aa3-b6b5-5c9e148674b0");
    assert.equal(result.date.toISOString(), "2026-12-09T19:32:07.000Z");
    assert.deepEqual({ ...result.author }, { kind: "identity", name: "Some One", username: "@someone", avatar: "https://avatars.example/someone.png", uri: "https://dev-null.sh/@someone" });
    assert.equal(result.body, `<p>hi <a href="https://dev-null.sh/@there">@there</a></p>`);
    assert.deepEqual({ ...result.metadata }, { id: "01a25c4a-ad5a-7aa3-b6b5-5c9e148674b0" });
    assert.equal(result.annotations, undefined);
    assert.deepEqual(result.attachments, []);
});

test("images are attachments, with their size and description", () => {
    const result = item({ images: [
        { id: "i1", width: 1600, height: 902, description: "a chart", url: "https://dev-null.sh/commit-images/i1" },
        { id: "i2", width: 10, height: 20, description: null, url: "https://dev-null.sh/commit-images/i2" }
    ] });

    assert.deepEqual(result.attachments.map((attachment) => ({ ...attachment })), [
        { kind: "media", url: "https://dev-null.sh/commit-images/i1", mediaType: "image", aspectSize: { width: 1600, height: 902 }, text: "a chart" },
        { kind: "media", url: "https://dev-null.sh/commit-images/i2", mediaType: "image", aspectSize: { width: 10, height: 20 } }
    ]);
});

test("a link's card is attached, unless images already are", () => {
    const preview = { url: "https://example.com/post", title: "A post", description: "About it", image_url: "https://example.com/og.png", site_name: "Example", is_pending: false, embed: null };

    assert.deepEqual({ ...item({ link_preview: preview }).attachments[0] }, { kind: "link", url: "https://example.com/post", title: "A post", subtitle: "About it", siteName: "Example", image: "https://example.com/og.png" });
    // Only the address, for Tapestry to fill in the rest: while the card is being made, and for a video.
    assert.deepEqual({ ...item({ link_preview: { ...preview, is_pending: true } }).attachments[0] }, { kind: "link", url: "https://example.com/post" });
    assert.deepEqual({ ...item({ link_preview: { ...preview, title: "- YouTube", embed: { provider: "YouTube", kind: "video" } } }).attachments[0] }, { kind: "link", url: "https://example.com/post" });

    const withImage = item({ link_preview: preview, images: [{ id: "i1", width: 1, height: 1, description: null, url: "https://dev-null.sh/commit-images/i1" }] });
    assert.deepEqual(withImage.attachments.map((attachment) => attachment.kind), ["media"]);
});

test("a quoted commit is an item inside the item", () => {
    const quoted = commit({ id: "01a25c4a-ad5a-7aa3-b6b5-000000000001", body: "the original", quoted_commit: commit({ id: "01a25c4a-ad5a-7aa3-b6b5-000000000002" }) });
    const result = item({ quoted_commit_id: quoted.id, quoted_commit: quoted });

    assert.equal(result.attachments.length, 1);
    assert.equal(result.attachments[0].kind, "item");
    assert.equal(result.attachments[0].body, "<p>the original</p>");
    // One level only: a quote's own quote isn't shown.
    assert.deepEqual(result.attachments[0].attachments, []);

    // A quote the user may no longer see comes as null, and is left out.
    assert.deepEqual(item({ quoted_commit_id: quoted.id, quoted_commit: null }).attachments, []);
});

test("a poll shows its options, and its counts once the API gives them", () => {
    const open = item({ poll: { id: "p1", closes_at: "2026-12-10T19:32:07Z", is_closed: false, has_voted: false, total_votes: null, options: [
        { id: "o1", label: "Tabs", votes_count: null, voted: false, percentage: null },
        { id: "o2", label: "Spaces", votes_count: null, voted: false, percentage: null }
    ] } }).attachments[0];

    assert.equal(open.kind, "poll");
    assert.deepEqual(open.options.map((option) => ({ ...option })), [{ title: "Tabs", id: "o1" }, { title: "Spaces", id: "o2" }]);
    assert.equal(open.endDate.toISOString(), "2026-12-10T19:32:07.000Z");
    assert.equal(open.value, undefined);

    const voted = item({ poll: { id: "p1", closes_at: null, is_closed: false, has_voted: true, total_votes: 3, options: [
        { id: "o1", label: "Tabs", votes_count: 1, voted: false, percentage: 33 },
        { id: "o2", label: "Spaces", votes_count: 2, voted: true, percentage: 67 }
    ] } }).attachments[0];

    assert.deepEqual(voted.options.map((option) => ({ ...option })), [{ title: "Tabs", votes: 1, id: "o1" }, { title: "Spaces", votes: 2, id: "o2" }]);
    assert.equal(voted.value, "o2");
    assert.equal(voted.endDate, undefined);
});

test("annotations say where a commit belongs", () => {
    const texts = (changes) => (item(changes).annotations ?? []).map((annotation) => annotation.text);

    assert.deepEqual(texts({ guild: { handle: "rust", name: "Rust", emoji: "🦀", icon_url: null } }), ["🦀 Rust"]);
    assert.equal(item({ guild: { handle: "rust", name: "Rust", emoji: "🦀", icon_url: null } }).annotations[0].uri, "https://dev-null.sh/guilds/rust");
    // In the Following log only because the user joined a guild: with its name when the commit names the guild.
    assert.deepEqual(texts({ joined_guild: "rust" }), ["Because you joined rust"]);
    assert.deepEqual(texts({ joined_guild: "rust", guild_mentions: { rust: { handle: "rust", name: "Rust", emoji: "🦀", icon_url: null } } }), ["Because you joined 🦀 Rust"]);
    assert.equal(item({ joined_guild: "rust" }).annotations[0].uri, "https://dev-null.sh/guilds/rust");
    assert.deepEqual(texts({ joined_guild: "rust", guild: { handle: "rust", name: "Rust", emoji: "🦀", icon_url: null } }), ["🦀 Rust"]);
    assert.deepEqual(texts({ parent_id: "x" }), ["Reply"]);
    assert.deepEqual(texts({ parent_id: "x", parent: commit({ id: "x" }) }), ["Replying to @someone"]);
    assert.deepEqual(texts({ status: "pending" }), ["Pending review"]);
    assert.deepEqual(texts({ status: "rejected" }), ["Rejected"]);
});

test("a commit as a guest gets it, with less in it, still becomes an item", () => {
    const { body_segments, preview_segments, mentions, status, is_pinned, starred, joined_guild, pasteis_count, deleted_at, quoted_commit_id, ...guest } = commit();
    const result = plain(loadConnector().evaluate("itemForCommit")(guest));

    assert.equal(result.body, "<p>hello, world</p>");
    assert.equal(result.annotations, undefined);
});

test("load reads the log the feed is set to, with every request signed", async () => {
    for (const [log, path] of [["Following", "/api/v1/log/following"], ["Latest", "/api/v1/log/latest"], ["Trending", "/api/v1/log/trending"]]) {
        const connector = connectorWith({ [`GET ${path}`]: () => answer(200, page([commit()])) }, { log });
        const results = await connector.call("load");

        assert.equal(results.length, 1, log);
        assert.equal(results[0].uri, "https://dev-null.sh/@someone/commits/01a25c4a-ad5a-7aa3-b6b5-5c9e148674b0");
        connector.requests.forEach((request) => verifySignedRequest(request));
    }
});

// A log of numbered commits, in pages of two, newest first: a commit's number says when it was posted, so the higher
// the newer. `top()` is the number of the newest one, and `at` when each was posted.
const minute = (number) => new Date(Date.UTC(2026, 11, 9, 12, 0, 0) + number * 60000).toISOString().replace(".000Z", "Z");
const numbered = (number, at = minute) => commit({ id: `00000000-0000-0000-0000-${String(number).padStart(12, "0")}`, html_url: `https://dev-null.sh/@someone/commits/${number}`, created_at: at(number) });
const logOf = (top, at = minute) => (address) => {
    const start = Number(address.searchParams.get("cursor") ?? top());
    return answer(200, page([numbered(start, at), numbered(start - 1, at)], start - 2 > 0 ? String(start - 2) : null));
};
const numbers = (results) => Array.from(results, (result) => Number(result.uri.split("/").pop()));
const seenKey = `seen:${account.data.id}:following`;

test("a first load reads a few pages, and the next one stops at what it has seen", async () => {
    let top = 100;
    const routes = { "GET /api/v1/log/following": logOf(() => top) };

    const storage = new Map();
    const first = connectorWith(routes, {}, storage);
    assert.deepEqual(numbers(await first.call("load")), [100, 99, 98, 97, 96, 95]);
    // Who the feed is, once, then three pages.
    assert.deepEqual(requested(first), ["GET /api/v1/me", "GET /api/v1/log/following", "GET /api/v1/log/following?cursor=98", "GET /api/v1/log/following?cursor=96"]);
    assert.equal(storage.get(seenKey), minute(100));

    // Nothing new: one page is enough to see that.
    const second = connectorWith(routes, {}, storage);
    await second.call("load");
    assert.deepEqual(requested(second), ["GET /api/v1/log/following"]);

    // Five new commits: it reads on until it is past commit 100.
    top = 105;
    const third = connectorWith(routes, {}, storage);
    assert.deepEqual(numbers(await third.call("load")), [105, 104, 103, 102, 101, 100, 99, 98]);
    assert.equal(storage.get(seenKey), minute(105));
});

test("being away for longer than one load can make up delays commits, and loses none", async () => {
    let top = 100;
    const routes = { "GET /api/v1/log/following": logOf(() => top) };
    const storage = new Map();
    await connectorWith(routes, {}, storage).call("load");

    // Twenty-six new commits, and a load reads ten pages of two.
    top = 126;
    const delivered = new Set();
    const away = connectorWith(routes, {}, storage);
    numbers(await away.call("load")).forEach((number) => delivered.add(number));
    assert.equal(away.requests.length, 10);
    assert.ok(!delivered.has(106) && delivered.has(107));

    // The next load sees nothing new at the top, and reads on where that one stopped.
    const next = connectorWith(routes, {}, storage);
    numbers(await next.call("load")).forEach((number) => delivered.add(number));
    for (let number = 101; number <= 126; number++) {
        assert.ok(delivered.has(number), `commit ${number} never arrived`);
    }

    // And then it is caught up: one page a load again.
    const caughtUp = connectorWith(routes, {}, storage);
    await caughtUp.call("load");
    assert.deepEqual(requested(caughtUp), ["GET /api/v1/log/following"]);
});

test("commits posted in the same second as the last one seen are not skipped", async () => {
    // Commits 100, 101 and 102 share a second. Only 100 was there at the last load.
    const at = (number) => minute(number >= 100 && number <= 102 ? 100 : number);
    let top = 100;
    const routes = { "GET /api/v1/log/following": logOf(() => top, at) };
    const storage = new Map();
    await connectorWith(routes, {}, storage).call("load");

    top = 103;
    const results = numbers(await connectorWith(routes, {}, storage).call("load"));

    assert.ok(results.includes(102) && results.includes(101), `got ${results}`);
});

test("a page with nothing to show on it doesn't end the reading", async () => {
    const tombstone = { id: "gone", parent_id: null, deleted_at: "2026-12-09T19:00:00Z", replies_count: 2 };
    const connector = connectorWith({
        "GET /api/v1/log/following": (address) => address.searchParams.get("cursor") == null
            ? answer(200, page([tombstone, tombstone], "more"))
            : answer(200, page([commit()]))
    });

    assert.equal((await connector.call("load")).length, 1);
});

test("what one account has read says nothing of another account's log", async () => {
    const storage = new Map([[seenKey, minute(100)], remembered(otherAccount)]);
    const connector = connectorWith({ "GET /api/v1/me": () => answer(200, otherAccount), "GET /api/v1/log/following": logOf(() => 100) }, {}, storage);

    // A first load for this account: three pages, however much the other had read.
    assert.equal((await connector.call("load")).length, 6);
    assert.equal(storage.get(`seen:${otherAccount.data.id}:following`), minute(100));
});

test("a deleted commit's tombstone is left out", async () => {
    const tombstone = { id: "gone", parent_id: null, deleted_at: "2026-12-09T19:00:00Z", replies_count: 2 };
    const connector = connectorWith({ "GET /api/v1/log/following": () => answer(200, page([tombstone, commit()])) });

    assert.equal((await connector.call("load")).length, 1);
});

test("an empty log is an empty timeline", async () => {
    const connector = connectorWith({ "GET /api/v1/log/following": () => answer(200, page([])) });

    assert.deepEqual(plain(await connector.call("load")), []);
});

test("verify names the feed after the account", async () => {
    const storage = new Map();
    const connector = connectorWith({ "GET /api/v1/me": () => answer(200, account) }, {}, storage);
    const verification = plain(await connector.call("verify"));

    assert.equal(verification.displayName, "@someone");
    assert.equal(verification.icon, "https://avatars.example/someone.png");
    assert.deepEqual({ ...verification.accountIdentity }, { kind: "identity", name: "Some One", username: "@someone", avatar: "https://avatars.example/someone.png", uri: "https://dev-null.sh/@someone" });
    assert.equal(JSON.parse(storage.get("account")).id, account.data.id);
});

test("an answer that isn't the API's is an error, not an empty log or a signed-out feed", async () => {
    // What a network's own sign-in page looks like to a connector: success, and no JSON.
    const page200 = () => new Response("<html><body>Please sign in to the hotel Wi-Fi</body></html>", { status: 200, headers: { "content-type": "text/html" } });

    await assert.rejects(connectorWith({ "GET /api/v1/me": page200 }).call("verify"), (error) => error.code == "bad_answer" && /can't be read/.test(error.userMessage));
    await assert.rejects(connectorWith({ "GET /api/v1/log/following": page200 }).call("load"), (error) => error.code == "bad_answer");
    // JSON, but not an answer to what was asked.
    await assert.rejects(connectorWith({ "GET /api/v1/log/following": () => answer(200, {}) }).call("load"), (error) => error.code == "bad_answer");
    await assert.rejects(connectorWith({ "GET /api/v1/me": () => answer(200, { data: {} }) }).call("verify"), (error) => error.code == "bad_answer");

    // On a later page, it leaves what was read so far unremembered, so nothing is skipped the next time.
    const storage = new Map();
    const partial = connectorWith({ "GET /api/v1/log/following": (address) => address.searchParams.get("cursor") == null ? answer(200, page([commit()], "more")) : page200() }, {}, storage);
    await assert.rejects(partial.call("load"), (error) => error.code == "bad_answer");
    assert.ok(!storage.has(seenKey));
});

test("a key that isn't approved yet still saves the feed, and the timeline says how to approve it", async () => {
    const storage = new Map();
    const connector = connectorWith({ "GET /api/v1/me": notApproved }, {}, storage);

    assert.deepEqual(plain(await connector.call("verify")), { displayName: "/dev/null (not signed in)" });

    const [prompt] = await connector.call("load");
    const link = new URL(prompt.body.match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&"));
    assert.equal(link.origin + link.pathname, "https://dev-null.sh/mobile/authorize");
    assert.equal(link.searchParams.get("fingerprint"), connector.evaluate("devnullFingerprint()"));
    assert.equal(link.searchParams.get("code_challenge_method"), "S256");
    assert.match(link.searchParams.get("code_challenge"), /^[A-Za-z0-9_-]{43}$/);
    assert.match(link.searchParams.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:[0-9]{1,5}([/?]|$)/);
    assert.ok(link.searchParams.get("device_name").length > 0);

    // It keeps its place in the timeline from one load to the next.
    const [again] = await connectorWith({ "GET /api/v1/me": notApproved }, {}, storage).call("load");
    assert.equal(again.uri, prompt.uri);
    assert.equal(again.date.getTime(), prompt.date.getTime());
});

test("pasting the approval link signs the feed in, and takes the prompt away", async () => {
    const storage = new Map();
    await connectorWith({ "GET /api/v1/me": notApproved }, {}, storage).call("load");
    assert.ok(storage.has("signInDate"));

    let approved = false;
    const connector = connectorWith({
        "GET /api/v1/me": () => approved ? answer(200, account) : notApproved(),
        "GET /api/v1/log/following": () => approved ? answer(200, page([commit()])) : notApproved(),
        "POST /api/v1/devices": (address, request) => {
            const { code, code_verifier } = JSON.parse(request.body);
            assert.equal(code, "c0de".repeat(16));
            assert.match(code_verifier, /^[A-Za-z0-9._~-]{43,128}$/);
            approved = true;
            return answer(200, account);
        }
    }, {}, storage);
    connector.set("approvalLink", `http://127.0.0.1:49813/tapestry?code=${"c0de".repeat(16)}&state=${connector.evaluate("devnullApprovalState()")}`);

    const results = plain(await connector.call("load"));

    assert.deepEqual(results.map((result) => result.kind), ["item", "item-removal"]);
    assert.equal(results[1].uri, "https://dev-null.sh/settings/devices#tapestry-sign-in");
    assert.ok(!storage.has("signInDate"));
    connector.requests.forEach((request) => verifySignedRequest(request));

    // The verifier is the one the approval link's challenge was made from (RFC 7636, S256).
    const { createHash } = await import("node:crypto");
    const challenge = new URL(connector.evaluate("devnullApprovalUrl()")).searchParams.get("code_challenge");
    const verifier = JSON.parse(connector.requests[1].body).code_verifier;
    assert.equal(createHash("sha256").update(verifier).digest("base64url"), challenge);
});

test("an approval link that is used up, or another key's, leaves the prompt, saying so", async () => {
    const expired = connectorWith({
        "GET /api/v1/me": notApproved,
        "POST /api/v1/devices": () => answer(400, { message: "This sign-in has expired or was already used. Sign in again in the app.", code: "invalid_grant" })
    });
    expired.set("approvalLink", approvalLinkFor(expired));
    const [prompt] = await expired.call("load");
    assert.match(prompt.body, /didn't work/);
    assert.deepEqual(requested(expired), ["GET /api/v1/me", "POST /api/v1/devices"]);

    // The state says the link answers another key's request, so its code isn't even tried.
    const foreign = connectorWith({ "GET /api/v1/me": notApproved }, { approvalLink: `http://127.0.0.1:49813/tapestry?code=${"c0de".repeat(16)}&state=${"0".repeat(32)}` });
    const [unsaid] = await foreign.call("load");
    assert.equal(foreign.requests.length, 1);
    assert.ok(!unsaid.body.includes("didn't work"));

    // Cancelling on the web sends an error back in place of a code.
    const cancelled = connectorWith({ "GET /api/v1/me": notApproved });
    cancelled.set("approvalLink", `http://127.0.0.1:49813/tapestry?error=access_denied&state=${cancelled.evaluate("devnullApprovalState()")}`);
    await cancelled.call("load");
    assert.equal(cancelled.requests.length, 1);
});

test("what fills the Approval Link the rest of the time is no code, and nothing is made of it", async () => {
    // Its default, what someone typed to get past an empty field, and an address with no code in it.
    for (const filler of [undefined, "none", ".", "n/a", "http://127.0.0.1:49813/tapestry"]) {
        const connector = connectorWith({ "GET /api/v1/me": notApproved }, filler === undefined ? {} : { approvalLink: filler });
        const [prompt] = await connector.call("load");

        assert.deepEqual(requested(connector), ["GET /api/v1/me"], String(filler));
        assert.ok(!prompt.body.includes("didn't work"), String(filler));
    }

    // Signed in, it changes nothing either.
    const signedIn = connectorWith({ "GET /api/v1/log/following": () => answer(200, page([commit()])) }, { approvalLink: "." });
    assert.equal((await signedIn.call("load")).length, 1);
});

test("no text setting starts empty, since Tapestry takes no feed with an empty one", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { connectorDirectory } = await import("../tools/tapestry.mjs");
    const { inputs } = JSON.parse(fs.readFileSync(path.join(connectorDirectory, "ui-config.json"), "utf8"));

    for (const input of inputs.filter((input) => (input.type ?? "text") == "text")) {
        assert.ok((input.value ?? "").trim().length > 0, `${input.name} has no default value`);
    }
});

test("an error from the API reaches the user in its own words", async () => {
    const limited = connectorWith({ "GET /api/v1/log/following": () => answer(429, { message: "Too Many Attempts.", code: "rate_limited" }) });
    await assert.rejects(limited.call("load"), (error) => error.message == "Too Many Attempts." && error.status == 429 && error.code == "rate_limited");

    const broken = connectorWith({ "GET /api/v1/log/following": () => new Response("<html>Bad gateway</html>", { status: 502 }) });
    await assert.rejects(broken.call("load"), /dev-null\.sh answered 502/);

    // What a failed load stored isn't kept, so the next one starts from the same place.
    const storage = new Map();
    let calls = 0;
    const flaky = connectorWith({ "GET /api/v1/log/following": () => ++calls == 1 ? answer(200, page([commit()], "next")) : answer(500, { message: "Server Error" }) }, {}, storage);
    await assert.rejects(flaky.call("load"), /Server Error/);
    assert.deepEqual([...storage.keys()], ["deviceKey"]);
});
