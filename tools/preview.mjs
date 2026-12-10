#!/usr/bin/env node
// Shows what a feed would put in the timeline, without Tapestry: runs the connector's verify() and load() against
// dev-null.sh with the key that login.mjs saved.
//
//     node tools/preview.mjs [--log Following|Latest|Trending] [--json]

import process from "node:process";

import { deviceKeyFile, readDeviceKey, siteVariables } from "./device-key.mjs";
import { loadConnector } from "./tapestry.mjs";

const flags = process.argv.slice(2);
const option = (name) => flags.includes(name) ? flags[flags.indexOf(name) + 1] : undefined;

const deviceKey = readDeviceKey();
if (deviceKey == null) {
    console.error(`There is no key in ${deviceKeyFile()} yet. Sign in first: node tools/login.mjs`);
    process.exit(1);
}

// The connector finds its key in the feed's storage, which here is this map.
const connector = loadConnector(undefined, { storage: new Map([["deviceKey", deviceKey]]), variables: { ...siteVariables(), log: option("--log") ?? "Following" } });

try {
    const verification = await connector.call("verify");
    const results = await connector.call("load");

    if (flags.includes("--json")) {
        // A Set has no JSON of its own.
        console.log(JSON.stringify({ verification, results }, (key, value) => value instanceof Set || Object.prototype.toString.call(value) == "[object Set]" ? [...value] : value, 2));
    }
    else {
        console.log(`Feed: ${verification.displayName}`);
        console.log(`${results.length} items, in ${connector.requests.length} requests\n`);
        for (const item of results) {
            console.log(describe(item));
        }
    }
}
catch (error) {
    console.error(error.userMessage ?? error.stack ?? String(error));
    process.exit(1);
}
finally {
    for (const message of connector.logs) {
        console.error(`console.log: ${message}`);
    }
}

// What people wrote goes to the terminal as text: a control character in a name or a title is shown, not obeyed.
function plain(text) {
    return String(text).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, (character) => `\\x${character.charCodeAt(0).toString(16).padStart(2, "0")}`);
}

function describe(item, indent = "") {
    if (item.kind != "item") {
        return `${indent}(${item.kind} ${plain(item.uri)})\n`;
    }

    const lines = [`${item.author?.name ?? "?"} ${item.author?.username ?? ""} · ${item.date.toISOString()}`];
    for (const annotation of item.annotations ?? []) {
        lines.push(`[${annotation.text}]`);
    }
    lines.push(item.body, item.uri);
    for (const attachment of item.attachments ?? []) {
        if (attachment.kind == "media") {
            lines.push(`+ image ${attachment.url}${attachment.text ? ` (${attachment.text})` : ""}`);
        }
        else if (attachment.kind == "link") {
            lines.push(`+ link ${attachment.url}${attachment.title ? ` (${attachment.title})` : ""}`);
        }
        else if (attachment.kind == "poll") {
            lines.push(`+ poll: ${attachment.options.map((option) => option.votes != null ? `${option.title} (${option.votes})` : option.title).join(" / ")}`);
        }
        else if (attachment.kind == "item") {
            lines.push("+ quoting:", describe(attachment, "    ").trimEnd());
        }
    }
    if (item.actions?.size > 0) {
        lines.push(`actions: ${[...item.actions].join(", ")}`);
    }
    return lines.map((line) => indent + plain(line)).join("\n") + "\n";
}
