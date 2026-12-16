import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { evaluateReport, mergeShardReports } from '../mutation/lib.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const MUTATION_DIR = resolve(TEST_DIR, '../mutation');

function makeMutant({
  id = '1',
  mutatorName = 'ConditionalExpression',
  startLine = 10,
  startCol = 4,
  endLine = 10,
  endCol = 16,
  replacement = 'false',
  status = 'Killed',
} = {}) {
  return {
    id,
    mutatorName,
    replacement,
    location: {
      start: { line: startLine, column: startCol },
      end: { line: endLine, column: endCol },
    },
    status,
  };
}

function makeShardReport(file, specs) {
  const mutants = [];
  let line = 1;
  for (const spec of specs) {
    const count = spec.count ?? 1;
    for (let i = 0; i < count; i++) {
      mutants.push(
        makeMutant({
          id: spec.id ?? String(line),
          mutatorName: spec.mutatorName ?? 'ArithmeticOperator',
          startLine: spec.startLine ?? line,
          startCol: spec.startCol ?? 2,
          endLine: spec.endLine ?? line,
          endCol: spec.endCol ?? 8,
          replacement: spec.replacement ?? '-',
          status: spec.status,
        }),
      );
      line++;
    }
  }
  return { files: { [file]: { mutants } } };
}

describe('Part 1C — Shard merge (mergeShardReports and aggregate)', () => {
  it('rejects missing shard, unexpected shard, duplicate shard id, and invalid expectedIds', () => {
    const s1 = makeShardReport('js/audio.js', [{ status: 'Killed', count: 10 }]);
    const s2 = makeShardReport('js/keys.js', [{ status: 'Killed', count: 10 }]);

    // Missing shard
    assert.throws(
      () => mergeShardReports(['shard-1', 'shard-2', 'shard-3'], [{ id: 'shard-1', report: s1 }]),
      /^Error: Missing shards: shard-2, shard-3$/,
    );

    // Unexpected shard
    assert.throws(
      () =>
        mergeShardReports(
          ['shard-1'],
          [
            { id: 'shard-1', report: s1 },
            { id: 'shard-2', report: s2 },
          ],
        ),
      /^Error: Unexpected\/duplicate shard: shard-2$/,
    );

    // Duplicate shard id
    assert.throws(
      () =>
        mergeShardReports(
          ['shard-1', 'shard-2'],
          [
            { id: 'shard-1', report: s1 },
            { id: 'shard-1', report: s2 },
          ],
        ),
      /^Error: Unexpected\/duplicate shard: shard-1$/,
    );

    // Invalid expectedIds or shards container
    for (const [badExpected, badShards] of [
      [null, [{ id: 'shard-1', report: s1 }]],
      [[], [{ id: 'shard-1', report: s1 }]],
      [[''], [{ id: '', report: s1 }]],
      [[123], [{ id: 123, report: s1 }]],
      [['shard-1', 'shard-1'], [{ id: 'shard-1', report: s1 }]],
      [['shard-1'], null],
    ]) {
      assert.throws(
        () => mergeShardReports(badExpected, badShards),
        /^Error: Invalid expected shards$/,
      );
    }
  });

  it('throws on any empty or unscored shard even when other shards are non-empty and passing', () => {
    const validShard = makeShardReport('js/sim.js', [{ status: 'Killed', count: 20 }]);
    const emptyFilesShard = { files: {} };
    const unscoredOnlyShard = makeShardReport('js/audio.js', [
      { status: 'CompileError', count: 2 },
      { status: 'Ignored', count: 3 },
    ]);

    assert.throws(
      () =>
        mergeShardReports(
          ['shard-1', 'shard-2'],
          [
            { id: 'shard-1', report: validShard },
            { id: 'shard-2', report: emptyFilesShard },
          ],
        ),
      /^Error: Zero scored mutants$/,
    );

    assert.throws(
      () =>
        mergeShardReports(
          ['shard-1', 'shard-2'],
          [
            { id: 'shard-1', report: validShard },
            { id: 'shard-2', report: unscoredOnlyShard },
          ],
        ),
      /^Error: Zero scored mutants$/,
    );
  });

  it('rejects duplicate mutant across shards (same file+mutator+location+replacement with different ids), allows same id at different location, and rejects missing location', () => {
    const shardA = {
      files: {
        'js/sim.js': {
          mutants: [
            makeMutant({
              id: 'local-id-1',
              mutatorName: 'EqualityOperator',
              startLine: 42,
              startCol: 8,
              endLine: 42,
              endCol: 13,
              replacement: '!==',
              status: 'Killed',
            }),
          ],
        },
      },
    };
    const shardBDuplicateIdentity = {
      files: {
        'js/sim.js': {
          mutants: [
            makeMutant({
              id: 'completely-different-id-999',
              mutatorName: 'EqualityOperator',
              startLine: 42,
              startCol: 8,
              endLine: 42,
              endCol: 13,
              replacement: '!==',
              status: 'Killed',
            }),
          ],
        },
      },
    };

    assert.throws(
      () =>
        mergeShardReports(
          ['shard-1', 'shard-2'],
          [
            { id: 'shard-1', report: shardA },
            { id: 'shard-2', report: shardBDuplicateIdentity },
          ],
        ),
      /^Error: Duplicate mutant: \["js\/sim\.js","EqualityOperator",42,8,42,13,"!=="\]$/,
    );

    // Same id ("local-id-1") in both shards AND same file, but different location -> NOT a duplicate.
    const shardBDifferentLocation = {
      files: {
        'js/sim.js': {
          mutants: [
            makeMutant({
              id: 'local-id-1',
              mutatorName: 'EqualityOperator',
              startLine: 43,
              startCol: 8,
              endLine: 43,
              endCol: 13,
              replacement: '!==',
              status: 'TimedOut',
            }),
          ],
        },
      },
    };

    const merged = mergeShardReports(
      ['shard-1', 'shard-2'],
      [
        { id: 'shard-1', report: JSON.stringify(shardA) },
        { id: 'shard-2', report: JSON.stringify(shardBDifferentLocation) },
      ],
    );
    assert.deepEqual(merged, {
      pass: true,
      min: 90,
      score: 100,
      killed: 1,
      timedOut: 1,
      survived: 0,
      noCoverage: 0,
      detected: 2,
      total: 2,
      shardIds: ['shard-1', 'shard-2'],
    });

    // Missing or malformed mutant location or mutatorName throws exact error.
    for (const invalidMutant of [
      { id: '1', status: 'Killed', mutatorName: 'Op' },
      { id: '1', status: 'Killed', mutatorName: 'Op', location: null },
      { id: '1', status: 'Killed', mutatorName: 'Op', location: { start: { line: 1, column: 1 } } },
      { id: '1', status: 'Killed', mutatorName: 'Op', location: { end: { line: 1, column: 1 } } },
      {
        id: '1',
        status: 'Killed',
        mutatorName: 'Op',
        location: { start: { line: 1.5, column: 1 }, end: { line: 1, column: 2 } },
      },
      {
        id: '1',
        status: 'Killed',
        mutatorName: 'Op',
        location: { start: { line: 1, column: '1' }, end: { line: 1, column: 2 } },
      },
      {
        id: '1',
        status: 'Killed',
        mutatorName: null,
        location: { start: { line: 1, column: 1 }, end: { line: 1, column: 2 } },
      },
    ]) {
      assert.throws(
        () =>
          mergeShardReports(
            ['shard-1'],
            [{ id: 'shard-1', report: { files: { 'js/sim.js': { mutants: [invalidMutant] } } } }],
          ),
        /^Error: Mutant identity requires mutatorName and start\/end location$/,
      );
    }
  });

  it('computes combined score over pooled union of all shards rather than per-shard or unweighted average', () => {
    // Direction 1: Shard 1 passes alone (10/10 = 100%) and unweighted mean of shard scores passes
    // ((100% + 81%) / 2 = 90.5% >= 90%), yet the pooled union FAILS (91/110 = 82.7272...% < 90%).
    const smallPassingShard = makeShardReport('js/keys.js', [{ status: 'Killed', count: 10 }]);
    const largeFailingShard = makeShardReport('js/sim.js', [
      { status: 'Killed', count: 81 },
      { status: 'Survived', count: 19 },
    ]);

    const evalSmallPass = evaluateReport(smallPassingShard);
    const evalLargeFail = evaluateReport(largeFailingShard);
    assert.equal(evalSmallPass.pass, true);
    assert.equal(evalSmallPass.score, 100);
    assert.equal(evalLargeFail.pass, false);
    assert.equal(evalLargeFail.score, 81);
    assert.equal((evalSmallPass.score + evalLargeFail.score) / 2 >= 90, true);

    const pooledFail = mergeShardReports(
      ['shard-1', 'shard-2'],
      [
        { id: 'shard-1', report: smallPassingShard },
        { id: 'shard-2', report: largeFailingShard },
      ],
    );
    assert.deepEqual(pooledFail, {
      pass: false,
      min: 90,
      score: (100 * 91) / 110,
      killed: 91,
      timedOut: 0,
      survived: 19,
      noCoverage: 0,
      detected: 91,
      total: 110,
      shardIds: ['shard-1', 'shard-2'],
    });

    // Direction 2 (vice versa): Shard 1 fails alone (8/10 = 80%) and unweighted mean of shard scores
    // fails ((80% + 99%) / 2 = 89.5% < 90%), yet the pooled union PASSES (107/110 = 97.2727...% >= 90%).
    const smallFailingShard = makeShardReport('js/keys.js', [
      { status: 'Killed', count: 8 },
      { status: 'NoCoverage', count: 2 },
    ]);
    const largePassingShard = makeShardReport('js/sim.js', [
      { status: 'Killed', count: 90 },
      { status: 'TimedOut', count: 9 },
      { status: 'Survived', count: 1 },
    ]);

    const evalSmallFail = evaluateReport(smallFailingShard);
    const evalLargePass = evaluateReport(largePassingShard);
    assert.equal(evalSmallFail.pass, false);
    assert.equal(evalSmallFail.score, 80);
    assert.equal(evalLargePass.pass, true);
    assert.equal(evalLargePass.score, 99);
    assert.equal((evalSmallFail.score + evalLargePass.score) / 2 < 90, true);

    const pooledPass = mergeShardReports(
      ['shard-1', 'shard-2'],
      [
        { id: 'shard-1', report: smallFailingShard },
        { id: 'shard-2', report: largePassingShard },
      ],
    );
    assert.deepEqual(pooledPass, {
      pass: true,
      min: 90,
      score: (100 * 107) / 110,
      killed: 98,
      timedOut: 9,
      survived: 1,
      noCoverage: 2,
      detected: 107,
      total: 110,
      shardIds: ['shard-1', 'shard-2'],
    });
  });

  it('aggregate() enforces pooled score, artifact filenames, and PLAN_RESULT / SHARDS_RESULT even when shard reports pass', (t) => {
    const tmpRoot = mkdtempSync(join(tmpdir(), 'agy-gate-tests-agg-'));
    t.after(() => rmSync(tmpRoot, { recursive: true, force: true }));

    const keeperDir = join(tmpRoot, 'keeper');
    const scriptsMutationDir = join(keeperDir, 'scripts/mutation');
    const reportsDir = join(keeperDir, 'reports/mutation');
    mkdirSync(scriptsMutationDir, { recursive: true });
    mkdirSync(reportsDir, { recursive: true });
    cpSync(MUTATION_DIR, scriptsMutationDir, { recursive: true });

    const cliCopy = join(scriptsMutationDir, 'cli.mjs');
    const shard1 = makeShardReport('js/audio.js', [{ status: 'Killed', count: 10 }]);
    const shard2 = makeShardReport('js/keys.js', [{ status: 'Killed', count: 10 }]);
    writeFileSync(join(reportsDir, 'shard-1.json'), JSON.stringify(shard1));
    writeFileSync(join(reportsDir, 'shard-2.json'), JSON.stringify(shard2));

    // 1. Both shards pass (100%), but SHARDS_RESULT=failure -> aggregate must still fail.
    const failedJobResult = spawnSync(process.execPath, [cliCopy, 'aggregate'], {
      cwd: keeperDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        EXPECTED_SHARDS: JSON.stringify(['shard-1', 'shard-2']),
        PLAN_RESULT: 'success',
        SHARDS_RESULT: 'failure',
      },
    });
    assert.equal(failedJobResult.status, 1);
    assert.match(
      failedJobResult.stderr,
      /^mutation-gate: FAIL: Plan or shard jobs failed, were skipped, or were cancelled\n$/,
    );

    // 2. Both PLAN_RESULT and SHARDS_RESULT are success -> aggregate passes and prints pooled score JSON.
    const passResult = spawnSync(process.execPath, [cliCopy, 'aggregate'], {
      cwd: keeperDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        EXPECTED_SHARDS: JSON.stringify(['shard-1', 'shard-2']),
        PLAN_RESULT: 'success',
        SHARDS_RESULT: 'success',
      },
    });
    assert.equal(passResult.status, 0);
    assert.deepEqual(JSON.parse(passResult.stdout.trim()), {
      pass: true,
      min: 90,
      score: 100,
      killed: 20,
      timedOut: 0,
      survived: 0,
      noCoverage: 0,
      detected: 20,
      total: 20,
      shardIds: ['shard-1', 'shard-2'],
    });

    // 3. Unexpected non-.json artifact in reports/mutation -> fails closed.
    writeFileSync(join(reportsDir, 'stray.txt'), 'not json');
    const strayResult = spawnSync(process.execPath, [cliCopy, 'aggregate'], {
      cwd: keeperDir,
      encoding: 'utf8',
      env: {
        ...process.env,
        EXPECTED_SHARDS: JSON.stringify(['shard-1', 'shard-2']),
        PLAN_RESULT: 'success',
        SHARDS_RESULT: 'success',
      },
    });
    assert.equal(strayResult.status, 1);
    assert.match(strayResult.stderr, /^mutation-gate: FAIL: Unexpected report artifact: stray\.txt\n$/);
  });
});
