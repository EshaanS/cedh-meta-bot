// Privacy page. Every statement here describes what the code stores and does; when the schema, the cron's
// clean-up or the opt-out changes, change this page with it (CLAUDE.md, "Site pages").
import { LIMITS } from "../../src/server/config";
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
        <li>when those settings were created and last changed;</li>
        <li>
          when a report was last posted there and, if the last attempt failed, the kind of error (for example that the bot may not send
          messages in the channel) and when it happened. The next report that is posted, or choosing the channel again, clears it;
        </li>
        <li>
          a count of how often the server recently used the commands that have a limit (previewing a report, and changing custom
          regions), with the time the count started. It says nothing about who ran them.
        </li>
      </ul>
      <p>
        If a server admin builds a custom region, we also store the name they gave it and the places in it: cities, states, countries,
        continents, and areas around a city (the city chosen as the center, its coordinates and a distance in kilometres), with the time
        each place was added. A custom region belongs to its server and is not visible to any other server.
      </p>
      <p>
        We store nothing about the people in a server: no user IDs, no names, no messages, and no record of who ran a command. The bot
        does not read messages. Commands are for members who can manage the server: with each command Discord tells the bot which
        permissions the member has, and the bot checks them and does not keep them.
      </p>
      <p>
        When the bot is removed from a server, that server&apos;s settings, custom regions and command counts are deleted automatically.
        A job that runs every day looks for servers the bot is no longer in and deletes what we hold for them, so this happens within
        about a day. It takes longer only when the job cannot trust what it sees: when Discord&apos;s list of servers can&apos;t be read,
        when that list is empty, or is missing at least {LIMITS.pruneShareMinServers} and more than {Math.round(LIMITS.pruneMaxShare * 100)}% of the servers we know at once
        (then nothing is deleted until it looks right again), or while the bot is paused. A server admin who wants them deleted sooner can write to the contact address below.
      </p>
      <p>
        If we block a server from using the bot, we keep that server&apos;s ID, the date and a short note of the reason. This record is
        kept after the bot is removed from the server, so that the block still holds if the bot is added again.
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
        lists the IDs of the servers it posted to or cleaned up. When a command fails, the log records which command it was, the
        server&apos;s ID and the kind of error. It does not record who ran the command or anything they typed.
      </p>
      <p>
        When a report can&apos;t be posted or the daily jobs run into a problem, a notice goes to the operator&apos;s private Discord
        channel. It holds server IDs, counts, the month, the kind of error and the time, and nothing about people. So that each notice
        goes out at most once a day, we keep a record of which were sent (the kind of notice, the month and the day, without server
        IDs) for {LIMITS.alertRetentionDays} days.
      </p>
      <p>We keep a record of each data refresh: when it ran, whether it succeeded, and which step failed. It holds nothing about servers or people.</p>
      <p>
        The database is hosted by Supabase, the site and the bot by Vercel, and the daily data refresh and the posting job run on GitHub Actions. Reports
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
