// How an item folder is turned into Jev requests and a score. The backtest and
// the check on live candidates share it, so the two cannot drift apart. The
// questions are recorded in scripts/jev-backtest.md.

import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { chromium } from "playwright";
import { analyse } from "./jev-diff.mjs";

export const MODEL = "jev-1.16.0";
const ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const PREP_VERSION = "p1";

export const sha = (x) => createHash("sha256").update(x).digest("hex");

// `dataset/` and `.env` are gitignored and live in the main checkout. In a
// workspace, `.git` is a file that points back to it.
export function mainCheckout() {
  const root = resolve(import.meta.dir, "..");
  const git = join(root, ".git");
  if (!existsSync(git) || statSync(git).isDirectory()) return root;
  return resolve(root, readFileSync(git, "utf8").replace(/^gitdir:\s*/, "").trim(), "../../..");
}

// ---------- questions ----------

// From v5 on, a request holds the user's own message and screenshots, and the
// wording is about what changed. One wording serves every item.
export const ASKED =
  "A user asked for something to be removed from a web page. `user_screenshots`, and `user_message` if there is one, show what they want removed. " +
  "Each entry of `pairs` shows the page before and after a change, possibly cropped and at another screen size. ";

export const yes = (p) => p.noul;
export const no = (p) => 1 - p.noul;
export const ask_ = (group, instructions, bad) => ({ group, type: "noul", instructions: ASKED + instructions, bad });

const ZOOMS =
  "Where `zooms` is present, it enlarges the areas where that pair's two shots differ: the same area before and after. ";
export const zoomed = (set) => {
  const note = (q) => ({ ...q, instructions: q.instructions.replace(ASKED, ASKED + ZOOMS) });
  const all = (o) => Object.fromEntries(Object.entries(o).map(([k, q]) => [k, note(q)]));
  return { perPair: (before, after) => all(set.perPair(before, after)), whole: all(set.whole), zoom: true };
};

const BEFORES =
  "A user asked for something to be removed from a web page. `user_screenshots`, and `user_message` if there is one, show what they want removed. " +
  "`before_screenshots` show parts of the page before any change. ";
export const beforesOnly = (group, instructions, bad) => ({ group, type: "noul", instructions: BEFORES + instructions, bad });
// The questions of v13, the version the live check uses.
export const QUESTIONS = {
  wanted: (before, after) => ask_("wanted", `Look at what ${before} shows and ${after} no longer shows. Is that what the user wanted removed?`, no),
  remnant: (before, after) => ask_("remnant", `Does ${after} still show a part of what was being removed, such as its heading, label, button or empty frame?`, yes),
  satisfied: () => ask_("satisfied", "Would the user agree that the change removed what they asked for and nothing else?", no),
  absent: () => beforesOnly("absent", "Is one of the things the user wants removed missing from all of `before_screenshots`?", yes),
};

export const V13 = {
  ...zoomed({
    perPair: (before, after) => ({ wanted: QUESTIONS.wanted(before, after), remnant: QUESTIONS.remnant(before, after) }),
    whole: { satisfied: QUESTIONS.satisfied() },
  }),
  befores: { absent: QUESTIONS.absent() },
  split: true,
  longContext: true,
};

// ---------- item folders ----------

// An item folder: the user's annotated screenshots and the before/after pairs.
export function readItem(dir) {
  const files = readdirSync(dir).sort();
  const annotations = files.filter((f) => /^input-annotation-.*\.(png|jpe?g|webp)$/i.test(f));
  const pairs = new Map();
  for (const f of files) {
    const m = f.match(/^output-(\d+)-(before|after)-(.*)\.(png|jpe?g)$/i);
    if (!m) continue;
    // before is the odd number, after the following even one
    const key = Math.ceil(Number(m[1]) / 2);
    const pair = pairs.get(key) ?? { name: m[3] };
    pair[m[2]] = join(dir, f);
    pairs.set(key, pair);
  }
  const sorted = [...pairs.entries()].sort((a, b) => a[0] - b[0]).map((e) => e[1]);
  for (const p of sorted) if (!p.before || !p.after) throw new Error(`incomplete pair in ${dir}`);
  return { annotations: annotations.map((f) => join(dir, f)), pairs: sorted };
}

// The user's opening message, without links, mentions or attachment names.
export function readMessage(dir) {
  const file = join(dir, "prompt.txt");
  if (!existsSync(file)) return "";
  return readFileSync(file, "utf8")
    .replace(/https?:\/\/\S+/g, " ")
    // A name may hold anything, so the rest of its line goes, except a closing
    // "(description)".
    .replace(/Attached file:[^\n]*?(?=[ \t]+\([^()\n]*\)[ \t\r]*$|$)/gim, " ")
    .replace(/@\w+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// ---------- scoring ----------

// `version` names the questions; `legacy` is one of the backtest's first ones.
export function createScorer({ version, legacy, model = MODEL, outDir, offline = false, envFile = join(mainCheckout(), ".env"), calls = 1 }) {
  for (const d of ["images", "cache", "derived"]) mkdirSync(join(outDir, d), { recursive: true });

  let browser, page;
  const prepared = new Map();

  // Fit a copy inside Jev's limits (each side 280..1568): downscale, pad with
  // grey, and cut very tall shots into tiles. Depends only on the source pixels.
  async function prepare(path) {
    const bytes = readFileSync(path);
    const key = `${PREP_VERSION}-${sha(bytes).slice(0, 24)}`;
    if (prepared.has(key)) return prepared.get(key);
    const index = join(outDir, "images", `${key}.json`);
    let tiles;
    if (existsSync(index)) {
      tiles = JSON.parse(readFileSync(index, "utf8"));
    } else {
      await openPage();
      const mime = bytes[0] === 0x89 ? "image/png" : bytes[0] === 0xff ? "image/jpeg" : "image/webp";
      const encoded = await page.evaluate(async (src) => {
        const img = await createImageBitmap(await (await fetch(src)).blob());
        const { width: w, height: h } = img;
        const tall = h > 1568 && h / w > 2.6;
        const chunk = tall ? Math.max(1568, Math.round(w * 2.24)) : h;
        const out = [];
        for (let y = 0; y < h; y += chunk) {
          const sh = Math.min(chunk, h - y);
          const scale = Math.min(1, 1568 / w, 1568 / sh);
          const dw = Math.round(w * scale);
          const dh = Math.round(sh * scale);
          const canvas = new OffscreenCanvas(Math.max(280, dw), Math.max(280, dh));
          const ctx = canvas.getContext("2d");
          ctx.fillStyle = "#808080";
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.imageSmoothingQuality = "high";
          ctx.drawImage(img, 0, y, w, sh, 0, 0, dw, dh);
          const buf = new Uint8Array(await (await canvas.convertToBlob({ type: "image/png" })).arrayBuffer());
          let bin = "";
          for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
          out.push(btoa(bin));
        }
        return out;
      }, `data:${mime};base64,${bytes.toString("base64")}`);
      tiles = encoded.map((b64, i) => {
        const name = `${key}-${i}.png`;
        writeFileSync(join(outDir, "images", name), Buffer.from(b64, "base64"));
        return name;
      });
      writeFileSync(index, JSON.stringify(tiles));
    }
    prepared.set(key, tiles);
    return tiles;
  }

  async function openPage() {
    if (browser?.isConnected()) return;
    browser = await chromium.launch();
    page = await browser.newPage();
  }

  // What `analyse` makes of one pair, saved as PNG files so a replay needs no browser.
  const derived = new Map();

  async function derive({ before, after }) {
    const [b, a] = [readFileSync(before), readFileSync(after)];
    const key = `d4-${sha(b).slice(0, 16)}-${sha(a).slice(0, 16)}`;
    if (!derived.has(key)) {
      const index = join(outDir, "derived", `${key}.json`);
      let files;
      if (existsSync(index)) files = JSON.parse(readFileSync(index, "utf8"));
      else {
        await openPage();
        const url = (x) => `data:image/png;base64,${x.toString("base64")}`;
        const made = await page.evaluate(analyse, [url(b), url(a)]);
        files = {};
        for (const [name, b64] of Object.entries(made)) {
          files[name] = `${key}-${name}.png`;
          writeFileSync(join(outDir, "derived", files[name]), Buffer.from(b64, "base64"));
        }
        writeFileSync(index, JSON.stringify(files));
      }
      derived.set(key, Object.fromEntries(Object.entries(files).map(([k, f]) => [k, join(outDir, "derived", f)])));
    }
    return derived.get(key);
  }

  // Image work shares one browser page, so call this for one item at a time and
  // before its requests.
  async function prepareItem(item) {
    for (const path of item.annotations) await prepare(path);
    for (const p of item.pairs) {
      for (const path of [p.before, p.after]) await prepare(path);
      if (version?.zoom) for (const path of Object.values(await derive(p))) await prepare(path);
    }
  }

  // Sent: image pixels, fixed wording and, from v5, the user's opening message.
  // Never notes, labels, folder names or file names.
  // `scope` narrows a split version's request: one pair with the per-pair
  // questions, or all pairs with the whole-item ones.
  async function buildBody(item, scope = {}) {
    const assets = {};
    const add = async (tag, path) => {
      const tiles = await prepare(path);
      const refs = tiles.map((name, t) => {
        const ref = tiles.length > 1 ? `<<${tag}.${t + 1}>>` : `<<${tag}>>`;
        assets[ref] = { type: "image", format: "png", data_base64: readFileSync(join(outDir, "images", name)).toString("base64") };
        return ref;
      });
      return refs.length === 1 ? refs[0] : refs;
    };
    const shots = [];
    for (const [i, path] of item.annotations.entries()) shots.push(await add(`c${i + 1}`, path));
    const pairs = [];
    for (const [i, pair] of item.pairs.entries()) {
      if (scope.pair !== undefined && i !== scope.pair) continue;
      const entry = { before: await add(`b${i + 1}`, pair.before), after: await add(`a${i + 1}`, pair.after) };
      if (version?.zoom) {
        const made = await derive(pair);
        const zooms = [];
        for (let z = 0; z < 3; z++) {
          if (!made[`beforeZoom${z}`]) continue;
          zooms.push({
            before: await add(`bz${i + 1}-${z + 1}`, made[`beforeZoom${z}`]),
            after: await add(`az${i + 1}-${z + 1}`, made[`afterZoom${z}`]),
          });
        }
        if (zooms.length) entry.zooms = zooms;
      }
      pairs.push(entry);
    }

    let state, asked;
    if (legacy) {
      state = { circled_screenshots: shots, pairs };
      asked = Object.fromEntries(
        Object.entries(legacy(item.pairs.length, item.annotations.length)).map(([id, q]) => [
          id,
          { group: q.group, type: "noul", instructions: q.instructions, criteria: q.criteria, bad: q.yesIsBad ? yes : no },
        ]),
      );
    } else {
      const request = { ...(item.message && { user_message: item.message }), user_screenshots: shots };
      if (scope.focus) {
        const { withRequest, questions } = version.focus[scope.focus];
        const [{ before, after, zooms }] = pairs;
        state = { ...(withRequest && request), areas: zooms ?? [{ before, after }] };
        asked = questions;
      } else state = scope.befores ? { ...request, before_screenshots: pairs.map((p) => p.before) } : { ...request, pairs };
      asked ??= {};
      for (let i = 0; i < pairs.length && !scope.whole && !scope.befores && !scope.focus; i++) {
        const own = version.perPair?.(`\`pairs[${i}].before\``, `\`pairs[${i}].after\``) ?? {};
        for (const [id, q] of Object.entries(own)) asked[`${id}${i}`] = q;
      }
      if (scope.focus) {
        // Its questions are already set.
      } else if (scope.befores) Object.assign(asked, version.befores);
      else if (scope.pair === undefined) Object.assign(asked, version.whole);
    }
    const body = {
      model,
      state,
      questions: Object.fromEntries(
        Object.entries(asked).map(([id, { type, instructions, criteria }]) => [id, { type, instructions, criteria }]),
      ),
      assets: scope.befores || scope.focus ? Object.fromEntries(Object.entries(assets).filter(([ref]) => JSON.stringify(state).includes(ref))) : assets,
    };
    // A text-only request has no screenshot for the wording to point at.
    if (!legacy && !shots.length) {
      delete body.state.user_screenshots;
      for (const q of Object.values(body.questions))
        q.instructions = q.instructions.replace("`user_screenshots`, and `user_message` if there is one, show", "`user_message` says");
    }
    return { body, asked };
  }

  let apiKey;
  function loadKey() {
    if (apiKey) return apiKey;
    apiKey = process.env.TYPESAFE_API_KEY;
    if (!apiKey && existsSync(envFile)) {
      const m = readFileSync(envFile, "utf8").match(/^\s*TYPESAFE_API_KEY\s*=\s*["']?([^"'\s#]+)/m);
      apiKey = m?.[1];
    }
    if (!apiKey) throw new Error(`no TYPESAFE_API_KEY in ${envFile}`);
    return apiKey;
  }

  // Returns the raw API answer, from the cache when this exact request was made
  // before. Items with identical requests share one call, so a replay agrees.
  const inFlight = new Map();

  function ask(body, repeat) {
    const text = JSON.stringify(body);
    // The long-context limit is a header, so it is part of the cache key.
    const file = join(outDir, "cache", `${sha(text)}-${repeat}${version?.longContext ? "-long" : ""}.json`);
    if (!inFlight.has(file)) inFlight.set(file, call(text, file));
    return inFlight.get(file);
  }

  async function call(text, file) {
    if (existsSync(file)) return JSON.parse(readFileSync(file, "utf8"));
    if (offline) throw new Error("not in cache (--offline)");
    for (let attempt = 0; ; attempt++) {
      let res;
      try {
        res = await fetch(ENDPOINT, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${loadKey()}`,
            "Content-Type": "application/json",
            "TypeSafe-Danger-Zone-Images": "true",
            ...(version?.longContext && { "TypeSafe-Danger-Zone-Long-Context": "true" }),
          },
          body: text,
        });
      } catch (error) {
        if (attempt >= 6) throw error;
        await new Promise((r) => setTimeout(r, 2 ** attempt * 1000));
        continue;
      }
      if ((res.status === 429 || res.status >= 500) && attempt < 6) {
        const wait = Number(res.headers.get("retry-after")) || 2 ** attempt;
        await new Promise((r) => setTimeout(r, wait * 1000));
        continue;
      }
      const payload = await res.json().catch(() => ({}));
      if (res.ok && !payload.answers) {
        // A body cut off in transit must not be cached as an answer.
        if (attempt < 6) continue;
        throw new Error("response without answers");
      }
      if (!res.ok) {
        const error = { error: res.status, detail: payload.detail };
        // A request over the context limit fails every time, so keep that answer.
        if (res.status === 400) writeFileSync(file, JSON.stringify(error));
        return error;
      }
      writeFileSync(`${file}.tmp`, JSON.stringify(payload));
      renameSync(`${file}.tmp`, file);
      return payload;
    }
  }

  async function score(item, repeat = 0) {
    let scopes = [{}];
    if (version?.split) {
      scopes = Object.keys(version.whole).length ? [{ whole: true }] : [];
      if (version.befores) scopes.push({ befores: true });
      // A version with no per-pair questions sends no per-pair request.
      if (Object.keys(version.perPair("", "")).length) scopes.push(...item.pairs.map((_, pair) => ({ pair })));
      for (const focus of Object.keys(version.focus ?? {})) scopes.push(...item.pairs.map((_, pair) => ({ pair, focus })));
    }
    const parts = {};
    const answers = {};
    let tokens = 0;
    let answeredBy;
    for (const scope of scopes) {
      const { body, asked } = await buildBody(item, scope);
      const res = await ask(body, repeat);
      if (res.error) return { error: `${res.error} ${JSON.stringify(res.detail)}` };
      for (const [id, q] of Object.entries(asked)) {
        const answer = res.answers?.[id] ?? fail(item, id);
        parts[q.group] = Math.max(parts[q.group] ?? 0, q.bad(answer));
        answers[scope.pair === undefined ? id : `pair${scope.pair + 1}.${q.group}`] = answer;
      }
      tokens += res.usage.input_tokens;
      answeredBy = res.model;
    }
    return { parts, answers, bad: combine(parts), tokens, model: answeredBy };
  }

  function fail(item, id) {
    throw new Error(`${item.id}: no answer for question ${id}`);
  }

  // Badness from the groups the version scores (all of them unless it names some).
  function combine(parts) {
    const used = (version?.score ?? Object.keys(parts)).map((g) => parts[g]);
    return version?.mean ? used.reduce((a, b) => a + b, 0) / used.length : Math.max(...used);
  }

  // The mean over `--calls` identical requests, to damp the spread between calls.
  async function scoreMean(item) {
    const runs = await Promise.all(Array.from({ length: Number(calls) }, (_, n) => score(item, n)));
    if (runs.some((r) => r.error)) return runs.find((r) => r.error);
    const parts = Object.fromEntries(
      Object.keys(runs[0].parts).map((g) => [g, runs.reduce((a, r) => a + r.parts[g], 0) / runs.length]),
    );
    // Each question's answer, averaged over the calls (yes/no questions only).
    const answers = Object.fromEntries(
      Object.keys(runs[0].answers).map((id) => [id, runs.reduce((a, r) => a + r.answers[id].noul, 0) / runs.length]),
    );
    return { parts, answers, bad: combine(parts), tokens: runs.reduce((a, r) => a + r.tokens, 0), model: runs[0].model };
  }

  return { prepareItem, derive, score, scoreMean, loadKey, close: () => browser?.close() };
}
