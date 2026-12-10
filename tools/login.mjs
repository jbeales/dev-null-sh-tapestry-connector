#!/usr/bin/env node
// Signs the tools here in to dev-null.sh, so that preview.mjs can show what a feed would load.
//
//     node tools/login.mjs [--name "Tapestry connector tools"] [--no-open]
//
// A feed in Tapestry doesn't need this: it makes a key of its own, and asks to be approved from its timeline. This
// does the same for the tools, with the connector's own code. It waits where the approval page sends its code, so
// there is nothing to copy. Run it again and it finds the key it made already approved.

import { spawn } from "node:child_process";
import http from "node:http";
import process from "node:process";

import { deviceKeyFile, readDeviceKey, siteVariables, writeDeviceKey } from "./device-key.mjs";
import { loadConnector } from "./tapestry.mjs";

const minutesToApprove = 10;

const flags = process.argv.slice(2);
const flag = (name) => flags.includes(name);
const option = (name) => flags.includes(name) ? flags[flags.indexOf(name) + 1] : undefined;

if (flag("--help") || flag("-h")) {
    console.log([
        "Usage: node tools/login.mjs [options]",
        "",
        "  --name <name>   What dev-null.sh calls this key under Settings → Devices (default: Tapestry connector tools)",
        "  --no-open       Print the approval link rather than opening it in the browser"
    ].join("\n"));
    process.exit(0);
}

// The connector keeps its key in the feed's storage. Here that is this map, which starts with the key saved before.
const saved = readDeviceKey();
const storage = new Map(saved != null ? [["deviceKey", saved]] : []);
const connector = loadConnector(undefined, { storage, variables: siteVariables() });
connector.evaluate("devnullLocalSecret")();

// Already approved? Then there is nothing to do in the browser.
let account = await connector.evaluate("devnullRequest")("GET", "/api/v1/me").then((answer) => answer.data, (error) => {
    if (error.code == "device_not_approved") {
        return null;
    }
    throw error;
});

if (account == null) {
    const code = await approve();
    account = (await connector.evaluate("devnullRedeem")(code))?.data;
    if (account == null) {
        fail("dev-null.sh didn't take the approval: it lasts five minutes and works once. Run this again.");
    }
}

writeDeviceKey(storage.get("deviceKey"));

console.log(`\nSigned in as @${account.handle}.`);
console.log(`The key dev-null.sh approved: ${connector.evaluate("devnullFingerprint()")}`);
console.log(`Revoke it at any time: ${connector.evaluate("site")}/settings/devices`);
console.log(`\nIt is saved in ${deviceKeyFile()}, for the tools here. Keep that file to yourself:`);
console.log("whoever has it can use /dev/null as you.");

/** Opens the approval page and resolves to the code it sends back. */
function approve() {
    return new Promise((resolve) => {
        const state = connector.evaluate("devnullApprovalState()");

        const server = http.createServer((request, response) => {
            const address = new URL(request.url, "http://127.0.0.1");
            if (address.pathname != "/tapestry") {
                response.writeHead(404).end();
                return;
            }

            // Answers the browser, stops waiting, and only then goes on, so the page is there before anything exits.
            const answer = (title, text, then) => {
                clearTimeout(timer);
                response.writeHead(200, { "content-type": "text/html; charset=utf-8", "connection": "close" });
                response.end(`<!doctype html><meta charset="utf-8"><title>${title}</title><body style="font: 16px system-ui; margin: 4em auto; max-width: 32em"><h1>${title}</h1><p>${text}</p>`, () => {
                    server.close();
                    then();
                });
            };

            if (address.searchParams.get("state") != state) {
                // Not an answer to this sign-in: leave the wait going for the one that is.
                response.writeHead(400, { "content-type": "text/plain" }).end("This isn't the sign-in the login tool is waiting for.");
            }
            else if (address.searchParams.get("error") != null) {
                const error = address.searchParams.get("error");
                answer("Not approved", "Nothing was changed. You can close this tab.", () => {
                    fail(error == "access_denied" ? "You cancelled on the web, so nothing was approved." : `dev-null.sh answered: ${error}`);
                });
            }
            else if (address.searchParams.get("code")) {
                answer("Approved", "You can close this tab and go back to the terminal.", () => {
                    resolve(address.searchParams.get("code"));
                });
            }
            else {
                response.writeHead(400, { "content-type": "text/plain" }).end("dev-null.sh sent no code.");
            }
        });

        const timer = setTimeout(() => {
            server.close();
            fail(`Nothing was approved in ${minutesToApprove} minutes. Run this again when you're ready.`);
        }, minutesToApprove * 60000);

        // Any free port: the approval page sends its code to whatever loopback address it is given.
        server.listen(0, "127.0.0.1", () => {
            const redirect = `http://127.0.0.1:${server.address().port}/tapestry`;
            const link = connector.evaluate("devnullApprovalUrl")(redirect, option("--name") ?? "Tapestry connector tools");

            console.log("Approve this key on dev-null.sh, signed in as the account the tools should use:\n");
            console.log(`  ${link}\n`);
            (flag("--no-open") ? Promise.resolve(false) : open(link)).then((isOpen) => {
                console.log(isOpen
                    ? "It should be open in your browser now. Waiting for you to approve…"
                    : "Open that link in a browser on this computer. Waiting for you to approve…");
            });
        });
    });
}

/** Opens the link in the browser, and resolves to whether something was there to open it with. */
function open(link) {
    // Each of these takes the link as one argument. On Windows that rules out `start`, which would cut it at its first "&".
    const command = { darwin: ["open", [link]], win32: ["rundll32", ["url.dll,FileProtocolHandler", link]] }[process.platform] ?? ["xdg-open", [link]];
    return new Promise((resolve) => {
        try {
            const child = spawn(command[0], command[1], { stdio: "ignore", detached: true });
            child.once("spawn", () => { child.unref(); resolve(true); });
            child.once("error", () => resolve(false));
        }
        catch {
            resolve(false);
        }
    });
}

function fail(message) {
    console.error(`\n${message}`);
    process.exit(1);
}
