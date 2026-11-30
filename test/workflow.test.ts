// The scheduled refresh workflow, checked by reading the file. The repository is public and the job holds the
// database password, so these properties must not drift: which events start it, what its token may do, pinned
// actions, no install scripts, one run at a time, a timeout, secrets only where needed and never printed, and
// nothing stored afterwards. The file is read as text; no YAML parser is needed for these checks.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ADMIN1_SHA256, ADMIN1_URL } from "../scripts/lib/geo";
import { POST_HOUR_UTC } from "../src/server/config";

const DIR = fileURLToPath(new URL("../.github/workflows/", import.meta.url));
const raw = readFileSync(`${DIR}refresh.yml`, "utf8").replace(/\r\n/g, "\n");
/** The file without comments (whole-line ones and those after a value), so prose never satisfies or trips a check. */
const lines = raw.split("\n").filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s+#\s.*$/, ""));
const text = lines.join("\n");
/** The lines of a top-level block ("on", "permissions", …), without the key line. */
const block = (key: string) => {
  const start = lines.indexOf(`${key}:`);
  assert.ok(start >= 0, `top-level ${key}:`);
  const end = lines.findIndex((l, i) => i > start && /^\S/.test(l));
  return lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.trim() !== "");
};
/** Everything a shell runs: the text of every `run:` (one line or a block). */
const runText = (() => {
  const out: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^(\s*)run:\s*(.*)$/.exec(lines[i]!);
    if (!m) continue;
    if (m[2] !== "|" && m[2] !== ">") { out.push(m[2]!); continue; }
    for (let j = i + 1; j < lines.length && (lines[j]!.trim() === "" || lines[j]!.startsWith(`${m[1]}  `)); j++) out.push(lines[j]!);
  }
  return out.join("\n");
})();

test("workflow: it is the only workflow, and it starts on a schedule or by hand, nothing else", () => {
  assert.deepEqual(readdirSync(DIR), ["refresh.yml"]);
  assert.deepEqual(block("on").filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim()), ["schedule:", "workflow_dispatch:"]);
  for (const forbidden of ["pull_request", "pull_request_target", "workflow_run", "workflow_call", "repository_dispatch", "issue_comment", "issues:", "push:", "release:", "fork:"]) {
    assert.ok(!text.includes(forbidden), forbidden);
  }
});

test("workflow: one daily run, off the hour and at least an hour before the post time", () => {
  const crons = [...text.matchAll(/- cron: "([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(crons.length, 1);
  const m = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(crons[0]!);
  assert.ok(m, `daily: ${crons[0]}`);
  const [minute, hour] = [Number(m![1]), Number(m![2])];
  assert.notEqual(minute, 0, "GitHub delays scheduled runs at the start of an hour");
  assert.ok(POST_HOUR_UTC * 60 - (hour * 60 + minute) >= 60, "the refresh starts at least an hour before the post");
});

test("workflow: the token can only read the repository", () => {
  assert.deepEqual(block("permissions").map((l) => l.trim()), ["contents: read"]);
  assert.equal(lines.filter((l) => /^\s*permissions:/.test(l)).length, 1, "no job widens it");
  assert.ok(!/:\s*write\b/.test(text));
  assert.match(text, /persist-credentials: false/, "checkout leaves no token in the working copy");
});

test("workflow: every action is pinned to a full commit, and only checkout and setup-node are used", () => {
  const uses = lines.filter((l) => /^\s*-?\s*uses:/.test(l)).map((l) => l.replace(/^\s*-?\s*uses:\s*/, "").trim());
  assert.equal(uses.length, 2);
  for (const u of uses) assert.match(u, /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/, u);
  assert.deepEqual(uses.map((u) => u.split("@")[0]).sort(), ["actions/checkout", "actions/setup-node"]);
  // The version each pin stands for is written beside it in the file.
  assert.match(raw, /actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  assert.match(raw, /actions\/setup-node@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
  assert.ok(!/-latest\b/.test(lines.find((l) => /runs-on:/.test(l))!), "the runner image is named, not 'latest'");
});

test("workflow: one run at a time, with a timeout", () => {
  assert.deepEqual(block("concurrency").map((l) => l.trim()), ["group: refresh", "cancel-in-progress: false"]);
  const timeout = /timeout-minutes: (\d+)/.exec(text);
  assert.ok(timeout && Number(timeout[1]) > 0 && Number(timeout[1]) <= 60, "a timeout of at most an hour");
});

test("workflow: packages are installed without their install scripts, on Node 22.21 or newer", () => {
  const installs = runText.split("\n").filter((l) => /\bnpm (ci|install|i)\b/.test(l)).map((l) => l.trim());
  assert.deepEqual(installs, ["npm ci --ignore-scripts"]);
  assert.ok(!/\bnpx\b|\byarn\b|\bpnpm\b/.test(runText));
  assert.match(text, /node-version: "22\.x"/);
  assert.match(runText, /a < 22 \|\| \(a === 22 && b < 21\)/, "the run stops on a Node older than 22.21");
});

test("workflow: secrets go only to the step that needs them and are never printed", () => {
  const refs = lines.filter((l) => l.includes("secrets."));
  // Each is an environment variable of one step, named like the secret.
  for (const l of refs) assert.match(l, /^ {10}([A-Z_]+): \$\{\{ secrets\.\1 \}\}$/, l);
  assert.deepEqual(refs.map((l) => l.trim().split(":")[0]).sort(), ["CRON_SECRET", "DATABASE_URL", "SITE_URL", "TOPDECK_API_KEY"]);
  assert.ok(!/^env:/m.test(text) && !/^ {4}env:/m.test(text), "no workflow-wide or job-wide environment");
  // Nothing is interpolated into a shell command, and no shell tracing.
  assert.ok(!runText.includes("${{"), "no expression inside a run");
  assert.ok(!/set -[a-z]*x|xtrace|bash -x|ACTIONS_STEP_DEBUG|ACTIONS_RUNNER_DEBUG/.test(text));
  // The database URL and the API key are never named in a command; the scripts read them from the environment.
  assert.ok(!/DATABASE_URL|TOPDECK_API_KEY/.test(runText));
  // The cron secret is used once, piped to curl as a header (so it is not a command-line argument); the site
  // URL once, as the address. Neither is echoed.
  assert.equal(runText.split("CRON_SECRET").length - 1, 1);
  assert.match(runText, /printf 'header = "Authorization: Bearer %s"\\n' "\$CRON_SECRET" \| curl --config - /);
  assert.equal(runText.split("SITE_URL").length - 1, 1);
  assert.ok(!/\b(echo|cat|env|printenv|set)\b[^\n|]*\$\{?(CRON_SECRET|SITE_URL)/.test(runText));
  // The cron's reply lists server ids: it is written to a file, summarized as counts and deleted.
  assert.ok(!/cat cron\.json/.test(runText));
  assert.match(runText, /rm -f cron\.json/);
  assert.match(runText, /test "\$code" = "200"/, "the job fails when the site does not answer 200");
});

test("workflow: the refresh is quiet, and nothing is stored afterwards", () => {
  assert.match(runText, /^\s*npm run refresh -- --quiet$/m, "these logs are public: step names and exit codes only");
  for (const stored of ["upload-artifact", "actions/cache", "cache:", "download-artifact"]) assert.ok(!text.includes(stored), stored);
});

test("workflow: the boundary file is the pinned one, checked against the hash the scripts use", () => {
  assert.ok(runText.includes(ADMIN1_URL), "the URL in scripts/lib/geo.ts");
  assert.match(ADMIN1_URL, /\/v5\.1\.2\//);
  assert.ok(runText.includes(`echo "${ADMIN1_SHA256}  data/ne_10m_admin_1_states_provinces.geojson" | sha256sum --check --strict`));
  assert.match(runText, /curl --fail /, "a failed download stops the run");
  // The download comes before the refresh, and the cron call after it.
  const order = ["npm ci --ignore-scripts", "sha256sum --check", "npm run refresh", "/api/cron"].map((s) => runText.indexOf(s));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!)), String(order));
  assert.ok(existsSync(fileURLToPath(new URL("../scripts/refresh.ts", import.meta.url))));
});

test("workflow: it knows every status the cron can answer, the paused one included", () => {
  const known = /const known = (\[[^\]]*\]);/.exec(raw);
  assert.ok(known, "the list of known statuses");
  const cron = readFileSync(fileURLToPath(new URL("../src/server/cron.ts", import.meta.url)), "utf8");
  const statuses = /status: ((?:"[a-z_]+"(?: \| )?)+);/.exec(cron);
  assert.ok(statuses, "the status type in cron.ts");
  const declared = [...statuses[1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
  assert.deepEqual([...(JSON.parse(known[1]!) as string[])].sort(), [...declared].sort());
  assert.ok(declared.includes("paused"));
});
