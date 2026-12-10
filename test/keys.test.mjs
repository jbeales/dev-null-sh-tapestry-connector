// The key a feed signs in with: made by the connector, kept in the feed's storage, and shared with the same feed on
// the user's other devices once it is approved, so that approving it once is enough for all of them.

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import { connectorDirectory } from "../tools/tapestry.mjs";
import { account, answer, approvalLinkFor, commit, deviceKey, fingerprintOf, freshConnectorWith, otherAccount, otherDeviceKey, plain, remembered, requested, routesFor, verifySignedRequest } from "./helpers.mjs";

const secretPattern = /^[0-9a-f]{64}$/;
const signers = (connector) => connector.requests.map((request) => verifySignedRequest(request));
const promptedFor = (prompt) => new URL(prompt.body.match(/href="([^"]+)"/)[1].replaceAll("&amp;", "&")).searchParams.get("fingerprint");

test("a new feed makes itself a key, and keeps it to itself until it is approved", async () => {
    const storage = new Map();
    const synced = new Map();
    const connector = freshConnectorWith(routesFor(new Set()), {}, storage, synced);

    assert.deepEqual(plain(await connector.call("verify")), { displayName: "/dev/null (not signed in)" });

    const secret = storage.get("deviceKey");
    assert.match(secret, secretPattern);
    // Nothing is shared that isn't approved.
    assert.equal(synced.size, 0);

    // Loading then asks for that same key to be approved, without ever showing its secret.
    const [prompt] = await connector.call("load");
    assert.equal(storage.get("deviceKey"), secret);
    assert.equal(promptedFor(prompt), fingerprintOf(secret));
    assert.ok(prompt.body.includes(fingerprintOf(secret)));
    assert.ok(!JSON.stringify(plain(prompt)).includes(secret));
    assert.ok(!connector.requests.some((request) => JSON.stringify(request).includes(secret)));
});

test("no two feeds make the same key", async () => {
    const secrets = new Set();
    for (let round = 0; round < 5; round++) {
        const storage = new Map();
        await freshConnectorWith(routesFor(new Set()), {}, storage).call("verify");
        secrets.add(storage.get("deviceKey"));
    }
    assert.equal(secrets.size, 5);
});

test("there is no setting for a key, or anything else secret, to be typed into", () => {
    const { inputs } = JSON.parse(fs.readFileSync(path.join(connectorDirectory, "ui-config.json"), "utf8"));

    assert.deepEqual(inputs.map((input) => input.name), ["approvalLink", "log"]);
    assert.ok(inputs.every((input) => input.type != "password"));
});

test("approving a key signs the feed in, and shares the key", async () => {
    const approved = new Set();
    const storage = new Map([["deviceKey", deviceKey]]);
    const synced = new Map();
    const connector = freshConnectorWith({
        ...routesFor(approved, [commit()]),
        "POST /api/v1/devices": (address, request) => {
            // The code is redeemed by the device's own key, the one the approval link named.
            assert.equal(verifySignedRequest({ method: request.method, url: address.href, headers: request.headers, body: request.body }), fingerprintOf(deviceKey));
            approved.add(fingerprintOf(deviceKey));
            return answer(200, account);
        }
    }, {}, storage, synced);
    connector.set("approvalLink", approvalLinkFor(connector));

    const results = plain(await connector.call("load"));

    assert.deepEqual(results.map((result) => result.kind), ["item"]);
    assert.equal(synced.get("deviceKey"), deviceKey);
    assert.equal(JSON.parse(storage.get("account")).id, account.data.id);
});

test("a second device takes the key the first one shared, and is signed in with it", async () => {
    const storage = new Map();
    const synced = new Map([["deviceKey", deviceKey]]);
    const connector = freshConnectorWith(routesFor(new Set([fingerprintOf(deviceKey)]), [commit()]), {}, storage, synced);

    const results = plain(await connector.call("load"));

    assert.deepEqual(results.map((result) => result.kind), ["item"]);
    assert.equal(storage.get("deviceKey"), deviceKey);
    assert.equal(synced.get("deviceKey"), deviceKey);
    // It never made a key of its own: every request was signed with the shared one.
    assert.ok(signers(connector).every((fingerprint) => fingerprint == fingerprintOf(deviceKey)));
});

test("a shared key that isn't approved is never taken: the device makes its own", async () => {
    // What is in the shared store has the form of a key, and that is all that is known of it.
    const storage = new Map();
    const synced = new Map([["deviceKey", deviceKey]]);
    const connector = freshConnectorWith(routesFor(new Set()), {}, storage, synced);

    const [prompt] = await connector.call("load");

    assert.match(storage.get("deviceKey"), secretPattern);
    assert.notEqual(storage.get("deviceKey"), deviceKey);
    assert.equal(promptedFor(prompt), fingerprintOf(storage.get("deviceKey")));
    assert.equal(synced.get("deviceKey"), deviceKey);
});

test("a device whose own key isn't approved takes the shared one when that one is", async () => {
    // Both devices made a key before either heard of the other's. The other's got approved.
    const storage = new Map([["deviceKey", otherDeviceKey]]);
    const synced = new Map([["deviceKey", deviceKey]]);
    const connector = freshConnectorWith(routesFor(new Set([fingerprintOf(deviceKey)]), [commit()]), {}, storage, synced);

    const results = plain(await connector.call("load"));

    assert.deepEqual(results.map((result) => result.kind), ["item"]);
    assert.equal(storage.get("deviceKey"), deviceKey);
    assert.equal(synced.get("deviceKey"), deviceKey);
});

test("a device whose own key is the approved one shares it, in place of one that isn't", async () => {
    const storage = new Map([["deviceKey", deviceKey]]);
    const synced = new Map([["deviceKey", otherDeviceKey]]);
    const routes = routesFor(new Set([fingerprintOf(deviceKey)]), [commit()]);

    const results = plain(await freshConnectorWith(routes, {}, storage, synced).call("load"));

    assert.deepEqual(results.map((result) => result.kind), ["item"]);
    assert.equal(storage.get("deviceKey"), deviceKey);
    assert.equal(synced.get("deviceKey"), deviceKey);

    // From then on they agree, and it costs nothing more: one request for the log.
    const next = freshConnectorWith(routes, {}, storage, synced);
    await next.call("load");
    assert.deepEqual(requested(next), ["GET /api/v1/log/following"]);
});

test("two devices each approved with their own key keep them, and leave the shared one alone", async () => {
    const approved = new Set([fingerprintOf(deviceKey), fingerprintOf(otherDeviceKey)]);
    const synced = new Map([["deviceKey", deviceKey]]);
    const first = new Map([["deviceKey", deviceKey]]);
    const second = new Map([["deviceKey", otherDeviceKey]]);

    let checks = 0;
    for (let round = 0; round < 3; round++) {
        await freshConnectorWith(routesFor(approved, [commit()]), {}, first, synced).call("load");
        const device = freshConnectorWith(routesFor(approved, [commit()]), {}, second, synced);
        await device.call("load");
        checks += signers(device).filter((fingerprint) => fingerprint == fingerprintOf(deviceKey)).length;
    }

    assert.equal(first.get("deviceKey"), deviceKey);
    assert.equal(second.get("deviceKey"), otherDeviceKey);
    assert.equal(synced.get("deviceKey"), deviceKey);
    // The second device looked once at the shared key it doesn't use, not on every load.
    assert.equal(checks, 1);
});

test("a feed signed in as one account never takes a key approved for another", async () => {
    // The same feed, approved on the phone as one account and on another device as someone else.
    const approved = new Map([[fingerprintOf(deviceKey), account], [fingerprintOf(otherDeviceKey), otherAccount]]);
    const storage = new Map([["deviceKey", deviceKey], remembered(account)]);
    const synced = new Map([["deviceKey", otherDeviceKey]]);

    for (let round = 0; round < 2; round++) {
        const connector = freshConnectorWith({ ...routesFor(approved, [commit()]), "POST /api/v1/commits/c1/star": () => answer(200, { data: commit() }) }, {}, storage, synced);
        await connector.call("load");
        await connector.call("performAction", "star", { metadata: { id: "c1" }, actions: new Set(["star"]) });

        // Whatever it looked at, it acted with its own key.
        assert.equal(signers(connector).at(-1), fingerprintOf(deviceKey));
    }

    assert.equal(storage.get("deviceKey"), deviceKey);
    assert.equal(JSON.parse(storage.get("account")).id, account.data.id);
    // Nor does it take the other account's key out of the shared place: that one is approved too.
    assert.equal(synced.get("deviceKey"), otherDeviceKey);

    // Even signed out, it stays the feed of the account it was: it asks to be approved rather than change sides.
    approved.delete(fingerprintOf(deviceKey));
    const [prompt] = await freshConnectorWith(routesFor(approved), {}, storage, synced).call("load");
    assert.match(prompt.body, /Sign in to \/dev\/null/);
    assert.notEqual(storage.get("deviceKey"), otherDeviceKey);
});

test("a revoked key is replaced, and never offered for approval again", async () => {
    const approved = new Set([fingerprintOf(deviceKey)]);
    const storage = new Map([["deviceKey", deviceKey]]);
    const synced = new Map();

    await freshConnectorWith(routesFor(approved, [commit()]), {}, storage, synced).call("load");
    assert.equal(synced.get("deviceKey"), deviceKey);

    // Revoked on dev-null.sh, because the device was lost, or its storage copied.
    approved.clear();
    const [prompt] = await freshConnectorWith(routesFor(approved), {}, storage, synced).call("load");

    const replacement = storage.get("deviceKey");
    assert.match(replacement, secretPattern);
    assert.notEqual(replacement, deviceKey);
    assert.equal(promptedFor(prompt), fingerprintOf(replacement));
    assert.ok(!prompt.body.includes(fingerprintOf(deviceKey)));

    // It keeps that replacement from one load to the next, rather than making another each time.
    await freshConnectorWith(routesFor(approved), {}, storage, synced).call("load");
    assert.equal(storage.get("deviceKey"), replacement);

    // Once the new key is approved, it takes the revoked one's place for the other devices too.
    approved.add(fingerprintOf(replacement));
    await freshConnectorWith(routesFor(approved, [commit()]), {}, storage, synced).call("load");
    assert.equal(synced.get("deviceKey"), replacement);
});

test("a key that was never approved is kept, so the link the user was given stays good", async () => {
    const storage = new Map([["deviceKey", deviceKey]]);

    for (let round = 0; round < 3; round++) {
        const [prompt] = await freshConnectorWith(routesFor(new Set()), {}, storage).call("load");
        assert.equal(promptedFor(prompt), fingerprintOf(deviceKey));
    }
    assert.equal(storage.get("deviceKey"), deviceKey);
});

test("an approval is found in the address the browser ended on, or in whatever part of it was copied", async () => {
    const connector = freshConnectorWith(routesFor(new Set()), {}, new Map([["deviceKey", deviceKey]]));
    const code = connector.evaluate("devnullApprovalCode");
    const state = connector.evaluate("devnullApprovalState()");
    const good = "c0de".repeat(16);

    for (const [how, pasted] of [
        ["the whole address", `http://127.0.0.1:49813/tapestry?code=${good}&state=${state}`],
        ["as some browsers show and copy it", `127.0.0.1:49813/tapestry?state=${state}&code=${good}`],
        ["what follows the ?", `code=${good}&state=${state}`],
        ["the code alone", good],
        ["without the state", `http://127.0.0.1:49813/tapestry?code=${good}`],
        ["with what a paste can add around or inside it", `  http://127.0.0.1:49813/tapestry?code=${good.slice(0, 30)}\n${good.slice(30)}&state=${state}\n`]
    ]) {
        assert.equal(code(pasted), good, how);
    }

    for (const [why, pasted] of [
        ["another key's state", `http://127.0.0.1:49813/tapestry?code=${good}&state=${"0".repeat(32)}`],
        ["cancelled on the web", `http://127.0.0.1:49813/tapestry?error=access_denied&state=${state}`],
        ["the address with no code", "http://127.0.0.1:49813/tapestry"],
        ["too short to be a code", "c0de"],
        ["what fills the setting", "none"],
        ["what was typed to fill it", "."],
        ["nothing", ""]
    ]) {
        assert.equal(code(pasted), null, why);
    }
});

test("a code that was refused is not sent again, however long it stays in the setting", async () => {
    let redemptions = 0;
    const storage = new Map([["deviceKey", deviceKey]]);
    const routes = {
        ...routesFor(new Set()),
        "POST /api/v1/devices": () => { redemptions++; return answer(400, { message: "This sign-in has expired or was already used. Sign in again in the app.", code: "invalid_grant" }); }
    };

    for (let round = 0; round < 3; round++) {
        const connector = freshConnectorWith(routes, {}, storage);
        connector.set("approvalLink", approvalLinkFor(connector));
        const [prompt] = await connector.call("load");
        assert.match(prompt.body, /didn't work/);
    }
    assert.equal(redemptions, 1);

    // Another code is another try.
    const connector = freshConnectorWith(routes, {}, storage);
    connector.set("approvalLink", approvalLinkFor(connector, "beef".repeat(16)));
    await connector.call("load");
    assert.equal(redemptions, 2);
});

test("what isn't a key the connector made is not used as one", async () => {
    for (const junk of ["hunter2", "", "none", deviceKey.toUpperCase(), deviceKey + "0"]) {
        const storage = new Map([["deviceKey", junk]]);
        const synced = new Map([["deviceKey", junk]]);
        const connector = freshConnectorWith(routesFor(new Set()), {}, storage, synced);
        await connector.call("verify");

        assert.match(storage.get("deviceKey"), secretPattern, junk);
        assert.notEqual(storage.get("deviceKey"), junk);
        // Nothing was signed with it, or asked about it.
        assert.ok(signers(connector).every((fingerprint) => fingerprint == fingerprintOf(storage.get("deviceKey"))));
    }
});

test("an action is signed with the device's own key", async () => {
    const storage = new Map([["deviceKey", deviceKey], remembered()]);
    const connector = freshConnectorWith({ "POST /api/v1/commits/c1/star": () => answer(200, { data: commit() }) }, {}, storage, new Map([["deviceKey", otherDeviceKey]]));

    await connector.call("performAction", "star", { metadata: { id: "c1" }, actions: new Set(["star"]) });

    assert.equal(verifySignedRequest(connector.requests[0]), fingerprintOf(deviceKey));
});

test("a load that fails keeps nothing, not even a key it made", async () => {
    const storage = new Map();
    const synced = new Map();
    const connector = freshConnectorWith({ "GET /api/v1/me": () => answer(500, { message: "Server Error" }) }, {}, storage, synced);

    await assert.rejects(connector.call("load"), /Server Error/);

    assert.equal(storage.size, 0);
    assert.equal(synced.size, 0);
});
