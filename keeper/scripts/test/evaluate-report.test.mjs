import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIN, evaluateReport } from '../mutation/lib.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const KEEPER_ROOT = resolve(TEST_DIR, '../..');
const CLI_PATH = resolve(TEST_DIR, '../mutation/cli.mjs');

function makeReport(statusCounts) {
  const mutants = [];
  let id = 1;
  for (const [status, count] of Object.entries(statusCounts)) {
    for (let i = 0; i < count; i++) {
      mutants.push({
        id: String(id),
        mutatorName: 'ArithmeticOperator',
        replacement: '+',
        location: { start: { line: id, column: 1 }, end: { line: id, column: 2 } },
        status,
      });
      id++;
    }
  }
  return { files: { 'js/sim.js': { mutants } } };
}

// Original score calculation from 3be9c03:keeper/scripts/mutation-changed.mjs
function originalScoreFormula(data) {
  let killed = 0;
  let survived = 0;
  let timeout = 0;
  let noCov = 0;
  for (const info of Object.values(data.files || {})) {
    for (const m of info.mutants || []) {
      if (m.status === 'Killed') killed++;
      else if (m.status === 'Survived') survived++;
      else if (m.status === 'TimedOut') timeout++;
      else if (m.status === 'NoCoverage') noCov++;
    }
  }
  const detected = killed + timeout;
  const total = detected + survived + noCov;
  const score = (100 * detected) / total;
  return { killed, timedOut: timeout, survived, noCoverage: noCov, detected, total, score };
}

describe('Part 1B — Zero mutants fail closed, score formula, and MIN=90 enforcement', () => {
  it('verifies MIN constant is exactly 90', () => {
    assert.equal(MIN, 90);
  });

  it('fails closed on {files:{}}, empty mutants, unscored-only mutants, missing files, invalid JSON, and non-array mutants', () => {
    assert.throws(() => evaluateReport({ files: {} }), /^Error: Zero scored mutants$/);
    assert.throws(
      () => evaluateReport({ files: { 'js/sim.js': { mutants: [] } } }),
      /^Error: Zero scored mutants$/,
    );

    // Reports whose ONLY mutants are CompileError / RuntimeError / Ignored / Pending must fail closed.
    assert.throws(
      () =>
        evaluateReport(
          makeReport({
            CompileError: 3,
            RuntimeError: 2,
            Ignored: 4,
            Pending: 1,
          }),
        ),
      /^Error: Zero scored mutants$/,
    );

    // Missing or invalid report.files
    for (const badReport of [
      null,
      undefined,
      42,
      true,
      {},
      { files: null },
      { files: undefined },
      { files: [] },
      { files: 'js/sim.js' },
      { files: 123 },
    ]) {
      assert.throws(
        () => evaluateReport(badReport),
        /^Error: Missing or invalid report\.files$/,
      );
    }

    // Invalid JSON text
    for (const badJson of ['', '{', '{"files":', 'not-json']) {
      assert.throws(() => evaluateReport(badJson), SyntaxError);
    }

    // Non-array mutants
    for (const badFileEntry of [null, undefined, {}, { mutants: null }, { mutants: {} }, { mutants: 'none' }, { mutants: 123 }]) {
      assert.throws(
        () => evaluateReport({ files: { 'js/sim.js': badFileEntry } }),
        /^Error: Invalid mutants for js\/sim\.js$/,
      );
    }

    // Invalid individual mutant object
    for (const badMutant of [null, undefined, {}, { status: null }, { status: 123 }, 'Killed']) {
      assert.throws(
        () => evaluateReport({ files: { 'js/sim.js': { mutants: [badMutant] } } }),
        /^Error: Invalid mutant$/,
      );
    }

    // Invalid minimum threshold
    const validReport = makeReport({ Killed: 10 });
    for (const badMin of [-1, -0.001, 100.001, 101, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
      assert.throws(() => evaluateReport(validReport, badMin), /^Error: Invalid minimum$/);
    }
  });

  it('computes score identically to the original gate: detected=Killed+TimedOut, total=detected+Survived+NoCoverage, NoCoverage counts against score', () => {
    const distributions = [
      { Killed: 80, TimedOut: 10, Survived: 5, NoCoverage: 5, CompileError: 2, RuntimeError: 1, Ignored: 3, Pending: 1 },
      { Killed: 9, TimedOut: 0, Survived: 0, NoCoverage: 1 },
      { Killed: 8, TimedOut: 0, Survived: 0, NoCoverage: 2 },
      { Killed: 0, TimedOut: 9, Survived: 1, NoCoverage: 0 },
      { Killed: 45, TimedOut: 45, Survived: 9, NoCoverage: 1, Ignored: 10 },
      { Killed: 70, TimedOut: 19, Survived: 0, NoCoverage: 11 },
    ];

    for (const dist of distributions) {
      const reportObj = makeReport(dist);
      const expected = originalScoreFormula(reportObj);
      const actualFromObject = evaluateReport(reportObj);
      const actualFromJson = evaluateReport(JSON.stringify(reportObj));

      assert.deepEqual(actualFromObject, {
        pass: expected.score >= 90,
        min: 90,
        score: expected.score,
        killed: expected.killed,
        timedOut: expected.timedOut,
        survived: expected.survived,
        noCoverage: expected.noCoverage,
        detected: expected.detected,
        total: expected.total,
      });
      assert.deepEqual(actualFromJson, actualFromObject);
    }

    // Specifically verify NoCoverage alone can drop a report below 90% even when Survived is 0.
    const penalizedByNoCoverage = evaluateReport(makeReport({ Killed: 89, NoCoverage: 11 }));
    assert.deepEqual(penalizedByNoCoverage, {
      pass: false,
      min: 90,
      score: 89,
      killed: 89,
      timedOut: 0,
      survived: 0,
      noCoverage: 11,
      detected: 89,
      total: 100,
    });
  });

  it('enforces exact 90.000% pass and 89.99% fail boundary', () => {
    const exact90 = evaluateReport(
      makeReport({ Killed: 8000, TimedOut: 1000, Survived: 500, NoCoverage: 500 }),
    );
    assert.deepEqual(exact90, {
      pass: true,
      min: 90,
      score: 90,
      killed: 8000,
      timedOut: 1000,
      survived: 500,
      noCoverage: 500,
      detected: 9000,
      total: 10000,
    });

    const boundary8999 = evaluateReport(
      makeReport({ Killed: 8000, TimedOut: 999, Survived: 500, NoCoverage: 501 }),
    );
    assert.deepEqual(boundary8999, {
      pass: false,
      min: 90,
      score: 89.99,
      killed: 8000,
      timedOut: 999,
      survived: 500,
      noCoverage: 501,
      detected: 8999,
      total: 10000,
    });
  });

  it('rejects MUTATION_MIN != 90 and out-of-plan shards via cli.mjs subprocess without invoking Stryker', () => {
    const shardConfigPath = resolve(KEEPER_ROOT, 'stryker.shard.ci.mjs');
    assert.equal(existsSync(shardConfigPath), false);

    for (const badMin of ['89', '89.99', '91', '0', '100', 'not-a-number']) {
      const proc = spawnSync(
        process.execPath,
        [CLI_PATH, 'baseline-shard'],
        {
          cwd: KEEPER_ROOT,
          encoding: 'utf8',
          env: {
            ...process.env,
            SHARD_ID: 'shard-1',
            SHARD_FILE: 'js/audio.js',
            MUTATION_MIN: badMin,
          },
        },
      );
      assert.equal(proc.status, 1, `Expected exit 1 for MUTATION_MIN=${badMin}`);
      assert.match(proc.stderr, /^mutation-gate: FAIL: MUTATION_MIN must remain 90\n$/);
      assert.equal(existsSync(shardConfigPath), false, 'stryker.shard.ci.mjs must not be written when MUTATION_MIN is rejected');
    }

    // Also verify out-of-plan shard is rejected before touching filesystem or running Stryker.
    const badShardProc = spawnSync(
      process.execPath,
      [CLI_PATH, 'baseline-shard'],
      {
        cwd: KEEPER_ROOT,
        encoding: 'utf8',
        env: {
          ...process.env,
          SHARD_ID: 'shard-99',
          SHARD_FILE: 'js/audio.js',
          MUTATION_MIN: '90',
        },
      },
    );
    assert.equal(badShardProc.status, 1);
    assert.match(badShardProc.stderr, /^mutation-gate: FAIL: Shard is not in the plan\n$/);
    assert.equal(existsSync(shardConfigPath), false);
  });
});
