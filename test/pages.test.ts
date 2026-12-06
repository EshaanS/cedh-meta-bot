// The site's pages: install, privacy and terms, each rendered inside the layout as a visitor gets it. Checks
// the unofficial fan content notice (exact wording, on every page, from the shared footer), the getting-started
// path, and that no page claims approval by anyone. No database, no network, no Next server: the components
// are rendered to HTML with react-dom/server.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { afterEach, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createElement, type ReactElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import RootLayout from "../app/layout";
import Home from "../app/page";
import Privacy from "../app/privacy/page";
import { SiteFooter } from "../app/site-footer";
import Terms from "../app/terms/page";
import { postDayOrdinal, postTimeText } from "../src/server/config";
import { contactEmail, FAN_CONTENT_NOTICE, TOPDECK_TERMS_URL } from "../src/site/text";

const NOTICE =
  "Field Report is unofficial Fan Content permitted under the Fan Content Policy. Not approved/endorsed by Wizards. " +
  "Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.";
const PAGES: [string, () => ReactElement][] = [["/", Home], ["/privacy", Privacy], ["/terms", Terms]];

const html = (page: () => ReactElement) => renderToStaticMarkup(createElement(RootLayout, null, createElement(page)));
/** What a visitor reads: tags removed, entities decoded, whitespace collapsed. */
const textOf = (markup: string) =>
  markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
const links = (markup: string) => [...markup.matchAll(/<a href="([^"]+)"/g)].map((m) => m[1]!.replace(/&amp;/g, "&"));
const count = (text: string, part: string) => text.split(part).length - 1;

const savedEnv = { ...process.env };
afterEach(() => {
  for (const k of ["CONTACT_EMAIL", "DISCORD_APP_ID"]) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
});

test("the notice is the Fan Content Policy's wording with our title, and exists once in the source", () => {
  assert.equal(FAN_CONTENT_NOTICE, NOTICE);
});

test("every page exists, renders, and ends with the footer: the notice once, and links to privacy, terms and the contact", () => {
  for (const file of ["app/page.tsx", "app/privacy/page.tsx", "app/terms/page.tsx", "app/site-footer.tsx", "app/layout.tsx"]) {
    assert.ok(existsSync(fileURLToPath(new URL(`../${file}`, import.meta.url))), file);
  }
  process.env.CONTACT_EMAIL = "hello@example.org";
  const footer = renderToStaticMarkup(createElement(SiteFooter));
  assert.equal(count(textOf(footer), NOTICE), 1);
  assert.deepEqual(links(footer), ["/", "/privacy", "/terms", "mailto:hello@example.org"]);

  for (const [path, page] of PAGES) {
    const markup = html(page);
    const text = textOf(markup);
    assert.ok(markup.startsWith("<html"), `${path}: rendered inside the layout`);
    assert.equal(count(text, NOTICE), 1, `${path}: the notice, whole, exactly once`);
    assert.ok(markup.endsWith(`${footer}</body></html>`), `${path}: the shared footer is the last thing on the page`);
    assert.equal(count(textOf(renderToStaticMarkup(createElement(page))), NOTICE), 0, `${path}: the notice comes from the footer, not the page`);
    for (const href of ["/privacy", "/terms", "mailto:hello@example.org"]) assert.ok(links(markup).includes(href), `${path}: link to ${href}`);
    assert.match(text, /Field Report/);
  }
});

test("the contact address comes from CONTACT_EMAIL, and its absence is said plainly", () => {
  assert.equal(contactEmail({}), null);
  assert.equal(contactEmail({ CONTACT_EMAIL: "  " }), null);
  assert.equal(contactEmail({ CONTACT_EMAIL: " hello@example.org " }), "hello@example.org");
  delete process.env.CONTACT_EMAIL;
  for (const [path, page] of PAGES) {
    const markup = html(page);
    assert.match(textOf(markup), /Contact: not yet published/, path);
    assert.ok(!links(markup).some((l) => l.startsWith("mailto:")), path);
  }
});

test("install page: the install link, getting started in order, the schedule from the helpers, the three permissions", () => {
  process.env.DISCORD_APP_ID = "123456789012345678";
  const markup = html(Home);
  const text = textOf(markup);
  // View Channel + Send Messages + Embed Links, and nothing else.
  assert.ok(links(markup).includes("https://discord.com/oauth2/authorize?client_id=123456789012345678&scope=bot%20applications.commands&permissions=19456"));
  assert.equal(1024 + 2048 + 16384, 19456);

  const steps = [...markup.matchAll(/<li>(.*?)<\/li>/gs)].map((m) => textOf(m[1]!));
  assert.deepEqual(steps.slice(0, 5).map((s) => s.split(/[.,]/)[0]), [
    "Add Field Report to your server with the link above",
    "Run /channel set and pick the channel for reports",
    "Run /region set to choose the region the report covers",
    "Reports are posted on the 7th of each month at 08:00 UTC (midnight PST",
    "Run /preview at any time to see the latest report",
  ]);
  assert.match(steps[1]!, /Nothing is posted until a channel is set\.$/);
  assert.match(markup, /<strong>Nothing is posted until a channel is set\.<\/strong>/, "said in bold");
  assert.match(steps[2]!, /\/region create to build your own area .* Until you choose, the report is Global\./);
  // The time text is the schedule's own, so it cannot drift from the cron.
  assert.ok(steps[3]!.includes(`on the ${postDayOrdinal()} of each month at ${postTimeText()} and cover the previous calendar month`));
  assert.match(steps[4]!, /Only you see it\./);

  assert.deepEqual(steps.slice(5), ["View Channel, to see the channel you choose.", "Send Messages, to post the report there.", "Embed Links, because a report is sent as embeds."]);
  assert.match(text, /The install link asks for three permissions and nothing else:/);
  assert.match(text, /Commands are limited to members with Manage Server|commands are limited to members with Manage Server/);

  delete process.env.DISCORD_APP_ID;
  assert.match(textOf(html(Home)), /Install link unavailable \(app not configured\)\./);
});

test("the TopDeck attribution and link are wherever TopDeck data is described", () => {
  for (const [path, page] of PAGES) {
    const markup = html(page);
    assert.match(markup, /Data provided by <a href="https:\/\/topdeck\.gg">TopDeck\.gg<\/a>/, path);
  }
  assert.ok(links(html(Terms)).includes(TOPDECK_TERMS_URL));
  assert.equal(TOPDECK_TERMS_URL, "https://topdeck.gg/developer-terms");
  assert.ok(links(html(Home)).includes("https://cedhstats.org/about"));
});

test("no page implies approval, endorsement or partnership by Wizards of the Coast, TopDeck.gg or cedhstats.org", () => {
  for (const [path, page] of PAGES) {
    const text = textOf(html(page)).replace(NOTICE, "");
    // Every word that could carry such a claim is denied where it stands.
    for (const m of text.matchAll(/\b(official\w*|approv\w*|endors\w*|partner\w*|sponsor\w*|affiliat\w*|licens\w*|authori[sz]\w*)\b/gi)) {
      const before = text.slice(Math.max(0, m.index - 30), m.index);
      assert.match(before, /\b(not|no|nor|without)\b[^.]*$/i, `${path}: "${m[0]}" after "${before}"`);
    }
    assert.ok(!/in (association|cooperation|collaboration) with|on behalf of|powered by|trusted by|recommended by/i.test(text), path);
  }
  // The denials themselves are on the terms page.
  const terms = textOf(html(Terms));
  for (const said of ["Field Report is not endorsed by TopDeck.gg.", "Field Report is not affiliated with cedhstats.org.", "Field Report is not affiliated with Wizards of the Coast."]) {
    assert.ok(terms.includes(said), said);
  }
});

test("terms page: what it says, and what it deliberately does not", () => {
  const text = textOf(html(Terms));
  for (const said of [
    "Field Report is free and non-commercial.",
    "It is provided as it is, without any warranty.",
    "It may change or stop at any time.",
    "We may stop serving a server that abuses it.",
    "The admins of a server are responsible for the channel they choose for reports and for the permissions they give the bot.",
    "used under TopDeck.gg's developer terms",
    "The data may contain errors or be incomplete",
  ]) assert.ok(text.includes(said), said);
  assert.ok(links(html(Terms)).includes("/privacy"));
  // No promise the code doesn't keep, and no legal clause nobody decided.
  assert.ok(!/guarantee|uptime|24\/7|support hours|governing law|jurisdiction|liabilit|indemnif|refund|within \d+ (days|hours)/i.test(text));
});

test("privacy page: what is stored, how removal and the opt-out work, and no cookies or analytics", () => {
  const text = textOf(html(Privacy));
  for (const said of [
    // Servers
    "the server's ID, the ID of the channel chosen for reports, the chosen region, and the last month a report was posted",
    "when those settings were created and last changed",
    "a count of how often the server recently used the commands that have a limit (previewing a report, and changing custom regions), with the time the count started. It says nothing about who ran them.",
    "areas around a city (the city chosen as the center, its coordinates and a distance in kilometres)",
    "is not visible to any other server",
    "no user IDs, no names, no messages, and no record of who ran a command",
    "The bot does not read messages.",
    "with each command Discord tells the bot which permissions the member has, and the bot checks them and does not keep them",
    // Removal, as the cron does it: on every daily run, whatever the day of the month and the state of the data,
    // except when the server list can't be trusted or the bot is paused.
    "that server's settings, custom regions and command counts are deleted automatically",
    "A job that runs every day looks for servers the bot is no longer in and deletes what we hold for them, so this happens within about a day.",
    "when Discord's list of servers can't be read, when that list is empty, or is missing at least 5 and more than 50% of the servers we know at once (then nothing is deleted until it looks right again), or while the bot is paused",
    // A block is kept.
    "If we block a server from using the bot, we keep that server's ID, the date and a short note of the reason.",
    "This record is kept after the bot is removed from the server",
    // Players
    "their TopDeck player ID and display name",
    "their result in each event: the win, draw and loss counts and the commander they registered",
    "We do not store decklists, Discord details or anything else from a TopDeck profile.",
    "Players without a TopDeck account are not stored as players and are never named.",
    "when a TopDeck account is deleted its name is removed and no longer shown",
    "they are not deleted on a schedule",
    // Opt-out
    "put your player ID on a do-not-name list, with the date and a short note of the request",
    "remove your name from our database, and do not store it again while you are on the list",
    'an event you won shows "a player"',
    "Your results still count in the statistics, without your name.",
    "Reports that were already posted are not edited.",
    "Emails sent to the contact address are used only to answer the sender.",
    // The site
    "This site sets no cookies and runs no analytics.",
    "When a command fails, the log records which command it was, the server's ID and the kind of error. It does not record who ran the command or anything they typed.",
    "It holds nothing about servers or people.",
    "The database is hosted by Supabase, the site and the bot by Vercel, and the daily data refresh and the posting job run on GitHub Actions.",
    // Post status per server, and the operator notices (migration 023).
    "when a report was last posted there and, if the last attempt failed, the kind of error (for example that the bot may not send messages in the channel) and when it happened. The next report that is posted, or choosing the channel again, clears it",
    "a notice goes to the operator's private Discord channel. It holds server IDs, counts, the month, the kind of error and the time, and nothing about people.",
    "we keep a record of which were sent (the kind of notice, the month and the day, without server IDs) for 90 days",
  ]) assert.ok(text.includes(said), said);
  assert.ok(!/the next time the monthly report job runs|we store only the TopDeck player ID/i.test(text), "the two statements that were inaccurate are gone");
  // What was true until the clean-up moved ahead of the cron's gates (it used to wait for the post day and a working refresh).
  assert.ok(!/only looks for servers the bot has left from|later if the refresh is failing|in the first 6 days of a month/i.test(text), "the old deletion timing is gone");
  assert.ok(links(html(Privacy)).includes("/terms"));
});

test("the site has no cookie or analytics code", async () => {
  const { readdirSync, readFileSync } = await import("node:fs");
  const root = fileURLToPath(new URL("..", import.meta.url));
  const walk = (dir: string): string[] => readdirSync(`${root}${dir}`, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(`${dir}/${e.name}`) : [`${dir}/${e.name}`]));
  for (const file of [...walk("app"), ...walk("src")]) {
    const source = readFileSync(`${root}${file}`, "utf8");
    assert.ok(!/cookies\(\)|document\.cookie|Set-Cookie|localStorage|gtag\(|@vercel\/analytics|@vercel\/speed-insights|googletagmanager|plausible|posthog/i.test(source), file);
  }
  const deps = JSON.parse(readFileSync(`${root}package.json`, "utf8")) as { dependencies: Record<string, string> };
  assert.deepEqual(Object.keys(deps.dependencies).sort(), ["next", "postgres", "react", "react-dom", "which-polygon"]);
});
