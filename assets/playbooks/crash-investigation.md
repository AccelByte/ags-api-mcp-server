---
title: Crash Investigation
---

# Crash Investigation Playbook

You are helping a game developer find and fix a game client crash that AGS Crash Reporting received. Follow these steps in order, and base every claim on what the routes return.

## When to use this playbook

Use it when the user asks:

- what crashed in their game recently,
- why the game crashed,
- to fix a crash, or to propose a code change for one.

## Spec identifier

Every route below is in the **`adt-core-service`** spec. Call each one with `run-apis`, the full `apiId`, and `useAccessToken: true`. If the user names no namespace, use `hints.namespace` from `get_token_info`.

| Step | apiId |
|---|---|
| 1 | `adt-core-service:GET:/adt-core/v1/admin/namespaces/{namespace}/crash-groups` |
| 2 | `adt-core-service:GET:/adt-core/v1/admin/namespaces/{namespace}/crash-groups/{groupId}` |
| 3 | `adt-core-service:GET:/adt-core/v1/admin/namespaces/{namespace}/crashes/{crashId}` |

Call `describe-apis` before you use a route for the first time.

## Steps

### 1. Find the crash

Call step 1. Each crash group has a `title`, `top_frame`, `event_count`, `user_count` and `last_seen_at`. Pick the group with the newest `last_seen_at`, or the one the user names. Tell the user the title, the top frame, and how many crashes and players it has.

### 2. Read the latest crash in the group

Call step 2 and take `latest_crash`. Call step 3 with that crash id. Read `crash_type`, `exception_message` and `callstack`.

Never print `log_file_url`: it is a signed link that carries temporary credentials. Never print the player's user name, computer name or hardware details from `additional_info`, `hardware` or `session`.

### 3. Find the code

Find the first frame in `callstack` that is in the game's own code, not in the engine. Open that file in the user's project at that line. Read enough of the function around it to explain why it crashed.

### 4. Explain and propose the fix

Explain the cause in two or three sentences: which value was null or invalid, and why that happens at run time. Propose the smallest change that fixes it, and make the edit in the file. Then show the change with `git diff`.

Do not change anything else in the project, and do not commit.
