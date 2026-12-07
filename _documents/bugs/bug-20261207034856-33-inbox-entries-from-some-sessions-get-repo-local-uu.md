---
id: BUG-20261207034856-33
title: Inbox entries from some sessions get repo local_<uuid> instead of a project or _unassigned
status: fixed
date: 2026-12-07
links: []
tags: ["inbox", "routing", "inbox:7e8ba6faf027"]
---

Some route entries are written under repo folders named local_<uuid> (leftover empty folders in C:\Fran\_Inboxes\_filing, e.g. local_14b5f711-b016-4ef4-aa9e-bc7b464d0922, 2026-12-06). The repo name comes from the session cwd's basename when it is not in a git repo; safeSegment in src/capture/inbox.ts maps only unsafe names to _unassigned. Likely desktop-app sessions whose cwd is a local_<uuid> scratch folder. Expected: such sessions write to _unassigned.

Filed from capture entry (session 6f17e6fc-a772-422b-ad04-a10cf3e4108d).
