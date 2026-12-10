# /dev/null for Tapestry

A connector that puts [dev-null.sh](https://dev-null.sh) in [Tapestry](https://usetapestry.com)'s timeline, and lets
you post to it from there.

- Reads the **Following**, **Latest** or **Trending** log, with images, link cards, polls, quoted commits and guilds.
- **Star**, **reply**, **quote**, **vote**, open a commit's **thread**, **delete** your own commits.
- **New Commit** from Tapestry's composer, with an optional poll.

It needs Tapestry 2.1 or later.

## Install

The connector is the folder [`connectors/com.johnbeales.dev-null`](connectors/com.johnbeales.dev-null).

To try it in [Tapestry Loom](https://apps.apple.com/app/tapestry-loom/id6578414736?mt=12), choose _File_ >
_Select Connectors Folder…_ and pick this repository's `connectors` folder. To use it in Tapestry, press
**Save Connector** in Loom, then add the saved `.tapestry` file under _Settings_ > _Connectors_ > _Add a Connector_.

## Sign in

dev-null.sh has no passwords or tokens for apps. Every request is signed with an SSH key that you approved as a
device on the web, as its own apps and [`dn`](https://github.com/eggplants/dev-null-tui) do. The connector makes
that key itself the first time a feed runs, so there is nothing to enter:

1. Add the feed. Its timeline shows one post, with a link to approve the key on dev-null.sh.
2. Approve it. Your browser then goes to an address starting with `127.0.0.1` that won't load. That is expected:
   dev-null.sh hands its approval only to an address on the device itself, or to its own app, and Tapestry is
   neither. Copy that whole address.
3. Paste it into **Approval Link** in the feed's settings, and save. If the whole address is awkward to copy, the
   part after the `?` is enough, and so is the code alone.

**Approval Link** is only for this, and says `none` the rest of the time, since Tapestry won't save a feed with an
empty setting.

The key is listed, and can be revoked, under [Settings → Devices](https://dev-null.sh/settings/devices). Its secret is
32 random bytes, kept in Tapestry's storage for the feed. It isn't in the keychain, which a connector can't write to.
If Tapestry's cache is cleared the feed may ask to be approved again.

Once a key is approved, the feed shares it through iCloud with the same feed on your other devices, so approving it
once signs them all in. Only an approved key is ever shared or taken, and a feed signed in as one account never takes
a key approved for another.

A key that was approved and no longer is was revoked. The feed replaces it and asks you to approve the new one,
rather than offer the revoked one again. Revoking doesn't take a device out of iCloud, though: if you revoke a key
because a device was lost, remove that device from your Apple account too, or it is handed the new key with the rest.

## What it can't do

- **Images in a commit.** dev-null.sh wants each image signed for by its SHA-256, and Tapestry never shows a
  connector the bytes of a file.
- **Notifications.** Listing them marks them all as read on dev-null.sh, so the connector leaves them alone.
- **Your first commit.** dev-null.sh takes it on the web only, where you read the commit rules first.

## Development

```sh
npm test                               # or: node --test "test/*.test.mjs"
node tools/login.mjs                   # signs the tools in, with a key of their own
node tools/preview.mjs --log Latest    # what a feed would load
```

The tools need [Node.js](https://nodejs.org) 21 or later, and nothing else. `login.mjs` has you approve a key for them
in your browser and saves it in `~/.config/devnull-tapestry/device-key`, readable only by you. That file is as good as
a password to your account, so keep it like one.

`plugin.js` and `resources/` are what runs in Tapestry. `tools/tapestry.mjs` stands in for Tapestry so the same files
run under Node: the tests, the login tool and the preview all go through it, so there is one implementation of the
signing. It offers the connector no more than Tapestry's
[API](https://github.com/TheIconfactory/Tapestry/blob/main/Documentation/API.md) does.

| | |
| --- | --- |
| `resources/ed25519.js` | Ed25519 signatures on BigInt. Tapestry has hashes but no signing. |
| `resources/devnull.js` | The feed's key, [SSHSIG](https://github.com/openssh/openssh-portable/blob/master/PROTOCOL.sshsig) signatures, signed requests, signing in. |
| `plugin.js` | `verify`, `load` and `performAction`: commits into items, actions, the composer. |

The signing is tested against RFC 8032's vectors, Node's own Ed25519 and `ssh-keygen -Y check-novalidate`.

The API is described at <https://egpl.dev/dev-null-tui/openapi/>, and what it checks of a signature in
dev-null.sh's [`SignedRequests`](https://github.com/dev-null-sh/dev-null.sh/blob/production/app/Services/SignedRequests.php).

## License

[MIT](LICENSE)
