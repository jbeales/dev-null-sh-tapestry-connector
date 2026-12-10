// The connector signs every request itself, with its own Ed25519. These check that signing against RFC 8032, Node's
// own Ed25519 and OpenSSH, and that a request carries what dev-null.sh's SignedRequests reads.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import nodeCrypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { loadConnector } from "../tools/tapestry.mjs";
import { answer, deviceKey, fingerprintOf, otherDeviceKey, verifySignedRequest, withKey } from "./helpers.mjs";

const hex = (text) => Uint8Array.from(Buffer.from(text, "hex"));

// RFC 8032, section 7.1: secret key, public key, message, signature.
const vectors = [
    [
        "9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60",
        "d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a",
        "",
        "e5564300c360ac729086e2cc806e828a84877f1eb8e5d974d873e065224901555fb8821590a33bacc61e39701cf9b46bd25bf5f0595bbe24655141438e7a100b"
    ],
    [
        "4ccd089b28ff96da9db6c346ec114e0f5b8a319f35aba624da8cf6ed4fb8a6fb",
        "3d4017c3e843895a92b70aa74d1b7ebc9c982ccf2ec4968cc0cd55f12af4660c",
        "72",
        "92a009a9f0d4cab8720e820b5f642540a2b27b5416503f8fb3762223ebdb69da085ac1e43e15996e458f3613d0f11d8c387b2eaeb4302aeeb00d291612bb0c00"
    ],
    [
        "c5aa8df43f9f837bedb7442f31dcb7b166d38535076f094b85ce3a2e0b4458f7",
        "fc51cd8e6218a1a38da47ed00230f0580816ed13ba3303ac5deb911548908025",
        "af82",
        "6291d657deec24024827e69c3abe01a30ce548a284743a445e3680d7db5ac3ac18ff9b538d16f290ae67f760984dc6594a7c15e9716ed28dc027beceea1ec40a"
    ],
    [
        "833fe62409237b9d62ec77587520911e9a759cec1d19755b7da901b96dca3d42",
        "ec172b93ad5e563bf4932c70e1245034c35467ef2efd4d64ebf819683467e2bf",
        "ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f",
        "dc2a4459e7369633a52b1bf277839a00201009a3efbf3ecb69bea2186c26b58909351fc9ac90b3ecfdfbc7c66431e0303dca179c138ac17ad9bef1177331a704"
    ]
];

test("Ed25519 signs as RFC 8032 says", () => {
    const connector = loadConnector();
    const keyPair = connector.evaluate("ed25519KeyPair");
    const sign = connector.evaluate("ed25519Sign");

    for (const [secret, publicKey, message, signature] of vectors) {
        const pair = keyPair(hex(secret));
        assert.equal(Buffer.from(pair.publicKey).toString("hex"), publicKey);
        assert.equal(Buffer.from(sign(pair, hex(message))).toString("hex"), signature);
    }
});

test("Ed25519 signs as Node does, whatever the key and message", () => {
    const connector = loadConnector();
    const keyPair = connector.evaluate("ed25519KeyPair");
    const sign = connector.evaluate("ed25519Sign");

    for (let round = 0; round < 40; round++) {
        const seed = nodeCrypto.randomBytes(32);
        const message = nodeCrypto.randomBytes(round * 37);
        // A PKCS#8 Ed25519 private key is this prefix and the seed.
        const privateKey = nodeCrypto.createPrivateKey({
            key: Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]), format: "der", type: "pkcs8"
        });

        const signature = sign(keyPair(new Uint8Array(seed)), new Uint8Array(message));
        assert.equal(Buffer.from(signature).toString("hex"), nodeCrypto.sign(null, message, privateKey).toString("hex"));
    }
});

test("OpenSSH accepts the signature, and names the key as the connector does", (context) => {
    if (spawnSync("ssh-keygen", ["-Y", "check-novalidate"], { stdio: "ignore" }).error != null) {
        context.skip("ssh-keygen isn't installed");
        return;
    }

    const connector = loadConnector(undefined, { storage: withKey() });
    const message = "1700000000\n0123456789abcdef0123456789abcdef\nGET\n/api/v1/me\n";
    const signature = connector.evaluate("devnullSshSignature")(new TextEncoder().encode(message), "devnull-api");

    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "devnull-tapestry-"));
    try {
        const signatureFile = path.join(directory, "message.sig");
        fs.writeFileSync(signatureFile, `-----BEGIN SSH SIGNATURE-----\n${signature.match(/.{1,70}/g).join("\n")}\n-----END SSH SIGNATURE-----\n`);

        const checked = execFileSync("ssh-keygen", ["-Y", "check-novalidate", "-n", "devnull-api", "-s", signatureFile], { input: message, encoding: "utf8" });
        assert.match(checked, /Good "devnull-api" signature with ED25519 key/);
        assert.ok(checked.includes(connector.evaluate("devnullFingerprint()")), `${checked.trim()} should name ${connector.evaluate("devnullFingerprint()")}`);

        // The same signature is no good for another namespace or another message.
        assert.notEqual(spawnSync("ssh-keygen", ["-Y", "check-novalidate", "-n", "devnull-api-images", "-s", signatureFile], { input: message }).status, 0);
        assert.notEqual(spawnSync("ssh-keygen", ["-Y", "check-novalidate", "-n", "devnull-api", "-s", signatureFile], { input: message + "x" }).status, 0);

        const keyFile = path.join(directory, "key.pub");
        fs.writeFileSync(keyFile, connector.evaluate("devnullPublicKey()") + "\n");
        assert.ok(execFileSync("ssh-keygen", ["-l", "-f", keyFile], { encoding: "utf8" }).includes(connector.evaluate("devnullFingerprint()")));
    }
    finally {
        fs.rmSync(directory, { recursive: true });
    }
});

test("a request is signed the way dev-null.sh checks it", async () => {
    const connector = loadConnector(undefined, {
        storage: withKey(),
        fetch: async () => answer(200, { data: { handle: "someone" } })
    });

    await connector.evaluate("devnullRequest")("GET", "/api/v1/log/following?cursor=abc");
    await connector.evaluate("devnullRequest")("POST", "/api/v1/commits", { body: "olá 👋 “hi”", poll: null });

    const [read, write] = connector.requests;

    assert.equal(read.url, "https://dev-null.sh/api/v1/log/following?cursor=abc");
    assert.equal(read.body, undefined);
    assert.equal(verifySignedRequest(read), connector.evaluate("devnullFingerprint()"));

    assert.equal(write.headers["Content-Type"], "application/json");
    // Plain ASCII on the wire, and still the same JSON.
    assert.match(write.body, /^[\x20-\x7e]*$/);
    assert.deepEqual(JSON.parse(write.body), { body: "olá 👋 “hi”", poll: null });
    assert.equal(verifySignedRequest(write), connector.evaluate("devnullFingerprint()"));

    // A signature is good once, so no two requests share a nonce.
    assert.notEqual(read.headers["X-Devnull-Nonce"], write.headers["X-Devnull-Nonce"]);
});

test("a secret always makes the same key, and another makes another", () => {
    assert.equal(fingerprintOf(deviceKey), fingerprintOf(deviceKey));
    assert.notEqual(fingerprintOf(deviceKey), fingerprintOf(otherDeviceKey));
    assert.match(fingerprintOf(deviceKey), /^SHA256:[A-Za-z0-9+/]{43}$/);
});
