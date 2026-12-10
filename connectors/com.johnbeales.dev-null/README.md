Read and write [/dev/null](https://dev-null.sh), the social network for developers, from your timeline: the Following, Latest or Trending log, with images, link cards, polls, quotes and threads. You can star, reply, quote, vote, and make a new commit.

**Signing in.** There is nothing to enter. /dev/null gives apps no password or token: each app has a key of its own, which you approve on the web and can revoke there. This connector makes its key the first time the feed runs, and its timeline then shows one post that says how to approve it:

**1.** Follow the link in that post and approve Tapestry on dev-null.sh.

**2.** Your browser then goes to an address starting with 127.0.0.1 that won't load. That is expected. Copy that whole address.

**3.** Paste it into **Approval Link** in the feed's settings, in place of what is there, and save.

That setting is only for this: leave it as it is otherwise. The key is kept with the feed. Once it is approved it is shared through iCloud with the same feed on your other devices, so that they are signed in too.

To revoke the key, go to Settings → Devices on dev-null.sh. The feed then makes itself a new key and asks you to approve that one: a revoked key is never used again. If you revoked it because a device was lost, remove that device from your Apple account as well, or it would be given the new key like your other devices. The feed may also ask to be approved again after Tapestry's cache was cleared.

**Posting.** New Commit, Reply and Quote open the composer. A new commit can ask a poll. Images can't be attached, because /dev/null wants each one signed for by its contents, which a connector never sees. As everywhere on /dev/null, your very first commit has to be made on the web, and a commit may wait for review before others see it.

**Notifications** aren't shown: reading them here would mark them all as read on /dev/null.
