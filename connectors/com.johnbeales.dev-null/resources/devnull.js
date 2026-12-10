
// com.johnbeales.dev-null — devnull.js
//
// Talks to dev-null.sh the way its own apps do. There are no access tokens: every request carries an SSHSIG
// signature (the format of `ssh-keygen -Y sign`) by a key the user approved as a device on the web. The connector
// makes that key itself and keeps it in the feed's storage, so there is no secret for anyone to enter.
//
// Needs ed25519.js, loaded before it by plugin.js.

const DEVNULL_NAMESPACE = "devnull-api";
const DEVNULL_KEY_TYPE = "ssh-ed25519";
// Where the key's secret is kept, in the feed's storage on this device and in the one that follows the feed to the
// user's other devices.
const DEVNULL_SECRET_NAME = "deviceKey";
// Nothing listens here. The approval page only sends its code to a loopback address or the official app's own URL
// scheme, so in Tapestry the browser ends on a page that can't load, with the code in its address.
const DEVNULL_APPROVAL_REDIRECT = "http://127.0.0.1:49813/tapestry";
// What a request answers in place of its result when the key that signed it isn't approved.
const DEVNULL_NOT_APPROVED = {};
const DEVNULL_DAY = 24 * 60 * 60 * 1000;

// ---- bytes

function devnullUtf8(text) {
    return new TextEncoder().encode(text);
}

function devnullConcat(...parts) {
    const bytes = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
    let offset = 0;
    for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
    }
    return bytes;
}

function devnullHex(bytes) {
    return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function devnullBase64(bytes) {
    return btoa(Array.from(bytes, (byte) => String.fromCharCode(byte)).join(""));
}

function devnullBase64Url(bytes) {
    return devnullBase64(bytes).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function devnullSha256(data) {
    return require("node:crypto").createHash("sha256").update(data).digest();
}

// An SSH "string": its length as a big-endian uint32, then its bytes.
function devnullSshString(value) {
    const bytes = typeof value == "string" ? devnullUtf8(value) : value;
    const framed = new Uint8Array(4 + bytes.length);
    new DataView(framed.buffer).setUint32(0, bytes.length);
    framed.set(bytes, 4);
    return framed;
}

// ---- what the feed remembers on this device, besides its key

function devnullRecall(name) {
    try {
        return JSON.parse(getItem(name, false) ?? "null");
    }
    catch (error) {
        return null;
    }
}

function devnullKeep(name, value) {
    setItem(name, value == null ? null : JSON.stringify(value), false);
}

// ---- the device key

// The key is made from a secret: 32 random bytes, as 64 hex digits. Only what the connector made itself counts as one,
// never something a person could have typed.
function devnullStoredSecret(isSynced) {
    const value = getItem(DEVNULL_SECRET_NAME, isSynced);
    return (typeof value == "string" && /^[0-9a-f]{64}$/.test(value)) ? value : null;
}

function devnullNewSecret() {
    const secret = devnullHex(crypto.getRandomValues(new Uint8Array(32)));
    setItem(DEVNULL_SECRET_NAME, secret, false);
    return secret;
}

// The secret this device signs with, made the first time one is needed.
function devnullLocalSecret() {
    return devnullStoredSecret(false) ?? devnullNewSecret();
}

// Something only the holder of a secret can work out, different for each purpose. The text it starts from has to
// stay as it is, even if the connector's id changes: with another, every secret would make another key, and each
// would need approving again.
function devnullDerive(purpose, secret) {
    return devnullSha256(devnullUtf8(`com.johnbeales.dev-null/v1/${purpose}\n${secret}`));
}

let devnullCachedKey = null;

// The key a secret makes: this device's own, unless another is named. Every function below that takes a `secret`
// works the same way, so that which key signs a request is said where the request is made, and nowhere else.
function devnullKey(secret) {
    secret = secret ?? devnullLocalSecret();
    if (devnullCachedKey == null || devnullCachedKey.secret != secret) {
        const keyPair = ed25519KeyPair(devnullDerive("device-key", secret));
        const blob = devnullConcat(devnullSshString(DEVNULL_KEY_TYPE), devnullSshString(keyPair.publicKey));
        devnullCachedKey = {
            secret: secret,
            keyPair: keyPair,
            blob: blob,
            fingerprint: "SHA256:" + devnullBase64(devnullSha256(blob)).replace(/=+$/, "")
        };
    }
    return devnullCachedKey;
}

// The key as dev-null.sh names it under Settings → Devices, and as `ssh-keygen -l` would.
function devnullFingerprint(secret) {
    return devnullKey(secret).fingerprint;
}

function devnullPublicKey(secret) {
    return `${DEVNULL_KEY_TYPE} ${devnullBase64(devnullKey(secret).blob)}`;
}

// ---- signing

// The SSHSIG signature of a message, as the base64 body of the file `ssh-keygen -Y sign` writes, on one line.
// See https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig
function devnullSshSignature(message, namespace, secret) {
    const key = devnullKey(secret);
    const hash = require("node:crypto").createHash("sha512").update(message).digest();

    const signed = devnullConcat(
        devnullUtf8("SSHSIG"),
        devnullSshString(namespace),
        devnullSshString(""),
        devnullSshString("sha512"),
        devnullSshString(hash)
    );
    const signature = devnullConcat(devnullSshString(DEVNULL_KEY_TYPE), devnullSshString(ed25519Sign(key.keyPair, signed)));

    return devnullBase64(devnullConcat(
        devnullUtf8("SSHSIG"),
        new Uint8Array([0, 0, 0, 1]),
        devnullSshString(key.blob),
        devnullSshString(namespace),
        devnullSshString(""),
        devnullSshString("sha512"),
        devnullSshString(signature)
    ));
}

// What is signed is "<unix timestamp>\n<nonce>\n<METHOD>\n<path and query>\n<body>". A signature is good for five
// minutes around its timestamp and only once, so each request gets a nonce of its own.
function devnullSignedHeaders(method, path, body, secret) {
    const timestamp = String(Math.floor(Date.now() / 1000));
    const nonce = devnullHex(crypto.getRandomValues(new Uint8Array(16)));
    const message = [timestamp, nonce, method, path, body].join("\n");

    return {
        "Accept": "application/json",
        "X-Devnull-Timestamp": timestamp,
        "X-Devnull-Nonce": nonce,
        "X-SSH-Signature": devnullSshSignature(devnullUtf8(message), DEVNULL_NAMESPACE, secret)
    };
}

// ---- requests

// `code` is the API's own name for what went wrong ("device_not_approved", "rate_limited"…), when it gave one, or
// "bad_answer" for an answer that isn't the API's at all.
function devnullError(message, status, code) {
    const error = new Error(message);
    error.name = "DevNullError";
    error.userMessage = message;
    error.status = status;
    error.code = code;
    return error;
}

// The body goes out as plain ASCII, so the bytes sent are the bytes signed whatever encodes them on the way.
// JSON.stringify leaves no control character as it is, so what isn't between a space and a tilde is beyond ASCII.
function devnullJson(value) {
    return JSON.stringify(value).replace(/[^ -~]/g, (character) => "\\u" + character.charCodeAt(0).toString(16).padStart(4, "0"));
}

// Sends a request signed with this device's key, or the one named, and resolves to the parsed answer, or null when
// there is none. `path` is the path and query exactly as sent, since it is signed: encode its pieces with
// encodeURIComponent rather than leaving it to fetch.
async function devnullRequest(method, path, payload, secret) {
    const body = payload === undefined ? "" : devnullJson(payload);
    const options = { method: method, headers: devnullSignedHeaders(method, path, body, secret) };
    if (payload !== undefined) {
        options.headers["Content-Type"] = "application/json";
        options.body = body;
    }

    const response = await fetch(site + path, options).response();

    // A redirect takes a request, signature and all, somewhere it wasn't signed for. Nothing of what comes back from
    // there is trusted.
    if (typeof response.url == "string" && response.url.length > 0 && !response.url.startsWith(site + "/")) {
        throw devnullError("dev-null.sh sent this request somewhere else, so its answer was not used.", response.status, "bad_answer");
    }

    const text = await response.text();

    let answer = null;
    let isReadable = true;
    if (text.length > 0) {
        try {
            answer = JSON.parse(text);
        }
        catch (error) {
            isReadable = false;
        }
    }

    if (!response.ok) {
        const errors = answer?.errors != null ? Object.values(answer.errors).flat() : [];
        const message = errors[0] ?? answer?.message ?? `dev-null.sh answered ${response.status}.`;
        throw devnullError(message, response.status, answer?.code);
    }

    // Success, but not in the API's words: a sign-in page of the network the device is on, for one.
    if (!isReadable) {
        throw devnullBadAnswer(response.status);
    }

    return answer;
}

function devnullBadAnswer(status) {
    return devnullError("dev-null.sh sent an answer that can't be read. Check the connection and try again.", status, "bad_answer");
}

// What a request was made for: the commit, the account or the list in its answer. An answer without it isn't one
// to act on, whatever its status says.
function devnullData(answer, isList) {
    const data = answer?.data;
    if (isList === true ? !Array.isArray(data) : (data == null || typeof data != "object" || data.id == null)) {
        throw devnullBadAnswer();
    }
    return data;
}

// ---- the account

// Who the feed is signed in as: their id, and the organizations they are a member of, whose commits are theirs too.
// It is asked for again once a day, since memberships change.
function devnullKnownAccount() {
    const account = devnullRecall("account");
    return (account != null && typeof account == "object" && account.id != null) ? account : null;
}

function devnullRemember(account) {
    const organizations = (Array.isArray(account.organizations) ? account.organizations : []).map((organization) => ({ id: organization?.id ?? null, handle: organization?.handle ?? null }));
    devnullKeep("account", { id: account.id, organizations: organizations, at: Date.now() });
}

// The account as GET /me gives it, for this device's key.
async function devnullRefreshAccount() {
    const account = devnullData(await devnullRequest("GET", "/api/v1/me"));
    devnullRemember(account);
    return account;
}

async function devnullEnsureAccount() {
    const known = devnullKnownAccount();
    if (known == null || !(Date.now() - known.at < DEVNULL_DAY)) {
        await devnullRefreshAccount();
    }
}

// Whether a commit by this profile is the signed-in user's own, as the server sees it: theirs, or that of an
// organization they are a member of.
function devnullOwns(profile) {
    const account = devnullKnownAccount();
    if (account == null || profile == null) {
        return false;
    }
    if (profile.type == "organization") {
        const handle = typeof profile.handle == "string" ? profile.handle.toLowerCase() : null;
        return account.organizations.some((organization) =>
            (organization.id != null && organization.id == profile.id) ||
            (handle != null && typeof organization.handle == "string" && organization.handle.toLowerCase() == handle));
    }
    return profile.id != null && profile.id == account.id;
}

// The account a key is approved for, or null when it isn't approved.
async function devnullAccountOf(secret) {
    try {
        return devnullData(await devnullRequest("GET", "/api/v1/me", undefined, secret));
    }
    catch (error) {
        if (error.code == "device_not_approved") {
            return null;
        }
        throw error;
    }
}

// ---- signing in

// Where the user approves the key as a device. The page sends a one-time code to `redirect`, which the key then
// redeems. It takes a PKCE challenge as an OAuth app would send; the verifier comes from the key's secret, so the
// connector has nothing more to remember between making the link and redeeming the code.
function devnullApprovalUrl(redirect, deviceName) {
    const parameters = {
        fingerprint: devnullFingerprint(),
        device_name: deviceName ?? "Tapestry",
        code_challenge: devnullBase64Url(devnullSha256(devnullUtf8(devnullApprovalVerifier()))),
        code_challenge_method: "S256",
        state: devnullApprovalState(),
        redirect_uri: redirect ?? DEVNULL_APPROVAL_REDIRECT
    };
    const query = Object.keys(parameters).map((name) => `${name}=${encodeURIComponent(parameters[name])}`).join("&");
    return `${site}/mobile/authorize?${query}`;
}

function devnullApprovalVerifier() {
    return devnullBase64Url(devnullDerive("approval-verifier", devnullLocalSecret()));
}

function devnullApprovalState() {
    return devnullHex(devnullDerive("approval-state", devnullLocalSecret())).slice(0, 32);
}

// The code in what the user pasted into Approval Link: the address the approval page sent their browser to, the part
// of it after the "?", or the code alone, since copying a whole address out of a browser isn't always easy. When the
// state is there it has to be this key's, so that a link answering another request isn't tried. Nothing more is
// asked of it here: the server only takes a code that was handed out for the key that redeems it.
//
// Null when there is no code, which is most of the time: Tapestry takes no feed with an empty setting, so the
// setting holds "none", or whatever else was typed to fill it.
function devnullApprovalCode(pasted) {
    // An address has no spaces in it, so any that a paste brought along are not part of it.
    const text = (typeof pasted == "string" ? pasted : "").replace(/\s+/g, "");
    const isCode = (value) => typeof value == "string" && /^[A-Za-z0-9_-]{32,255}$/.test(value);
    if (isCode(text)) {
        return text;
    }

    const parameters = {};
    for (const pair of text.slice(text.indexOf("?") + 1).split("#")[0].split("&")) {
        const [name, value] = pair.split("=");
        try {
            parameters[name] = decodeURIComponent(value ?? "");
        }
        catch (error) {
            return null;
        }
    }

    if (parameters.state !== undefined && parameters.state !== devnullApprovalState()) {
        return null;
    }
    return isCode(parameters.code) ? parameters.code : null;
}

// Redeems the code for a device and resolves to the account, as GET /me answers, or null when the code is no good:
// codes last five minutes and work once.
async function devnullRedeem(code) {
    try {
        return await devnullRequest("POST", "/api/v1/devices", { code: code, code_verifier: devnullApprovalVerifier() });
    }
    catch (error) {
        if (error.code == "invalid_grant" || error.status == 422) {
            return null;
        }
        throw error;
    }
}

async function devnullUnlessUnapproved(request) {
    try {
        return await request();
    }
    catch (error) {
        if (error.code == "device_not_approved") {
            return DEVNULL_NOT_APPROVED;
        }
        throw error;
    }
}

// Runs a request that needs an approved key, and resolves to null when the user still has to approve this device's.
//
// The user's devices can share a key, so that approving it once signs them all in. Only an approved key is ever
// shared or taken, and only by a feed that isn't signed in as someone else:
//
// - a device whose own key is approved keeps it, and puts it where the others find it unless an approved key is
//   there already;
// - a device whose own key isn't approved takes the shared one when that one is, for the same account;
// - a key that was approved and no longer is was revoked. It is replaced, never offered for approval again, since
//   approving it again would give it back to whoever it was taken from.
async function devnullSignedIn(request) {
    const shared = devnullStoredSecret(true);

    let sharedAccount;
    const accountOfShared = async () => {
        if (sharedAccount === undefined) {
            sharedAccount = await devnullAccountOf(shared);
        }
        return sharedAccount;
    };
    const takeShared = async () => {
        if (shared == null || shared == devnullStoredSecret(false)) {
            return false;
        }
        const account = await accountOfShared();
        const known = devnullKnownAccount();
        if (account == null || (known != null && known.id != account.id)) {
            return false;
        }
        setItem(DEVNULL_SECRET_NAME, shared, false);
        setItem("approvedKey", devnullFingerprint(shared), false);
        devnullRemember(account);
        return true;
    };
    const share = async (local) => {
        if (shared == local) {
            return;
        }
        if (shared != null) {
            // An approved key holds the place, whoever's it is. Once a day is often enough to make sure it still does.
            const fingerprint = devnullFingerprint(shared);
            const seen = devnullRecall("sharedKey");
            if (seen?.fingerprint == fingerprint && Date.now() - seen.at < DEVNULL_DAY) {
                return;
            }
            if (await accountOfShared() != null) {
                devnullKeep("sharedKey", { fingerprint: fingerprint, at: Date.now() });
                return;
            }
        }
        setItem(DEVNULL_SECRET_NAME, local, true);
    };

    // A device new to the feed has no key to try first.
    if (devnullStoredSecret(false) == null && await takeShared()) {
        return await request();
    }

    let local = devnullLocalSecret();
    let answer = await devnullUnlessUnapproved(request);
    if (answer !== DEVNULL_NOT_APPROVED) {
        if (getItem("approvedKey", false) != devnullFingerprint(local)) {
            setItem("approvedKey", devnullFingerprint(local), false);
        }
        await share(local);
        return answer;
    }

    if (getItem("approvedKey", false) == devnullFingerprint(local)) {
        local = devnullNewSecret();
        setItem("approvedKey", null, false);
    }

    if (await takeShared()) {
        return await request();
    }

    // The user may just have approved this device's key, and pasted where the approval page sent them. A code that
    // was refused is not sent again: it stays in the setting until the user changes it.
    const code = devnullApprovalCode(typeof approvalLink == "string" ? approvalLink : "");
    const tried = code == null ? null : devnullHex(devnullSha256(devnullUtf8(code)));
    if (code == null || tried == getItem("refusedApproval", false)) {
        return null;
    }
    const redeemed = await devnullRedeem(code);
    if (redeemed == null) {
        setItem("refusedApproval", tried, false);
        return null;
    }

    setItem("approvedKey", devnullFingerprint(local), false);
    devnullRemember(devnullData(redeemed));
    answer = await request();
    await share(local);
    return answer;
}

// Whether the Approval Link setting holds a code that was tried and refused, for the prompt to say so.
function devnullApprovalWasRefused() {
    const code = devnullApprovalCode(typeof approvalLink == "string" ? approvalLink : "");
    return code != null && devnullHex(devnullSha256(devnullUtf8(code))) == getItem("refusedApproval", false);
}
