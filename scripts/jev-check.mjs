#!/usr/bin/env bun
// Trial: show Jev's opinion of a candidate rule next to it. Information only,
// the user still decides. The method is v13 of the backtest (jev-backtest.md).
//
//   bun scripts/jev-check.mjs <item folder> [--env-file <file>]   # writes <folder>/jev.json
//   bun scripts/jev-check.mjs --summary [--dataset <dir>]         # verdicts against labels
//
// A check never blocks: whatever goes wrong, it says so and exits 0.

import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createScorer, MODEL, readItem, readMessage, sha, V13 } from "./jev-score.mjs";

const VERSION = "v13";
const CALLS = 3;
const PASS_BELOW = 0.55; // see "What v13 supports" in scripts/jev-backtest.md
const ROOT = resolve(import.meta.dir, "..");

// Each question in plain words: what Jev suspects when it is the worst answer,
// and how bad an answer (the probability of "yes") is.
const DOUBTS = {
  wanted: ["what disappeared may not be what was asked", (p) => 1 - p],
  remnant: ["part of what was being removed may still be there", (p) => p],
  satisfied: ["the change may not remove what was asked and nothing else", (p) => 1 - p],
  absent: ["something to be removed may not show in any before screenshot", (p) => p],
};

const { values: opt, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    "env-file": { type: "string" },
    out: { type: "string", default: join(ROOT, "tmp/jev-check") }, // image and answer cache
    timeout: { type: "string", default: "180" }, // seconds, for the whole check
    summary: { type: "boolean", default: false },
    dataset: { type: "string" },
  },
});

// ---------- one candidate ----------

// A rejected-N/ folder shares the session's screenshots and instruction.
function readCandidate(dir) {
  const shared = /^rejected-\d+$/.test(basename(dir)) ? dirname(dir) : dir;
  return {
    id: basename(dir),
    message: readMessage(shared),
    annotations: readItem(shared).annotations,
    pairs: readItem(dir).pairs,
  };
}

// Covers the rule, the instruction's text and every image, so that a result left
// over from an earlier candidate or input can be told apart.
function hashOf(dir, item) {
  const files = [join(dir, "rule.txt"), ...item.annotations, ...item.pairs.flatMap((p) => [p.before, p.after])];
  return sha([item.message, ...files.map((f) => `${basename(f)} ${sha(readFileSync(f))}`)].join("\n"));
}

async function check(dir) {
  const isDir = existsSync(dir) && statSync(dir).isDirectory();
  let hash;
  let scorer;
  const finish = (line, result) => {
    const record = { ...result, message: line, version: VERSION, model: result.model ?? MODEL, time: new Date().toISOString(), hash };
    try {
      if (isDir) writeFileSync(join(dir, "jev.json"), JSON.stringify(record, null, 2) + "\n");
    } catch (error) {
      console.error(`could not write jev.json: ${error.code}`);
    }
    console.log(line);
  };
  const unavailable = (reason) => finish(`Jev check unavailable: ${reason}`, { verdict: "unavailable", reason });

  const seconds = Number(opt.timeout);
  const timer = setTimeout(() => {
    unavailable(`no answer within ${seconds} seconds`);
    process.exit(0);
  }, seconds * 1000);

  try {
    if (!isDir) return unavailable("no such item folder");
    const item = readCandidate(dir);
    if (!item.annotations.length) return unavailable("no user screenshot");
    if (!item.pairs.length) return unavailable("no before/after pair");
    if (!existsSync(join(dir, "rule.txt"))) return unavailable("no rule.txt");
    hash = hashOf(dir, item);

    scorer = createScorer({ version: V13, outDir: resolve(opt.out), envFile: opt["env-file"], calls: CALLS });
    scorer.loadKey();
    await scorer.prepareItem(item);
    const r = await scorer.scoreMean(item);
    if (r.error) return unavailable(`TypeSafe answered ${r.error.slice(0, 200)}`);

    const pass = r.bad < PASS_BELOW;
    const question = Object.keys(r.parts).reduce((a, b) => (r.parts[b] > r.parts[a] ? b : a));
    const [doubt, badness] = DOUBTS[question];
    // Per-pair questions are keyed "pair2.remnant".
    const [pair] = Object.entries(r.answers)
      .filter(([id]) => id.endsWith(`.${question}`))
      .sort((a, b) => badness(b[1]) - badness(a[1]))
      .map(([id]) => Number(id.match(/^pair(\d+)/)[1]));
    const where = pair && item.pairs.length > 1 ? ` (pair ${pair})` : "";
    finish(pass ? "Jev would pass this" : `Jev isn't sure: ${doubt}${where}`, {
      verdict: pass ? "pass" : "unsure",
      score: r.bad,
      cutoff: PASS_BELOW,
      worst: { question, ...(pair && { pair }) },
      answers: r.answers, // probability of "yes", averaged over the calls
      calls: CALLS,
      tokens: r.tokens,
      model: r.model,
    });
  } catch (error) {
    unavailable(String(error?.message ?? error).split("\n")[0].slice(0, 200));
  } finally {
    clearTimeout(timer);
    await scorer?.close();
  }
}

// ---------- summary ----------

// `dataset/` is gitignored and lives in the main checkout. In a workspace,
// `.git` is a file that points back to it.
function mainCheckout() {
  const git = join(ROOT, ".git");
  if (!existsSync(git) || statSync(git).isDirectory()) return ROOT;
  return resolve(ROOT, readFileSync(git, "utf8").replace(/^gitdir:\s*/, "").trim(), "../../..");
}

const read = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim() : "");

function summary(dataset) {
  const rows = [];
  const skipped = [];
  const seen = new Set();
  const unchecked = [];
  let first; // the first session with a check: the trial's start
  const folders = (dir, pattern) =>
    readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory() && pattern.test(e.name))
      .map((e) => e.name)
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

  for (const session of folders(dataset, /./)) {
    const root = join(dataset, session);
    // Rejected ones first: a session that ships nothing keeps its last candidate
    // at the root too, and it counts once.
    for (const name of [...folders(root, /^rejected-\d+$/), "."]) {
      const dir = join(root, name);
      const id = name === "." ? session : `${session}/${name}`;
      if (!existsSync(join(dir, "jev.json"))) {
        if (["approve", "deny"].includes(read(join(dir, "label.txt")))) unchecked.push({ id, session });
        continue;
      }
      first ??= session;
      try {
        const jev = JSON.parse(readFileSync(join(dir, "jev.json"), "utf8"));
        const label = read(join(dir, "label.txt"));
        if (jev.verdict === "unavailable") skipped.push(`${id}: unavailable (${jev.reason})`);
        else if (jev.hash !== hashOf(dir, readCandidate(dir))) skipped.push(`${id}: stale, the rule or images changed after the check`);
        else if (label !== "approve" && label !== "deny") skipped.push(`${id}: not labelled yet`);
        else if (!seen.has(`${session} ${jev.hash}`)) {
          seen.add(`${session} ${jev.hash}`);
          rows.push({ id, label, ...jev });
        }
      } catch (error) {
        skipped.push(`${id}: cannot be read (${String(error.message).split("\n")[0]})`);
      }
    }
  }

  // Older sessions never had a check, so only later ones are named.
  const missed = unchecked.filter((u) => first && u.session >= first);
  skipped.push(...missed.map((u) => `${u.id}: no check recorded`));

  const count = (verdict, label) => rows.filter((r) => r.verdict === verdict && r.label === label).length;
  const bad = rows.filter((r) => r.verdict === "pass" && r.label === "deny");
  return [
    "| candidate | verdict | label | score |",
    "|---|---|---|---|",
    ...rows.map((r) => `| ${r.id} | ${r.verdict} | ${r.label} | ${r.score.toFixed(3)} |`),
    "",
    `${rows.length} labelled candidates.`,
    `${unchecked.length} labelled candidates have no check recorded, ${missed.length} of them since the first checked session.`,
    "| | approve | deny |",
    "|---|---|---|",
    `| Jev would pass | ${count("pass", "approve")} | ${count("pass", "deny")} |`,
    `| Jev isn't sure | ${count("unsure", "approve")} | ${count("unsure", "deny")} |`,
    "",
    bad.length ? `Bad rules Jev would have passed: ${bad.map((r) => r.id).join(", ")}` : "Bad rules Jev would have passed: none",
    ...(skipped.length ? ["", "Not counted:", ...skipped.map((s) => `- ${s}`)] : []),
  ].join("\n");
}

if (opt.summary) {
  console.log(summary(resolve(opt.dataset ?? join(mainCheckout(), "dataset"))));
} else if (positionals.length === 1) {
  await check(resolve(positionals[0]));
} else {
  console.error("usage: jev-check.mjs <item folder> [--env-file <file>] | --summary [--dataset <dir>]");
  process.exit(2);
}
