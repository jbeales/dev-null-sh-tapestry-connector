
// com.johnbeales.dev-null
//
// Reads a /dev/null log (Following, Latest or Trending) into the timeline, and commits to it: on /dev/null a post is a
// "commit", a like is a "star", and commits by people who haven't posted before wait for review before others see them.

if (require("ed25519.js") === false) {
    throw new Error("Failed to load ed25519.js");
}
if (require("devnull.js") === false) {
    throw new Error("Failed to load devnull.js");
}

const logNames = { "Following": "following", "Latest": "latest", "Trending": "trending" };

// A page is 20 commits. A feed that is already caught up stops at the first commit it has seen, so these only bound
// a first load and a long absence.
const firstLoadPages = 3;
const maximumPages = 10;
// How many stretches of a log a feed keeps to read later, when it was away for longer than one load can make up.
const maximumUnreadStretches = 3;
// A thread shows the replies under its commit this many pages deep.
const threadPages = 3;

// What the server allows in a commit. Links count for at most 23 characters each, however long they are.
const maximumBodyLength = 4000;
const pollDurations = [
    { label: "1 day", seconds: 86400 },
    { label: "1 hour", seconds: 3600 },
    { label: "3 days", seconds: 259200 },
    { label: "7 days", seconds: 604800 }
];

const signInUri = `${site}/settings/devices#tapestry-sign-in`;

async function verify() {
    const account = await devnullSignedIn(() => devnullRefreshAccount());

    // Not approved yet: the feed is saved anyway, since its timeline is where the link to approve it shows up.
    if (account == null) {
        return { displayName: "/dev/null (not signed in)" };
    }

    const username = "@" + account.handle;
    return {
        displayName: username,
        icon: account.avatar_url,
        accountIdentity: Identity.create(account.name || account.handle, username, account.avatar_url, account.html_url)
    };
}

async function load() {
    const name = logNames[log] ?? "following";

    // Who the feed is signed in as decides what is theirs to delete, and what they can't star or vote on.
    const commits = await devnullSignedIn(async () => {
        await devnullEnsureAccount();
        return await loadLog(name);
    });
    if (commits == null) {
        return [signInItem()];
    }

    const results = commits.map((commit) => itemForCommit(commit));

    // The prompt to sign in has done its job.
    if (getItem("signInDate") != null) {
        results.push(Item.delete(signInUri));
        setItem("signInDate", null);
    }

    return results;
}

// A deleted commit that still has replies comes as a tombstone, with no author or body to show.
function isShown(commit) {
    return commit?.html_url != null && commit?.created_at != null;
}

// The log's newest commits, back to the newest one the last load saw. A load reads only so many pages. When that
// isn't enough to get back to where the last one stopped, it remembers the stretch it left unread, and a later load
// reads on from there: being away for long delays commits, and doesn't lose them. Trending is ranked rather than
// newest first, so there it is the first page, whatever was seen before.
async function loadLog(name) {
    const readPage = async (cursor) => {
        const answer = await devnullRequest("GET", `/api/v1/log/${name}` + (cursor != null ? `?cursor=${encodeURIComponent(cursor)}` : ""));
        return { commits: devnullData(answer, true).filter(isShown), next: answer.meta?.next_cursor ?? null };
    };

    if (name == "trending") {
        return (await readPage(null)).commits;
    }

    // What has been read is the account's that read it: another account's log is another log.
    const account = devnullKnownAccount()?.id ?? "";
    const seenKey = `seen:${account}:${name}`;
    const unreadKey = `unread:${account}:${name}`;
    const seen = getItem(seenKey, false) ?? null;
    const earlier = devnullRecall(unreadKey);

    let pages = (seen == null) ? firstLoadPages : maximumPages;
    const commits = [];
    const unread = [];

    // From the top down to the newest commit seen, then the stretches earlier loads left unread, newest first.
    for (const stretch of [{ cursor: null, until: seen }, ...(Array.isArray(earlier) ? earlier : [])]) {
        let cursor = stretch.cursor;
        let isRead = false;
        while (pages > 0 && !isRead) {
            const page = await readPage(cursor);
            pages--;
            commits.push(...page.commits);
            cursor = page.next;
            // Commits can share a second, so only a commit from before the second already seen says the stretch is
            // read. created_at is ISO 8601 in UTC, always in the same form, so the text sorts as the dates do.
            const oldest = page.commits[page.commits.length - 1];
            isRead = (cursor == null) || (stretch.until != null && oldest != null && oldest.created_at < stretch.until);
        }
        // A first load has nothing to get back to: how far it reads is all the history the feed starts with.
        if (!isRead && stretch.until != null) {
            unread.push({ cursor: cursor, until: stretch.until });
        }
    }

    const newest = commits.reduce((latest, commit) => commit.created_at > latest ? commit.created_at : latest, seen ?? "");
    if (newest != "" && newest != seen) {
        setItem(seenKey, newest, false);
    }
    if (unread.length > 0 || earlier != null) {
        devnullKeep(unreadKey, unread.length > 0 ? unread.slice(0, maximumUnreadStretches) : null);
    }

    return commits;
}

// Shown instead of the log until the key is approved. It keeps its date, so it doesn't jump to the top on each load.
function signInItem() {
    let date = getItem("signInDate");
    if (date == null) {
        date = new Date().toISOString();
        setItem("signInDate", date);
    }

    const hadApproval = devnullApprovalWasRefused();

    const item = Item.createWithUriDate(signInUri, new Date(date));
    item.author = Identity.create("/dev/null", null, `${site}/apple-touch-icon.png`, site);
    item.body = [
        "<p><strong>Sign in to /dev/null to see your log here.</strong></p>",
        hadApproval ? "<p>The Approval Link in this feed's settings didn't work: a link is good for five minutes, and only once. Start again from step 1.</p>" : "",
        `<p>1. <a href="${escapeHtml(devnullApprovalUrl())}">Approve Tapestry on dev-null.sh</a>.</p>`,
        "<p>2. Your browser then goes to an address starting with 127.0.0.1 that won't load. That is expected: copy that whole address.</p>",
        "<p>3. Paste it into Approval Link in this feed's settings, in place of what is there, and save.</p>",
        `<p>Tapestry signs in with a key of its own, ${escapeHtml(devnullFingerprint())}, which you can revoke at any time on dev-null.sh, under Settings → Devices.</p>`
    ].join("");
    return item;
}

function identityForProfile(profile) {
    const identity = Identity.createWithName(profile.name || profile.handle || "/dev/null");
    if (profile.handle != null) {
        identity.username = "@" + profile.handle;
    }
    if (profile.avatar_url != null) {
        identity.avatar = profile.avatar_url;
    }
    if (profile.html_url != null) {
        identity.uri = profile.html_url;
    }
    return identity;
}

// A commit as the API sends it → a timeline item. A quoted commit becomes an item of its own inside it. `inThread` is
// for a commit shown in its conversation, where its place already says what it replies to.
function itemForCommit(commit, { isQuoted = false, inThread = false } = {}) {
    const item = Item.createWithUriDate(commit.html_url, new Date(commit.created_at));

    if (commit.author != null) {
        item.author = identityForProfile(commit.author);
    }
    item.body = htmlForBody(commit.body, commit.guild_mentions, commit.mentions);
    item.metadata = { id: commit.id };

    // Their own commit, or one by an organization they are a member of, which the server takes for theirs too.
    const isOwn = devnullOwns(commit.author);

    item.actions.add("reply");
    item.actions.add("quote");
    // Nobody stars their own commit.
    if (!isOwn) {
        item.actions.add(commit.starred === true ? "unstar" : "star");
    }
    item.actions.add("thread");
    if (isOwn) {
        item.actions.add("delete");
    }

    const annotations = [];

    // Posted to a guild's board, or in the Following log only because the user joined a guild it belongs to.
    const guild = commit.guild;
    const joined = (typeof commit.joined_guild == "string" && commit.joined_guild.length > 0) ? commit.joined_guild : null;
    if (guild?.handle != null) {
        const annotation = Annotation.createWithText(guildLabel(guild));
        annotation.uri = `${site}/guilds/${encodeURIComponent(guild.handle)}`;
        annotations.push(annotation);
    }
    else if (joined != null) {
        // Only the handle comes with it. The guild's name and emoji do when the body names the guild too.
        const named = guildsNamedBy(commit.guild_mentions)[joined.toLowerCase()];
        const annotation = Annotation.createWithText(`Because you joined ${guildLabel(named ?? { handle: joined })}`);
        annotation.uri = `${site}/guilds/${encodeURIComponent(joined)}`;
        annotations.push(annotation);
    }

    if (commit.parent_id != null && !inThread) {
        const parent = commit.parent;
        const handle = parent?.author?.handle;
        const annotation = Annotation.createWithText(handle != null ? `Replying to @${handle}` : "Reply");
        if (parent?.html_url != null) {
            annotation.uri = parent.html_url;
        }
        annotations.push(annotation);
    }

    // Only the user's own commits come with a status other than approved.
    if (commit.status == "pending") {
        annotations.push(Annotation.createWithText("Pending review"));
    }
    else if (commit.status == "rejected") {
        annotations.push(Annotation.createWithText("Rejected"));
    }

    if (annotations.length > 0) {
        item.annotations = annotations;
    }

    const attachments = [];

    for (const image of Array.isArray(commit.images) ? commit.images : []) {
        if (image?.url == null) {
            continue;
        }
        const attachment = MediaAttachment.createWithUrl(image.url);
        // The address has no file extension to tell what it is.
        attachment.mediaType = "image";
        if (image.width > 0 && image.height > 0) {
            attachment.aspectSize = { width: image.width, height: image.height };
        }
        if (image.description) {
            attachment.text = image.description;
        }
        attachments.push(attachment);
    }

    const poll = commit.poll;
    if (Array.isArray(poll?.options) && poll.options.length > 0) {
        const attachment = attachmentForPoll(poll);
        // A poll opens once its commit is approved. While it is open its counts can change, so it can be reloaded,
        // and anyone but its author can vote, once.
        const isOpen = (poll.is_closed !== true && (commit.status == null || commit.status == "approved"));
        if (isOpen) {
            item.actions.add("refresh");
            if (!isOwn && poll.has_voted !== true) {
                attachment.action = "vote";
            }
        }
        attachments.push(attachment);
    }

    const quoted = commit.quoted_commit;
    if (!isQuoted && isShown(quoted)) {
        attachments.push(itemForCommit(quoted, { isQuoted: true }));
    }

    // A card for the link in the body, unless something above already fills that space.
    const preview = commit.link_preview;
    if (preview?.url != null && attachments.length == 0) {
        attachments.push(attachmentForLink(preview));
    }

    item.attachments = attachments;

    return item;
}

function guildLabel(guild) {
    return `${guild.emoji ?? ""} ${guild.name ?? guild.handle}`.trim();
}

// A commit's guild_mentions: the guilds its hashtags name, by hashtag in lowercase. With none to name, the API sends
// an empty list rather than an empty map.
function guildsNamedBy(mentions) {
    return (mentions != null && typeof mentions == "object" && !Array.isArray(mentions)) ? mentions : {};
}

// Counts are null until the user voted, wrote the poll, or it closed, so they can't sway a vote. Then no option gets
// one, and Tapestry shows the options alone.
function attachmentForPoll(poll) {
    const attachment = PollAttachment.create();
    attachment.options = poll.options.map((option) => {
        const pollOption = PollOption.create(option.label);
        if (option.votes_count != null) {
            pollOption.votes = option.votes_count;
        }
        pollOption.id = option.id;
        return pollOption;
    });
    if (poll.closes_at != null) {
        attachment.endDate = new Date(poll.closes_at);
    }
    const voted = poll.options.find((option) => option.voted === true);
    if (voted != null) {
        attachment.value = voted.id;
    }
    attachment.metadata = { id: poll.id };
    return attachment;
}

// A card with only its address is one Tapestry fills in itself, from the page. That is what happens while /dev/null
// is still reading the page, and for a video: there the web shows a player, so what /dev/null kept of the page's
// title and description is whatever the video site answered a robot with ("- YouTube").
function attachmentForLink(preview) {
    const attachment = LinkAttachment.createWithUrl(preview.url);
    if (preview.is_pending === true || preview.embed != null) {
        return attachment;
    }
    if (preview.title) {
        attachment.title = preview.title;
    }
    if (preview.description) {
        attachment.subtitle = preview.description;
    }
    if (preview.site_name) {
        attachment.siteName = preview.site_name;
    }
    if (preview.image_url) {
        attachment.image = preview.image_url;
    }
    return attachment;
}

// ---- actions

function commitPath(id) {
    return `/api/v1/commits/${encodeURIComponent(id)}`;
}

async function performAction(actionId, target, actionValue) {
    // `target` is the item the action is for, the draft being sent, or nothing for an action of the feed itself.
    const id = target?.metadata?.id;

    if (actionId == "newCommit" || actionId == "reply" || actionId == "quote") {
        return composeDraft(actionId, target);
    }
    else if (actionId == "send") {
        return await sendDraft(target);
    }
    else if (actionId == "star") {
        devnullData(await devnullRequest("POST", `${commitPath(id)}/star`));
        target.actions.delete("star");
        target.actions.add("unstar");
        return target;
    }
    else if (actionId == "unstar") {
        devnullData(await devnullRequest("DELETE", `${commitPath(id)}/star`));
        target.actions.delete("unstar");
        target.actions.add("star");
        return target;
    }
    else if (actionId == "vote") {
        // The poll is among the item's attachments, and `actionValue` is the id of the option the user picked.
        const poll = (target.attachments ?? []).find((attachment) => attachment.kind == "poll");
        if (poll == null) {
            throw new Error("There is no poll to vote in.");
        }
        const answer = devnullData(await devnullRequest("POST", `${commitPath(id)}/poll/votes`, { option: actionValue }));
        // A vote is final, and the answer has the poll with its results, which show once the user voted.
        const voted = Array.isArray(answer.poll?.options) ? attachmentForPoll(answer.poll) : { ...poll, value: actionValue, action: undefined };
        target.attachments = target.attachments.map((attachment) => attachment === poll ? voted : attachment);
        return target;
    }
    else if (actionId == "thread") {
        return await threadItems(id, target);
    }
    else if (actionId == "refresh") {
        try {
            return [itemForCommit(await fetchCommit(id))];
        }
        catch (error) {
            // Deleted since it was loaded: then it leaves the timeline.
            if (error.status == 404 && target?.uri != null) {
                return [Item.delete(target.uri)];
            }
            throw error;
        }
    }
    else if (actionId == "delete") {
        await devnullRequest("DELETE", commitPath(id));
        return [Item.delete(target.uri)];
    }
    else {
        throw new Error(`actionId "${actionId}" not implemented`);
    }
}

// A commit as its page shows it. The page lists what the commit replies to beside it, oldest first, rather than
// inside it, so the last of those is put back as its parent.
async function fetchCommit(id) {
    const answer = await devnullRequest("GET", commitPath(id));
    const commit = devnullData(answer);
    if (commit.parent == null && Array.isArray(answer.ancestors) && answer.ancestors.length > 0) {
        commit.parent = answer.ancestors[answer.ancestors.length - 1];
    }
    return commit;
}

// The conversation a commit is in, in the order to show it: what it replies to, the commit, then what was said under
// it, oldest first. Among those are the commits that quote it, as on the web.
//
// A commit deleted since it was loaded has no page any more, but what was said under it is still there to show. It
// leaves the timeline either way.
async function threadItems(id, target) {
    const commits = [];
    let isGone = false;
    try {
        const answer = await devnullRequest("GET", commitPath(id));
        commits.push(...(Array.isArray(answer?.ancestors) ? answer.ancestors : []), devnullData(answer));
    }
    catch (error) {
        if (error.status != 404) {
            throw error;
        }
        isGone = true;
    }

    try {
        let cursor = null;
        for (let page = 0; page < threadPages; page++) {
            const replies = await devnullRequest("GET", `${commitPath(id)}/replies` + (cursor != null ? `?cursor=${encodeURIComponent(cursor)}` : ""));
            commits.push(...devnullData(replies, true));
            cursor = replies.meta?.next_cursor ?? replies.next_cursor ?? null;
            if (cursor == null) {
                break;
            }
        }
    }
    catch (error) {
        if (!(isGone && error.status == 404)) {
            throw error;
        }
    }

    const items = commits.filter(isShown).map((commit) => itemForCommit(commit, { inThread: true }));
    if (isGone && target?.uri != null) {
        items.unshift(Item.delete(target.uri));
    }
    return items;
}

// ---- composing

// What the composer opens with: nothing for a new commit, which may ask a poll, or the commit being answered or
// quoted. A commit is text only here: an image has to be signed for by its contents, which Tapestry keeps to itself.
function composeDraft(actionId, target) {
    const draft = Draft.create();
    draft.actions.add("send");
    draft.metadata = {};
    draft.rules = {
        // The server counts characters as PHP's mb_strlen does.
        characterUnit: "codepoints",
        characterCounter: { fields: ["body"], characterLimit: { maxLength: maximumBodyLength } },
        fields: {
            body: {
                availability: "required",
                placeholder: actionId == "reply" ? "Write your reply" : "What are you working on?",
                // A link counts for 23 characters when it is longer than that, and as it is when it is shorter.
                weights: { "https?://[^\\s]{15,}[^\\s.,;:!?)\\]}]": 23 }
            }
        }
    };

    const name = target?.author?.name ?? target?.author?.username ?? "commit";

    if (actionId == "reply") {
        draft.header = `Reply to ${name}`;
        draft.context = [target];
        draft.metadata.parentId = target.metadata.id;
        // For the new item to say whom it answers: the API's answer names the parent only by its id.
        if (target.author?.username != null) {
            draft.metadata.parentHandle = target.author.username.replace(/^@/, "");
        }
        draft.metadata.parentUri = target.uri;
    }
    else if (actionId == "quote") {
        // The quoted commit shows under the editor. A quote can't also ask a poll.
        draft.header = `Quote ${name}`;
        draft.attachments = [target];
        draft.metadata.quotedId = target.metadata.id;
        draft.rules.attachments = { slots: { quote: [{ allow: ["item"] }] }, combinations: [["quote"]] };
    }
    else {
        draft.header = "New Commit";
        draft.rules.attachments = { slots: { poll: [{ allow: ["poll"] }] }, combinations: [["poll"]] };
        draft.rules.poll = {
            options: { min: 2, max: 4, characterLimit: { maxLength: 50 } },
            duration: { presets: pollDurations }
        };
    }

    return draft;
}

// Makes the commit and returns it as an item, so it is in the timeline at once.
async function sendDraft(draft) {
    const payload = { body: draft.body ?? "" };
    if (draft.metadata?.parentId != null) {
        payload.parent_id = draft.metadata.parentId;
    }
    if (draft.metadata?.quotedId != null) {
        payload.quoted_commit_id = draft.metadata.quotedId;
    }

    const poll = (draft.attachments ?? []).find((attachment) => attachment.kind == "poll");
    if (poll != null) {
        payload.poll = {
            options: (poll.options ?? []).map((option) => option.title ?? "").filter((title) => title.length > 0),
            // The composer gives the length in seconds, and the server takes minutes.
            duration: Math.round((poll.duration ?? pollDurations[0].seconds) / 60)
        };
    }

    let commit;
    try {
        commit = devnullData(await devnullRequest("POST", "/api/v1/commits", payload));
    }
    catch (error) {
        // The request went through, and what came back can't be read: the commit may well have been made.
        if (error.code == "bad_answer") {
            throw devnullError("dev-null.sh may have taken this commit, but its answer couldn't be read. Look at your profile before you send it again.", error.status, error.code);
        }
        throw error;
    }
    if (commit.parent == null && draft.metadata?.parentHandle != null) {
        commit.parent = { author: { handle: draft.metadata.parentHandle }, html_url: draft.metadata.parentUri };
    }
    return [itemForCommit(commit)];
}

// ---- a commit's body → HTML

// A body is plain text. As on the web, an address, an @mention or a #hashtag in it is a link, a line starting with
// ">" is a quote, and code goes between backticks: `inline`, or fenced with ``` on lines of their own.

// A fenced block, or inline code. The same rules as the server's, so both find the same code in a body.
const codePattern = /(?<![^\n])(?<fence>`{3,})[^`\n]*\n(?:[\s\S]*?\n)?\k<fence>`*[ \t]*(?![^\n])|`[^`\n]+`/g;
// An address, a mention or a hashtag, by the web's own rules. An address starts at its scheme, in either case, and
// runs to the next space: what of its end is only punctuation is taken off afterwards. A mention can't follow a
// letter, digit, "_", ".", "/", "@" or "-" (so an email isn't one), and can't run into a path or a domain (so
// "@inertiajs/react" and "@vue.js" aren't either). A hashtag starts with a letter, so "#42" isn't one.
const linkPattern = /(?<![\p{L}\p{N}\p{M}\p{Pc}])([Hh][Tt][Tt][Pp][Ss]?:\/\/[^\s<>]+)|(?<![\p{L}\p{N}_.\/@-])@([A-Za-z0-9](?:[A-Za-z0-9]|-(?=[A-Za-z0-9])){0,38})(?![A-Za-z0-9_@\/-]|\.[A-Za-z0-9])|(?<![\p{L}\p{M}\p{N}_&\/#>-])#(\p{L}[\p{L}\p{M}\p{N}_]*)/gu;

function escapeHtml(text) {
    return String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
}

// An address without the punctuation that ends a sentence rather than the address. A closing bracket stays when it
// pairs with one inside the address, as in "/wiki/Foo_(bar)". The server's own rule, so both link the same text.
function withoutTrailingPunctuation(address) {
    let previous;
    do {
        previous = address;
        address = address.replace(/[.,;:!?'"…”’]+$/, "");
        for (const [open, close] of [["(", ")"], ["[", "]"]]) {
            if (address.endsWith(close) && address.split(open).length < address.split(close).length) {
                address = address.slice(0, -1);
            }
        }
    } while (address != previous);
    return address;
}

// A commit's mentions: who each "@handle" in it was when it was written, by handle in lowercase. A handle can change
// hands, and the id still leads to whoever was meant.
function peopleNamedBy(mentions) {
    const people = {};
    for (const mention of Array.isArray(mentions) ? mentions : []) {
        if (typeof mention?.handle == "string" && mention.id != null) {
            people[mention.handle.toLowerCase()] = mention;
        }
    }
    return people;
}

// `guilds` is the commit's guild_mentions and `mentions` its mentions. A hashtag that names a guild leads to the
// guild, and any other to a search for it. A mention leads to whoever it named, or to whoever has the handle now
// when the API doesn't say.
function htmlForBody(body, guilds, mentions) {
    // Line endings as the server keeps them, and no control characters, which have no place in HTML.
    const text = String(body ?? "").replace(/\r\n?/g, "\n").replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
    const names = { guilds: guildsNamedBy(guilds), people: peopleNamedBy(mentions) };

    let html = "";
    let end = 0;
    for (const match of text.matchAll(codePattern)) {
        if (!match[0].startsWith("```")) {
            continue;
        }
        html += htmlForProse(text.slice(end, match.index), names);
        const lines = match[0].split("\n");
        html += `<pre><code>${escapeHtml(lines.slice(1, -1).join("\n"))}</code></pre>`;
        end = match.index + match[0].length;
    }
    return html + htmlForProse(text.slice(end), names);
}

// Prose becomes paragraphs: a blank line starts a new one, and so does going into or out of a quote.
function htmlForProse(prose, names) {
    let html = "";
    let lines = [];
    let isQuote = false;

    const close = () => {
        if (lines.length > 0) {
            const paragraph = `<p>${lines.map((line) => htmlForLine(line, names)).join("<br>")}</p>`;
            html += isQuote ? `<blockquote>${paragraph}</blockquote>` : paragraph;
        }
        lines = [];
    };

    for (const line of prose.split("\n")) {
        const quoted = line.startsWith(">");
        if (quoted != isQuote || line.trim().length == 0) {
            close();
        }
        isQuote = quoted;
        if (line.trim().length > 0) {
            lines.push(quoted ? line.replace(/^> ?/, "") : line);
        }
    }
    close();

    return html;
}

function htmlForLine(line, names) {
    let html = "";
    let end = 0;
    for (const match of line.matchAll(codePattern)) {
        html += htmlForText(line.slice(end, match.index), names);
        html += `<code>${escapeHtml(match[0].slice(1, -1))}</code>`;
        end = match.index + match[0].length;
    }
    return html + htmlForText(line.slice(end), names);
}

function htmlForText(text, names) {
    let html = "";
    let end = 0;
    for (const match of text.matchAll(linkPattern)) {
        const [whole, address, handle, tag] = match;
        let shown = whole;
        let href;

        if (address != null) {
            shown = withoutTrailingPunctuation(address);
            href = shown;
            // A scheme with nothing after it is no address.
            if (shown.endsWith("://")) {
                continue;
            }
        }
        else if (handle != null) {
            const person = Object.hasOwn(names.people, handle.toLowerCase()) ? names.people[handle.toLowerCase()] : null;
            href = person == null
                ? `${site}/@${handle}`
                : `${site}/mentions/${person.kind == "organization" ? "organizations/" : ""}${encodeURIComponent(person.id)}`;
        }
        else {
            const guild = Object.hasOwn(names.guilds, tag.toLowerCase()) ? names.guilds[tag.toLowerCase()] : null;
            href = guild?.handle != null
                ? `${site}/guilds/${encodeURIComponent(guild.handle)}`
                : `${site}/search?q=${encodeURIComponent(whole)}`;
        }

        html += escapeHtml(text.slice(end, match.index)) + `<a href="${escapeHtml(href)}">${escapeHtml(shown)}</a>`;
        // What was taken off the end of an address is text again.
        end = match.index + shown.length;
    }
    return html + escapeHtml(text.slice(end));
}
