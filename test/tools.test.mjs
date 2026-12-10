// The tools sign with a real account's key, so: where that key is kept, and where a signature made with it can go.

import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { deviceKeyFile, readDeviceKey, siteVariables, writeDeviceKey } from "../tools/device-key.mjs";
import { loadConnector } from "../tools/tapestry.mjs";
import { answer, deviceKey, otherDeviceKey, withKey } from "./helpers.mjs";

/** Runs with these environment variables, and puts back what was there. An undefined value takes a variable away. */
async function withEnvironment(values, run) {
    const before = Object.fromEntries(Object.keys(values).map((name) => [name, process.env[name]]));
    const set = (entries) => Object.entries(entries).forEach(([name, value]) => { value === undefined ? delete process.env[name] : process.env[name] = value; });
    set(values);
    try {
        return await run();
    }
    finally {
        set(before);
    }
}

async function withKeyFile(run) {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "devnull-tapestry-"));
    try {
        return await withEnvironment({ DEVNULL_DEVICE_KEY_FILE: path.join(directory, "config", "device-key"), DEVNULL_SITE: undefined }, () => run(directory));
    }
    finally {
        fs.rmSync(directory, { recursive: true });
    }
}

const listening = (server) => new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${server.address().port}`)));

test("a key file is read as a key only when it is one", async () => {
    await withKeyFile(() => {
        // Not there yet: that is the one case where the tools make a key.
        assert.equal(readDeviceKey(), null);

        writeDeviceKey(deviceKey);
        assert.equal(readDeviceKey(), deviceKey);

        // There, and not a key: an error, rather than a reason to make another and write over it.
        for (const contents of ["", "hunter2\n", deviceKey.slice(1)]) {
            fs.writeFileSync(deviceKeyFile(), contents);
            assert.throws(() => readDeviceKey(), /doesn't hold a key/);
        }
    });
});

test("a key is saved whole and private, and left alone when it is the one saved already", async () => {
    await withKeyFile(() => {
        writeDeviceKey(deviceKey);
        const file = deviceKeyFile();
        assert.equal(fs.readFileSync(file, "utf8"), deviceKey + "\n");
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);

        // The same key again: the file isn't written at all.
        const before = fs.statSync(file);
        writeDeviceKey(deviceKey);
        const after = fs.statSync(file);
        assert.equal(after.ino, before.ino);
        assert.equal(after.mtimeMs, before.mtimeMs);

        // Another key takes its place in one step, with nothing left beside it.
        writeDeviceKey(otherDeviceKey);
        assert.equal(readDeviceKey(), otherDeviceKey);
        assert.equal(fs.statSync(file).mode & 0o777, 0o600);
        assert.deepEqual(fs.readdirSync(path.dirname(file)), ["device-key"]);
    });
});

test("the key saved for dev-null.sh is never used on another site", async () => {
    await withEnvironment({ DEVNULL_SITE: "http://127.0.0.1:1", DEVNULL_DEVICE_KEY_FILE: undefined }, () => {
        assert.throws(() => siteVariables(), /DEVNULL_DEVICE_KEY_FILE/);
    });
    await withEnvironment({ DEVNULL_SITE: "http://127.0.0.1:1", DEVNULL_DEVICE_KEY_FILE: "/somewhere/else" }, () => {
        assert.deepEqual(siteVariables(), { site: "http://127.0.0.1:1" });
    });
    await withEnvironment({ DEVNULL_SITE: undefined, DEVNULL_DEVICE_KEY_FILE: undefined }, () => {
        assert.deepEqual(siteVariables(), {});
    });
});

test("a signed request is not followed to wherever a redirect points", async () => {
    let elsewhere = 0;
    const second = http.createServer((request, response) => { elsewhere++; response.end("{}"); });
    const target = await listening(second);
    const first = http.createServer((request, response) => { response.writeHead(307, { location: `${target}${request.url}` }).end(); });
    const site = await listening(first);

    try {
        const connector = loadConnector(undefined, { storage: withKey(), variables: { site } });

        await assert.rejects(connector.evaluate("devnullRequest")("GET", "/api/v1/me"));
        await assert.rejects(connector.evaluate("devnullRequest")("POST", "/api/v1/devices", { code: "c0de", code_verifier: "secret" }));
        assert.equal(elsewhere, 0);
    }
    finally {
        first.close();
        second.close();
    }
});

test("an answer that came from somewhere else is not trusted, wherever the request was sent", async () => {
    // Tapestry follows redirects, and says afterwards where the answer came from.
    const connector = loadConnector(undefined, {
        storage: withKey(),
        fetch: async () => Object.defineProperty(answer(200, { data: { id: "someone-else" } }), "url", { value: "https://elsewhere.example/api/v1/me" })
    });

    await assert.rejects(connector.evaluate("devnullRequest")("GET", "/api/v1/me"), (error) => error.code == "bad_answer" && /somewhere else/.test(error.userMessage));

    // The same site is the same site.
    const home = loadConnector(undefined, {
        storage: withKey(),
        fetch: async () => Object.defineProperty(answer(200, { data: { id: "someone" } }), "url", { value: "https://dev-null.sh/api/v1/me" })
    });
    assert.deepEqual({ ...(await home.evaluate("devnullRequest")("GET", "/api/v1/me")).data }, { id: "someone" });
    // And a site whose name only starts the same is not.
    const lookalike = loadConnector(undefined, {
        storage: withKey(),
        fetch: async () => Object.defineProperty(answer(200, { data: { id: "someone" } }), "url", { value: "https://dev-null.sh.example.com/api/v1/me" })
    });
    await assert.rejects(lookalike.evaluate("devnullRequest")("GET", "/api/v1/me"), (error) => error.code == "bad_answer");
});
