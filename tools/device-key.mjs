// Where the tools here keep the key they sign in with, between runs: a file only its owner can read, outside the
// repository so it can never be committed. DEVNULL_DEVICE_KEY_FILE names another one.
//
// It is the tools' own key. A feed in Tapestry makes and keeps one for itself, which never leaves Tapestry.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

/**
 * The stand-in for dev-null.sh that DEVNULL_SITE points the tools at, which is how the tests run them, as variables
 * for loadConnector. A signature doesn't say which site it was made for, so a key approved on dev-null.sh is never
 * used anywhere else: another site needs a key file of its own.
 */
export function siteVariables() {
    if (!process.env.DEVNULL_SITE) {
        return {};
    }
    if (!process.env.DEVNULL_DEVICE_KEY_FILE) {
        throw new Error("DEVNULL_SITE is set, so set DEVNULL_DEVICE_KEY_FILE too: the key saved for dev-null.sh is not for use on another site.");
    }
    return { site: process.env.DEVNULL_SITE };
}

export function deviceKeyFile() {
    return process.env.DEVNULL_DEVICE_KEY_FILE
        ?? path.join(process.env.XDG_CONFIG_HOME ?? path.join(os.homedir(), ".config"), "devnull-tapestry", "device-key");
}

/** The saved key's secret, or null when none was saved yet. A file that is there and can't be used is an error. */
export function readDeviceKey() {
    let saved;
    try {
        saved = fs.readFileSync(deviceKeyFile(), "utf8").trim();
    }
    catch (error) {
        if (error.code == "ENOENT") {
            return null;
        }
        throw error;
    }
    if (!/^[0-9a-f]{64}$/.test(saved)) {
        throw new Error(`${deviceKeyFile()} doesn't hold a key the tools made. Move it away to start again.`);
    }
    return saved;
}

/** Saves the secret, unless it is the one saved already. The file is complete and private from the moment it is there. */
export function writeDeviceKey(deviceKey) {
    if (readDeviceKey() == deviceKey) {
        return;
    }

    const file = deviceKeyFile();
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });

    const temporary = `${file}.${process.pid}.tmp`;
    try {
        fs.writeFileSync(temporary, deviceKey + "\n", { mode: 0o600, flag: "wx" });
        fs.renameSync(temporary, file);
    }
    catch (error) {
        fs.rmSync(temporary, { force: true });
        throw error;
    }
}
