// The login tool, start to finish, against a stand-in for dev-null.sh that checks what the real one checks: the
// signature, that the code was handed out for the key that redeems it, and the PKCE verifier.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import nodeCrypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { verifySignedRequest } from "./helpers.mjs";

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "tools", "login.mjs");

/** A dev-null.sh that knows one user, who approves whatever `approve()` is asked to. */
async function standIn() {
    const approved = new Set();
    const codes = new Map();

    const server = http.createServer(async (request, response) => {
        let body = "";
        for await (const chunk of request) {
            body += chunk;
        }
        const send = (status, json) => {
            response.writeHead(status, { "content-type": "application/json" });
            response.end(JSON.stringify(json));
        };

        let fingerprint;
        try {
            fingerprint = verifySignedRequest({
                method: request.method,
                url: `http://stand-in${request.url}`,
                headers: { "Accept": request.headers["accept"], "X-Devnull-Timestamp": request.headers["x-devnull-timestamp"], "X-Devnull-Nonce": request.headers["x-devnull-nonce"], "X-SSH-Signature": request.headers["x-ssh-signature"] },
                body
            });
        }
        catch (error) {
            return send(401, { message: "Invalid signature.", code: "invalid_signature" });
        }

        const account = { data: { id: "user-1", handle: "someone", name: "Some One" }, unread_notifications_count: 0 };

        if (request.method == "POST" && request.url == "/api/v1/devices") {
            const { code, code_verifier } = JSON.parse(body);
            const handedOut = codes.get(code);
            codes.delete(code);
            if (handedOut?.fingerprint != fingerprint || handedOut.challenge != nodeCrypto.createHash("sha256").update(code_verifier).digest("base64url")) {
                return send(400, { message: "This sign-in has expired or was already used. Sign in again in the app.", code: "invalid_grant" });
            }
            approved.add(fingerprint);
            return send(200, account);
        }
        if (!approved.has(fingerprint)) {
            return send(401, { message: "This key isn't approved for the /dev/null app. Sign in again in the app.", code: "device_not_approved" });
        }
        return request.url == "/api/v1/me" ? send(200, account) : send(404, { message: "Not found." });
    });

    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));

    return {
        site: `http://127.0.0.1:${server.address().port}`,
        approved,
        /** What clicking Approve on the page at `link` does: where the browser is sent, code and all. */
        approve: (link) => {
            const parameters = new URL(link).searchParams;
            assert.match(parameters.get("fingerprint"), /^SHA256:[A-Za-z0-9+/]{43}$/);
            assert.match(parameters.get("redirect_uri"), /^http:\/\/127\.0\.0\.1:[0-9]{1,5}([/?]|$)/);
            const code = nodeCrypto.randomBytes(32).toString("hex");
            codes.set(code, { fingerprint: parameters.get("fingerprint"), challenge: parameters.get("code_challenge") });
            return `${parameters.get("redirect_uri")}?code=${code}&state=${parameters.get("state")}`;
        },
        close: () => server.close()
    };
}

/** Runs the tool, calling `onLink` with the approval link once it prints one. Resolves to its exit code and output. */
function login(environment, flags, onLink) {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, [tool, "--no-open", ...flags], { env: { ...process.env, ...environment } });
        let output = "";
        let found = false;
        const read = (chunk) => {
            output += chunk;
            const link = output.match(/\S+\/mobile\/authorize\?\S+/);
            if (link != null && !found) {
                found = true;
                onLink?.(link[0]);
            }
        };
        child.stdout.on("data", read);
        child.stderr.on("data", read);
        child.on("close", (code) => resolve({ code, output }));
    });
}

test("the login tool approves a new key, saves it, and finds it approved the next time", async () => {
    const devnull = await standIn();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "devnull-tapestry-"));
    const keyFile = path.join(directory, "config", "device-key");
    const environment = { DEVNULL_SITE: devnull.site, DEVNULL_DEVICE_KEY_FILE: keyFile };

    try {
        const first = await login(environment, ["--name", "My tools"], async (link) => {
            assert.equal(new URL(link).searchParams.get("device_name"), "My tools");
            const page = await fetch(devnull.approve(link));
            assert.match(await page.text(), /Approved/);
        });

        assert.equal(first.code, 0, first.output);
        assert.match(first.output, /Signed in as @someone\./);
        assert.equal(devnull.approved.size, 1);

        const deviceKey = fs.readFileSync(keyFile, "utf8").trim();
        assert.match(deviceKey, /^[0-9a-f]{64}$/);
        assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
        // The secret is never shown, only the name dev-null.sh has for the key.
        assert.ok(!first.output.includes(deviceKey));
        assert.ok(first.output.includes([...devnull.approved][0]));

        // Again: the saved key is approved already, so there is nothing to approve.
        const second = await login(environment, [], () => assert.fail("it asked for approval again"));
        assert.equal(second.code, 0, second.output);
        assert.match(second.output, /Signed in as @someone\./);
        assert.ok(!second.output.includes(deviceKey));
        assert.equal(fs.readFileSync(keyFile, "utf8").trim(), deviceKey);
        assert.equal(devnull.approved.size, 1);
    }
    finally {
        devnull.close();
        fs.rmSync(directory, { recursive: true });
    }
});

test("cancelling on the web approves nothing and saves nothing", async () => {
    const devnull = await standIn();
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "devnull-tapestry-"));
    const keyFile = path.join(directory, "device-key");

    try {
        const result = await login({ DEVNULL_SITE: devnull.site, DEVNULL_DEVICE_KEY_FILE: keyFile }, [], async (link) => {
            const parameters = new URL(link).searchParams;
            await fetch(`${parameters.get("redirect_uri")}?error=access_denied&state=${parameters.get("state")}`);
        });

        assert.equal(result.code, 1);
        assert.match(result.output, /cancelled/);
        assert.ok(!fs.existsSync(keyFile));
        assert.equal(devnull.approved.size, 0);
    }
    finally {
        devnull.close();
        fs.rmSync(directory, { recursive: true });
    }
});
