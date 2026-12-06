// The last step of the Refresh and Post workflows, run only when an earlier step failed (`if: failure()`): tells
// the operator's private Discord channel which step failed. Plain JavaScript with no dependency, so it runs even
// when installing the packages was what failed.
//
// Environment: OPS_WEBHOOK_URL (secret; without it nothing is sent), STEPS (the workflow's `toJSON(steps)`), and
// GitHub's own GITHUB_WORKFLOW and GITHUB_RUN_ID. The message holds the workflow's name, the failed step's id,
// for the posting loop its outcome and counts, the run id and the time: nothing else. Nothing is printed but
// whether the alert was sent, never the URL. It always exits 0: a failing alert must not change the run.

/** The alert text, from the environment. Every value is checked against a pattern; anything else is "?". */
function alertText(env, now = new Date()) {
  let steps = {};
  try {
    steps = JSON.parse(env.STEPS || "{}") || {};
  } catch {
    steps = {};
  }
  const failed = Object.entries(steps).find(([, s]) => s && (s.outcome === "failure" || s.conclusion === "failure"));
  const id = failed && /^[a-z][a-z0-9-]{0,39}$/.test(failed[0]) ? failed[0] : "?";
  const out = (failed && failed[1] && failed[1].outputs) || {};
  const number = (v) => (/^\d{1,6}$/.test(String(v)) ? String(v) : "?");
  const detail = /^[a-z_]{1,30}$/.test(String(out.outcome || ""))
    ? ` (${out.outcome}: ${number(out.rounds)} rounds, ${number(out.deferred)} servers still deferred)`
    : "";
  const workflow = /^[A-Za-z][A-Za-z ]{0,30}$/.test(env.GITHUB_WORKFLOW || "") ? env.GITHUB_WORKFLOW : "?";
  const run = /^\d{1,20}$/.test(env.GITHUB_RUN_ID || "") ? env.GITHUB_RUN_ID : "?";
  const when = `${now.toISOString().slice(0, 10)} ${now.toISOString().slice(11, 16)} UTC`;
  return `Field Report: the ${workflow} workflow failed at step "${id}"${detail} (run ${run}, ${when}).`;
}

async function main() {
  const url = process.env.OPS_WEBHOOK_URL;
  if (!url) {
    console.log("alert: no webhook configured");
    return;
  }
  try {
    const res = await fetch(`${url}${url.includes("?") ? "&" : "?"}wait=true`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: alertText(process.env), allowed_mentions: { parse: [] } }),
      signal: AbortSignal.timeout(10_000),
    });
    console.log(res.ok ? "alert: sent" : `alert: not sent (HTTP ${res.status})`);
  } catch (err) {
    console.log(`alert: not sent (${err && err.name ? String(err.name).replace(/[^\w]/g, "") : "error"})`);
  }
}

main().catch(() => {}).finally(() => { process.exitCode = 0; });
