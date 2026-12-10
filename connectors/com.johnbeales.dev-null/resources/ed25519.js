
// com.johnbeales.dev-null — ed25519.js
//
// Ed25519 signatures (RFC 8032) on BigInt. dev-null.sh has no access tokens: every request is signed with an SSH key,
// and Tapestry has no signing of its own, so the connector brings this. Only signing is here, since the server does
// the verifying. It runs under Node too (tools/, test/), where it is checked against RFC 8032's vectors and OpenSSH.
//
// It is not constant-time: how long a signature takes depends on the key. The assumption is that nobody can time
// this device's signing closely enough to learn from it, short of someone on the device, who could read the key.

const ED25519_P = 2n ** 255n - 19n;
const ED25519_L = 2n ** 252n + 27742317777372353535851937790883648493n;
// 2 * d, where d = -121665/121666 mod p is the curve's constant.
const ED25519_D2 = (2n * 37095705934669439343138083508754565189542113879843219016388785533085940283555n) % ED25519_P;
const ED25519_BASE_X = 15112221349535400772501151409588531511454012693041857206046113283949847762202n;
const ED25519_BASE_Y = 46316835694926478169428394003475163141307993866256225615783033603165251855960n;

function ed25519Mod(value) {
    const result = value % ED25519_P;
    return result >= 0n ? result : result + ED25519_P;
}

// Points are [X, Y, Z, T] in extended coordinates: x = X/Z, y = Y/Z, xy = T/Z (RFC 8032, section 5.1.4).
function ed25519Add(p, q) {
    const a = ed25519Mod((p[1] - p[0]) * (q[1] - q[0]));
    const b = ed25519Mod((p[1] + p[0]) * (q[1] + q[0]));
    const c = ed25519Mod(p[3] * ED25519_D2 % ED25519_P * q[3]);
    const d = ed25519Mod(2n * p[2] * q[2]);
    const e = b - a;
    const f = d - c;
    const g = d + c;
    const h = b + a;
    return [ed25519Mod(e * f), ed25519Mod(g * h), ed25519Mod(f * g), ed25519Mod(e * h)];
}

function ed25519Double(p) {
    const a = ed25519Mod(p[0] * p[0]);
    const b = ed25519Mod(p[1] * p[1]);
    const c = ed25519Mod(2n * p[2] * p[2]);
    const h = a + b;
    const e = h - ed25519Mod((p[0] + p[1]) * (p[0] + p[1]));
    const g = a - b;
    const f = c + g;
    return [ed25519Mod(e * f), ed25519Mod(g * h), ed25519Mod(f * g), ed25519Mod(e * h)];
}

// The base point's doublings, B, 2B, 4B…, made once and kept, so a multiplication only has additions left to do.
let ed25519BasePowers = null;

function ed25519MultiplyBase(scalar) {
    if (ed25519BasePowers == null) {
        ed25519BasePowers = [];
        let power = [ED25519_BASE_X, ED25519_BASE_Y, 1n, ed25519Mod(ED25519_BASE_X * ED25519_BASE_Y)];
        for (let bit = 0; bit < 256; bit++) {
            ed25519BasePowers.push(power);
            power = ed25519Double(power);
        }
    }

    let result = [0n, 1n, 1n, 0n];
    for (let bit = 0; scalar > 0n; bit++, scalar >>= 1n) {
        if (scalar & 1n) {
            result = ed25519Add(result, ed25519BasePowers[bit]);
        }
    }
    return result;
}

function ed25519Power(base, exponent) {
    let result = 1n;
    for (base = ed25519Mod(base); exponent > 0n; exponent >>= 1n) {
        if (exponent & 1n) {
            result = result * base % ED25519_P;
        }
        base = base * base % ED25519_P;
    }
    return result;
}

// A point as its 32 bytes: y, little-endian, with the sign of x in the top bit.
function ed25519Compress(point) {
    const inverse = ed25519Power(point[2], ED25519_P - 2n);
    const x = ed25519Mod(point[0] * inverse);
    const y = ed25519Mod(point[1] * inverse);
    return ed25519ToBytes(y | ((x & 1n) << 255n));
}

function ed25519FromBytes(bytes) {
    let hex = "";
    for (let index = bytes.length - 1; index >= 0; index--) {
        hex += bytes[index].toString(16).padStart(2, "0");
    }
    return BigInt("0x" + hex);
}

function ed25519ToBytes(value) {
    const bytes = new Uint8Array(32);
    for (let index = 0; index < 32; index++, value >>= 8n) {
        bytes[index] = Number(value & 0xffn);
    }
    return bytes;
}

function ed25519Hash(...parts) {
    const hash = require("node:crypto").createHash("sha512");
    for (const part of parts) {
        hash.update(part);
    }
    return hash.digest();
}

// The key pair of a 32-byte seed, which is what an Ed25519 private key is.
function ed25519KeyPair(seed) {
    if (seed?.length != 32) {
        throw new Error("An Ed25519 seed is 32 bytes.");
    }

    const hash = ed25519Hash(seed);
    const secret = hash.slice(0, 32);
    secret[0] &= 248;
    secret[31] &= 127;
    secret[31] |= 64;
    const scalar = ed25519FromBytes(secret);

    return {
        scalar: scalar,
        prefix: hash.slice(32, 64),
        publicKey: ed25519Compress(ed25519MultiplyBase(scalar))
    };
}

// The 64-byte signature of a message (a Uint8Array) by a key pair from ed25519KeyPair().
function ed25519Sign(keyPair, message) {
    const r = ed25519FromBytes(ed25519Hash(keyPair.prefix, message)) % ED25519_L;
    const point = ed25519Compress(ed25519MultiplyBase(r));
    const k = ed25519FromBytes(ed25519Hash(point, keyPair.publicKey, message)) % ED25519_L;
    const s = (r + k * keyPair.scalar) % ED25519_L;

    const signature = new Uint8Array(64);
    signature.set(point, 0);
    signature.set(ed25519ToBytes(s), 32);
    return signature;
}
