# Chat regression suite

One command, real Postgres, real Socket.IO, real API:

```bash
cd backend
npm run test:regression
```

Requirements: Docker running (or an existing Postgres supplied via env).

The runner starts an **isolated compose project** (`tillsamanas-regression`) with
Postgres on `55432` and Redis on `56379`, applies Prisma migrations, boots the
real Express + Socket.IO server in-process on an ephemeral port, runs the suite,
and removes the compose project afterwards (`down -v`). It never touches the
development compose project or your `.env` database.

Against an existing database instead:

```bash
TEST_DATABASE_URL='postgresql://user:pass@host:5432/db?schema=public' \
TEST_REDIS_URL='redis://host:6379' \
npm run test:regression
```

Nothing is truncated in that mode: the run creates users with a unique
`regression+<run>.*@example.com` prefix and deletes exactly those at the end.

Two caveats for that mode:

- The runner applies `prisma migrate deploy`. It refuses a non-loopback
  `TEST_DATABASE_URL` unless you also set `TEST_ALLOW_MIGRATE=1`, so a staging
  or production URL cannot be migrated by accident.
- Redis keeps the auth rate limit across runs (20 registrations per 15 minutes
  per IP). Compose mode starts with an empty Redis; with a shared
  `TEST_REDIS_URL`, wait out the window or flush the `rl:*` keys before a
  repeat run.

## What it proves

Server, against Postgres:

- **Invite → accept → conversation**: the server-issued conversation id is
  returned, one greeting exists, and the inviter's list contains the thread.
- **Inviter notification**: `invite_accepted` reaches the inviter's socket.
- **Accept vs decline race**: six iterations of truly concurrent requests; exactly
  one wins, and no conversation row may reference a `DECLINED` invite.
- **Socket lifecycle**: a handler registered *before* connect receives exactly one
  delivery, an idempotent retry is not broadcast twice, unsubscribe stops
  delivery, and a transport drop reconnects, re-joins the room and delivers
  again on the new socket.
- **Unread**: one message is one unread; the retry does not add another; reading
  history clears the badge; the sender's echo never counts.
- **History isolation**: every opened thread returns only its own messages.
- **Timestamps**: the API returns ISO and the client formats it as local time.

Client session wiring (`website/lib/chatSession.ts`, the class `AppContext`
instantiates with the browser adapters):

- loading conversations joins **every** thread's socket room (verified on the
  server with `io.in(conv_<id>).fetchSockets()`, not only in the adapter);
- the initial-load helper (`openLoadedConversations`) joins every room and
  opens the first thread exactly once; `loadData` and a fresh login both call
  this one helper, so the first thread is opened like every sidebar selection;
- an `invite_accepted` notification refetches invites **and** conversations
  without a reload, and the new thread's room is joined;
- opening a thread fetches exactly that thread's history once, clears its
  unread badge, and persists the read marker: a remount that refetches the list
  (the reload path) sees unread 0; re-opening an already-read loaded thread
  does not refetch;
- a **failed** history load does not clear the unread badge (the server still
  counts the thread unread); the next open retries and then clears it;
- re-opening a **cached** thread that received a message while closed refetches
  it and persists the read marker, instead of only zeroing the local badge;
- a message that lands while the selected thread's history is loading cannot
  leave that just-read thread unread (the clear wins over the in-flight
  increment);
- a live message's debounced read-sync that **fails** stays pending, so the
  next open refetches and persists the read marker instead of early-returning
  on the locally-cleared unread;
- returning to `/chat` from another page reopens exactly the selected thread
  through the pure `activeThreadToReopen` helper (route entry yes; same-route
  renders, leaving `/chat`, and a null active thread no), re-running the
  open/read path for a message that arrived while another page was visible;
- a live message in the open thread schedules the debounced server read sync;
- a failed send at the controller call site (not only in the pure helper)
  removes the optimistic bubble and restores the exact prior conversation row;
- a send that committed server-side even though the response was lost is
  detected by the resync and repairs the sidebar preview instead of being
  reported as failed and left stale; when a **newer** message exists, the
  repair leaves that newer text in place (it never moves the row backwards);
- a newer socket message that lands **during** the lost-response resync keeps
  the preview; a failed send still repairs the preview from the newest fetched
  history (not the stale pre-send snapshot) and reports the error;
- `reset()` clears the active thread and all cached histories, so a new
  account cannot inherit the previous account's selection or messages;
- `wireChatSession` (the exact function `AppContext` calls) is driven with a
  fake socket: a delivery reaches the controller, an `invite_accepted`
  notification refreshes the lists, unsubscribing detaches both handlers, and a
  remount-style re-wire attaches exactly one handler again;
- a source guard fails if `AppContext` stops delegating the initial load (both
  the mount and login call sites), the room join, the first-thread open, sends,
  the socket glue, or the tested route-entry helper to the controller. The
  helper itself is behaviorally tested above; this guard is the provider-wiring
  tripwire for deleting the call while the behavioral tests stay green. The
  provider is not mounted (no jsdom).

Pure helpers (the same functions the controller imports):

- duplicate delivery is deduped (id or `senderId + clientMessageId`) and unread
  increments once;
- an open thread never accumulates unread;
- optimistic RSVP rollback restores the exact prior `{isGoing, attendeeCount}`;
- optimistic message-send rollback restores the exact prior conversation
  preview, without clobbering a newer incoming message.

The checks were verified to have teeth: temporarily removing the room join, the
notification refresh, the open-history fetch, the successful-read clear, the
failed-load guard, the cached-thread refetch, the resync's newer-activity guard,
the newest-history repair, `reset`'s cache clear, the socket cleanup, the
route-entry helper's same-route guard, and the pending-read retry each made its
intended assertion fail before the code was restored byte-identical.

## Manual browser verification

The suite instantiates the same `ChatSession` class the provider uses; it does
not mount React (no jsdom). The browser path was verified by hand against real
Postgres. To repeat it:

1. Start an isolated database and backend:

   ```bash
   POSTGRES_PORT=55433 REDIS_PORT=56380 POSTGRES_PASSWORD=test_pw_local \
     JWT_SECRET=browser-check-secret-0123456789 \
     CORS_ORIGIN=http://localhost:3344,http://127.0.0.1:3344 \
     docker compose -p tillsamanas-browser up -d --wait postgres redis

   DATABASE_URL='postgresql://tillsamanas_admin:test_pw_local@127.0.0.1:55433/tillsamanas_db?schema=public' \
     npx prisma migrate deploy

   DATABASE_URL='postgresql://tillsamanas_admin:test_pw_local@127.0.0.1:55433/tillsamanas_db?schema=public' \
   REDIS_URL='redis://127.0.0.1:56380' JWT_SECRET=browser-check-secret-0123456789 \
   CORS_ORIGIN='http://localhost:3344,http://127.0.0.1:3344' PORT=4520 \
     npx tsx src/server.ts
   ```

2. Point the web app at it and start it:

   ```bash
   NEXT_PUBLIC_API_ORIGIN=http://127.0.0.1:4520 \
   NEXT_PUBLIC_API_URL=http://127.0.0.1:4520/api/v1 \
     npm run dev
   ```

3. Register two users and create + accept a PLAN invite (via `/auth/register`
   and `/invites`), then log in as them in two isolated browser profiles at
   `http://localhost:3344/auth/login`.
4. Send from B: A's sidebar preview and nav badge update without a reload.
5. A opens the thread, waits ~2s (the client syncs the read state) and reloads:
   the badge stays gone and the history remains.
6. With A on `/events`, send from B, then return to `/chat`: the selected
   thread loads the message, the nav badge is 0, and a reload stays at 0.
7. On a narrow viewport (390px), open the thread, use the back button to return
   to the list, send from B, then open the cached thread: its history refetches,
   the badge clears, and a reload remains read.
8. A replies: B sees it live, and a reload on B shows the same read state.
9. With two accepted invites, switch threads: each shows only its own history.
