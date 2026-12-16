import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { baselineGate } from '../mutation/io.mjs';
import { base as strykerBase } from '../../stryker.base.mjs';

const TEST_DIR = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(TEST_DIR, '../../..');

// Indentation-aware extractor for workflow YAML blocks without external dependencies.
function parseTopLevelSections(yamlText) {
  const lines = yamlText.split(/\r?\n/);
  const sections = {};
  let current = null;
  for (const line of lines) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const match = /^([a-zA-Z0-9_-]+):(?:\s*(.*))?$/.exec(line);
    if (match) {
      current = match[1];
      sections[current] = [];
      if (match[2]) sections[current].push(`  ${match[2]}`);
    } else if (current) {
      sections[current].push(line);
    }
  }
  return sections;
}

function parseSecondLevelBlocks(sectionLines) {
  const blocks = {};
  const order = [];
  let current = null;
  for (const line of sectionLines) {
    if (/^\s*#/.test(line) || !line.trim()) continue;
    const match = /^ {2}([a-zA-Z0-9_-]+):(?:\s*(.*))?$/.exec(line);
    if (match) {
      current = match[1];
      order.push(current);
      blocks[current] = [];
      if (match[2]) blocks[current].push(`    ${match[2]}`);
    } else if (current) {
      blocks[current].push(line);
    }
  }
  return { order, blocks };
}

function getScalarField(lines, key, indent = 4) {
  const prefix = ' '.repeat(indent) + `${key}:`;
  for (const line of lines) {
    if (line.startsWith(prefix)) {
      return line.slice(prefix.length).trim();
    }
  }
  return undefined;
}

async function withEnvAsync(overrides, fn) {
  const previous = new Map();
  for (const [key, value] of Object.entries(overrides)) {
    previous.set(key, Object.hasOwn(process.env, key) ? process.env[key] : undefined);
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await fn();
  } finally {
    for (const [key, value] of previous.entries()) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

describe('Part 1D — Workflow path filter, job topology, timeout bounds, README docs, and baselineGate path-filter agreement', () => {
  it('asserts keeper-mutation.yml pull_request paths filter is exactly keeper/js/** and job topology is plan -> shards -> aggregate (keeper-mutation-aggregate, if: always(), timeout-minutes < 360)', () => {
    const workflowText = readFileSync(
      resolve(REPO_ROOT, '.github/workflows/keeper-mutation.yml'),
      'utf8',
    );
    const sections = parseTopLevelSections(workflowText);
    assert.ok(sections.on, 'Missing on: section');
    assert.ok(sections.jobs, 'Missing jobs: section');

    const onBlocks = parseSecondLevelBlocks(sections.on);
    assert.deepEqual(onBlocks.order, ['pull_request']);
    const prTriggerLines = onBlocks.blocks.pull_request;
    assert.equal(getScalarField(prTriggerLines, 'branches', 4), '[main]');
    assert.equal(getScalarField(prTriggerLines, 'paths', 4), "['keeper/js/**']");

    // Ensure no additional path entries exist under pull_request.
    const pathLines = prTriggerLines.filter((l) => l.includes('paths') || l.trim().startsWith('-'));
    assert.deepEqual(pathLines.map((l) => l.trim()), ["paths: ['keeper/js/**']"]);

    const jobBlocks = parseSecondLevelBlocks(sections.jobs);
    assert.deepEqual(jobBlocks.order, ['plan', 'shards', 'aggregate']);

    // Check plan job
    const planLines = jobBlocks.blocks.plan;
    const planTimeout = Number(getScalarField(planLines, 'timeout-minutes', 4));
    assert.ok(Number.isInteger(planTimeout) && planTimeout > 0 && planTimeout < 360);
    assert.ok(planLines.some((l) => l.includes('node keeper/scripts/mutation/cli.mjs plan-changed')));

    // Check shards matrix job
    const shardLines = jobBlocks.blocks.shards;
    assert.equal(getScalarField(shardLines, 'needs', 4), 'plan');
    const shardTimeout = Number(getScalarField(shardLines, 'timeout-minutes', 4));
    assert.equal(shardTimeout, 120);
    assert.ok(shardTimeout < 360, 'Shard timeout-minutes must be strictly below 360');
    assert.equal(getScalarField(shardLines, 'fail-fast', 6), 'false');
    assert.equal(
      getScalarField(shardLines, 'matrix', 6),
      '${{ fromJSON(needs.plan.outputs.matrix) }}',
    );
    assert.ok(shardLines.some((l) => l.includes('npm run test:mutation:changed')));

    // Check aggregate job
    const aggLines = jobBlocks.blocks.aggregate;
    assert.equal(getScalarField(aggLines, 'name', 4), 'keeper-mutation-aggregate');
    assert.equal(getScalarField(aggLines, 'if', 4), 'always()');
    assert.equal(getScalarField(aggLines, 'needs', 4), '[plan, shards]');
    const aggTimeout = Number(getScalarField(aggLines, 'timeout-minutes', 4));
    assert.ok(Number.isInteger(aggTimeout) && aggTimeout > 0 && aggTimeout < 360);
    assert.ok(aggLines.some((l) => l.includes('node keeper/scripts/mutation/cli.mjs aggregate')));
  });

  it('asserts keeper-mutation-baseline.yml shards also stay below 360 minutes and ci.yml replaced old unfiltered keeper-mutation job with keeper-mutation-baseline-gate', () => {
    const baselineText = readFileSync(
      resolve(REPO_ROOT, '.github/workflows/keeper-mutation-baseline.yml'),
      'utf8',
    );
    const baselineSections = parseTopLevelSections(baselineText);
    const baselineJobs = parseSecondLevelBlocks(baselineSections.jobs);
    assert.deepEqual(baselineJobs.order, ['plan', 'shards', 'aggregate', 'blocking-issue']);
    for (const jobName of baselineJobs.order) {
      const timeout = Number(getScalarField(baselineJobs.blocks[jobName], 'timeout-minutes', 4));
      assert.ok(
        Number.isInteger(timeout) && timeout > 0 && timeout < 360,
        `Baseline job ${jobName} timeout ${timeout} must be < 360`,
      );
    }

    const ciText = readFileSync(resolve(REPO_ROOT, '.github/workflows/ci.yml'), 'utf8');
    const ciSections = parseTopLevelSections(ciText);
    const ciJobs = parseSecondLevelBlocks(ciSections.jobs);
    assert.equal(ciJobs.order.includes('keeper-mutation'), false, 'Old unfiltered keeper-mutation job must not exist in ci.yml');
    assert.deepEqual(ciJobs.order, [
      'late-edition',
      'keeper',
      'validate',
      'keeper-mutation-baseline-gate',
    ]);
    assert.ok(ciJobs.blocks.keeper.some((l) => l.includes('npm run test:gate')));
    assert.equal(
      getScalarField(ciJobs.blocks['keeper-mutation-baseline-gate'], 'if', 4),
      "github.event_name == 'pull_request'",
    );
    assert.ok(
      ciJobs.blocks['keeper-mutation-baseline-gate'].some((l) =>
        l.includes('node keeper/scripts/mutation/cli.mjs baseline-gate'),
      ),
    );
  });

  it('asserts keeper/README.md documents the path filter and gate invariants and stryker.base.mjs preserves settings', () => {
    const readme = readFileSync(resolve(REPO_ROOT, 'keeper/README.md'), 'utf8');
    const gateHeadingIdx = readme.indexOf('## Mutation gate');
    assert.notEqual(gateHeadingIdx, -1, 'keeper/README.md must contain ## Mutation gate section');
    const gateSection = readme.slice(gateHeadingIdx);

    assert.match(gateSection, /paths:\s*\['keeper\/js\/\*\*'\]/);
    assert.match(gateSection, /\.github\/workflows\/keeper-mutation\.yml/);
    assert.match(gateSection, /`\^js\\\/.\+\\\.js\$`/);
    assert.match(gateSection, /--diff-filter=ACMR/);
    assert.match(gateSection, /keeper-mutation-aggregate/);
    assert.match(gateSection, /keeper-mutation-baseline-gate/);
    assert.match(gateSection, /keeper-mutation-baseline-blocking/);
    assert.match(gateSection, /npm run test:gate/);

    assert.equal(strykerBase.coverageAnalysis, 'perTest');
    assert.equal(strykerBase.timeoutMS, 60000);
    assert.equal(strykerBase.timeoutFactor, 2);
    assert.equal(strykerBase.dryRunTimeoutMinutes, 30);
    assert.deepEqual(strykerBase.reporters, ['clear-text', 'progress', 'json']);
  });

  it('asserts baselineGate() in-scope detection (keeper/js/ prefix incl. previous_filename) agrees with the workflow path filter across a table of paths using fake GitHub API (node:http on 127.0.0.1)', async (t) => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'agy-gate-tests-path-table-'));
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

    let currentFiles = [];
    let prMutationRunsQueried = false;

    const server = createServer((req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/repos/owner/repo/issues') {
        res.end(JSON.stringify([]));
        return;
      }
      if (url.pathname === '/repos/owner/repo/actions/workflows/keeper-mutation-baseline.yml/runs') {
        res.end(
          JSON.stringify({
            workflow_runs: [
              { id: 1, status: 'completed', conclusion: 'success', created_at: new Date().toISOString() },
            ],
          }),
        );
        return;
      }
      if (url.pathname === '/repos/owner/repo/pulls/145/files') {
        res.end(JSON.stringify(currentFiles));
        return;
      }
      if (url.pathname === '/repos/owner/repo/actions/workflows/keeper-mutation.yml/runs') {
        prMutationRunsQueried = true;
        // Return a completed failed run so in-scope detection is immediately observable without waiting.
        res.end(
          JSON.stringify({
            workflow_runs: [
              {
                id: 900,
                head_sha: 'deadbeef145',
                status: 'completed',
                conclusion: 'failure',
                pull_requests: [{ number: 145 }],
              },
            ],
          }),
        );
        return;
      }
      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Not Found' }));
    });

    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    t.after(() => server.close());
    const { port } = server.address();

    const table = [
      { fileEntry: { filename: 'keeper/js/sim.js' }, expectedInScope: true },
      { fileEntry: { filename: 'keeper/js/sub/nested.js' }, expectedInScope: true },
      { fileEntry: { filename: 'keeper/js/save.js' }, expectedInScope: true },
      { fileEntry: { filename: 'keeper/js/non-js.txt' }, expectedInScope: true },
      {
        fileEntry: { filename: 'keeper/docs/moved.js', previous_filename: 'keeper/js/old.js' },
        expectedInScope: true,
      },
      {
        fileEntry: { filename: 'keeper/js/renamed-in.js', previous_filename: 'keeper/tests/old.js' },
        expectedInScope: true,
      },
      { fileEntry: { filename: 'keeper/jsx/view.js' }, expectedInScope: false },
      { fileEntry: { filename: 'keeper/tests/sim.test.mjs' }, expectedInScope: false },
      { fileEntry: { filename: 'keeper/css/keeper.css' }, expectedInScope: false },
      { fileEntry: { filename: 'keeper/README.md' }, expectedInScope: false },
      { fileEntry: { filename: 'snake/js/game.js' }, expectedInScope: false },
      { fileEntry: { filename: 'js/sim.js' }, expectedInScope: false },
      {
        fileEntry: { filename: 'other/keeper/js/sim.js', previous_filename: 'keeper/css/old.css' },
        expectedInScope: false,
      },
    ];

    const eventPath = join(tmpDir, 'event.json');
    writeFileSync(
      eventPath,
      JSON.stringify({
        pull_request: {
          number: 145,
          changed_files: 1,
          created_at: '2026-10-28T00:00:00Z',
          head: { sha: 'deadbeef145', ref: 'feat/test', repo: { full_name: 'owner/repo' } },
        },
      }),
    );

    await withEnvAsync(
      {
        GITHUB_API_URL: `http://127.0.0.1:${port}`,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_TOKEN: 'test-dummy',
        GITHUB_EVENT_PATH: eventPath,
      },
      async () => {
        for (const { fileEntry, expectedInScope } of table) {
          currentFiles = [fileEntry];
          prMutationRunsQueried = false;
          if (expectedInScope) {
            await assert.rejects(
              () => baselineGate(),
              /^Error: PR mutation workflow failed or was cancelled$/,
              `Expected ${JSON.stringify(fileEntry)} to be treated as in-scope by baselineGate`,
            );
            assert.equal(prMutationRunsQueried, true);
          } else {
            await baselineGate();
            assert.equal(
              prMutationRunsQueried,
              false,
              `Expected ${JSON.stringify(fileEntry)} to be treated as out-of-scope by baselineGate`,
            );
          }
        }
      },
    );
  });
});
