import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Archive } from "./src/archive.js";

const dir = await fs.mkdtemp(path.join(os.tmpdir(), "webtoolbox-archive-"));
const errors = [];
const a = new Archive(dir, { onError: (err) => errors.push(err.code) });
const today = new Date().toISOString().slice(0, 10);
const current = path.join(dir, `harvest-${today}.jsonl`);
const old = path.join(dir, "harvest-2020-01-01.jsonl");
try {
  assert.equal(await a.init(), true);
  // Local I/O fixture: createWriteStream open failure is emitted, not thrown.
  await fs.mkdir(current);
  a.append([{ id: "will-not-persist" }]);
  await a.close();
  assert.equal(errors.length, 1);
  assert.equal((await a.stats()).files, 0);

  await fs.rmdir(current);
  assert.equal(a.append([{ id: "recovered" }], { batchId: "batch-a" }), 1);
  await a.close();
  const row = JSON.parse(await fs.readFile(current, "utf8"));
  assert.equal(row.entry.id, "recovered");
  assert.equal(row.batchId, "batch-a");

  // Force multiple bounded reads, include multibyte text and a partial final line.
  const fixture = "测试\n".repeat(50_000) + "partial";
  await fs.writeFile(old, fixture);
  const pending = a.stats();
  assert.equal(a.stats(), pending);
  const stats = await pending;
  assert.equal(stats.files, 2);
  assert.equal(stats.lines, 50_001);
  assert.equal(stats.bytes, Buffer.byteLength(fixture) + (await fs.stat(current)).size);
  assert.equal(stats.latest, today);
  assert.deepEqual(await a.stats(), stats);

  await fs.writeFile(old + ".next", "one\ntwo\n");
  await fs.rename(old + ".next", old);
  assert.equal((await a.stats()).lines, 3);
  await fs.rm(old);
  assert.equal((await a.stats()).lines, 1);
} finally {
  await a.close();
  await fs.rm(dir, { recursive: true, force: true });
}
console.log("PASS archive: failure isolation, recovery, flush, streaming counts and cache invalidation");
