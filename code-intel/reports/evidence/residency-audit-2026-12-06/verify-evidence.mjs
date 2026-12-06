import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createHash } from 'node:crypto';
const auditRoot = path.dirname(fileURLToPath(import.meta.url));
const archive = path.resolve(process.argv[2]);
const data = JSON.parse(await readFile(path.join(archive, 'benchmark.json'), 'utf8'));
assert.equal(data.runs.length, 12);
const expected = new Map();
const key = (uri, line, character) => `${path.normalize(fileURLToPath(uri)).toLowerCase()}|${line}|${character}`;
for (const language of ['typescript', 'pyright']) {
  const ext = language === 'typescript' ? 'ts' : 'py';
  const root = path.join(auditRoot, 'fixtures', language, 'references');
  const targets = new Set();
  for (const name of [`lib.${ext}`, ...Array.from({ length: 40 }, (_, i) => `c${String(i).padStart(2, '0')}.${ext}`)]) {
    const text = await readFile(path.join(root, name), 'utf8');
    const uri = pathToFileURL(path.join(root, name)).href;
    for (const [line, value] of text.split('\n').entries()) {
      const character = value.indexOf('shared');
      if (character >= 0) targets.add(key(uri, line, character));
    }
  }
  assert.equal(targets.size, 81);
  expected.set(language, targets);
}
const semanticChecks = [];
for (const run of data.runs) {
  const actual = new Set(run.references.raw.map((loc) => key(loc.uri, loc.range.start.line, loc.range.start.character)));
  const wanted = expected.get(run.language);
  const missing = [...wanted].filter((value) => !actual.has(value));
  const unexpected = [...actual].filter((value) => !wanted.has(value));
  assert.deepEqual(missing, []);
  assert.deepEqual(unexpected, []);
  assert.equal(run.references.wrappedLocationCount, 81);
  assert.equal(run.references.wrappedTruncated, false);
  assert.equal(run.resources.at(-1).serverProcessCount, 0);
  assert.ok(run.lifecycle.samePidAfterSessionClose.every((same) => same === (run.variant === 'after')));
  semanticChecks.push({ language: run.language, variant: run.variant, round: run.round, expected: wanted.size, actual: actual.size, missing: missing.length, unexpected: unexpected.length, truncated: run.references.wrappedTruncated, cleanedServers: true, pidReuseMatchesPolicy: true });
}
const artifacts = JSON.parse(await readFile(path.join(archive, 'artifacts.json'), 'utf8'));
for (const artifact of artifacts) {
  const bytes = await readFile(path.join(archive, artifact.file));
  assert.equal(bytes.length, artifact.bytes);
  assert.equal(createHash('sha256').update(bytes).digest('hex'), artifact.sha256);
}
const unchanged = JSON.parse(await readFile(path.join(archive, 'source-unchanged.json'), 'utf8'));
assert.ok(unchanged.every((file) => file.matchesAudit));
const result = { ok: true, benchmarkRuns: data.runs.length, allReferencesMatchGroundTruth: true, allBenchmarkServersCleaned: true, allRuntimeSourcesUnchanged: true, verifiedArtifacts: artifacts.length, archiveBytes: artifacts.reduce((n, file) => n + file.bytes, 0), semanticChecks };
await writeFile(path.join(archive, 'verification.json'), JSON.stringify(result, null, 2));
console.log(JSON.stringify(result, null, 2));
