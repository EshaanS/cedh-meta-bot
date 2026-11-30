// Terms page: plain-language conditions of use. It makes no promise the code doesn't keep: no uptime, support,
// governing-law or liability clauses. Change it together with what it describes (CLAUDE.md, "Site pages").
import { CEDHSTATS_URL, PAGES_UPDATED, TOPDECK_TERMS_URL, TOPDECK_URL } from "../../src/site/text";
import { Contact } from "../site-footer";

export const dynamic = "force-dynamic";
export const metadata = { title: "Terms · Field Report" };

export default function Terms() {
  return (
    <main>
      <h1>Terms</h1>
      <p>
        Field Report is a Discord bot that posts a monthly cEDH meta report. These are the conditions for using it, in plain language.
        Last updated {PAGES_UPDATED}.
      </p>

      <h2>The service</h2>
      <ul>
        <li>Field Report is free and non-commercial.</li>
        <li>It is provided as it is, without any warranty. Reports can be late, incomplete or wrong.</li>
        <li>It may change or stop at any time.</li>
        <li>We may stop serving a server that abuses it.</li>
      </ul>

      <h2>Your server</h2>
      <ul>
        <li>The admins of a server are responsible for the channel they choose for reports and for the permissions they give the bot.</li>
        <li>Removing the bot from a server stops the reports. What happens to the server&apos;s settings is on the <a href="/privacy">privacy page</a>.</li>
      </ul>

      <h2>The data</h2>
      <ul>
        <li>
          Data provided by <a href={TOPDECK_URL}>TopDeck.gg</a>, used under <a href={TOPDECK_TERMS_URL}>TopDeck.gg&apos;s developer terms</a>.
        </li>
        <li>The data may contain errors or be incomplete, and the statistics built on it can be wrong.</li>
        <li>Field Report is not endorsed by TopDeck.gg.</li>
        <li>
          The statistics follow methods described by <a href={CEDHSTATS_URL}>cedhstats.org</a>. Field Report is not affiliated with
          cedhstats.org.
        </li>
        <li>Field Report is not affiliated with Wizards of the Coast. The notice at the foot of this page applies.</li>
      </ul>

      <h2>Players</h2>
      <p>
        Reports name players from public tournament results. If you don&apos;t want to be named, the <a href="/privacy">privacy page</a>{" "}
        says how to ask.
      </p>

      <h2>Contact</h2>
      <p>
        <Contact />
      </p>
    </main>
  );
}
