// Install page: what the bot is, the install link, how to get a first report, and the permissions it asks for.
// Permissions: View Channel (1024) + Send Messages (2048) + Embed Links (16384). Privacy and terms have their
// own pages; the footer (app/layout.tsx) links to them and carries the fan content notice.
import { postDayOrdinal, postTimeText } from "../src/server/config";
import { CEDHSTATS_URL, TOPDECK_URL } from "../src/site/text";

export const dynamic = "force-dynamic";

const PERMISSIONS = 1024 + 2048 + 16384;

export default function Home() {
  const appId = process.env.DISCORD_APP_ID;
  const installUrl = appId
    ? `https://discord.com/oauth2/authorize?client_id=${encodeURIComponent(appId)}&scope=bot%20applications.commands&permissions=${PERMISSIONS}`
    : null;
  return (
    <main>
      <h1>Field Report</h1>
      <p>A Discord bot that posts a monthly cEDH meta report for the region your server chooses.</p>
      {installUrl ? <p><a href={installUrl}>Add Field Report to a server</a></p> : <p>Install link unavailable (app not configured).</p>}

      <h2>Getting started</h2>
      <ol>
        <li>Add Field Report to your server with the link above. Its commands are limited to members with Manage Server.</li>
        <li>
          Run <code>/channel set</code> and pick the channel for reports. <strong>Nothing is posted until a channel is set.</strong>
        </li>
        <li>
          Run <code>/region set</code> to choose the region the report covers, or <code>/region create</code> to build your own area from
          cities, states, countries or a distance around a city. Until you choose, the report is Global.
        </li>
        <li>
          Reports are posted on the {postDayOrdinal()} of each month at {postTimeText()} and cover the previous calendar month. A server
          that sets its channel later in the month gets the report with the next daily run.
        </li>
        <li>
          Run <code>/preview</code> at any time to see the latest report. Only you see it.
        </li>
      </ol>

      <h2>Permissions</h2>
      <p>The install link asks for three permissions and nothing else:</p>
      <ul>
        <li>View Channel, to see the channel you choose.</li>
        <li>Send Messages, to post the report there.</li>
        <li>Embed Links, because a report is sent as embeds.</li>
      </ul>
      <p>The bot does not read messages. If it can&apos;t post in the channel you pick, <code>/channel set</code> says so and names what is missing.</p>

      <h2>The data</h2>
      <p>
        Reports are built from public tournament results. Data provided by <a href={TOPDECK_URL}>TopDeck.gg</a>. Stat methods follow{" "}
        <a href={CEDHSTATS_URL}>cedhstats.org</a>. Field Report is not affiliated with either.
      </p>
      <p>
        What is stored, and how to stop your name being shown: <a href="/privacy">Privacy</a>. The conditions of use: <a href="/terms">Terms</a>.
      </p>
    </main>
  );
}
