import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BASELINE_FILES,
  buildBaselinePlan,
  buildDiffScope,
  makeShardMatrix,
} from '../mutation/lib.mjs';
import { changedPlan, emitPlan } from '../mutation/io.mjs';

const GIT_ENV = {
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_NOSYSTEM: '1',
  GIT_TERMINAL_PROMPT: '0',
};

function runGit(cwd, args, extraEnv = {}) {
  const result = spawnSync(
    'git',
    ['-c', 'user.name=Keeper Gate Test', '-c', 'user.email=gate-test@agent.invalid', ...args],
    {
      cwd,
      encoding: 'utf8',
      env: { ...process.env, ...GIT_ENV, ...extraEnv },
    },
  );
  if (result.error || result.status !== 0) {
    throw new Error(`test git ${args[0]} failed: ${result.stderr || result.error || result.status}`);
  }
  return result.stdout.trim();
}

function withEnv(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

// Original scope logic from 3be9c03:keeper/scripts/mutation-changed.mjs:
// const raw = (diff.stdout || '').split(/\n/).map((s) => s.trim()).filter(Boolean);
// const mutate = [...new Set(raw.map((f) => f.replace(/^keeper\//, '')).filter((f) => /^js\/.+\.js$/.test(f)))];
function originalScopeFilter(rawTextOrLines) {
  const raw = ( Array.isArray(rawTextOrLines) ? rawTextOrLines.join('\n') : rawTextOrLines )
    .split(/\n/)
    .map((s) => s.trim())
    .filter(Boolean);
  return [...new Set(raw.map((f) => f.replace(/^keeper\//, '')).filter((f) => /^js\/.+\.js$/.test(f)))].sort();
}

describe('Part 1A — Diff-scope builder (buildDiffScope, makeShardMatrix, buildBaselinePlan, changedPlan)', () => {
  it('filters in-scope vs out-of-scope paths, trims whitespace/CRLF, deduplicates, and sorts', () => {
    const rawInput = [
      '  keeper/js/sim.js  ',
      '',
      '   ',
      'js/audio.js',
      'keeper/js/sub/nested.js',
      'js/sub/deep/leaf.js',
      'keeper/js/sim.js',
      'js/sim.js',
      'keeper/js/types.ts',
      'keeper/js/module.mjs',
      'keeper/js/.js',
      'keeper/js/sim.js.bak',
      'keeper/jsx/component.js',
      'keeper/tests/sim.test.mjs',
      'keeper/css/keeper.css',
      'keeper/index.html',
      'snake/js/game.js',
      'breach/js/main.js',
      'other/keeper/js/sim.js',
      'keeper/keeper/js/sim.js',
    ].join('\r\n');

    const result = buildDiffScope('  0cb180fdeadbeef  ', rawInput);
    assert.deepEqual(result, {
      mergeBase: '0cb180fdeadbeef',
      mutate: [
        'js/audio.js',
        'js/sim.js',
        'js/sub/deep/leaf.js',
        'js/sub/nested.js',
      ],
    });

    const matrix = makeShardMatrix(rawInput);
    assert.deepEqual(matrix, {
      include: [
        { id: 'shard-1', file: 'js/audio.js' },
        { id: 'shard-2', file: 'js/sim.js' },
        { id: 'shard-3', file: 'js/sub/deep/leaf.js' },
        { id: 'shard-4', file: 'js/sub/nested.js' },
      ],
    });
  });

  it('neither widens nor narrows scope versus original 3be9c03 regex ^js\\/.+\\.js$ after stripping keeper/', () => {
    const candidates = [
      'keeper/js/x.js',
      'js/x.js',
      'keeper/js/sub/y.js',
      'js/sub/y.js',
      'keeper/js/a/b/c/d.js',
      'keeper/js/a.min.js',
      'keeper/js/.hidden.js',
      'keeper/js/.js',
      'js/.js',
      'keeper/js/x.ts',
      'keeper/js/x.jsx',
      'keeper/js/x.mjs',
      'keeper/js/x.cjs',
      'keeper/js/x.js.map',
      'keeper/jsx/a.js',
      'jsx/a.js',
      'keeper/tests/a.test.mjs',
      'keeper/tests/a.js',
      'keeper/css/a.css',
      'keeper/scripts/mutation/lib.mjs',
      'keeper/scripts/a.js',
      'snake/js/a.js',
      'space-invaders/js/main.js',
      'a/keeper/js/x.js',
      'keeper/keeper/js/x.js',
      '/keeper/js/x.js',
      './keeper/js/x.js',
      'keeper/js/',
      'js/',
      '  keeper/js/trimmed.js  ',
    ];

    for (const candidate of candidates) {
      const expected = originalScopeFilter([candidate]);
      if (expected.length === 0) {
        assert.throws(
          () => buildDiffScope('abc1234', [candidate]),
          /^Error: Zero mutate targets$/,
          `Expected out-of-scope candidate ${JSON.stringify(candidate)} to be rejected`,
        );
      } else {
        const actual = buildDiffScope('abc1234', [candidate]);
        assert.deepEqual(actual.mutate, expected, `Scope mismatch for ${JSON.stringify(candidate)}`);
      }
    }

    const combined = buildDiffScope('abc1234', candidates.join('\r\n'));
    assert.deepEqual(combined.mutate, originalScopeFilter(candidates));
  });

  it('throws exact errors on missing/blank mergeBase, non-string paths, and zero targets', () => {
    for (const badBase of [undefined, null, '', '   ', '\r\n\t', 123, {}, ['abc']]) {
      assert.throws(
        () => buildDiffScope(badBase, ['keeper/js/sim.js']),
        /^Error: Missing merge base$/,
      );
    }

    for (const badPaths of [
      undefined,
      null,
      123,
      {},
      true,
      [123],
      ['keeper/js/sim.js', null],
      ['keeper/js/sim.js', undefined],
      ['keeper/js/sim.js', {}],
    ]) {
      assert.throws(
        () => buildDiffScope('abc1234', badPaths),
        /^Error: Changed paths must be a string or string array$/,
      );
      assert.throws(
        () => makeShardMatrix(badPaths),
        /^Error: Changed paths must be a string or string array$/,
      );
    }

    for (const emptyScope of [
      '',
      '   \r\n\t  ',
      [],
      ['keeper/js/x.ts', 'keeper/jsx/a.js', 'keeper/tests/a.test.mjs', 'keeper/css/a.css', 'snake/js/a.js'],
    ]) {
      assert.throws(
        () => buildDiffScope('abc1234', emptyScope),
        /^Error: Zero mutate targets$/,
      );
      assert.throws(
        () => makeShardMatrix(emptyScope),
        /^Error: Zero mutate targets$/,
      );
    }
  });

  it('enforces exact fixed baseline partitions in buildBaselinePlan', () => {
    const reversedWithNoise = [
      'keeper/css/keeper.css',
      ...[...BASELINE_FILES].reverse().map((f) => `keeper/${f}`),
      'keeper/js/sim.js',
    ].join('\r\n');
    const plan = buildBaselinePlan(reversedWithNoise);
    assert.equal(plan.include.length, 9);
    assert.deepEqual(
      plan.include,
      BASELINE_FILES.map((file, idx) => ({ id: `shard-${idx + 1}`, file })),
    );

    // Adding a new file (such as js/save.js) without updating BASELINE_FILES must fail closed.
    assert.throws(
      () => buildBaselinePlan([...BASELINE_FILES, 'js/save.js']),
      /^Error: Fixed baseline partitions differ from current scope:/,
    );
    // Missing a tracked file must also fail closed.
    assert.throws(
      () => buildBaselinePlan(BASELINE_FILES.slice(1)),
      /^Error: Fixed baseline partitions differ from current scope:/,
    );
  });

  it('changedPlan() uses the merge base against a local bare-repo origin, excludes post-branch main commits and deletions, and emitPlan() writes GITHUB_OUTPUT', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-gate-tests-git-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const originBare = join(root, 'origin.git');
    const upstreamWork = join(root, 'upstream');
    const prWork = join(root, 'pr-work');

    mkdirSync(originBare, { recursive: true });
    runGit(originBare, ['init', '--bare', '--initial-branch=main']);

    mkdirSync(upstreamWork, { recursive: true });
    runGit(upstreamWork, ['init', '--initial-branch=main']);
    runGit(upstreamWork, ['remote', 'add', 'origin', originBare]);

    mkdirSync(join(upstreamWork, 'keeper/js'), { recursive: true });
    writeFileSync(join(upstreamWork, 'keeper/js/base.js'), 'export const base = 1;\n');
    writeFileSync(join(upstreamWork, 'keeper/js/modify.js'), 'export const m = 1;\n');
    writeFileSync(join(upstreamWork, 'keeper/js/delete-me.js'), 'export const d = 1;\n');
    runGit(upstreamWork, ['add', '.']);
    runGit(upstreamWork, ['commit', '-m', 'initial base on main']);
    const branchPointSha = runGit(upstreamWork, ['rev-parse', 'HEAD']);
    runGit(upstreamWork, ['push', 'origin', 'main']);

    // Clone prWork at branchPointSha and create feature branch Changes.
    runGit(root, ['clone', originBare, prWork]);
    runGit(prWork, ['checkout', '-b', 'feat/test-branch']);

    // Meanwhile, advance main in upstreamWork and push to origin/main AFTER the branch point.
    mkdirSync(join(upstreamWork, 'keeper/js/sub'), { recursive: true });
    writeFileSync(join(upstreamWork, 'keeper/js/main-after-branch.js'), 'export const later = 1;\n');
    writeFileSync(join(upstreamWork, 'keeper/js/sub/main-nested.js'), 'export const laterSub = 1;\n');
    runGit(upstreamWork, ['add', '.']);
    runGit(upstreamWork, ['commit', '-m', 'main commit after branch point']);
    const mainHeadSha = runGit(upstreamWork, ['rev-parse', 'HEAD']);
    runGit(upstreamWork, ['push', 'origin', 'main']);
    assert.notEqual(branchPointSha, mainHeadSha);

    // In prWork: modify one file, add one nested file, delete one file, and touch out-of-scope files.
    mkdirSync(join(prWork, 'keeper/js/sub'), { recursive: true });
    mkdirSync(join(prWork, 'keeper/tests'), { recursive: true });
    mkdirSync(join(prWork, 'snake/js'), { recursive: true });
    writeFileSync(join(prWork, 'keeper/js/modify.js'), 'export const m = 2;\n');
    writeFileSync(join(prWork, 'keeper/js/sub/added.js'), 'export const a = 1;\n');
    rmSync(join(prWork, 'keeper/js/delete-me.js'));
    writeFileSync(join(prWork, 'keeper/tests/a.test.mjs'), 'export {};\n');
    writeFileSync(join(prWork, 'snake/js/other.js'), 'export {};\n');
    runGit(prWork, ['add', '-A']);
    runGit(prWork, ['commit', '-m', 'feature changes with deletion and out-of-scope files']);

    const githubOutputFile = join(root, 'github_output.txt');

    withEnv(
      {
        ...GIT_ENV,
        GIT_DIR: join(prWork, '.git'),
        GIT_WORK_TREE: prWork,
        GITHUB_BASE_REF: 'main',
        GITHUB_OUTPUT: githubOutputFile,
      },
      () => {
        const scope = changedPlan();
        assert.deepEqual(scope, {
          mergeBase: branchPointSha,
          mutate: ['js/modify.js', 'js/sub/added.js'],
        });

        emitPlan('changed');
        const outputText = readFileSync(githubOutputFile, 'utf8');
        assert.equal(
          outputText,
          `matrix=${JSON.stringify({
            include: [
              { id: 'shard-1', file: 'js/modify.js' },
              { id: 'shard-2', file: 'js/sub/added.js' },
            ],
          })}\nexpected=${JSON.stringify(['shard-1', 'shard-2'])}\n`,
        );
      },
    );
  });

  it('changedPlan() fails closed on deletion-only PRs, missing origin, missing base branch, and unrelated history against a local bare-repo origin', (t) => {
    const root = mkdtempSync(join(tmpdir(), 'agy-gate-tests-git-err-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));

    const originBare = join(root, 'origin.git');
    const work = join(root, 'work');

    mkdirSync(originBare, { recursive: true });
    runGit(originBare, ['init', '--bare', '--initial-branch=main']);

    mkdirSync(work, { recursive: true });
    runGit(work, ['init', '--initial-branch=main']);
    runGit(work, ['remote', 'add', 'origin', originBare]);

    mkdirSync(join(work, 'keeper/js'), { recursive: true });
    writeFileSync(join(work, 'keeper/js/only-deleted.js'), 'export const x = 1;\n');
    runGit(work, ['add', '.']);
    runGit(work, ['commit', '-m', 'initial']);
    runGit(work, ['push', 'origin', 'main']);

    // 1. Deletion-only commit on feature branch -> excluded by --diff-filter=ACMR -> Zero mutate targets
    runGit(work, ['checkout', '-b', 'feat/delete-only']);
    rmSync(join(work, 'keeper/js/only-deleted.js'));
    runGit(work, ['add', '-A']);
    runGit(work, ['commit', '-m', 'delete only']);

    withEnv(
      {
        ...GIT_ENV,
        GIT_DIR: join(work, '.git'),
        GIT_WORK_TREE: work,
        GITHUB_BASE_REF: 'main',
      },
      () => {
        assert.throws(() => changedPlan(), /^Error: Zero mutate targets$/);
      },
    );

    // 2. Missing branch on origin -> git fetch fails even though origin/main exists locally
    withEnv(
      {
        ...GIT_ENV,
        GIT_DIR: join(work, '.git'),
        GIT_WORK_TREE: work,
        GITHUB_BASE_REF: 'nonexistent-base-branch',
      },
      () => {
        assert.throws(() => changedPlan(), /^Error: git fetch failed:/);
      },
    );

    // 3. Unrelated history (orphan branch) -> git merge-base fails
    runGit(work, ['checkout', '--orphan', 'unrelated-history']);
    mkdirSync(join(work, 'keeper/js'), { recursive: true });
    writeFileSync(join(work, 'keeper/js/orphan.js'), 'export const o = 1;\n');
    runGit(work, ['add', '.']);
    runGit(work, ['commit', '-m', 'orphan commit']);

    withEnv(
      {
        ...GIT_ENV,
        GIT_DIR: join(work, '.git'),
        GIT_WORK_TREE: work,
        GITHUB_BASE_REF: 'main',
      },
      () => {
        assert.throws(() => changedPlan(), /^Error: git merge-base failed:/);
      },
    );

    // 4. Missing origin remote -> git fetch fails even if refs/remotes/origin/main is cached
    runGit(work, ['remote', 'set-url', 'origin', join(root, 'does-not-exist.git')]);
    withEnv(
      {
        ...GIT_ENV,
        GIT_DIR: join(work, '.git'),
        GIT_WORK_TREE: work,
        GITHUB_BASE_REF: 'main',
      },
      () => {
        assert.throws(() => changedPlan(), /^Error: git fetch failed:/);
      },
    );
  });
});
