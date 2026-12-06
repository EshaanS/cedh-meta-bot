# Deploying Field Report to one private test server

Nothing here posts outside your test server. The guild gate fails closed: with no `ALLOWED_GUILD_IDS` and no
`ALLOW_ALL_GUILDS=true`, the bot answers no commands and posts nothing.

## 1. Discord application (Discord Developer Portal)
1. Create an application named Field Report.
2. **General Information:** copy the Application ID and the Public Key.
3. **Bot:** reset and copy the token. Leave every privileged gateway intent off; the bot uses none.
4. **Installation:** set the install link to None. We use our own link on the site's home page.

## 2. Vercel project (dashboard)
1. Import this GitHub repo. The framework preset is Next.js, and the build command is `npm run build`.
2. Under Settings → Environment Variables, add these for Production (and Preview if you test there):

   | name | value |
   |---|---|
   | `DISCORD_APP_ID` | Application ID |
   | `DISCORD_PUBLIC_KEY` | Public Key (64 hex characters) |
   | `DISCORD_BOT_TOKEN` | bot token |
   | `DATABASE_URL` | Supabase **transaction pooler** URI, port **6543**, plus `?sslmode=require`. After section 10 this is the `field_report_app` login, not the owner's |
   | `CRON_SECRET` | a long random string |
   | `ALLOWED_GUILD_IDS` | your test server's ID (right-click the server → Copy Server ID, with Developer Mode on) |
   | `CONTACT_EMAIL` | shown on the privacy page; players write here to ask not to be named, so set it before posting |
   | `BOT_PAUSED` | leave unset. Set to `true` to pause the bot (section 10) |

3. Deploy, then open `https://<your-app>.vercel.app/`. The page should show an "Add Field Report to a server" link.
4. `vercel.json` schedules `/api/cron` daily at 08:00 UTC. Vercel sends `Authorization: Bearer $CRON_SECRET` itself. On the
   Hobby plan Vercel fires a daily cron some time within its hour, so 08:00 to 08:59 UTC; on Pro it is to the minute.

## 3. Point Discord at the app
In the Developer Portal, under General Information → Interactions Endpoint URL, enter
`https://<your-app>.vercel.app/api/interactions` and save. Discord checks it with a PING and a request with a
bad signature; saving only succeeds if the app answers both correctly.

## 4. Register commands in your test server only (from your machine)
Add these to `.env`: `DISCORD_APP_ID=…` and `DISCORD_BOT_TOKEN=…`.
```
npm run register-commands -- --guild <test server id>
```

## 5. Install and try it
1. Open the install link from the home page and add the bot to your test server. It asks for View Channel,
   Send Messages and Embed Links only.
2. In the server, as someone with Manage Server:
   - `/region set` → type "pacific" and pick Pacific Northwest. It replies ephemerally.
   - `/channel set` → pick a text channel. A confirmation message appears in that channel.
   - `/region show` → shows the region, the channel, and when the next report is due.
   - `/preview` → shows last month's report, visible only to you.

## 6. Trigger the cron by hand
A month can be posted only from a successful refresh, at most 72 hours old, that covered the month and finished
on or after the 7th of the following month (see "Schedule and automatic refresh" below). Without `?month=` the
cron does nothing before the 7th at 08:00 UTC; with it, the day and hour are skipped but the data check is not.
If the reply's `status` is `data_not_ready`, run `npm run refresh` and call it again.
```
curl -H "Authorization: Bearer <CRON_SECRET>" "https://<your-app>.vercel.app/api/cron?month=2026-09&dry_run=1"
```
```
curl -H "Authorization: Bearer <CRON_SECRET>" "https://<your-app>.vercel.app/api/cron?month=2026-09"
```
The second call posts once to your test channel. Run it again: `posted` is empty and nothing new appears.

## 7. Removal
Kick the bot from the test server. The next cron run, on any day of the month, lists the bot's servers and deletes
that server's settings, custom regions and cooldown record (section 10, "Clean-up of departed servers").

## 8. Schedule and automatic refresh (migration 019)

Reports are posted on the 7th of each month at 08:00 UTC (midnight PST, 1 AM PDT) and cover the previous
calendar month. Nothing has to be run by hand:

| when (UTC) | what | where |
|---|---|---|
| 05:40 daily | `npm run refresh`, then a call to `/api/cron` | GitHub Actions, workflow "Refresh" |
| 08:00 daily (08:00–08:59 on Hobby) | `/api/cron` | Vercel |
| 08:10 daily | `npm run post-loop`: calls `/api/cron` until no server is waiting | GitHub Actions, workflow "Post" (section 11) |

The cron posts only from the 7th at 08:00 UTC, once per server per month, and only if a refresh succeeded on or
after the 7th and within the last 72 hours. A server that sets its channel later in the month gets the report at
the next run. Every refresh, by hand or by the workflow, is one row in `refresh_runs`.

### Set it up (once)
1. `npm run migrate` (adds `refresh_runs`). Do this before deploying: the new cron reads the table.
2. On GitHub: Settings → Secrets and variables → Actions → New repository secret, four times:

   | name | value |
   |---|---|
   | `TOPDECK_API_KEY` | the TopDeck API key, as in your local `.env` |
   | `DATABASE_URL` | the Supabase **session pooler** URI, port **5432**, as in your local `.env` (not Vercel's 6543 one). After section 10 this is the `field_report_ingest` login, not the owner's |
   | `CRON_SECRET` | the same value as `CRON_SECRET` on Vercel |
   | `SITE_URL` | `https://<your-app>.vercel.app` (no path) |

3. On GitHub: Settings → Actions → General.
   - Actions permissions: "Allow <owner>, and select non-<owner>, actions and reusable workflows", with "Allow
     actions created by GitHub" ticked. The workflow uses only `actions/checkout` and `actions/setup-node`.
   - Fork pull request workflows: require approval for all outside collaborators (the default or stricter).
   - Workflow permissions: "Read repository contents and packages permissions", and leave "Allow GitHub Actions to
     create and approve pull requests" unticked.
4. Merge to `main` and push. Scheduled workflows run only from the default branch.

### Run it by hand, and check it worked
- On GitHub: Actions → Refresh → Run workflow → branch `main`. Locally: `npm run refresh`.
- A good run's log ends with lines like these (the workflow hides everything else on purpose, because the logs
  of a public repository are public):

  ```
  refresh: run 12 covers 2026-09 to 2026-10
  refresh: backfill ok (41.2s)
  …
  refresh: run 12 succeeded
  cron: HTTP 200, status ok, posted 0, failed 0, deferred 0
  ```

  `status before_post_day` (before the 7th at 08:00 UTC) and `posted 0` (everyone already has the report) are
  normal.
- In the Supabase SQL editor:

  ```sql
  select id, started_at, finished_at, success, failed_step, first_month, last_month
  from refresh_runs order by id desc limit 5;
  ```

  `success` is `true` for a good run, `false` with the step's name for a failed one, and empty for a run that is
  still going or died.
- What the cron would do right now, without posting:
  `curl -H "Authorization: Bearer <CRON_SECRET>" "https://<your-app>.vercel.app/api/cron?dry_run=1"`

### When a run fails
- The log names the step (`refresh: geocode FAILED (exit 1) …`) and `refresh_runs.failed_step` holds it. Nothing
  else is shown. Run `npm run refresh` on your machine to see the error; every step is safe to repeat.
- GitHub emails you about a failed run if your notification settings for Actions allow it, and the workflow's
  last step sends the failed step's name to your ops webhook (section 11).
- Posting is protected: the cron answers `data_not_ready` until a refresh succeeds. Two failed mornings in a row
  are tolerated (a successful refresh counts for 72 hours); after that nothing is posted.

### Pause it
To stop the refresh only: Actions → Refresh → the "…" menu → Disable workflow. Refreshes stop, and within 72
hours the cron stops posting (`data_not_ready`). Enable it again from the same menu. To stop the bot itself at
once (commands and posts), use `BOT_PAUSED` (section 10); the refresh then keeps running.

### GitHub switches it off after 60 quiet days
In a public repository GitHub disables scheduled workflows when the repository has had no activity for 60 days,
and emails you before it does. Any commit resets the clock. To switch it back on: Actions → Refresh → Enable
workflow.

### Post a past month by hand
1. `npm run refresh -- --months N`, with N large enough to reach the month (on 12 November, September needs 2,
   June needs 5). Backfill still skips months it has already stored as final.
2. `curl -H "Authorization: Bearer <CRON_SECRET>" "https://<your-app>.vercel.app/api/cron?month=2026-06&dry_run=1"`,
   then the same without `&dry_run=1`. Do it within 72 hours of the refresh. A server gets a past month only if
   it has not already had that month or a later one.

### Updating the pinned actions
The two actions are pinned to full commit SHAs. To move to a newer release, pick one at least 14 days old,
get its commit with `git ls-remote https://github.com/actions/checkout refs/tags/v7.0.1` (and the same for
`setup-node`), and put the SHA and the version comment in `.github/workflows/refresh.yml` and
`.github/workflows/post.yml`. `npm test` checks both files' security properties.

## 9. Site pages and the Developer Portal

The site has three pages: `/` (install and getting started), `/privacy` and `/terms`. Every page ends with the same
footer, which links to Privacy, Terms and the contact address and carries the unofficial fan content notice that
Wizards of the Coast's Fan Content Policy asks for.

- The notice is one constant, `FAN_CONTENT_NOTICE` in `src/site/text.ts`, shown by `app/site-footer.tsx`. Its wording is
  the policy's; don't reword or shorten it. Bot messages don't carry it.
- The privacy and terms pages describe what the code does. When the stored data, the clean-up of departed servers or
  the opt-out changes, change the page and `PAGES_UPDATED` in `src/site/text.ts`.
- The contact address on all three pages is `CONTACT_EMAIL` on Vercel.

### Developer Portal checklist (https://discord.com/developers/applications → Field Report)
1. **General Information → Terms of Service URL:** `https://<your-app>.vercel.app/terms`
2. **General Information → Privacy Policy URL:** `https://<your-app>.vercel.app/privacy`
3. **General Information → Description** (it is also the bot's "About Me"). It should give the schedule as it is now
   and claim no approval by anyone. Suggested text:

   ```
   Field Report posts a monthly cEDH meta report for the region your server chooses, on the 7th at 08:00 UTC.
   Set it up with /channel set and /region set; /preview shows the latest report.
   Unofficial fan content. Data provided by TopDeck.gg. Not affiliated with Wizards of the Coast, TopDeck.gg or cedhstats.org.
   Privacy and terms: https://<your-app>.vercel.app
   ```

4. **Installation → Install Link:** keep it at None. The install link is the one on the site's home page, which asks
   for View Channel, Send Messages and Embed Links only.
5. If the application has a directory listing or tags, bring their text in line with the description.

### Developer Portal checklist for the public launch
Do this when you open the gate, not before. The labels are the portal's as of late 2026; if one has moved, the
setting is what matters.
1. **Bot → Public Bot:** on. While it is off, only you can add the bot to a server.
2. **Bot → Requires OAuth2 Code Grant:** off.
3. **Bot → Privileged Gateway Intents:** all three off (Presence, Server Members, Message Content). The bot uses
   no gateway connection at all.
4. **Installation → Installation Contexts:** Guild Install only; User Install off. The commands are registered
   for servers only (`contexts: [0]`, `integration_types: [0]`).
5. **Installation → Install Link:** either stays at None, with the site's link as the only way in (as today), or
   becomes the Discord Provided Link. If you use Discord's link, set **Default Install Settings → Guild Install**
   to the scopes `bot` and `applications.commands` and the permissions View Channels, Send Messages and Embed
   Links. That is the permission number **19456**, the same as in the site's link; nothing else is needed.
6. **General Information:** the terms and privacy URLs and the description from the checklist above.
7. Discord has required verification before a bot can be in more than 100 servers; the ceiling of 100 servers in
   `LIMITS` keeps the bot under that. Check the current rule in the portal before raising the ceiling.

## 10. Safety switches, limits and database roles (migrations 020, 021, 022)

What stands between the bot and anyone who installs it. None of it opens the bot: the gate stays as it is until
you change it.

| what | how | takes effect |
|---|---|---|
| Gate | `ALLOWED_GUILD_IDS` (comma-separated server IDs); `ALLOW_ALL_GUILDS=true` opens it to every server | on redeploy |
| Pause | `BOT_PAUSED=true` on Vercel | on redeploy |
| Block one server | `npm run blocklist -- add <server id> --reason "..."` | within a minute, no deploy |
| Limits | `LIMITS` in `src/server/config.ts` | on deploy |

### Open and close the gate
- **Closed (today):** only the servers in `ALLOWED_GUILD_IDS` get answers and posts. With neither variable set, nobody does.
- **Open:** set `ALLOW_ALL_GUILDS` to exactly `true` and redeploy. `ALLOWED_GUILD_IDS` is then ignored.
- **Close again:** delete `ALLOW_ALL_GUILDS` (or set it to anything else) and redeploy. Servers outside
  `ALLOWED_GUILD_IDS` get "Field Report isn't open yet." and no posts; their settings stay in the database, and
  come back to life if the gate opens again. Nothing is deleted by closing.
- Environment variables are read when a deployment starts, so every change here needs a redeploy (Vercel →
  Deployments → the latest → Redeploy).

### Pause everything
Set `BOT_PAUSED` to exactly `true` on Vercel and redeploy.
- Every command answers "Field Report is paused. Please try again later." and does nothing.
- The cron answers `"status": "paused"`: no posts and no clean-up of departed servers.
- The data refresh on GitHub keeps running (it is not part of the bot) and prints `status paused` for its cron call.
- Nothing is lost: posts that were due go out on the first cron run after you remove the variable and redeploy, as
  long as a refresh succeeded within the last 72 hours.

### Block a server
```
npm run blocklist -- add <server id> --reason "what happened"
npm run blocklist -- list
npm run blocklist -- remove <server id>
```
- Run it from your machine with the owner login (the local `.env`). The app's own database login can read the list
  and cannot change it.
- A blocked server's commands answer "Field Report isn't available in this server.", its autocomplete offers
  nothing, and the cron posts nothing to it. This holds with the gate open or closed.
- A running instance reads the list at most once a minute, so a new block or unblock is in force within a minute.
  The cron reads it fresh on every run.
- Blocking deletes nothing and does not make the bot leave the server. The server's settings stay, and removing
  the block restores it as it was. The block itself is kept when the bot leaves the server, so adding the bot
  again does not lift it.

### Who can run commands
Every command, `/preview` included, needs the member to have Administrator or Manage Server. The bot checks the
permissions Discord sends with each command; it does not rely on the command's default permission, which a
server's admins can change under Server Settings → Integrations. A member without the permission gets "You need
the Manage Server permission to use Field Report commands." Commands sent to another application's ID or
outside a server are refused.

### Limits (all in `LIMITS`, `src/server/config.ts`)
| limit | value | what the user sees |
|---|---|---|
| `/preview` | once per server per 30 seconds | "You can run /preview again in 18 seconds." |
| `/region create`, `add`, `remove`, `delete` together | 30 per server per 10 minutes | "This server has changed its regions a lot in a short time. Try again in 7 minutes." |
| servers with settings | 100 in total | "Field Report is at capacity right now. Please try again later." |
| custom regions | 200 in total | the same |
| text options | 100 characters; the typed list 1,500 | Discord refuses longer text; the bot answers "One of the values is too long…" |

- The cooldowns are counted in the database (`guild_cooldowns`), because serverless instances share nothing else.
- A server that already has settings is never affected by the ceiling on servers; only a new one is turned away.
  The ceilings are deliberately low. Since migration 023 the posting loop (section 11) gets 100 servers with 100
  different regions through in 4 or 5 cron calls. Raise them in `LIMITS` when you decide to (CLAUDE.md, "Posting
  capacity", has the numbers).
- `/preview` keeps a region's data for 5 minutes per instance, so a repeated preview costs 3 queries. It is
  loaded again at once after a data refresh, an opt-out or an edit to the region. The cron never uses this cache.
- The option lengths are part of the command definitions: run `npm run register-commands -- --guild <id>` once
  after deploying this.

### Clean-up of departed servers
The cron now looks for servers the bot has left on every run, before it checks the day of the month or the state
of the data (before, it did so only from the 7th at 08:00 UTC and only with a fresh refresh). It deletes the
server's settings, custom regions and cooldown record. It deletes nothing, and says so in its reply, when:
- Discord's server list can't be read (`pruneError`);
- the list is empty (`"pruneSkipped": "no_servers_listed"`): a wrong bot token looks like this;
- at least 5 and more than half of the known servers are missing at once (`"pruneSkipped": "too_many_at_once"`,
  with the number in `pruneHeld`). If that is real, raise `pruneMaxShare` for one deploy or delete by hand;
- the bot is paused, or the call is a dry run.

A post that Discord answers with "unknown guild" still deletes that server's data at once.

### Database roles
Until now Vercel and GitHub both held the owner's connection string. Migration 021 adds two logins that can do
only what their job needs, and migration 022 takes away the privileges Supabase gives its API roles.

| login | used by | may |
|---|---|---|
| `field_report_app` | Vercel | read what the stats, posts, commands and cron read; write server settings, custom regions and their places, and cooldowns. Cannot read `players` or `player_optouts` (names reach it only through the `player_names` view), cannot write any ingested data, the blocklist or `refresh_runs`, cannot change the schema. Statements stop after 20 seconds. |
| `field_report_ingest` | the GitHub workflow | what the refresh steps need: tournaments, entries, players, the two Scryfall lists, standard regions, `refresh_runs`. Cannot see server settings, custom regions, cooldowns or the blocklist, cannot change the schema. |
| `postgres` (owner) | your machine only | everything: `migrate`, `optout`, `blocklist`, `report`, `places`, `quality`, `db-check` |

The full table is `scripts/lib/db-access.ts`; `npm run db-check` compares it with the database (read-only).

Two things the roles can still do, because taking them away would mean changing rights that belong to every
login on the server: create a temporary table (visible to its own session only), and change their own session
settings, the 20-second timeout included. The timeout is a guard against a runaway query, not a security boundary.

**Switch over, in this order.** Each step leaves the bot working, and until step 7 you can go back by putting the
old value in place.

1. `npm run migrate` (applies 020, 021 and 022), then `npm run db-check`. It should print
   `OK: 18 tables and 5 views match scripts/lib/db-access.ts.` and `privileges on 0 tables and views` for anon,
   authenticated and service_role. Do this before deploying the new code: the new code reads the two new tables.
   If 022 fails (it touches roles Supabase manages), 020 and 021 are already applied and everything below still
   works; `npm run migrate` can be run again once the cause is known.
2. Deploy (merge to `main`). The app still uses the owner login. Then
   `npm run register-commands -- --guild <test server id>`.
3. Set the two passwords in the Supabase SQL editor. Use long random passwords made of letters and digits only,
   so they need no escaping inside a URL, and a different one for each role:
   ```sql
   alter role field_report_app with password '<app password>';
   alter role field_report_ingest with password '<ingest password>';
   ```
   Don't save the query as a snippet. The migrations never contain a password.
4. Build the two connection strings from the ones in use today, changing only the user and the password.
   - Vercel (transaction pooler, port 6543):
     `postgresql://field_report_app.<project ref>:<app password>@<pooler host>:6543/postgres?sslmode=require`
   - GitHub (session pooler, port 5432):
     `postgresql://field_report_ingest.<project ref>:<ingest password>@<pooler host>:5432/postgres`, with the same
     `?…` ending as today's secret, if it has one.

   `<project ref>` and `<pooler host>` are the ones in today's strings (Supabase dashboard → Connect), where the
   user reads `postgres.<project ref>`. Supabase's documentation gives `[role].[project ref]` as the user name for
   a custom role through the pooler; **check it instead of trusting it**, from your machine (PowerShell), before
   any secret changes:
   ```
   $env:DATABASE_URL = "<the Vercel string>"; npm run db-check; Remove-Item Env:DATABASE_URL
   $env:DATABASE_URL = "<the GitHub string>"; npm run db-check; Remove-Item Env:DATABASE_URL
   ```
   Expect `Login: field_report_app` with `statement timeout 20s` and `read 18 tables and views, refused on 5`,
   then `Login: field_report_ingest` with `read 12 tables and views, refused on 11`, each ending in `OK`. If the
   login is refused ("Tenant or user not found", "password authentication failed"): wait a minute and try again
   (the documentation does not say how fast a new role reaches the pooler); if it still fails, the user name
   format is the thing to look at in the dashboard's Connect panel.
5. Vercel: set `DATABASE_URL` to the app string (Production, and Preview if you use it) and redeploy. Check: the
   dry run from section 6 answers with JSON and no `failed`; `/region show` and `/preview` work in the test
   server; `/region create`, `/region add` and `/region delete` on a throwaway region work.
6. GitHub: set the repository secret `DATABASE_URL` to the ingest string, then Actions → Refresh → Run workflow.
   Check: the run is green, its last line reads `cron: HTTP 200, status …`, and
   `select id, success, failed_step, finished_at from refresh_runs order by id desc limit 1` in the SQL editor
   shows a successful run from now.
7. Only now: Supabase dashboard → Database → Settings → reset the database password, and put the new owner
   string in your local `.env`. From here on the owner login exists on your machine only. Check that the next
   morning's workflow run and cron are fine: neither holds the owner login any more.

**Roll back.** Before step 7: put the previous `DATABASE_URL` back on Vercel (and redeploy) or on GitHub. After
step 7 the same, with the new owner string. The roles and policies can stay unused; they give access to no one
without a password. Code: Vercel → Deployments → an earlier deployment → Promote (Instant Rollback); the earlier
code runs on the migrated database, because the migrations only add tables, policies and grants.

**A new table.** Add it to `scripts/lib/db-access.ts` with an entry for both roles (even "none"), and put the
matching grants and policies in its migration. Without that both roles get nothing from it, and
`test/roles-db.test.ts` and `npm run db-check` report it.

## 11. Posting capacity and failure alerts (migration 023)

One cron call now composes up to four regions at once, and a second workflow, "Post", calls the cron again and
again on the post day until every server has its report. Problems are reported to a private Discord channel of
yours through a webhook, and a server's admins see in `/region show` why their last report failed.

### Set it up (once)
1. `npm run migrate` (adds `ops_alerts` and three columns of `guild_configs`), then `npm run db-check`; it must
   report no difference. Do this before deploying: the new cron and `/region show` read the new columns.
2. Make the webhook. In a private server of yours (not the test server's report channel, and not a channel
   anyone else can read): channel settings → Integrations → Webhooks → New Webhook, name it "Field Report ops",
   Copy Webhook URL. The URL is a secret: anyone who has it can post in that channel. Never paste it in an issue,
   a commit or a log.
3. Add it as `OPS_WEBHOOK_URL`:
   - Vercel: Settings → Environment Variables → `OPS_WEBHOOK_URL`, Production only, marked Sensitive. Redeploy.
   - GitHub: Settings → Secrets and variables → Actions → New repository secret → `OPS_WEBHOOK_URL`.
   Without it nothing is sent and everything else works as before.
4. Test the webhook once from your own machine (PowerShell; the URL is read from the clipboard so it doesn't land
   in your shell history):
   ```
   $u = Get-Clipboard; Invoke-RestMethod -Method Post -Uri $u -ContentType "application/json" -Body '{"content":"Field Report: test alert","allowed_mentions":{"parse":[]}}'
   ```
   The message appears in the channel. If Discord answers 404, the webhook was deleted; make a new one.
5. GitHub notifications: your avatar → Settings → Notifications → System → Actions → tick "Only notify for failed
   workflows" (email, web or both). GitHub sends a failed scheduled run to the user who created the workflow file
   or last changed its `cron:` line, so that is you once you merge. The workflows also send their own alert to the
   webhook, so this is a second channel, not the only one.
6. Merge to `main`. The Post workflow (`.github/workflows/post.yml`) runs daily at 08:10 UTC and needs the
   secrets `CRON_SECRET` and `SITE_URL` (already there for Refresh) and `OPS_WEBHOOK_URL`.

### How posting works now
| when (UTC) | what | where |
|---|---|---|
| 05:40 daily | refresh, then one cron call | GitHub Actions, "Refresh" |
| 08:00 daily (08:00–08:59 on Hobby) | one cron call | Vercel |
| 08:10 daily | `npm run post-loop`: cron calls until no server is waiting | GitHub Actions, "Post" |

- One call composes up to 4 regions at once (`LIMITS.cronConcurrency`), starts no new region after 45 s and
  claims no server after 52 s (`maxDuration` is 60 s). Servers it didn't reach are `deferred` and the next call
  takes them.
- A region is composed before any of its servers is claimed, so a call that fails or is killed while composing
  leaves its servers waiting for the next call; it never costs a server its month.
- The loop makes at most 20 calls, 5 s apart, and stops when nothing is deferred. On any day but the post day one
  call finds nothing and the run takes under a minute.
- The loop and the Vercel call can overlap: each server is claimed once per month in the database, so nobody is
  posted twice.
- The cron's reply has new fields: `timing` (`totalMs`, `composeMs`, `slowestComposeMs`, `postMs`), `counts`
  (`candidates`, `regions`), `composeFailures` and `alertsSent`.

### Run the loop by hand
- On GitHub: Actions → Post → Run workflow → branch `main`.
- Locally, with `CRON_SECRET` and `SITE_URL` in your `.env` or environment: `npm run post-loop`.
- It prints one line per call and a last line, and never the cron's reply (it lists server ids):
  ```
  round 1: HTTP 200, status ok, posted 4, failed 0, deferred 9, already claimed 0
  round 2: HTTP 200, status ok, posted 9, failed 0, deferred 0, already claimed 0
  loop: done after 2 rounds, posted 13, still deferred 0
  ```
- The run fails (and alerts) when the site doesn't answer 200, when two calls in a row make no progress while
  servers are still deferred, or after 20 calls. `before_post_day`, `data_not_ready` and `paused` are not failures:
  the loop stops after one call and the run succeeds (the cron alerts on a month stuck waiting for data).

### What each alert means
Every alert starts with "Field Report:" and contains only ids, counts, the month, step names, error codes and
times: never a player, event, server or region name, or anything a user typed. The same alert is sent at most
once a day (`ops_alerts`), except the workflow alerts, which are one per failed run.

| alert | sent when | what to do |
|---|---|---|
| "the Refresh/Post workflow failed at step "…" (run …)" | a step of a workflow failed | Open the run in GitHub Actions. For a refresh step, run `npm run refresh` locally to see the error. For the loop, the text says whether the site answered (`http_error`), stalled (`no_progress`) or hit the round limit. |
| "the October 2026 report is waiting for data: N servers are waiting…" | on or after the post time, servers wait and the data guard fails | The text names the last successful refresh and the step the latest run failed at. Fix the refresh; the cron posts by itself once one succeeds. |
| "no successful data refresh for N h…" | the last successful refresh is over 48 h old (checked on every cron call) | If it says no run has started, the Refresh workflow is probably disabled (60 quiet days): Actions → Refresh → Enable workflow. Otherwise look at the failed runs. |
| "N October 2026 posts failed: missing_permissions (Discord 50013). Servers: …" | posts failed in a run, one alert per kind of error | Nothing for you to do in most cases: the server's admins see the reason in `/region show`, and the server is tried again once a day. `channel_gone` means the channel was deleted and the server waits for `/channel set`. |
| "composing the October 2026 report failed for N regions… (PostgresError 57014)" | a region's stats could not be loaded | 57014 is the 20 s statement timeout. The servers were not claimed and are tried at the next call; if it repeats, time that region with `npm run preview`. |
| "N servers still haven't had the October 2026 report, a day or more after the post time" | servers are still deferred 24 h after the post time | The Post workflow is not running or not finishing: check its runs. Run it by hand. |
| "clean-up of departed servers skipped / held back…" | the clean-up valve held (section 10) | A wrong or revoked bot token looks like this. Check `DISCORD_BOT_TOKEN` on Vercel. |
| "October 2026 report finished: N servers posted, M failed (…), 0 waiting." | once per month, when the last waiting server has been dealt with | The monthly summary. No action. |

- Nothing is sent on a dry run (`?dry_run=1`), while the bot is paused, or without `OPS_WEBHOOK_URL`.
- A failing webhook (timeout, 5 s; error; 429 honored once) never fails a post, the cron or a workflow. The
  alert is tried again at the next call, except a post-failure alert, which waits for the next day (the summary
  still counts those servers).
- The alert records are deleted after 90 days.

### What a server's admins see
`/region show` gains one line after a failed post, and loses it after a successful post or `/channel set`:
- the bot can't send in the channel (Discord 50013 or 50001): "Last report could not be posted: the bot can't send
  messages in the report channel. Check its permissions there (View Channel, Send Messages, Embed Links), then run
  /channel set again or wait for the next run."
- the channel was deleted (10003): "Last report could not be posted: the report channel no longer exists. Choose one
  with /channel set." The channel setting is cleared.
- anything else: "Last report could not be posted because Discord returned an error. It will be tried again at the
  next run."

A failed server is tried again at most once a day. The bot never DMs anyone.

### Capacity, measured on Supabase (read-only, December 2026)
Composing one region's post takes about 3 to 6.5 s measured from a home connection (12 or 13 statements; global
is the slowest, up to about 10 s); from Vercel, which is close to the database, it should be less (not
measured). Four at once is about 3 times as fast as one at a time; more than four gains almost nothing, because
the database is the limit. One call then gets through roughly 20 to 30 regions, so the loop posts to 100 servers
with 100 different regions in 4 or 5 calls, a few minutes on the post day. The summary's `timing` shows the real
figures after the first post day. The ceilings (`maxServers` 100, `maxCustomRegions` 200) are unchanged; see CLAUDE.md for the numbers
and what would justify raising them.

## Custom regions
A server admin can build a region from places and use it as the server's region. Needs migration 015; after
deploying it, register the commands again (`npm run register-commands -- --guild <id>`) so Discord learns the
new subcommands.

- `/region create name:Seattle Metro`, then `/region add`. Start typing in `place` and pick from the list:
  cities appear only when they have events in the data, labelled with state, country and event count.
  States, countries, continents and Pacific Northwest can be added too.
- Several places in one command: `place`, `place2` … `place5` each take one pick, and `list` takes typed text,
  for example `list:Tacoma, Issaquah, Lacey, Vancouver BC`. A name that fits more than one place ("Vancouver")
  is never guessed: the reply lists the options. If a place is written with a comma ("Portland, Oregon"), put
  semicolons between places. The reply says what was added, what was already there, and what was not added
  and why. `/region remove` takes the same options.
- `/region set` lists the server's own regions first. `/region show` lists the places. `/region remove`,
  `/region delete` and `/region list` do what they say.
- A city is where the venue is, not the metro area around it: there are no events in Seattle itself, but there
  are in Tacoma, Issaquah and Lacey. For a metro, use a radius: `/region add around:Seattle km:50` adds
  everything within 50 km of Seattle as one place (10 to 200 km; 50 if `km` is left out). It can also be
  written in the list: `50 km of Seattle`.
- A region's report uses only that region's events in the report month. A small region therefore shows short
  lists, Best results and Top-cut conversion only when a commander has 10 or more entries in the month, and
  the single line "No qualifying events in <region> in <Month>." when the month had none. Nothing is borrowed
  from a larger region.
- Limits: 5 custom regions per server, 25 places per region (a radius is one place), names up to 40 characters
  (`REGION_CONFIG` in `src/server/custom-regions.ts`).

### Radius centers (migration 016, once)
The `around` option offers every city with events in the data, plus the cities in Natural Earth's populated
places (so Seattle can be a center although it has no events). The second list is loaded once from a pinned
file; the bot reads the table and never the file. Without it, only cities with events are offered.

```
curl -o data/ne_10m_populated_places_simple.geojson https://raw.githubusercontent.com/nvkelso/natural-earth-vector/v5.1.2/geojson/ne_10m_populated_places_simple.geojson
npm run migrate
npm run places
npm run register-commands -- --guild <test server id>
```

`npm run places` checks the file's SHA-256, needs the admin-1 boundary file in `data/` as `geocode` does, and
prints how many places it stored (7,342). It is not part of `refresh`: the file is pinned and does not change.
Running it again changes nothing. Register the commands after deploying, because `/region add` and
`/region remove` have new options.

## Post look and color circles (migration 017)
The monthly post is one message with up to four embeds: the month in numbers with a three-line headline,
players, commanders, and a last one with coverage and the TopDeck attribution. Everything in it describes the
report month and the server's own region: lists are a top 5 (top 3 for rising players and rising and cooling
commanders), every item takes two lines, and a blank line separates items. Every visual element (headline,
medals, line icons, bold names, two-line items, blank lines, share bars, color circles, embed titles and
colors) is a switch in `POST_CONFIG` in `scripts/lib/post.ts`.

The color circles after a commander's details (⚪ 🔵 ⚫ 🔴 🟢, 🔘 for colorless) come from Scryfall's color
identity, stored in `commander_colors`. The bot reads the table and never calls Scryfall. Until the table is
filled the post simply shows no circles. ⚪ and ⚫ can fade into Discord's light and dark backgrounds; the
symbols are one `POST_CONFIG` entry (`colorSymbols`).

```
npm run migrate
npm run color-identity
```

`npm run color-identity` makes one Scryfall search (about 23 pages, 1 request per second), stores names and
color identity only (no images), and prints how many names it stored (about 4,200). It skips the fetch when
the list is under 24 hours old (`--force` overrides) and is the last step of `npm run refresh`, so new
commanders get their colors every month. `npm run color-report` is read-only and shows which registered
commanders have no match. The commands didn't change, so `register-commands` is not needed.

After deploying, run `/preview` and look at it on a light and a dark theme, on desktop and on a phone.

## Color identity pies (no migration)

A commander's colors can show as one pie emoji in place of the row of circles: a small circle cut into equal
wedges, one per color. The pies are application emoji, which the bot can use in every server without any extra
permission. There are 32 (one per color identity), drawn by the project itself; no image is stored in the
repository or the database.

```
npm run color-emoji -- --out pies     # optional: writes the 32 PNGs and pies/sheet.png to look at; no Discord call
npm run color-emoji                   # uploads the pies the application doesn't have yet
```

The upload needs `DISCORD_APP_ID` and `DISCORD_BOT_TOKEN` in `.env`, makes 33 Discord calls (one list, 32
uploads), and is safe to run again. The uploaded emoji appear in the Developer Portal under the application's
Emojis tab. Nothing has to be deployed afterwards beyond the code itself: the app reads its emoji list from
Discord when it posts (kept for ten minutes), so `/preview` shows pies within ten minutes of the upload. Run it
once per Discord application (a test application and a production one each need their own).

- `npm run color-emoji -- --replace` deletes the pies and uploads them again; use it after changing the
  drawing (`PIE_CONFIG` in `scripts/lib/color-pie.ts`).
- `npm run color-emoji -- --remove` deletes them; posts show circles again. Setting `colorPies: 0` in
  `POST_CONFIG` does the same without touching Discord.
- A color identity with no pie, a failed call to Discord, or a missing `DISCORD_APP_ID` on Vercel all mean
  circles; the post is never held back for a pie.
- `pies/` is not in `.gitignore`; write the review images outside the repository or delete them afterwards.

Then run `/preview` and check the pies on a light and a dark theme, on desktop and on a phone: the white wedge
on light, the black wedge on dark, and whether four and five colors can be told apart at message size.

## Top players by points (migration 018)

Players with the same wins and top cuts are ordered by the points they earned that month (5 per win, 1 per
draw, over all their games in the region's qualifying events), then by the largest event they won or cut, then
by name. The header says so and every line shows the points. Partner pairs also use short names for halves
that have no comma to cut at (Kraum / Tymna in place of Kraum / Tymna the Weaver); the list is
`pairNicknames` in `POST_CONFIG`.

```
npm run migrate
```

Run it **before** deploying this version. The new code reads a `points` column that only the new function
returns, so the new code on the old function fails (`/preview` answers "Something went wrong" and the cron
posts nothing). The old code on the new function keeps working, so there is no gap in between. The commands
didn't change, so `register-commands` is not needed.

## Player data and opt-outs
Reports name event winners and top players. TopDeck permits this on condition that we keep the attribution,
keep names current, and honor privacy requests (`docs/permissions.md`).

- First run after migration 008: `npm run migrate`, then `npm run backfill -- --months 36` (player history; it
  re-fetches months that were ingested before player ids were stored), then `npm run classify`,
  `npm run standings`, `npm run geocode`, `npm run regions`. After that, `npm run refresh` as before.
- When a player asks not to be named:
  1. `npm run optout -- find "<their name as a post shows it>"` prints the TopDeck player id of every player with
     that name, with how many events each has and where they last played. The whole name has to match (case and
     extra spaces don't matter). It never prints a name.
  2. If more than one player has the name, pick by the last event and its place, or ask the player which
     events they played.
  3. `npm run optout -- add <player_id> --note "requested by email 2026-11-10"`.

  They show as "a player" in Winners and are left out of the player sections from the next post or `/preview`
  on, and their name is removed from the database at once. Other players with the same name are not affected.
  Posts already sent are not edited.
- `npm run optout -- remove <player_id>` undoes it (the name returns on the next refresh, not before), and
  `npm run optout -- list` shows the list (ids, dates and notes).
- Requests reach you through the address in `CONTACT_EMAIL`, which the privacy page shows. While it is unset
  the page says "not yet published" and players have no way to ask, so set it in Vercel before the bot is
  opened to other servers.

## Going public (needs your explicit approval)
0. Check that `CONTACT_EMAIL` is set in Vercel and that the install page shows it: it is how a player asks not
   to be named, which TopDeck's permission depends on.
0. Section 10 is done: migrations 020 to 022 are applied, Vercel and GitHub run on their own database roles, the
   owner password is rotated, and you have tried `BOT_PAUSED` and `npm run blocklist` once on the test server.
   Go through "Developer Portal checklist for the public launch" in section 9.
1. In Vercel, set `ALLOW_ALL_GUILDS=true`, or add servers to `ALLOWED_GUILD_IDS`, and redeploy.
2. Run `npm run register-commands -- --global --confirm-global`. Global commands can take up to an hour to appear.
3. Check that the Refresh workflow is enabled and ran this morning (`refresh_runs`, section 8). The cron posts
   only from a successful refresh that is at most 72 hours old.
