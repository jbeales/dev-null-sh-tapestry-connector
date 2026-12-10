// What a commit offers in the timeline, and what each action sends to dev-null.sh: starring, voting, threads,
// deleting, and composing a commit, a reply or a quote.

import assert from "node:assert/strict";
import test from "node:test";

import { account, answer, commit, connectorWith, plain, remembered, requested, verifySignedRequest } from "./helpers.mjs";

const other = { type: "user", id: "01a13fa8-0000-7000-8000-00000000beef", handle: "other", name: "Other Dev", avatar_url: "https://avatars.example/other.png", html_url: "https://dev-null.sh/@other" };
const theirs = (changes = {}) => commit({ id: "01a25c4a-ad5a-7aa3-b6b5-00000000aaaa", html_url: "https://dev-null.sh/@other/commits/01a25c4a-ad5a-7aa3-b6b5-00000000aaaa", author: other, ...changes });
const poll = (changes = {}) => ({ id: "p1", closes_at: "2026-12-10T19:32:07Z", is_closed: false, has_voted: false, total_votes: null, options: [
    { id: "o1", label: "Tabs", votes_count: null, voted: false, percentage: null },
    { id: "o2", label: "Spaces", votes_count: null, voted: false, percentage: null }
], ...changes });

/** A connector signed in as `account`, a member of `organizations`, and the item it makes of a commit. */
function signedIn(routes = {}, organizations = []) {
    const connector = connectorWith(routes, {}, new Map([remembered(account, organizations)]));
    return { connector, item: (shown) => connector.evaluate("itemForCommit")(shown) };
}

const actions = (item) => [...item.actions].sort();

test("a commit offers what its reader can do with it", () => {
    const { item } = signedIn();

    assert.deepEqual(actions(item(theirs())), ["quote", "reply", "star", "thread"]);
    assert.deepEqual(actions(item(theirs({ starred: true }))), ["quote", "reply", "thread", "unstar"]);
    // Their own: nothing to star, something to delete.
    assert.deepEqual(actions(item(commit())), ["delete", "quote", "reply", "thread"]);
    // Posted as an organization, it is the organization's, even with an id like the user's.
    assert.deepEqual(actions(item(commit({ author: { ...commit().author, type: "organization" } }))), ["quote", "reply", "star", "thread"]);
});

test("an organization's commit is its members' own, as the server has it", () => {
    const acme = { type: "organization", id: "01a13fa8-0000-7000-8000-00000000ac3e", handle: "Acme", name: "Acme", avatar_url: null, html_url: "https://dev-null.sh/@Acme" };
    const byAcme = (changes = {}) => theirs({ author: acme, ...changes });
    const pollOf = (shown) => shown.attachments.find((attachment) => attachment.kind == "poll");

    // A member can delete it, and can no more star it or vote on its poll than on their own.
    const member = signedIn({}, [{ id: acme.id, handle: "acme" }]).item;
    assert.deepEqual(actions(member(byAcme())), ["delete", "quote", "reply", "thread"]);
    assert.equal(pollOf(member(byAcme({ poll: poll() }))).action, undefined);
    // By its handle too, should the API name the organization by another id than the profile's.
    assert.deepEqual(actions(signedIn({}, [{ id: "another-id", handle: "ACME" }]).item(byAcme())), ["delete", "quote", "reply", "thread"]);

    // Anyone else can star it and vote.
    const stranger = signedIn({}, [{ id: "01a13fa8-0000-7000-8000-0000000000ff", handle: "other-org" }]).item;
    assert.deepEqual(actions(stranger(byAcme())), ["quote", "reply", "star", "thread"]);
    assert.equal(pollOf(stranger(byAcme({ poll: poll() }))).action, "vote");
});

test("a poll can be voted in once, by anyone but its author, while it is open", () => {
    const { item } = signedIn();
    const pollOf = (shown) => item(shown).attachments.find((attachment) => attachment.kind == "poll");

    assert.equal(pollOf(theirs({ poll: poll() })).action, "vote");
    assert.ok(item(theirs({ poll: poll() })).actions.has("refresh"));

    assert.equal(pollOf(theirs({ poll: poll({ has_voted: true }) })).action, undefined);
    assert.equal(pollOf(commit({ poll: poll() })).action, undefined);
    assert.equal(pollOf(theirs({ poll: poll({ is_closed: true }) })).action, undefined);
    assert.ok(!item(theirs({ poll: poll({ is_closed: true }) })).actions.has("refresh"));
    // Not open before its commit is approved.
    assert.equal(pollOf(theirs({ poll: poll(), status: "pending" })).action, undefined);
});

test("starring and unstarring tell the server and swap the button", async () => {
    const path = "/api/v1/commits/01a25c4a-ad5a-7aa3-b6b5-00000000aaaa/star";
    const { connector, item } = signedIn({
        [`POST ${path}`]: () => answer(200, { data: theirs({ starred: true }) }),
        [`DELETE ${path}`]: () => answer(200, { data: theirs() })
    });

    const starred = await connector.call("performAction", "star", item(theirs()));
    assert.deepEqual(actions(starred), ["quote", "reply", "thread", "unstar"]);

    const unstarred = await connector.call("performAction", "unstar", starred);
    assert.deepEqual(actions(unstarred), ["quote", "reply", "star", "thread"]);

    assert.deepEqual(requested(connector), [`POST ${path}`, `DELETE ${path}`]);
    for (const request of connector.requests) {
        assert.equal(request.body, undefined);
        assert.equal(request.headers["Content-Type"], undefined);
        verifySignedRequest(request);
    }
});

test("nothing is shown as done that the server didn't say it did", async () => {
    const path = "/api/v1/commits/01a25c4a-ad5a-7aa3-b6b5-00000000aaaa";
    const page200 = () => new Response("<html>Please sign in to the Wi-Fi</html>", { status: 200, headers: { "content-type": "text/html" } });

    for (const strange of [page200, () => answer(200, {}), () => answer(200, { data: [] })]) {
        const { connector, item } = signedIn({ [`POST ${path}/star`]: strange, [`POST ${path}/poll/votes`]: strange, [`DELETE ${path}`]: strange });

        const starred = item(theirs());
        await assert.rejects(connector.call("performAction", "star", starred), (error) => error.code == "bad_answer");
        assert.deepEqual(actions(starred), ["quote", "reply", "star", "thread"]);

        const polled = item(theirs({ poll: poll() }));
        await assert.rejects(connector.call("performAction", "vote", polled, "o2"), (error) => error.code == "bad_answer");
        assert.equal(polled.attachments[0].value, undefined);
    }

    // Deleting answers with nothing at all when it worked. A page in its place is not that.
    const { connector, item } = signedIn({ [`DELETE ${path}`]: page200 });
    await assert.rejects(connector.call("performAction", "delete", item(theirs())), (error) => error.code == "bad_answer");
});

test("a vote goes to the server, and its answer's results replace the poll", async () => {
    const results = poll({ has_voted: true, total_votes: 3, options: [
        { id: "o1", label: "Tabs", votes_count: 1, voted: false, percentage: 33 },
        { id: "o2", label: "Spaces", votes_count: 2, voted: true, percentage: 67 }
    ] });
    const { connector, item } = signedIn({
        "POST /api/v1/commits/01a25c4a-ad5a-7aa3-b6b5-00000000aaaa/poll/votes": (address, request) => {
            assert.deepEqual(JSON.parse(request.body), { option: "o2" });
            return answer(200, { data: theirs({ poll: results }) });
        }
    });

    const voted = plain(await connector.call("performAction", "vote", item(theirs({ poll: poll() })), "o2"));
    const [attachment] = voted.attachments;

    assert.deepEqual(attachment.options, [{ title: "Tabs", votes: 1, id: "o1" }, { title: "Spaces", votes: 2, id: "o2" }]);
    assert.equal(attachment.value, "o2");
    // A vote is final.
    assert.equal(attachment.action, undefined);
    verifySignedRequest(connector.requests[0]);

    await assert.rejects(connector.call("performAction", "vote", item(theirs()), "o2"), /no poll/);
});

test("a thread is what the commit replies to, the commit, then what was said under it", async () => {
    const id = "01a25c4a-ad5a-7aa3-b6b5-00000000aaaa";
    const numbered = (number, changes = {}) => theirs({ id: `00000000-0000-0000-0000-${String(number).padStart(12, "0")}`, html_url: `https://dev-null.sh/@other/commits/${number}`, body: `commit ${number}`, ...changes });
    const tombstone = { id: "gone", parent_id: null, deleted_at: "2026-12-09T19:00:00Z", replies_count: 2 };

    const { connector, item } = signedIn({
        [`GET /api/v1/commits/${id}`]: () => answer(200, { data: theirs({ parent_id: "x", body: "the commit" }), ancestors: [tombstone, numbered(1), numbered(2, { parent_id: "y" })], reply_participants: [] }),
        [`GET /api/v1/commits/${id}/replies`]: (address) => address.searchParams.get("cursor") == null
            ? answer(200, { data: [numbered(3, { parent_id: id })], meta: { next_cursor: "more" } })
            : answer(200, { data: [numbered(4, { parent_id: id })], meta: { next_cursor: null } })
    });

    const thread = plain(await connector.call("performAction", "thread", item(theirs())));

    assert.deepEqual(thread.map((entry) => entry.body), ["<p>commit 1</p>", "<p>commit 2</p>", "<p>the commit</p>", "<p>commit 3</p>", "<p>commit 4</p>"]);
    // Its place in the thread says what each one replies to.
    assert.ok(thread.every((entry) => entry.annotations === undefined));
    assert.deepEqual(requested(connector), [`GET /api/v1/commits/${id}`, `GET /api/v1/commits/${id}/replies`, `GET /api/v1/commits/${id}/replies?cursor=more`]);
});

test("a commit deleted since it was loaded leaves the timeline, and what was said under it still shows", async () => {
    const id = "01a25c4a-ad5a-7aa3-b6b5-00000000aaaa";
    const gone = () => answer(404, { message: "This commit isn't available.", code: "commit_unavailable" });
    const reply = theirs({ id: "01a25c4a-ad5a-7aa3-b6b5-00000000bbbb", html_url: "https://dev-null.sh/@other/commits/reply", parent_id: id, body: "a reply" });

    // Its page is gone, its replies are not.
    const { connector, item } = signedIn({ [`GET /api/v1/commits/${id}`]: gone, [`GET /api/v1/commits/${id}/replies`]: () => answer(200, { data: [reply], meta: { next_cursor: null } }) });
    const thread = plain(await connector.call("performAction", "thread", item(theirs())));
    assert.deepEqual(thread.map((entry) => [entry.kind, entry.uri]), [["item-removal", theirs().html_url], ["item", "https://dev-null.sh/@other/commits/reply"]]);

    // Nothing left of it at all.
    const nothing = signedIn({ [`GET /api/v1/commits/${id}`]: gone, [`GET /api/v1/commits/${id}/replies`]: gone });
    assert.deepEqual(plain(await nothing.connector.call("performAction", "thread", nothing.item(theirs()))).map((entry) => entry.kind), ["item-removal"]);
    assert.deepEqual(plain(await nothing.connector.call("performAction", "refresh", nothing.item(theirs()))).map((entry) => [entry.kind, entry.uri]), [["item-removal", theirs().html_url]]);

    // Any other failure is a failure, and removes nothing.
    const broken = signedIn({ [`GET /api/v1/commits/${id}`]: () => answer(500, { message: "Server Error" }) });
    await assert.rejects(broken.connector.call("performAction", "thread", broken.item(theirs())), /Server Error/);
    await assert.rejects(broken.connector.call("performAction", "refresh", broken.item(theirs())), /Server Error/);
});

test("refreshing an item reads the commit again, and still says what it replies to", async () => {
    const id = "01a25c4a-ad5a-7aa3-b6b5-00000000aaaa";
    const { connector, item } = signedIn({
        [`GET /api/v1/commits/${id}`]: () => answer(200, { data: theirs({ parent_id: "x", starred: true }), ancestors: [commit({ id: "x" })], reply_participants: [] })
    });

    const [refreshed] = plain(await connector.call("performAction", "refresh", item(theirs({ parent_id: "x" }))));

    assert.deepEqual(actions(refreshed), ["quote", "reply", "thread", "unstar"]);
    assert.deepEqual(refreshed.annotations.map((annotation) => annotation.text), ["Replying to @someone"]);
});

test("deleting a commit takes it out of the timeline", async () => {
    const { connector, item } = signedIn({ "DELETE /api/v1/commits/01a25c4a-ad5a-7aa3-b6b5-5c9e148674b0": () => answer(204) });

    const results = plain(await connector.call("performAction", "delete", item(commit())));

    assert.deepEqual(results.map((result) => [result.kind, result.uri]), [["item-removal", "https://dev-null.sh/@someone/commits/01a25c4a-ad5a-7aa3-b6b5-5c9e148674b0"]]);
    verifySignedRequest(connector.requests[0]);
});

test("a new commit's composer takes text and maybe a poll, within the server's limits", async () => {
    const { connector } = signedIn();
    const draft = plain(await connector.call("performAction", "newCommit", null));

    assert.equal(draft.kind, "draft");
    assert.deepEqual([...draft.actions], ["send"]);
    assert.equal(draft.header, "New Commit");
    assert.deepEqual(draft.rules.characterCounter, { fields: ["body"], characterLimit: { maxLength: 4000 } });
    assert.equal(draft.rules.fields.body.availability, "required");
    assert.deepEqual(draft.rules.attachments, { slots: { poll: [{ allow: ["poll"] }] }, combinations: [["poll"]] });
    assert.deepEqual(draft.rules.poll.options, { min: 2, max: 4, characterLimit: { maxLength: 50 } });
    // Only the lengths the server knows, a day first, since the first is the one a new poll starts with.
    assert.deepEqual(draft.rules.poll.duration.presets.map((preset) => preset.seconds / 60), [1440, 60, 4320, 10080]);
    assert.equal(draft.rules.poll.duration.range, undefined);
    // No images: there is no slot for them.
    assert.equal(draft.rules.media, undefined);

    // A link counts as 23 characters when it is longer than that, and as it is when it is shorter, as on the server.
    const [[pattern, weight]] = Object.entries(draft.rules.fields.body.weights);
    assert.equal(weight, 23);
    const weighted = (text) => text.match(new RegExp(pattern, "g")) ?? [];
    assert.deepEqual(weighted("see https://example.com/a/very/long/path?x=1, ok"), ["https://example.com/a/very/long/path?x=1"]);
    assert.deepEqual(weighted("see https://a.co and http://example.org/x"), []);
    assert.ok(weighted("https://example.org/abcd").every((link) => link.length >= 23));
});

test("a reply's composer shows the commit it answers, and a quote's the commit it quotes", async () => {
    const { connector, item } = signedIn();

    const reply = plain(await connector.call("performAction", "reply", item(theirs())));
    assert.equal(reply.header, "Reply to Other Dev");
    assert.equal(reply.context[0].uri, theirs().html_url);
    assert.equal(reply.metadata.parentId, theirs().id);
    assert.equal(reply.attachments, undefined);
    // Neither a poll nor anything else can go on a reply.
    assert.equal(reply.rules.attachments, undefined);
    assert.equal(reply.rules.poll, undefined);

    const quote = plain(await connector.call("performAction", "quote", item(theirs())));
    assert.equal(quote.header, "Quote Other Dev");
    assert.equal(quote.attachments[0].uri, theirs().html_url);
    assert.equal(quote.metadata.quotedId, theirs().id);
    assert.deepEqual(quote.rules.attachments, { slots: { quote: [{ allow: ["item"] }] }, combinations: [["quote"]] });
    assert.equal(quote.rules.poll, undefined);

    // Everything the composer keeps for later is text, as Tapestry's metadata has to be.
    for (const draft of [reply, quote]) {
        assert.ok(Object.values(draft.metadata).every((value) => typeof value == "string"));
    }
});

test("sending a draft makes the commit, and puts it in the timeline as it stands", async () => {
    const sent = [];
    const { connector, item } = signedIn({
        "POST /api/v1/commits": (address, request) => {
            const payload = JSON.parse(request.body);
            sent.push(payload);
            return answer(201, { data: commit({ body: payload.body, status: "pending", parent_id: payload.parent_id ?? null, quoted_commit_id: payload.quoted_commit_id ?? null }) });
        }
    });
    const send = async (draft, changes) => plain(await connector.call("performAction", "send", Object.assign(draft, changes)));

    // A commit of one's own.
    const [made] = await send(await connector.call("performAction", "newCommit", null), { body: "shipped it 🚀" });
    assert.deepEqual(sent.pop(), { body: "shipped it 🚀" });
    assert.equal(made.body, "<p>shipped it 🚀</p>");
    // Until it is reviewed, only its author sees it.
    assert.deepEqual(made.annotations.map((annotation) => annotation.text), ["Pending review"]);
    assert.ok(made.actions.has("delete"));

    // With a poll: the composer's seconds become the server's minutes, and options left empty are dropped.
    await send(await connector.call("performAction", "newCommit", null), {
        body: "tabs or spaces?",
        attachments: [{ kind: "poll", options: [{ title: "Tabs" }, { title: "Spaces" }, { title: "" }], duration: 259200 }]
    });
    assert.deepEqual(sent.pop(), { body: "tabs or spaces?", poll: { options: ["Tabs", "Spaces"], duration: 4320 } });

    // A reply names its parent, and the new item says whom it answers.
    const [reply] = await send(await connector.call("performAction", "reply", item(theirs())), { body: "agreed" });
    assert.deepEqual(sent.pop(), { body: "agreed", parent_id: theirs().id });
    assert.deepEqual(reply.annotations.map((annotation) => [annotation.text, annotation.uri]), [["Replying to @other", theirs().html_url], ["Pending review", undefined]]);

    // A quote names what it quotes.
    await send(await connector.call("performAction", "quote", item(theirs())), { body: "this" });
    assert.deepEqual(sent.pop(), { body: "this", quoted_commit_id: theirs().id });

    assert.equal(connector.requests.length, 4);
    connector.requests.forEach((request) => verifySignedRequest(request));
});

test("what the server refuses, the composer is told in the server's words", async () => {
    const refusals = [
        answer(422, { message: "The body field is required.", errors: { body: ["The body field is required."] } }),
        answer(403, { message: "Welcome! Your first commit has to come from the web, so you can read the commit rules first: https://dev-null.sh. After that, commit from anywhere.", code: "commit_rules_required" }),
        answer(429, { message: "Too Many Attempts.", code: "rate_limited" })
    ];
    const { connector } = signedIn({ "POST /api/v1/commits": () => refusals.shift() });
    const draft = async () => Object.assign(await connector.call("performAction", "newCommit", null), { body: "hello" });

    await assert.rejects(connector.call("performAction", "send", await draft()), (error) => error.userMessage == "The body field is required." && error.status == 422);
    await assert.rejects(connector.call("performAction", "send", await draft()), (error) => /first commit has to come from the web/.test(error.userMessage) && error.code == "commit_rules_required");
    await assert.rejects(connector.call("performAction", "send", await draft()), (error) => error.userMessage == "Too Many Attempts.");
});

test("a commit that may have been made is not offered for sending again without a warning", async () => {
    const { connector } = signedIn({ "POST /api/v1/commits": () => new Response("<html>Gateway timeout page</html>", { status: 200 }) });
    const draft = Object.assign(await connector.call("performAction", "newCommit", null), { body: "hello" });

    await assert.rejects(connector.call("performAction", "send", draft), (error) => /may have taken this commit/.test(error.userMessage) && /before you send it again/.test(error.userMessage));
});

test("an action the connector doesn't know fails rather than doing nothing", async () => {
    const { connector, item } = signedIn();

    await assert.rejects(connector.call("performAction", "boost", item(theirs())), /not implemented/);
});

test("every action the connector gives an item or a draft is one actions.json declares", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const { connectorDirectory } = await import("../tools/tapestry.mjs");
    const declared = JSON.parse(fs.readFileSync(path.join(connectorDirectory, "actions.json"), "utf8"));
    const ids = (target) => declared[target].map((action) => action.id);

    const { connector, item } = signedIn();
    const offered = new Set([
        ...item(theirs()).actions, ...item(theirs({ starred: true })).actions, ...item(commit()).actions, ...item(theirs({ poll: poll() })).actions,
        item(theirs({ poll: poll() })).attachments[0].action
    ]);
    assert.deepEqual([...offered].sort(), ids("items").sort());

    const draft = await connector.call("performAction", ids("feeds")[0], null);
    assert.deepEqual([...draft.actions], ids("drafts"));
});
