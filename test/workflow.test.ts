// The two scheduled workflows, checked by reading the files: refresh.yml (the daily data refresh) and post.yml (the
// posting loop). The repository is public and the jobs hold secrets, so these properties must not drift: which
// events start them, what their token may do, pinned actions, no install scripts, one run at a time, a timeout,
// secrets only where needed and never printed, nothing stored afterwards, and a failure alert that can't leak
// anything or fail the run. The files are read as text; no YAML parser is needed for these checks.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { ADMIN1_SHA256, ADMIN1_URL } from "../scripts/lib/geo";
import { POST_HOUR_UTC } from "../src/server/config";

const DIR = fileURLToPath(new URL("../.github/workflows/", import.meta.url));

/** One workflow file, with helpers that read it. */
function workflow(file: string) {
  const raw = readFileSync(`${DIR}${file}`, "utf8").replace(/\r\n/g, "\n");
  /** The file without comments (whole-line ones and those after a value), so prose never satisfies or trips a check. */
  const lines = raw.split("\n").filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s+#\s.*$/, ""));
  const text = lines.join("\n");
  /** The lines of a top-level block ("on", "permissions", …), without the key line. */
  const block = (key: string) => {
    const start = lines.indexOf(`${key}:`);
    assert.ok(start >= 0, `${file}: top-level ${key}:`);
    const end = lines.findIndex((l, i) => i > start && /^\S/.test(l));
    return lines.slice(start + 1, end < 0 ? undefined : end).filter((l) => l.trim() !== "");
  };
  /** The text of every `run:` (one line or a block) in `ls`. */
  const runOf = (ls: string[]) => {
    const out: string[] = [];
    for (let i = 0; i < ls.length; i++) {
      const m = /^(\s*)run:\s*(.*)$/.exec(ls[i]!);
      if (!m) continue;
      if (m[2] !== "|" && m[2] !== ">") { out.push(m[2]!); continue; }
      for (let j = i + 1; j < ls.length && (ls[j]!.trim() === "" || ls[j]!.startsWith(`${m[1]}  `)); j++) out.push(ls[j]!);
    }
    return out.join("\n");
  };
  /** Each step: its lines, id, condition, env lines and what it runs. */
  const steps = (() => {
    const starts = lines.map((l, i) => (/^ {6}- name:/.test(l) ? i : -1)).filter((i) => i >= 0);
    return starts.map((start, n) => {
      const body = lines.slice(start, starts[n + 1] ?? lines.length);
      const field = (key: string) => body.map((l) => new RegExp(`^ {8}${key}: (.*)$`).exec(l)?.[1]).find((v) => v !== undefined);
      const envStart = body.findIndex((l) => /^ {8}env:\s*$/.test(l));
      const env = envStart < 0 ? [] : body.slice(envStart + 1).filter((l, i, all) => all.slice(0, i + 1).every((x) => /^ {10}\S/.test(x)));
      return { name: body[0]!.replace(/^ {6}- name:\s*/, ""), body, id: field("id"), if: field("if"), continueOnError: field("continue-on-error"), env, run: runOf(body) };
    });
  })();
  return { file, raw, lines, text, block, runText: runOf(lines), steps };
}

const refresh = workflow("refresh.yml");
const post = workflow("post.yml");
const both = [refresh, post];

test("workflows: refresh.yml and post.yml are the only workflows", () => {
  assert.deepEqual(readdirSync(DIR).sort(), ["post.yml", "refresh.yml"]);
});

for (const w of both) {
  test(`${w.file}: it starts on a schedule or by hand, nothing else`, () => {
    assert.deepEqual(w.block("on").filter((l) => /^ {2}\S/.test(l)).map((l) => l.trim()), ["schedule:", "workflow_dispatch:"]);
    for (const forbidden of ["pull_request", "pull_request_target", "workflow_run", "workflow_call", "repository_dispatch", "issue_comment", "issues:", "push:", "release:", "fork:"]) {
      assert.ok(!w.text.includes(forbidden), forbidden);
    }
  });

  test(`${w.file}: the token can only read the repository`, () => {
    assert.deepEqual(w.block("permissions").map((l) => l.trim()), ["contents: read"]);
    assert.equal(w.lines.filter((l) => /^\s*permissions:/.test(l)).length, 1, "no job widens it");
    assert.ok(!/:\s*write\b/.test(w.text));
    assert.match(w.text, /persist-credentials: false/, "checkout leaves no token in the working copy");
  });

  test(`${w.file}: every action is pinned to a full commit, and only checkout and setup-node are used`, () => {
    const uses = w.lines.filter((l) => /^\s*-?\s*uses:/.test(l)).map((l) => l.replace(/^\s*-?\s*uses:\s*/, "").trim());
    assert.equal(uses.length, 2);
    for (const u of uses) assert.match(u, /^actions\/(checkout|setup-node)@[0-9a-f]{40}$/, u);
    assert.deepEqual(uses.map((u) => u.split("@")[0]).sort(), ["actions/checkout", "actions/setup-node"]);
    // The version each pin stands for is written beside it in the file.
    assert.match(w.raw, /actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
    assert.match(w.raw, /actions\/setup-node@[0-9a-f]{40} # v\d+\.\d+\.\d+/);
    assert.ok(!/-latest\b/.test(w.lines.find((l) => /runs-on:/.test(l))!), "the runner image is named, not 'latest'");
  });

  test(`${w.file}: one run at a time, with a timeout`, () => {
    assert.deepEqual(w.block("concurrency").map((l) => l.trim()), [`group: ${w.file.replace(".yml", "")}`, "cancel-in-progress: false"]);
    const timeout = /^ {4}timeout-minutes: (\d+)/m.exec(w.text);
    assert.ok(timeout && Number(timeout[1]) > 0 && Number(timeout[1]) <= 60, "a timeout of at most an hour");
  });

  test(`${w.file}: packages are installed without their install scripts, on Node 22.21 or newer`, () => {
    const installs = w.runText.split("\n").filter((l) => /\bnpm (ci|install|i)\b/.test(l)).map((l) => l.trim());
    assert.deepEqual(installs, ["npm ci --ignore-scripts"]);
    assert.ok(!/\bnpx\b|\byarn\b|\bpnpm\b/.test(w.runText));
    assert.match(w.text, /node-version: "22\.x"/);
    assert.match(w.runText, /a < 22 \|\| \(a === 22 && b < 21\)/, "the run stops on a Node older than 22.21");
  });

  test(`${w.file}: secrets are environment variables of one step each, never inside a command, never traced`, () => {
    const refs = w.lines.filter((l) => l.includes("secrets."));
    // Each is an environment variable of one step, named like the secret.
    for (const l of refs) assert.match(l, /^ {10}([A-Z_]+): \$\{\{ secrets\.\1 \}\}$/, l);
    for (const step of w.steps) {
      const names = step.env.filter((l) => l.includes("secrets.")).map((l) => l.trim().split(":")[0]);
      assert.equal(new Set(names).size, names.length, `${step.name}: a secret named twice`);
    }
    const perSecret = refs.map((l) => l.trim().split(":")[0]!);
    assert.equal(new Set(perSecret).size, perSecret.length, "each secret is given to exactly one step");
    assert.ok(!/^env:/m.test(w.text) && !/^ {4}env:/m.test(w.text), "no workflow-wide or job-wide environment");
    // Nothing is interpolated into a shell command, and no shell tracing.
    assert.ok(!w.runText.includes("${{"), "no expression inside a run");
    assert.ok(!/set -[a-z]*x|xtrace|bash -x|ACTIONS_STEP_DEBUG|ACTIONS_RUNNER_DEBUG/.test(w.text));
    // These are read from the environment by the scripts and never named in a command.
    assert.ok(!/DATABASE_URL|TOPDECK_API_KEY|OPS_WEBHOOK_URL/.test(w.runText));
  });

  test(`${w.file}: nothing is stored afterwards`, () => {
    for (const stored of ["upload-artifact", "actions/cache", "cache:", "download-artifact"]) assert.ok(!w.text.includes(stored), stored);
  });

  test(`${w.file}: every step has an id, and the last one alerts the operator on failure without being able to fail the run`, () => {
    for (const step of w.steps) assert.match(step.id ?? "", /^[a-z][a-z0-9-]{0,39}$/, `${step.name}: an id`);
    assert.equal(new Set(w.steps.map((s) => s.id)).size, w.steps.length, "ids are unique");
    const alert = w.steps.at(-1)!;
    assert.deepEqual([alert.name, alert.id, alert.if, alert.continueOnError], ["Alert on failure", "alert", "failure()", "true"]);
    assert.match(alert.body.join("\n"), /^ {8}timeout-minutes: 1$/m);
    assert.deepEqual(alert.env.map((l) => l.trim()), ["OPS_WEBHOOK_URL: ${{ secrets.OPS_WEBHOOK_URL }}", "STEPS: ${{ toJSON(steps) }}"]);
    assert.equal(alert.run, "node scripts/workflow-alert.mjs", "plain node: it works even when installing the packages failed");
    // The webhook goes to the alert step and nowhere else, and no other step runs only on failure.
    assert.equal(w.text.split("secrets.OPS_WEBHOOK_URL").length - 1, 1);
    for (const step of w.steps.slice(0, -1)) assert.equal(step.if, undefined, `${step.name}: runs only in order`);
    assert.ok(existsSync(fileURLToPath(new URL("../scripts/workflow-alert.mjs", import.meta.url))));
  });
}

test("refresh.yml: one daily run, off the hour and at least an hour before the post time", () => {
  const crons = [...refresh.text.matchAll(/- cron: "([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(crons.length, 1);
  const m = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(crons[0]!);
  assert.ok(m, `daily: ${crons[0]}`);
  const [minute, hour] = [Number(m![1]), Number(m![2])];
  assert.notEqual(minute, 0, "GitHub delays scheduled runs at the start of an hour");
  assert.ok(POST_HOUR_UTC * 60 - (hour * 60 + minute) >= 60, "the refresh starts at least an hour before the post");
});

test("refresh.yml: its secrets, and the cron call that never prints the reply", () => {
  const { lines, runText } = refresh;
  assert.deepEqual(lines.filter((l) => l.includes("secrets.")).map((l) => l.trim().split(":")[0]).sort(), ["CRON_SECRET", "DATABASE_URL", "OPS_WEBHOOK_URL", "SITE_URL", "TOPDECK_API_KEY"]);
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

test("refresh.yml: the refresh is quiet", () => {
  assert.match(refresh.runText, /^\s*npm run refresh -- --quiet$/m, "these logs are public: step names and exit codes only");
});

test("refresh.yml: the boundary file is the pinned one, checked against the hash the scripts use", () => {
  const { runText } = refresh;
  assert.ok(runText.includes(ADMIN1_URL), "the URL in scripts/lib/geo.ts");
  assert.match(ADMIN1_URL, /\/v5\.1\.2\//);
  assert.ok(runText.includes(`echo "${ADMIN1_SHA256}  data/ne_10m_admin_1_states_provinces.geojson" | sha256sum --check --strict`));
  assert.match(runText, /curl --fail /, "a failed download stops the run");
  // The download comes before the refresh, and the cron call after it.
  const order = ["npm ci --ignore-scripts", "sha256sum --check", "npm run refresh", "/api/cron"].map((s) => runText.indexOf(s));
  assert.ok(order.every((at, i) => at >= 0 && (i === 0 || at > order[i - 1]!)), String(order));
  assert.ok(existsSync(fileURLToPath(new URL("../scripts/refresh.ts", import.meta.url))));
});

test("refresh.yml: it knows every status the cron can answer, the paused one included", () => {
  const known = /const known = (\[[^\]]*\]);/.exec(refresh.raw);
  assert.ok(known, "the list of known statuses");
  const cron = readFileSync(fileURLToPath(new URL("../src/server/cron.ts", import.meta.url)), "utf8");
  const statuses = /status: ((?:"[a-z_]+"(?: \| )?)+);/.exec(cron);
  assert.ok(statuses, "the status type in cron.ts");
  const declared = [...statuses[1]!.matchAll(/"([a-z_]+)"/g)].map((m) => m[1]!);
  assert.deepEqual([...(JSON.parse(known[1]!) as string[])].sort(), [...declared].sort());
  assert.ok(declared.includes("paused"));
  // The posting loop reads the same statuses.
  const loop = readFileSync(fileURLToPath(new URL("../scripts/lib/post-loop.ts", import.meta.url)), "utf8");
  const loopKnown = /const KNOWN_STATUSES = (\[[^\]]*\]);/.exec(loop);
  assert.ok(loopKnown);
  assert.deepEqual([...(JSON.parse(loopKnown[1]!) as string[])].sort(), [...declared].sort());
});

test("post.yml: one daily run, off the hour and shortly after the post time", () => {
  const crons = [...post.text.matchAll(/- cron: "([^"]+)"/g)].map((m) => m[1]!);
  assert.equal(crons.length, 1);
  const m = /^(\d{1,2}) (\d{1,2}) \* \* \*$/.exec(crons[0]!);
  assert.ok(m, `daily: ${crons[0]}`);
  const [minute, hour] = [Number(m![1]), Number(m![2])];
  assert.equal(hour, POST_HOUR_UTC, "in the post hour, after Vercel's own run is due");
  assert.ok(minute > 0 && minute <= 30, "off the hour, and early in it");
});

test("post.yml: its secrets, and a loop that never sees the database or prints a reply", () => {
  const { lines, runText, steps, text } = post;
  assert.deepEqual(lines.filter((l) => l.includes("secrets.")).map((l) => l.trim().split(":")[0]).sort(), ["CRON_SECRET", "OPS_WEBHOOK_URL", "SITE_URL"]);
  assert.ok(!/DATABASE_URL|TOPDECK_API_KEY|DISCORD_BOT_TOKEN/.test(text), "no database, TopDeck or Discord secret");
  const loop = steps.find((s) => s.id === "loop")!;
  assert.deepEqual(loop.env.map((l) => l.trim()), ["CRON_SECRET: ${{ secrets.CRON_SECRET }}", "SITE_URL: ${{ secrets.SITE_URL }}"]);
  assert.equal(loop.run, "npm run post-loop", "the loop is the tested script, not shell");
  assert.ok(!/\bcurl\b|\bwget\b|cron\.json|\becho\b|\bcat\b/.test(runText));
  assert.deepEqual(steps.map((s) => s.id), ["checkout", "setup-node", "node-version", "install", "loop", "alert"]);
  assert.ok(existsSync(fileURLToPath(new URL("../scripts/post-loop.ts", import.meta.url))));
  const pkg = JSON.parse(readFileSync(fileURLToPath(new URL("../package.json", import.meta.url)), "utf8")) as { scripts: Record<string, string> };
  assert.match(pkg.scripts["post-loop"]!, /^tsx (--env-file-if-exists=\.env )?scripts\/post-loop\.ts$/);
});
