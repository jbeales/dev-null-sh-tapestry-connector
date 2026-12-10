// What the tests share: a key that is nobody's, canned answers, and dev-null.sh's side of a signed request.

import assert from "node:assert/strict";
import nodeCrypto from "node:crypto";

import { loadConnector } from "../tools/tapestry.mjs";

// The secret of a key, as the connector keeps it in a feed's storage: 32 bytes as hex. Not a random one, for once.
export const deviceKey = "0123456789abcdef".repeat(4);
export const otherDeviceKey = "fedcba9876543210".repeat(4);

/** A feed's storage with a key already in it, as on a device that has run the feed before. */
export const withKey = (entries = []) => new Map([["deviceKey", deviceKey], ...entries]);

/** The fingerprint of the key a secret makes, as dev-null.sh names it. */
export const fingerprintOf = (secret) => loadConnector(undefined, { storage: new Map([["deviceKey", secret]]) }).evaluate("devnullFingerprint()");

export function answer(status, body) {
    return new Response(body == null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

export const notApproved = () => answer(401, { message: "This key isn't approved for the /dev/null app. Sign in again in the app.", code: "device_not_approved" });

/** GET /api/v1/me, for the user every commit() is by. */
export const account = { data: { id: "01a13fa8-6cd4-70ef-b8e5-f46a3ca70ca8", handle: "someone", name: "Some One", avatar_url: "https://avatars.example/someone.png", html_url: "https://dev-null.sh/@someone", organizations: [] }, unread_notifications_count: 0 };
/** The same for somebody else. */
export const otherAccount = { data: { id: "01a13fa8-0000-7000-8000-00000000beef", handle: "other", name: "Other Dev", avatar_url: "https://avatars.example/other.png", html_url: "https://dev-null.sh/@other", organizations: [] }, unread_notifications_count: 0 };

/** What a feed keeps of the account it is signed in as, as it is in the feed's storage. */
export const remembered = (who = account, organizations = []) => ["account", JSON.stringify({ id: who.data.id, organizations, at: Date.now() })];

// What the connector makes belongs to its own realm, where an array isn't the tests' Array. A copy is.
export const plain = (value) => structuredClone(value);

/**
 * A connector whose requests are answered by `routes`: "METHOD /path" → a function of the address and the request,
 * or its answer. It is signed in as `account` unless a route for GET /api/v1/me says otherwise. Its storage gets
 * the tests' key when it has none, as does the store its devices share, so that it never has to make one.
 */
export function connectorWith(routes, variables = {}, storage = new Map(), synced = new Map()) {
    if (!storage.has("deviceKey")) {
        storage.set("deviceKey", deviceKey);
    }
    if (!synced.has("deviceKey")) {
        synced.set("deviceKey", storage.get("deviceKey"));
    }
    return freshConnectorWith(routes, variables, storage, synced);
}

/** The same, with its stores as they are given: empty, on a device that never ran the feed. */
export function freshConnectorWith(routes, variables = {}, storage = new Map(), synced = new Map()) {
    routes = { "GET /api/v1/me": () => answer(200, account), ...routes };
    return loadConnector(undefined, {
        variables,
        storage,
        synced,
        fetch: async (url, request) => {
            const address = new URL(url);
            const route = routes[`${request.method} ${address.pathname}`];
            assert.ok(route, `nothing answers ${request.method} ${address.pathname}`);
            return typeof route == "function" ? route(address, request) : route;
        }
    });
}

/**
 * A stand-in for dev-null.sh that knows which keys are approved: answers GET /api/v1/me and the Following log to
 * those, and "not approved" to any other. `approved` is a set of fingerprints, all of them `account`'s, or a map
 * from each fingerprint to whose it is. A test may add to it, or take from it.
 */
export function routesFor(approved, commits = []) {
    const signer = (address, request) => verifySignedRequest({ method: request.method, url: address.href, headers: request.headers, body: request.body });
    const guarded = (answerIt) => (address, request) => {
        const fingerprint = signer(address, request);
        return approved.has(fingerprint) ? answerIt(approved instanceof Map ? approved.get(fingerprint) : account) : notApproved();
    };
    return {
        "GET /api/v1/me": guarded((who) => answer(200, who)),
        "GET /api/v1/log/following": guarded(() => answer(200, page(commits)))
    };
}

/** The address the approval page sends the browser to, for the key a connector would have approved. */
export const approvalLinkFor = (connector, code = "c0de".repeat(16)) => `http://127.0.0.1:49813/tapestry?code=${code}&state=${connector.evaluate("devnullApprovalState()")}`;

/** The requests a connector made, as "METHOD /path?query". */
export const requested = (connector) => connector.requests.map((request) => `${request.method} ${new URL(request.url).pathname}${new URL(request.url).search}`);

/**
 * Checks a request as dev-null.sh's SignedRequests does (all but the clock and the nonce's reuse), and returns the
 * fingerprint of the key that signed it.
 *
 * @param {{ method: string, url: string, headers: Record<string, string>, body?: string }} request
 */
export function verifySignedRequest(request, namespace = "devnull-api") {
    const timestamp = request.headers["X-Devnull-Timestamp"];
    const nonce = request.headers["X-Devnull-Nonce"];
    assert.match(timestamp, /^[0-9]+$/);
    assert.ok(Math.abs(Date.now() / 1000 - Number(timestamp)) <= 300, "the timestamp is the time of the request");
    assert.match(nonce, /^[0-9a-f]{32}$/);
    assert.equal(request.headers["Accept"], "application/json");

    const address = new URL(request.url);
    const message = [timestamp, nonce, request.method, address.pathname + address.search, request.body ?? ""].join("\n");

    const blob = Buffer.from(request.headers["X-SSH-Signature"], "base64");
    assert.equal(blob.subarray(0, 6).toString(), "SSHSIG");
    let offset = 6;
    const uint32 = () => { const value = blob.readUInt32BE(offset); offset += 4; return value; };
    const string = () => { const length = uint32(); const value = blob.subarray(offset, offset + length); offset += length; return value; };

    assert.equal(uint32(), 1);
    const publicKey = string();
    assert.equal(string().toString(), namespace);
    assert.equal(string().toString(), "");
    const hashAlgorithm = string().toString();
    assert.equal(hashAlgorithm, "sha512");
    const signature = string();
    assert.equal(offset, blob.length, "nothing follows the signature");

    // Both are an SSH string naming the algorithm, then one with the bytes.
    const parts = (buffer) => {
        const nameLength = buffer.readUInt32BE(0);
        const bytesLength = buffer.readUInt32BE(4 + nameLength);
        assert.equal(8 + nameLength + bytesLength, buffer.length);
        return [buffer.subarray(4, 4 + nameLength).toString(), buffer.subarray(8 + nameLength)];
    };
    const [keyType, keyBytes] = parts(publicKey);
    const [signatureType, signatureBytes] = parts(signature);
    assert.equal(keyType, "ssh-ed25519");
    assert.equal(signatureType, "ssh-ed25519");
    assert.equal(keyBytes.length, 32);
    assert.equal(signatureBytes.length, 64);

    const sshString = (value) => { const length = Buffer.alloc(4); length.writeUInt32BE(value.length); return Buffer.concat([length, Buffer.from(value)]); };
    const signed = Buffer.concat([
        Buffer.from("SSHSIG"), sshString(namespace), sshString(""), sshString(hashAlgorithm),
        sshString(nodeCrypto.createHash(hashAlgorithm).update(message).digest())
    ]);
    // A SubjectPublicKeyInfo Ed25519 public key is this prefix and the key.
    const key = nodeCrypto.createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), keyBytes]), format: "der", type: "spki" });
    assert.ok(nodeCrypto.verify(null, signed, key, signatureBytes), "the signature is the key's, of this request");

    return "SHA256:" + nodeCrypto.createHash("sha256").update(publicKey).digest("base64").replace(/=+$/, "");
}

/**
 * A commit as a signed request gets it, with whatever `changes` says on top.
 */
export function commit(changes = {}) {
    const id = changes.id ?? "01a25c4a-ad5a-7aa3-b6b5-5c9e148674b0";
    return {
        id,
        short_hash: id.replaceAll("-", "").slice(-7),
        body: "hello, world",
        guild_handle: null,
        guild: null,
        parent_id: null,
        html_url: `https://dev-null.sh/@someone/commits/${id}`,
        created_at: "2026-12-09T19:32:07Z",
        stars_count: 4,
        replies_count: 1,
        link_preview: null,
        images: [],
        author: {
            type: "user",
            id: "01a13fa8-6cd4-70ef-b8e5-f46a3ca70ca8",
            handle: "someone",
            name: "Some One",
            avatar_url: "https://avatars.example/someone.png",
            html_url: "https://dev-null.sh/@someone"
        },
        guild_mentions: [],
        body_segments: [{ type: "text", text: "hello, world" }],
        preview_segments: null,
        mentions: [],
        status: "approved",
        is_pinned: false,
        starred: false,
        joined_guild: null,
        pasteis_count: 0,
        deleted_at: null,
        quoted_commit_id: null,
        ...changes
    };
}

/** A page of a log, as GET /api/v1/log/{log} answers. */
export function page(commits, nextCursor = null) {
    return { data: commits, links: {}, meta: { path: "https://dev-null.sh/api/v1/log/following", per_page: 20, next_cursor: nextCursor, prev_cursor: null }, log: "following", is_ranked: false, suggestions: [] };
}
