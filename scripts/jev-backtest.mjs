#!/usr/bin/env bun
// Backtest TypeSafe's Jev classifier as an automatic check on candidate rules.
// Measurement only. Usage and method: scripts/jev-backtest.md

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { ASKED, ask_, beforesOnly, createScorer, MODEL, no, QUESTIONS, readItem, readMessage, sha, V13, yes, zoomed } from "./jev-score.mjs";

const { values: opt } = parseArgs({
  options: {
    dataset: { type: "string", default: "dataset" },
    out: { type: "string", default: "tmp/jev-backtest" },
    "env-file": { type: "string" },
    model: { type: "string", default: MODEL },
    questions: { type: "string", default: "v13" },
    side: { type: "string", default: "all" }, // all | tune | held
    only: { type: "string" }, // comma-separated item ids (substring match)
    repeats: { type: "string", default: "0" }, // extra repeats on a fixed sample
    calls: { type: "string", default: "1" }, // identical requests averaged per item
    margin: { type: "string", default: "1" }, // pass cutoff = margin x lowest bad score, in the report tables
    summary: { type: "boolean", default: false }, // print the comparison line only
    offline: { type: "boolean", default: false },
  },
});

const PRICE_PER_MTOK = 0.042; // standard rate; see scripts/jev-backtest.md
// No annotated screenshot (toms and npr have a saved HTML page instead).
const NO_ANNOTATION = [
  "1794411438-tvbs-share-promo",
  "1794474316-toms-member-popup",
  "1794474597-npr-newsletter",
  "1796120104-nypost-explore-video",
  "1797424230-carousell-search-ad-slots",
];
// Rejections that were not about what the candidate did to the page.
const NOT_ON_MERIT = ["1793509370-atlantic-gift-banner/rejected-1", "1796506778-hkcards-mid-ad/rejected-1"];
// Rejected for fragile selectors, which screenshots cannot show.
const FRAGILE = ["1792365829-udn-blank/rejected-1", "1793892155-fam-banner/rejected-1"];

// A question set builds one request's questions from the number of pairs and of
// circled screenshots. Ids are not sent to the model. `group` names the check;
// `yesIsBad` says which answer means a problem. An item's badness is its worst.
const CONTEXT =
  "`circled_screenshots` come from the user's own device, with hand-drawn loops around page elements the user wants hidden. " +
  "`pairs` show the same page before and after hiding elements, often cropped and at another screen size. Grey bars at an image edge are padding. ";

const noul = (group, instructions, yesIsBad, criteria) => ({ group, instructions, yesIsBad, criteria });

const QUESTION_SETS = {
  v1: () => ({
    visible: noul("visible", "Is every element that is circled in `circled_screenshots` visible in at least one `before` screenshot of `pairs`?", false),
    gone: noul("gone", "Is every element that is circled in `circled_screenshots` absent from all `after` screenshots of `pairs`?", false),
    collateral: noul("collateral", "Comparing each `before` with its `after` in `pairs`, did any content that is not circled in `circled_screenshots` disappear?", true),
    broken: noul("broken", "Does any `after` screenshot in `pairs` show a broken page, such as a large blank gap, an empty box, or an overlay covering the content?", true),
  }),
  v2: () => ({
    visible: noul("visible", CONTEXT + "Do the `before` screenshots show every element that has a loop around it?", false, {
      true: "Each looped element can be found in some `before` screenshot.",
      false: "At least one looped element is not shown in any `before` screenshot.",
    }),
    leftover: noul("leftover", CONTEXT + "Is any looped element still visible in an `after` screenshot?", true, {
      true: "A looped element, or part of it, can still be seen in an `after` screenshot.",
      false: "None of the looped elements appears in any `after` screenshot.",
    }),
    collateral: noul("collateral", CONTEXT + "Was article text, a headline, a date or site navigation removed between a `before` and its `after`?", true),
    broken: noul("broken", CONTEXT + "Does an `after` screenshot have a popup or overlay that covers the page content?", true),
  }),
  v3: (pairs, circled) => {
    const out = {};
    for (let i = 0; i < pairs; i++) {
      const before = `\`pairs[${i}].before\``;
      const after = `\`pairs[${i}].after\``;
      out[`changed${i}`] = noul("changed", `${CONTEXT}Is something that is visible in ${before} missing from ${after}?`, false);
      out[`target${i}`] = noul("target", `${CONTEXT}Is the element that ${before} shows and ${after} does not show one of the looped elements?`, false);
    }
    for (let j = 0; j < circled; j++) {
      out[`gone${j}`] = noul("gone", `${CONTEXT}Is everything looped in \`circled_screenshots[${j}]\` missing from all \`after\` screenshots?`, false);
    }
    out.leftover = noul("leftover", CONTEXT + "Is any looped element still visible in an `after` screenshot?", true);
    return out;
  },
  // v3 plus v2's overlay check.
  v4: (pairs, circled) => ({ ...QUESTION_SETS.v3(pairs, circled), broken: QUESTION_SETS.v2().broken }),
};

// v5 asks many candidate questions at once. Jev answers each on its own, so
// each can be judged alone from the same responses.
const PROBES = {
  perPair: (before, after) => ({
    wanted: QUESTIONS.wanted(before, after),
    other: ask_("other", `Did the change from ${before} to ${after} remove anything the user did not ask to have removed?`, yes),
    changed: ask_("changed", `Is something that is visible in ${before} missing from ${after}?`, no),
    remnant: QUESTIONS.remnant(before, after),
    covered: ask_("covered", `Does ${after} have a popup or overlay covering the page that ${before} does not have?`, yes),
  }),
  whole: {
    left: ask_("left", "Is anything the user wants removed still visible in an `after` screenshot?", yes),
    all: ask_("all", "Has everything the user wants removed disappeared in the `after` screenshots?", no),
    shown: ask_("shown", "Do the `before` screenshots show everything the user wants removed?", no),
    satisfied: QUESTIONS.satisfied(),
    outcome: {
      group: "outcome",
      type: "choice",
      instructions: ASKED + "Which best describes the change shown in `pairs`?",
      criteria: {
        removed: "Everything the user wanted removed is gone, and the rest of the page is kept.",
        partly: "Some of what the user wanted removed is still on the page.",
        wrong: "Something the user did not ask about was removed.",
        nothing: "Nothing the user wanted removed has changed.",
      },
      bad: (a) => 1 - a.probabilities.removed,
    },
  },
};

// v7 adds other phrasings of the questions that did best.
const MORE = {
  perPair: (before, after) => ({
    ...PROBES.perPair(before, after),
    keep: ask_("keep", `Did ${after} lose anything the user would want to keep, such as article text, a title, a date, a picture or site navigation?`, yes),
    trace: ask_("trace", `Compare ${before} with ${after}, looking closely. Is any trace of the removed thing left behind, such as a label, a line of text, a button, a border or an empty box?`, yes),
    gap: ask_("gap", `Does ${after} have an empty gap or blank box where the removed thing used to be?`, yes),
    clean: ask_("clean", `Was the thing the user asked about removed cleanly and completely between ${before} and ${after}?`, no),
  }),
  whole: {
    ...PROBES.whole,
    missing: ask_("missing", "Is there something the user wants removed that cannot be found in any `before` screenshot?", yes),
    several: ask_("several", "Did the user ask for more than one thing to be removed, with at least one of them still on the page in an `after` screenshot or never shown at all?", yes),
    coverage: {
      group: "coverage",
      type: "choice",
      instructions: ASKED + "How many of the things the user wants removed can be seen in the `before` screenshots?",
      criteria: { all: "All of them.", some: "Some of them, but not all.", none: "None of them." },
      bad: (a) => 1 - a.probabilities.all,
    },
    degree: {
      group: "degree",
      type: "score",
      instructions: ASKED + "How completely did the change do what the user asked?",
      criteria: ["Not at all.", "Only a small part of it.", "Most of it, but something is left or wrong.", "Completely, with nothing left and nothing else harmed."],
      bad: (a) => 1 - a.score / 3,
    },
  },
};

const pick = (object, ...keys) => Object.fromEntries(keys.map((k) => [k, object[k]]));
const PICKED = {
  perPair: (before, after) => pick(MORE.perPair(before, after), "wanted", "other", "remnant", "trace"),
  whole: {
    ...pick(MORE.whole, "shown", "satisfied", "left", "missing", "coverage"),
    unshown: ask_("unshown", "Go through the things the user wants removed one by one. Is one of them shown by none of the `before` screenshots?", yes),
  },
};

// v9 says what a pair is and that empty space can be unwanted, and asks the two
// halves of "satisfied" apart.
const PAIRS_ARE_PARTIAL =
  "What the user wants removed may be an element or an empty area. Each pair may show only one of the requested removals; the others may still be visible in it. ";
const partial = (set) => {
  const note = (q) => ({ ...q, instructions: q.instructions.replace(ASKED, ASKED + PAIRS_ARE_PARTIAL) });
  const all = (o) => Object.fromEntries(Object.entries(o).map(([k, q]) => [k, note(q)]));
  return { perPair: (before, after) => all(set.perPair(before, after)), whole: all(set.whole) };
};
const SPLIT_SATISFIED = {
  perPair: (before, after) => ({
    ...PICKED.perPair(before, after),
    content: ask_("content", `Did useful page content, such as article text, a title, a date, a divider line or navigation, disappear from ${after} together with what the user wanted removed?`, yes),
  }),
  whole: {
    ...PICKED.whole,
    never: ask_("never", "Is there something the user wants removed that does not disappear between `before` and `after` in any pair?", yes),
  },
};

// v10 asks only new questions: other wordings of "satisfied" on the whole item,
// and "is everything there to begin with" from the before shots alone.
const NEW_ONLY = {
  whole: {
    asked: ask_("asked", "Would the user agree that the change removed what they asked for?", no),
    did: ask_("did", "Did the change do what the user asked?", no),
    accept: ask_("accept", "Would the user accept this change as it is, without asking for anything to be fixed?", no),
    again: ask_("again", "Is the user likely to reply that something is still there, was not shown, or should not have been removed?", yes),
  },
  befores: {
    present: beforesOnly("present", "Can every thing the user wants removed be found in `before_screenshots`?", no),
    absent: QUESTIONS.absent(),
  },
};

// v12 asks only new questions, each given just the images it needs: per pair,
// the enlarged crops (the full shots where there is no crop), with or without
// the user's request.
const CROPS = "`areas` show the same parts of a web page before and after a change, enlarged. ";
const cropsOnly = (intro) => (group, instructions) => ({ group, type: "noul", instructions: intro + instructions, bad: yes });
const extra = cropsOnly(
  "A user asked for something to be removed from a web page. `user_screenshots`, and `user_message` if there is one, show what they want removed. " + CROPS,
);
const part = cropsOnly(CROPS + "Something was meant to be removed. ");
const FOCUSED = {
  extra: {
    withRequest: true,
    questions: {
      unasked: extra("unasked", "Was anything removed between `before` and `after` that the user did not ask to have removed?"),
      detail: extra("detail", "Did a line, divider, date, label or piece of text that the user did not ask about disappear between `before` and `after`?"),
    },
  },
  part: {
    withRequest: false,
    questions: {
      partly: part("partly", "Is part of the removed thing still there in `after`?"),
      belongs: part("belongs", "Does `after` still contain a heading, label, button or frame that belonged to what was removed from `before`?"),
    },
  },
};

// A version names its questions and which groups make up the badness.
const VERSIONS = {
  v12: { perPair: () => ({}), whole: {}, focus: FOCUSED, zoom: true, split: true, longContext: true },
  v5: { ...PROBES },
  // v5's questions, plus enlarged crops of what differs.
  v6: zoomed(PROBES),
  v7: { ...zoomed(MORE), longContext: true },
  // The questions that carried their weight, one request per pair plus one for
  // the item as a whole.
  v8: { ...zoomed(PICKED), split: true, longContext: true },
  v9: { ...zoomed(partial(SPLIT_SATISFIED)), split: true, longContext: true },
  v10: { ...zoomed({ perPair: () => ({}), whole: NEW_ONLY.whole }), befores: NEW_ONLY.befores, split: true, longContext: true },
  // v8 plus the before-shots-only request. Its "present" answer is not scored.
  v13: V13,
  v11: {
    ...zoomed(PICKED),
    befores: NEW_ONLY.befores,
    split: true,
    longContext: true,
    score: [...Object.keys(PICKED.perPair("", "")), ...Object.keys(PICKED.whole), "absent"],
  },
};

const legacy = QUESTION_SETS[opt.questions];
const version = VERSIONS[opt.questions];
if (!legacy && !version) throw new Error(`unknown question set ${opt.questions}`);

const datasetDir = resolve(opt.dataset);
const outDir = resolve(opt.out);
mkdirSync(outDir, { recursive: true });
const { prepareItem, derive, score, scoreMean, close } = createScorer({
  version,
  legacy,
  model: opt.model,
  outDir,
  offline: opt.offline,
  envFile: opt["env-file"],
  calls: Number(opt.calls),
});

// ---------- items ----------

// The session list is frozen on first run so that later additions to the
// dataset do not change the numbers.
function sessionList() {
  const manifest = join(outDir, "manifest.json");
  if (existsSync(manifest)) return JSON.parse(readFileSync(manifest, "utf8"));
  const sessions = readdirSync(datasetDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => e.name)
    .sort();
  writeFileSync(manifest, JSON.stringify(sessions, null, 1));
  return sessions;
}

const read = (file) => (existsSync(file) ? readFileSync(file, "utf8").trim() : "");

// The rule and its pair images say whether two folders hold the same candidate.
const candidate = (dir) =>
  sha([read(join(dir, "rule.txt")), ...readItem(dir).pairs.flatMap((p) => [p.before, p.after]).map((f) => sha(readFileSync(f)))].join("\n"));

function loadReal() {
  const items = [];
  for (const session of sessionList()) {
    if (NO_ANNOTATION.includes(session)) continue;
    const root = join(datasetDir, session);
    const rootItem = readItem(root);
    const message = readMessage(root);
    const folders = readdirSync(root).filter((f) => f.startsWith("rejected-")).sort();
    // An unlabelled root is still open. A session that shipped nothing keeps its
    // last, turned-down candidate there: a rejection, unless rejected-N/ has it.
    const label = read(join(root, "label.txt"));
    if (label === "approve") items.push({ id: session, session, kind: "approved", message, ...rootItem });
    else if (label === "deny" && !folders.some((f) => candidate(join(root, f)) === candidate(root))) folders.push(".");
    for (const r of folders) {
      const id = r === "." ? session : `${session}/${r}`;
      if (NOT_ON_MERIT.includes(id)) continue;
      items.push({
        id,
        session,
        message,
        kind: FRAGILE.includes(id) ? "fragile" : "rejected",
        annotations: rootItem.annotations,
        pairs: readItem(join(root, r)).pairs,
      });
    }
  }
  for (const i of items) {
    if (!i.annotations.length || !i.pairs.length) throw new Error(`${i.id}: missing annotation or pair`);
  }
  return items;
}

// Split by session, stratified on whether the session has a real rejection.
function splitSessions(items) {
  const rejected = new Set(items.filter((i) => i.kind === "rejected").map((i) => i.session));
  const all = [...new Set(items.map((i) => i.session))];
  const side = new Map();
  for (const group of [all.filter((s) => rejected.has(s)), all.filter((s) => !rejected.has(s))]) {
    group.sort((a, b) => sha(a).localeCompare(sha(b)));
    const nTune = Math.round(group.length * 0.6);
    group.forEach((s, i) => side.set(s, i < nTune ? "tune" : "held"));
  }
  return side;
}

// Pair names with the viewport words removed, to tell elements apart.
const elementName = (name) => name.toLowerCase().replace(/(desktop|mobile)/g, "").replace(/[-_]+/g, "-").replace(/^-|-$/g, "");

function synthesize(approved) {
  const out = [];
  const ordered = [...approved].sort((a, b) => sha(a.id).localeCompare(sha(b.id)));
  ordered.forEach((item, n) => {
    const make = (type, pairs) => out.push({ ...item, id: `${item.id}#${type}`, kind: type, pairs });
    // Nothing hidden at all.
    make("syn-unchanged", item.pairs.map((p) => ({ ...p, after: p.before })));
    // One of several pairs still shows the page as before.
    if (item.pairs.length > 1) {
      const k = parseInt(sha(item.id).slice(0, 6), 16) % item.pairs.length;
      make("syn-one-unchanged", item.pairs.map((p, i) => (i === k ? { ...p, after: p.before } : p)));
      // One element's pair is missing. Only where the pairs name different elements.
      if (new Set(item.pairs.map((p) => elementName(p.name))).size === item.pairs.length) {
        make("syn-missing-pair", item.pairs.filter((_, i) => i !== k));
      }
    }
    // Screenshots of a different page.
    const donor = ordered[(n + 1) % ordered.length];
    make("syn-other-page", donor.pairs);
    out.at(-1).donor = donor.session;
  });
  return out;
}

// ---------- images ----------

// Harder bad examples: part of what was removed is still there, or one of
// several removed things was left in place. Built from the pixel difference.
async function synthesizeHard(approved) {
  const out = [];
  for (const item of approved) {
    const made = [];
    for (const pair of item.pairs) made.push(await derive(pair));
    for (const [type, name] of [["syn-leftover", "leftover"], ["syn-one-left", "oneLeft"]]) {
      const k = made.findIndex((m) => m[name]);
      if (k < 0) continue;
      out.push({
        ...item,
        id: `${item.id}#${type}`,
        kind: type,
        pairs: item.pairs.map((p, i) => (i === k ? { ...p, after: made[k][name] } : p)),
      });
    }
  }
  return out;
}

async function pool(list, size, fn) {
  const results = new Array(list.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: size }, async () => {
      while (next < list.length) {
        const i = next++;
        results[i] = await fn(list[i]);
      }
    }),
  );
  return results;
}

// ---------- decisions ----------

const decide = (r, lo, hi) => (r.error ? "ask" : r.bad < lo ? "pass" : r.bad > hi ? "reject" : "ask");
// Which bad examples the pass cutoff must catch. syn-missing-pair labels are
// noisier (a remaining pair may already show the element), so it is left out.
const MUST_CATCH = new Set(["rejected", "syn-unchanged", "syn-one-unchanged", "syn-other-page"]);

// Catch first: pass only below the lowest-scoring bad example. Reject only the
// top twentieth of approved ones, so a good rule is seldom turned away.
const REJECT_QUANTILE = 0.95;

// `margin` lowers the pass cutoff below the lowest bad score seen, since the
// next bad rule may score lower than any so far.
function chooseCutoffs(rows, margin = 1) {
  const scored = rows.filter((r) => !r.error);
  const bad = scored.filter((r) => MUST_CATCH.has(r.kind)).map((r) => r.bad);
  const good = scored.filter((r) => r.kind === "approved").map((r) => r.bad).sort((a, b) => a - b);
  const lo = bad.length ? margin * Math.min(...bad) : 0;
  const hi = good.length ? good[Math.floor(REJECT_QUANTILE * (good.length - 1))] : 1;
  return { lo, hi: Math.max(hi, lo) };
}

const KINDS = ["approved", "rejected", "fragile", "syn-unchanged", "syn-one-unchanged", "syn-missing-pair", "syn-other-page", "syn-leftover", "syn-one-left"];

// Cutoffs never come from the session they judge, nor from a synthetic example
// that borrows that session's screenshots.
function leaveOneSessionOut(rows, margin) {
  const decisions = new Map();
  for (const s of new Set(rows.map((r) => r.session))) {
    const c = chooseCutoffs(rows.filter((r) => r.session !== s && r.donor !== s), margin);
    for (const r of rows.filter((r) => r.session === s)) decisions.set(r.id, decide(r, c.lo, c.hi));
  }
  return (r) => decisions.get(r.id);
}

const MARGINS = [1, 0.9, 0.8, 0.7, 0.5];

// What versions are compared by.
function summary(rows) {
  const count = (cv, kind, d) => {
    const of = rows.filter((r) => r.kind === kind);
    return `${of.filter((r) => cv(r) === d).length}/${of.length}`;
  };
  const ok = rows.filter((r) => !r.error);
  const good = ok.filter((r) => r.kind === "approved");
  const auc = (kind) => {
    const bad = ok.filter((r) => r.kind === kind);
    let wins = 0;
    for (const b of bad) for (const g of good) wins += b.bad > g.bad ? 1 : b.bad === g.bad ? 0.5 : 0;
    return (wins / (bad.length * good.length)).toFixed(3);
  };
  const synth = KINDS.filter((k) => k.startsWith("syn-") && rows.some((r) => r.kind === k));
  const out = [
    `SUMMARY ${opt.questions}x${opt.calls}: AUC real ${auc("rejected")}` +
      synth.filter((k) => k === "syn-leftover" || k === "syn-one-left").map((k) => `, ${k.slice(4)} ${auc(k)}`).join(""),
    "| margin | real passed | real rejected | approved passed | approved rejected | synthetic passed |",
    "|---|---|---|---|---|---|",
  ];
  for (const margin of MARGINS) {
    const cv = leaveOneSessionOut(rows, margin);
    const bad = synth.map((k) => `${k.slice(4)} ${count(cv, k, "pass")}`).join(", ");
    out.push(
      `| ${margin} | ${count(cv, "rejected", "pass")} | ${count(cv, "rejected", "reject")} | ${count(cv, "approved", "pass")} | ${count(cv, "approved", "reject")} | ${bad} |`,
    );
  }
  const real = ok.filter((r) => r.kind === "rejected").sort((a, b) => a.bad - b.bad);
  out.push(
    ...real.slice(0, 2).map(
      (r, i) => `${i ? "Next" : "Lowest"} real rejection: ${r.id} at ${r.bad.toFixed(3)}, ${good.filter((g) => g.bad < r.bad).length}/${good.length} approved below it.`,
    ),
  );
  return out.join("\n");
}

function table(rows, decisionOf) {
  const lines = ["| items | n | pass | ask | reject |", "|---|---|---|---|---|"];
  for (const kind of KINDS) {
    const of = rows.filter((r) => r.kind === kind);
    if (!of.length) continue;
    const c = { pass: 0, ask: 0, reject: 0 };
    for (const r of of) c[decisionOf(r)]++;
    lines.push(`| ${kind} | ${of.length} | ${c.pass} | ${c.ask} | ${c.reject} |`);
  }
  return lines.join("\n");
}

function passedList(rows, decisionOf) {
  const passed = rows.filter((r) => ["rejected", "fragile"].includes(r.kind) && decisionOf(r) === "pass");
  if (!passed.length) return "Real rejections passed: none";
  return ["Real rejections passed:", ...passed.map((r) => `- ${r.id} (${fmtParts(r)})`)].join("\n");
}

const fmtParts = (r) => (r.error ? r.error : Object.entries(r.parts).map(([k, v]) => `${k} ${v.toFixed(2)}`).join(", "));
const fmt = (x) => x.toFixed(3);

function report(rows, repeatRows) {
  const out = [`# Jev backtest (${opt.model}, questions ${opt.questions})`];
  const ok = rows.filter((r) => !r.error);
  const tune = rows.filter((r) => r.side === "tune");
  const held = rows.filter((r) => r.side === "held");

  out.push("", "## Score per item kind (badness = worst check, 0 good, 1 bad)", "");
  out.push("| items | n | min | median | max |", "|---|---|---|---|---|");
  for (const kind of KINDS) {
    const s = ok.filter((r) => r.kind === kind).map((r) => r.bad).sort((a, b) => a - b);
    if (s.length) out.push(`| ${kind} | ${s.length} | ${fmt(s[0])} | ${fmt(s[Math.floor(s.length / 2)])} | ${fmt(s.at(-1))} |`);
  }

  out.push("", "## Area under ROC against approved (0.5 = coin toss)", "");
  const groups = Object.keys(ok[0].parts);
  out.push(`| items | badness | ${groups.join(" | ")} |`, `|---|---|${groups.map(() => "---|").join("")}`);
  const good = ok.filter((r) => r.kind === "approved");
  const auc = (bads, f) => {
    let s = 0;
    for (const b of bads) for (const g of good) s += f(b) > f(g) ? 1 : f(b) === f(g) ? 0.5 : 0;
    return (s / (bads.length * good.length)).toFixed(2);
  };
  for (const kind of KINDS.slice(1)) {
    const bads = ok.filter((r) => r.kind === kind);
    if (!bads.length || !good.length) continue;
    const per = groups.map((k) => auc(bads, (r) => r.parts[k]));
    out.push(`| ${kind} | ${auc(bads, (r) => r.bad)} | ${per.join(" | ")} |`);
  }

  if (tune.length && held.length) {
    const { lo, hi } = chooseCutoffs(tune, Number(opt.margin));
    const d = (r) => decide(r, lo, hi);
    out.push("", "## Held-out sessions", "", `Margin ${opt.margin}. Cutoffs chosen on tuning sessions: pass if badness < ${fmt(lo)}, reject if > ${fmt(hi)}.`, "");
    out.push(table(held, d), "", passedList(held, d));

    const cv = leaveOneSessionOut(rows, Number(opt.margin));
    out.push("", "## Cross-validated over all sessions", "", table(rows, cv), "", passedList(rows, cv));
  }

  out.push("", "## Trade-off over all items (pass if below the cutoff, otherwise not passed)", "");
  out.push("| cutoff | real rejections passed | synthetic bad passed | approved passed |", "|---|---|---|---|");
  const count = (f, c) => {
    const of = ok.filter(f);
    return `${of.filter((r) => r.bad < c).length}/${of.length}`;
  };
  for (const c of [0.05, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 0.95]) {
    out.push(`| ${c} | ${count((r) => r.kind === "rejected", c)} | ${count((r) => r.kind.startsWith("syn-"), c)} | ${count((r) => r.kind === "approved", c)} |`);
  }
  out.push("", "| reject above | real rejections rejected | synthetic bad rejected | approved rejected |", "|---|---|---|---|");
  const above = (f, c) => {
    const of = ok.filter(f);
    return `${of.filter((r) => r.bad > c).length}/${of.length}`;
  };
  for (const c of [0.5, 0.7, 0.8, 0.9, 0.95, 0.98]) {
    out.push(`| ${c} | ${above((r) => r.kind === "rejected", c)} | ${above((r) => r.kind.startsWith("syn-"), c)} | ${above((r) => r.kind === "approved", c)} |`);
  }

  out.push("", "## Tokens and cost", "");
  const real = ok.filter((r) => !r.kind.startsWith("syn-"));
  const tokens = real.map((r) => r.tokens).sort((a, b) => a - b);
  const mean = tokens.reduce((a, b) => a + b, 0) / tokens.length;
  out.push(
    `Input tokens per real candidate: min ${tokens[0]}, median ${tokens[Math.floor(tokens.length / 2)]}, mean ${Math.round(mean)}, max ${tokens.at(-1)}.`,
    `Cost per candidate at $${PRICE_PER_MTOK}/Mtok: mean $${((mean * PRICE_PER_MTOK) / 1e6).toFixed(6)}.`,
    `All ${ok.length} scored items: ${ok.reduce((a, r) => a + r.tokens, 0)} tokens.`,
    `Models that answered: ${[...new Set(ok.map((r) => r.model))].join(", ")}.`,
  );
  const failed = rows.filter((r) => r.error);
  if (failed.length) out.push("", "Failed requests (counted as ask):", ...failed.map((r) => `- ${r.id}: ${r.error}`));

  if (repeatRows.length) {
    const { lo, hi } = chooseCutoffs(tune.length ? tune : rows);
    const spreads = [];
    const flips = {};
    for (const runs of repeatRows) {
      const bads = runs.map((r) => r.bad);
      spreads.push(Math.max(...bads) - Math.min(...bads));
      const seen = [...new Set(runs.map((r) => decide(r, lo, hi)))].sort().join(" or ");
      if (seen.includes(" or ")) flips[seen] = (flips[seen] ?? 0) + 1;
    }
    out.push(
      "",
      "## Repeating the same request",
      "",
      `${repeatRows.length} items, ${repeatRows[0].length} calls each. Badness range per item: mean ${fmt(spreads.reduce((a, b) => a + b, 0) / spreads.length)}, max ${fmt(Math.max(...spreads))}. Decision changed on ${Object.values(flips).reduce((a, b) => a + b, 0)} items${Object.entries(flips).map(([k, n]) => `, ${n} between ${k}`).join("")}.`,
    );
  }
  return out.join("\n") + "\n";
}

// ---------- main ----------

const realItems = loadReal();
const side = splitSessions(realItems);
const approved = realItems.filter((i) => i.kind === "approved");
// Synthetic examples borrow only from sessions on their own side.
const synthetic = ["tune", "held"].flatMap((s) => synthesize(approved.filter((i) => side.get(i.session) === s)));
let items = [...realItems, ...synthetic, ...(await synthesizeHard(approved))].map((i) => ({ ...i, side: side.get(i.session) }));
if (opt.side !== "all") items = items.filter((i) => i.side === opt.side);
if (opt.only) items = items.filter((i) => opt.only.split(",").some((s) => i.id.includes(s)));

// Image work shares one browser page, so it runs before the requests.
for (const item of items) await prepareItem(item);
await close();

let done = 0;
const rows = await pool(items, 8, async (item) => {
  const { answers, ...r } = await scoreMean(item);
  if (++done % 50 === 0) console.error(`${done}/${items.length}`);
  return { id: item.id, session: item.session, donor: item.donor, side: item.side, kind: item.kind, ...r };
});

// Repeats: every real rejection plus the same number of approved items.
let repeatRows = [];
const repeats = Number(opt.repeats);
if (repeats > 0) {
  const byHash = (a, b) => sha(a.id).localeCompare(sha(b.id));
  const rejected = items.filter((i) => i.kind === "rejected");
  const sample = [...rejected, ...items.filter((i) => i.kind === "approved").sort(byHash).slice(0, rejected.length)];
  repeatRows = (
    await pool(sample, 4, async (item) => {
      const runs = [];
      for (let n = 0; n <= repeats; n++) runs.push(await score(item, n));
      return runs.map(({ answers, ...r }) => ({ id: item.id, kind: item.kind, ...r }));
    })
  ).filter((runs) => runs.every((r) => !r.error));
}

const tag = `${opt.questions}${opt.calls === "1" ? "" : `x${opt.calls}`}-${opt.side}${opt.only ? "-only" : ""}`;
writeFileSync(join(outDir, `results-${tag}.json`), JSON.stringify(rows, null, 1));
if (repeatRows.length) writeFileSync(join(outDir, `repeats-${tag}.json`), JSON.stringify(repeatRows, null, 1));
if (opt.only) {
  for (const r of rows) console.log(`${r.id} [${r.kind}] tokens ${r.tokens ?? "-"}: ${fmtParts(r)}`);
} else {
  const text = report(rows, repeatRows);
  writeFileSync(join(outDir, `report-${tag}.md`), text);
  console.log(opt.summary ? summary(rows) : text + "\n" + summary(rows));
}
