import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import * as fs from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";

const moduleURL = pathToFileURL(process.env.JOURNAL_JS).href;
const { AttemptJournal } = await import(moduleURL);
const key = "1".repeat(64);
const binding = "2".repeat(64);

async function fixture(t) {
  const directory = await fs.mkdtemp(join(tmpdir(), "synthetic-journal-"));
  t.after(() => fs.rm(directory, { recursive: true, force: true }));
  return { directory, journal: new AttemptJournal(directory) };
}

function child(directory, mode) {
  const content = `
    import {AttemptJournal} from ${JSON.stringify(moduleURL)};
    const j = new AttemptJournal(process.argv[1]);
    const k = process.argv[2], b = process.argv[3], m = process.argv[4];
    await j.reserve(k,b);
    if (m==="reserve-crash") process.kill(process.pid,"SIGKILL");
    const winner = await j.claimSubmission(k,b);
    if (m==="claim-crash" && winner) process.kill(process.pid,"SIGKILL");
    console.log(winner);
  `;
  return new Promise((resolve, reject) => {
    const c = spawn(
      process.execPath,
      ["--input-type=module", "-e", content, directory, key, binding, mode],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    let out = "",
      error = "";
    c.stdout.on("data", (b) => (out += b));
    c.stderr.on("data", (b) => (error += b));
    c.on("error", reject);
    c.on("close", (code, signal) => resolve({ out: out.trim(), error, code, signal }));
  });
}

test("crash before barrier can be recovered without replay; post-barrier crash holds", async (t) => {
  const { directory, journal } = await fixture(t);
  assert.equal((await child(directory, "reserve-crash")).signal, "SIGKILL");
  assert.equal(await journal.read(key, binding), "never-submitted");
  assert.equal((await child(directory, "claim-crash")).signal, "SIGKILL");
  assert.equal(await journal.read(key, binding), "submission-uncertain");
  assert.equal(await journal.claimSubmission(key, binding), false);
});

test("concurrent processes publish one submission barrier; partial remains held", async (t) => {
  const { directory, journal } = await fixture(t);
  const results = await Promise.all(Array.from({ length: 6 }, () => child(directory, "race")));
  for (const row of results) assert.equal(row.code, 0, row.error);
  assert.equal(results.filter((row) => row.out === "true").length, 1);
  assert.equal(results.filter((row) => row.out === "false").length, 5);
  assert.equal(await journal.read(key, binding), "submission-uncertain");
  await journal.recordPartial(key, binding);
  const reopened = new AttemptJournal(directory);
  assert.equal(await reopened.read(key, binding), "accepted-incomplete");
  assert.equal(await reopened.claimSubmission(key, binding), false);
});

test("binding drift, invalid IDs, missing prerequisites and linked records are rejected", async (t) => {
  const { directory, journal } = await fixture(t);
  assert.equal(await journal.read(key, binding), "missing");
  await assert.rejects(journal.claimSubmission(key, binding), /missing attempt/);
  await assert.rejects(journal.recordPartial(key, binding), /missing submission/);
  await assert.rejects(journal.reserve("../escape", binding), /invalid journal/);
  await journal.reserve(key, binding);
  await assert.rejects(journal.reserve(key, "3".repeat(64)), /binding mismatch/);
  await fs.symlink(join(directory, key + ".intent"), join(directory, key + ".sending"));
  await assert.rejects(journal.read(key, binding), { code: "ELOOP" });
});
