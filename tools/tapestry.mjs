// A stand-in for the part of Tapestry a connector runs in, so the connector's own files can run under Node: for the
// tests, for signing in from a terminal (login.mjs) and for looking at what a feed would load (preview.mjs).
//
// It follows Tapestry's API documentation and gives the connector nothing more than Tapestry does: no URL, no timers,
// no Node modules but the part of node:crypto that Tapestry has. So code that runs here should run there.

import fs from "node:fs";
import nodeCrypto from "node:crypto";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";

export const connectorDirectory = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "connectors", "com.johnbeales.dev-null");

const fetchOptions = ["headers", "params", "method", "body", "json", "form", "multipart", "base64", "authorizedField"];
const bodyOptions = ["body", "json", "form", "multipart", "base64"];

/**
 * Loads a connector and returns a handle on it.
 *
 * @param {string} directory The connector's folder.
 * @param {object} [options]
 * @param {Record<string, string>} [options.variables] Values for the inputs of ui-config.json, by name.
 * @param {Map<string, string>} [options.storage] What setItem keeps on this device, to carry it from one run to the next.
 * @param {Map<string, string>} [options.synced] What setItem keeps in the store the user's devices share.
 * @param {typeof fetch} [options.fetch] What requests go through, in place of the network.
 */
export function loadConnector(directory = connectorDirectory, { variables = {}, storage = new Map(), synced = new Map(), fetch: send = globalThis.fetch } = {}) {
    const readJson = (name) => {
        const file = path.join(directory, name);
        return fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, "utf8")) : null;
    };

    const config = readJson("plugin-config.json");
    const connector = { config, storage, synced, logs: [], requests: [], conditions: [], results: [] };

    const context = vm.createContext({});
    // Typed arrays made out here belong to another realm than the connector's, as they never would in Tapestry.
    const LocalUint8Array = vm.runInContext("Uint8Array", context);
    const local = (bytes) => new LocalUint8Array(bytes);

    const globals = {
        site: variables.site ?? config.site,

        console: { log: (message) => { connector.logs.push(String(message)); } },

        Item: {
            createWithUriDate: (uri, date) => ({ kind: "item", uri, date, actions: new Set() }),
            delete: (uri, date) => ({ kind: "item-removal", uri, date: date ?? new Date() })
        },
        Identity: {
            createWithName: (name) => ({ kind: "identity", name }),
            create: (name, username, avatar, uri) => withoutNulls({ kind: "identity", name, username, avatar, uri })
        },
        Annotation: { createWithText: (text) => ({ kind: "annotation", text }) },
        MediaAttachment: { createWithUrl: (url) => ({ kind: "media", url }) },
        LinkAttachment: { createWithUrl: (url) => ({ kind: "link", url }) },
        PollAttachment: { create: (options) => ({ kind: "poll", options: options ?? [] }) },
        PollOption: { create: (title, votes, id) => withoutNulls({ title, votes, id }) },
        Activity: {
            create: (type, uri, date) => ({ kind: "activity", type, uri, date, actions: new Set(), metadata: {} }),
            delete: (type, uri, date) => ({ kind: "activity-removal", type, uri, date: date ?? new Date() })
        },
        Draft: { create: () => ({ kind: "draft", actions: new Set(), metadata: {}, attributeValues: {} }) },

        // The two stores are apart: what is kept in one isn't found in the other.
        setItem: (key, value, isSynced) => {
            const store = isSynced === true ? synced : storage;
            value == null ? store.delete(key) : store.set(key, String(value));
        },
        getItem: (key, isSynced) => (isSynced === true ? synced : storage).get(key),
        clearItems: () => { storage.clear(); synced.clear(); },

        processResults: (results) => { connector.results.push(...results); },
        raiseCondition: (type, title, message) => { connector.conditions.push({ type, title, message }); },
        sleep: (milliseconds) => new Promise((resolve) => { setTimeout(resolve, milliseconds).unref(); }),

        crypto: {
            randomUUID: () => nodeCrypto.randomUUID(),
            getRandomValues: (array) => nodeCrypto.getRandomValues(array)
        },
        TextEncoder: class { encode(text) { return local(new TextEncoder().encode(text)); } },
        TextDecoder: class { decode(bytes) { return new TextDecoder().decode(bytes); } },
        btoa: (text) => btoa(text),
        atob: (text) => atob(text),

        fetch: tapestryFetch(send, connector, local),

        require: (name) => {
            if (name == "node:crypto") {
                return tapestryCrypto(local);
            }
            if (name.startsWith("node:")) {
                throw Object.assign(new Error(`No such built-in module: ${name}`), { code: "ERR_UNKNOWN_BUILTIN_MODULE" });
            }

            const file = path.join(directory, "resources", name);
            if (!fs.existsSync(file)) {
                return false;
            }
            const text = fs.readFileSync(file, "utf8");
            if (name.endsWith(".js")) {
                return vm.runInContext(text, context, { filename: file });
            }
            if (name.endsWith(".json")) {
                try {
                    return JSON.parse(text);
                }
                catch {
                    return false;
                }
            }
            return text;
        }
    };

    // Each input is a variable, set before the script runs. Without a value it has its default.
    for (const input of readJson("ui-config.json")?.inputs ?? []) {
        const fallback = { switch: "off", choices: (input.choices ?? "").split(",")[0].trim(), password: "" }[input.type] ?? "";
        globals[input.name] = variables[input.name] ?? (input.type == "password" ? "" : input.value) ?? fallback;
    }

    Object.assign(context, globals);
    vm.runInContext(fs.readFileSync(path.join(directory, "plugin.js"), "utf8"), context, { filename: path.join(directory, "plugin.js") });

    /** Evaluates an expression among the connector's own functions and variables. */
    connector.evaluate = (expression) => vm.runInContext(expression, context);

    /** Calls one of the connector's functions. What it stores is kept only if it succeeds, as in Tapestry 2.1. */
    connector.call = async (name, ...parameters) => {
        const kept = [new Map(storage), new Map(synced)];
        try {
            return await connector.evaluate(name)(...parameters);
        }
        catch (error) {
            [storage, synced].forEach((store, index) => {
                store.clear();
                kept[index].forEach((value, key) => store.set(key, value));
            });
            throw error;
        }
    };

    /** Changes an input's value, as editing the feed's settings does. */
    connector.set = (name, value) => { context[name] = value; };

    return connector;
}

function withoutNulls(object) {
    return Object.fromEntries(Object.entries(object).filter(([, value]) => value != null));
}

function tapestryFetch(send, connector, local) {
    const fetch = (url, options = {}) => {
        for (const name of Object.keys(options)) {
            if (!fetchOptions.includes(name)) {
                throw new TypeError(`fetch: unknown option "${name}"`);
            }
        }
        const bodies = bodyOptions.filter((name) => options[name] !== undefined);
        if (bodies.length > 1) {
            throw new TypeError(`fetch: more than one body option (${bodies.join(", ")})`);
        }
        const method = (options.method ?? "GET").toUpperCase();
        if (bodies.length > 0 && (method == "GET" || method == "HEAD")) {
            throw new TypeError(`fetch: a ${method} request can't have a body`);
        }
        if (bodies.some((name) => name == "multipart" || name == "base64") || options.authorizedField !== undefined) {
            throw new TypeError("fetch: this stand-in has no multipart, base64 or authorizedField");
        }

        const headers = { ...(options.headers ?? {}) };
        const hasHeader = (name) => Object.keys(headers).some((header) => header.toLowerCase() == name);
        let body;
        if (options.json !== undefined) {
            body = JSON.stringify(options.json);
            if (!hasHeader("content-type")) { headers["content-type"] = "application/json"; }
        }
        else if (options.form !== undefined) {
            body = new URLSearchParams(options.form).toString();
            if (!hasHeader("content-type")) { headers["content-type"] = "application/x-www-form-urlencoded"; }
        }
        else if (options.body !== undefined) {
            body = options.body;
        }

        let address = url;
        if (options.params !== undefined) {
            address += (address.includes("?") ? "&" : "?") + new URLSearchParams(options.params).toString();
        }

        connector.requests.push({ method, url: address, headers, body });

        // Tapestry follows redirects. This stand-in doesn't for a signed request, which Node would pass on with its
        // signature to wherever the redirect leads: the tools sign with a real account's key.
        const redirect = hasHeader("x-ssh-signature") ? "error" : "follow";
        const exchange = Promise.resolve(send(address, { method, headers, body, redirect })).then(async (answer) => {
            const bytes = new Uint8Array(await answer.arrayBuffer());
            const text = new TextDecoder().decode(bytes);
            return {
                status: answer.status,
                ok: answer.status >= 200 && answer.status < 300,
                statusText: answer.statusText,
                url: answer.url || address,
                headers: { get: (name) => answer.headers.get(name) },
                text: async () => text,
                json: async () => JSON.parse(text),
                bytes: async () => local(bytes)
            };
        });
        // A request nobody reads fails on its own, like an unhandled rejection anywhere: readers below attach handlers.
        exchange.catch(() => {});

        // Asking for the body, or just awaiting the call, makes an error status throw. Only .response() doesn't.
        const checked = exchange.then(async (response) => {
            if (response.ok) {
                return response;
            }
            let userMessage = null;
            try {
                userMessage = (await response.json())?.message ?? null;
            }
            catch {
                // The error has no JSON to take a message from.
            }
            throw Object.assign(new Error(`HTTP ${response.status} for ${address}`), {
                name: "HTTPError", status: response.status, statusText: response.statusText, response, userMessage
            });
        });
        checked.catch(() => {});

        return {
            response: () => exchange,
            text: () => checked.then((response) => response.text()),
            json: () => checked.then((response) => response.json()),
            bytes: () => checked.then((response) => response.bytes()),
            then: (resolve, reject) => checked.then(resolve, reject)
        };
    };

    for (const verb of ["get", "post", "put", "patch", "delete", "head"]) {
        fetch[verb] = (url, options = {}) => fetch(url, { ...options, method: verb.toUpperCase() });
    }
    return fetch;
}

// The part of Node's crypto module that Tapestry provides, and nothing else of it.
function tapestryCrypto(local) {
    return {
        createHash: (algorithm) => {
            if (!["sha1", "sha256", "sha512"].includes(algorithm)) {
                throw new Error(`Tapestry has no ${algorithm} hash`);
            }
            const hash = nodeCrypto.createHash(algorithm);
            const wrapped = {
                update: (data) => { hash.update(data); return wrapped; },
                digest: (encoding) => {
                    if (encoding === undefined) {
                        return local(hash.digest());
                    }
                    if (encoding == "hex") {
                        return hash.digest("hex");
                    }
                    throw new Error(`Tapestry's digest() has no "${encoding}" encoding`);
                }
            };
            return wrapped;
        }
    };
}
