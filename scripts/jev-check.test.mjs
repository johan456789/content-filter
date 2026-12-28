// bun test ./scripts/jev-check.test.mjs   (no request leaves the machine)

import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readMessage } from "./jev-score.mjs";

const SCRIPT = join(import.meta.dir, "jev-check.mjs");
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64");

let tmp;
beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), "jev-check-"));
  // Stands in for TypeSafe: every "yes" has probability STUB_YES, except that
  // each question's good answer is the default. STUB_YES=hang never answers.
  writeFileSync(
    join(tmp, "stub.js"),
    `globalThis.fetch = async (url, { body }) => {
      if (process.env.STUB_YES === "hang") return new Promise(() => {});
      const answers = {};
      for (const id of Object.keys(JSON.parse(body).questions)) {
        const good = /^(wanted|satisfied)/.test(id) ? 0.9 : 0.1;
        answers[id] = { noul: id.startsWith("remnant") ? Number(process.env.STUB_YES ?? good) : good };
      }
      return new Response(JSON.stringify({ answers, usage: { input_tokens: 1 }, model: "stub" }));
    };`,
  );
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

function item(name, files) {
  const dir = join(tmp, "data", name);
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries(files)) writeFileSync(join(dir, file), content);
  return dir;
}

const full = { "input-annotation-1.png": PNG, "output-1-before-x.png": PNG, "output-2-after-x.png": PNG, "rule.txt": "a.com##.x\n" };
const json = (dir) => JSON.parse(readFileSync(join(dir, "jev.json"), "utf8"));

function run(args, env = {}, cache = "cache") {
  const r = Bun.spawnSync(["bun", "--preload", join(tmp, "stub.js"), SCRIPT, ...args, "--out", join(tmp, cache)], {
    env: { ...process.env, TYPESAFE_API_KEY: "test-key", ...env },
  });
  expect(r.exitCode).toBe(0);
  return r.stdout.toString().trim();
}

test("passes a good answer and records it", () => {
  const dir = item("1000000001-good", full);
  expect(run([dir], {}, "c1")).toBe("Jev would pass this");
  expect(json(dir)).toMatchObject({ verdict: "pass", version: "v13", model: "stub", calls: 3 });
  expect(Object.keys(json(dir).answers).sort()).toEqual(["absent", "pair1.remnant", "pair1.wanted", "satisfied"]);
  expect(readFileSync(join(dir, "jev.json"), "utf8")).not.toContain("test-key");
}, 60000);

test("names the worst question otherwise", () => {
  const dir = item("1000000002-bad", full);
  expect(run([dir], { STUB_YES: "0.8" }, "c2")).toBe("Jev isn't sure: part of what was being removed may still be there");
  expect(json(dir).worst).toEqual({ question: "remnant", pair: 1 });
}, 60000);

test("gives up after the time limit", () => {
  const dir = item("1000000003-slow", full);
  expect(run([dir, "--timeout", "3"], { STUB_YES: "hang" }, "c3")).toBe("Jev check unavailable: no answer within 3 seconds");
  expect(json(dir).verdict).toBe("unavailable");
}, 60000);

test("says why when there is no key or nothing from the user", () => {
  const dir = item("1000000004-nokey", full);
  const env = join(tmp, "test.env"); // never the real .env
  expect(run([dir, "--env-file", env], { TYPESAFE_API_KEY: "" })).toBe(`Jev check unavailable: no TYPESAFE_API_KEY in ${env}`);
  const bare = item("1000000005-noshot", { "rule.txt": "a.com##.x\n" });
  expect(run([bare])).toBe("Jev check unavailable: no user screenshot or message");
  expect(json(bare).reason).toBe("no user screenshot or message");
});

test("checks a text-only request from the message alone", () => {
  const { "input-annotation-1.png": _, ...rest } = full;
  const dir = join(tmp, "text-only", "1000000009-text");
  mkdirSync(dir, { recursive: true });
  for (const [file, content] of Object.entries({ ...rest, "prompt.txt": "remove the button\n" })) writeFileSync(join(dir, file), content);
  expect(run([dir], {}, "c6")).toBe("Jev would pass this");
}, 60000);

test("a rejected folder uses the session's screenshot, and the summary compares labels", () => {
  const dir = item("1000000006-session", { ...full, "label.txt": "approve\n" });
  item("1000000000-before-the-trial", { ...full, "label.txt": "approve\n" });
  item("1000000007-missed", { ...full, "label.txt": "deny\n" });
  const { "input-annotation-1.png": _, ...rest } = full;
  const rejected = item("1000000006-session/rejected-1", { ...rest, "rule.txt": "a.com##.y\n", "label.txt": "deny\n" });
  expect(run([dir], {}, "c4")).toBe("Jev would pass this");
  expect(run([rejected], {}, "c4")).toBe("Jev would pass this");
  writeFileSync(join(tmp, "data", "1000000001-good", "label.txt"), "approve\n");
  writeFileSync(join(tmp, "data", "1000000001-good", "rule.txt"), "a.com##.changed\n");

  const text = run(["--summary", "--dataset", join(tmp, "data")]);
  expect(text).toContain("| Jev would pass | 1 | 1 |");
  expect(text).toContain("Bad rules Jev would have passed: 1000000006-session/rejected-1");
  expect(text).toContain("1000000001-good: stale");
  expect(text).toContain("2 labelled candidates have no check recorded, 1 of them since");
  expect(text).toContain("1000000007-missed: no check recorded");
  expect(text).not.toContain("before-the-trial");

  writeFileSync(join(dir, "prompt.txt"), "hide the other thing\n");
  expect(run(["--summary", "--dataset", join(tmp, "data")])).toContain("1000000006-session: stale");
}, 60000);

test("drops whole attachment names, spaces and all, from the instruction", () => {
  const dir = item("1000000008-attached", {
    "prompt.txt": "https://a.com/x Attached file: Screenshot 2026-01-02 at 10.11.12.png (circled box)\nAttached file: My scan (1).avif\nAttached file: image0\nhide it\n",
  });
  expect(readMessage(dir)).toBe("(circled box) hide it");
});

test("the backtest takes labels from the root and counts a denied one once", () => {
  const { "rule.txt": _, ...images } = full;
  const root = { ...full, "label.txt": "deny\n" };
  item("data2/2000000001-shipped-nothing", root);
  item("data2/2000000001-shipped-nothing/rejected-1", { ...images, "rule.txt": "a.com##.earlier\n" });
  item("data2/2000000002-already-closed", root);
  item("data2/2000000002-already-closed/rejected-1", full);
  item("data2/2000000003-same-rule-other-pair", root);
  item("data2/2000000003-same-rule-other-pair/rejected-1", { ...images, "output-2-after-x.png": Buffer.concat([PNG, Buffer.from("x")]), "rule.txt": full["rule.txt"] });
  item("data2/2000000004-still-open", full);

  const args = ["--preload", join(tmp, "stub.js"), join(import.meta.dir, "jev-backtest.mjs")];
  const r = Bun.spawnSync(["bun", ...args, "--dataset", join(tmp, "data", "data2"), "--out", join(tmp, "c5"), "--only", "20000"], {
    env: { ...process.env, TYPESAFE_API_KEY: "test-key" },
  });
  const rows = r.stdout.toString().match(/^\S+ \[\w+\]/gm);
  expect(rows.sort()).toEqual([
    "2000000001-shipped-nothing [rejected]",
    "2000000001-shipped-nothing/rejected-1 [rejected]",
    "2000000002-already-closed/rejected-1 [rejected]",
    "2000000003-same-rule-other-pair [rejected]",
    "2000000003-same-rule-other-pair/rejected-1 [rejected]",
  ]);
}, 60000);
