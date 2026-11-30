// Privacy page. Every statement here describes what the code stores and does; when the schema, the cron's
// clean-up or the opt-out changes, change this page with it (CLAUDE.md, "Site pages").
import { POST_DAY_UTC, postDayOrdinal, postHourText } from "../../src/server/config";
import { PAGES_UPDATED, TOPDECK_URL } from "../../src/site/text";
import { Contact } from "../site-footer";

export const dynamic = "force-dynamic";
export const metadata = { title: "Privacy · Field Report" };

export default function Privacy() {
  return (
    <main>
      <h1>Privacy</h1>
      <p>
        Field Report is a Discord bot that posts a monthly cEDH meta report. This page says what it stores, about servers and about
        players, and how to stop your name being shown. Last updated {PAGES_UPDATED}.
      </p>

      <h2>Servers</h2>
      <p>For each server that uses the bot we store:</p>
      <ul>
        <li>the server&apos;s ID, the ID of the channel chosen for reports, the chosen region, and the last month a report was posted;</li>
        <li>when those settings were created and last changed.</li>
      </ul>
      <p>
        If a server admin builds a custom region, we also store the name they gave it and the places in it: cities, states, countries,
        continents, and areas around a city (the city chosen as the center, its coordinates and a distance in kilometres), with the time
        each place was added. A custom region belongs to its server and is not visible to any other server.
      </p>
      <p>
        We store nothing about the people in a server: no user IDs, no names, no messages, and no record of who ran a command. The bot
        does not read messages.
      </p>
      <p>
        When the bot is removed from a server, that server&apos;s settings and custom regions are deleted automatically. A job that runs
        every day does this, but it only looks for servers the bot has left from the {postDayOrdinal()} of each month at {postHourText()}{" "}
        onward, and only while our daily data refresh is working. So the deletion happens within about a day when the bot is removed on
        or after the {postDayOrdinal()}, on the {postDayOrdinal()} when it is removed in the first {POST_DAY_UTC - 1} days of a month, and later if the
        refresh is failing. A server admin who wants them deleted sooner can write to the contact address below.
      </p>

      <h2>Players</h2>
      <p>
        Reports are built from public tournament results. Data provided by <a href={TOPDECK_URL}>TopDeck.gg</a>. For each event we
        store its name, date, size and location, and its standings.
      </p>
      <p>For a player with a TopDeck account we store:</p>
      <ul>
        <li>their TopDeck player ID and display name;</li>
        <li>their result in each event: the win, draw and loss counts and the commander they registered.</li>
      </ul>
      <p>
        We do not store decklists, Discord details or anything else from a TopDeck profile. Players without a TopDeck account are not
        stored as players and are never named.
      </p>
      <p>
        Names are shown in reports for event winners, top players and rising players. They are refreshed from TopDeck each time we
        fetch results: a changed name replaces the old one, and when a TopDeck account is deleted its name is removed and no longer
        shown. Results are kept so that the statistics can look back; they are not deleted on a schedule.
      </p>

      <h2>If you don&apos;t want to be named</h2>
      <p>Write to the contact address below with your TopDeck name. We then:</p>
      <ul>
        <li>put your player ID on a do-not-name list, with the date and a short note of the request;</li>
        <li>remove your name from our database, and do not store it again while you are on the list;</li>
        <li>stop naming you in reports: an event you won shows &quot;a player&quot;, and you are left out of the player lists.</li>
      </ul>
      <p>
        Your results still count in the statistics, without your name. Reports that were already posted are not edited. You can ask to
        be named again at any time.
      </p>
      <p>Emails sent to the contact address are used only to answer the sender.</p>

      <h2>This site and our records</h2>
      <p>
        This site sets no cookies and runs no analytics. Our hosting provider keeps ordinary server logs, and the log of the daily job
        lists the IDs of the servers it posted to or cleaned up.
      </p>
      <p>We keep a record of each data refresh: when it ran, whether it succeeded, and which step failed. It holds nothing about servers or people.</p>
      <p>
        The database is hosted by Supabase, the site and the bot by Vercel, and the daily data refresh runs on GitHub Actions. Reports
        are delivered through Discord.
      </p>

      <h2>Contact</h2>
      <p>
        <Contact />
      </p>
      <p>
        See also the <a href="/terms">terms</a>.
      </p>
    </main>
  );
}
