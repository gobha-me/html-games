import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  BASELINE_MAX_AGE_MS,
  BLOCKING_LABEL,
  baselineGateDecision,
} from '../mutation/lib.mjs';
import { baselineGate, notifyBaselineFailure } from '../mutation/io.mjs';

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

function writeEventFile(dir, prOverrides = {}) {
  const eventPath = join(dir, 'event.json');
  const event =
    prOverrides === null
      ? {}
      : {
          pull_request: {
            number: 145,
            changed_files: 1,
            created_at: '2026-10-28T06:00:00Z',
            head: {
              sha: 'sha145head',
              ref: 'feat/keeper-145',
              repo: { full_name: 'owner/repo' },
            },
            ...prOverrides,
          },
        };
  writeFileSync(eventPath, JSON.stringify(event));
  return eventPath;
}

describe('Part 1E — Baseline blocking path (baselineGateDecision, baselineGate, notifyBaselineFailure)', () => {
  it('evaluates baselineGateDecision across the complete decision table', () => {
    assert.equal(BLOCKING_LABEL, 'keeper-mutation-baseline-blocking');
    assert.equal(BASELINE_MAX_AGE_MS, 8 * 24 * 60 * 60 * 1000);

    const nowIso = '2026-10-28T08:00:00.000Z';
    const nowMs = new Date(nowIso).getTime();
    const freshIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    const exactBoundaryIso = new Date(nowMs - BASELINE_MAX_AGE_MS).toISOString();
    const staleByOneMsIso = new Date(nowMs - BASELINE_MAX_AGE_MS - 1).toISOString();
    const futureByOneMsIso = new Date(nowMs + 1).toISOString();

    const freshSuccessRun = { conclusion: 'success', created_at: freshIso };

    // 1. Single passing case (+ exact 8-day boundary)
    assert.deepEqual(baselineGateDecision([], freshSuccessRun, nowIso), {
      pass: true,
      reasons: [],
    });
    assert.deepEqual(
      baselineGateDecision([], { conclusion: 'success', created_at: exactBoundaryIso }, nowMs),
      { pass: true, reasons: [] },
    );

    // 2. PR-type labelled item and closed issue are ignored
    assert.deepEqual(
      baselineGateDecision(
        [
          { number: 10, state: 'open', pull_request: { url: 'https://api.github.com/pulls/10' } },
          { number: 11, state: 'closed' },
        ],
        freshSuccessRun,
        new Date(nowMs),
      ),
      { pass: true, reasons: [] },
    );

    // 3. No run
    assert.deepEqual(baselineGateDecision([], null, nowIso), {
      pass: false,
      reasons: ['No baseline run'],
    });
    assert.deepEqual(baselineGateDecision([], undefined, nowIso), {
      pass: false,
      reasons: ['No baseline run'],
    });

    // 4. Conclusion failure / cancelled / null (in-progress) / timed_out
    for (const badConclusion of ['failure', 'cancelled', null, undefined, 'timed_out', 'skipped']) {
      assert.deepEqual(
        baselineGateDecision([], { conclusion: badConclusion, created_at: freshIso }, nowIso),
        {
          pass: false,
          reasons: ['Latest baseline did not succeed'],
        },
      );
    }

    // 5. Stale beyond 8 days
    assert.deepEqual(
      baselineGateDecision([], { conclusion: 'success', created_at: staleByOneMsIso }, nowIso),
      {
        pass: false,
        reasons: ['Baseline is stale or has an invalid creation time'],
      },
    );

    // 6. created_at in the future or unparseable
    assert.deepEqual(
      baselineGateDecision([], { conclusion: 'success', created_at: futureByOneMsIso }, nowIso),
      {
        pass: false,
        reasons: ['Baseline is stale or has an invalid creation time'],
      },
    );
    assert.deepEqual(
      baselineGateDecision([], { conclusion: 'success', created_at: 'not-a-timestamp' }, nowIso),
      {
        pass: false,
        reasons: ['Baseline is stale or has an invalid creation time'],
      },
    );

    // 7. Invalid now or maxAgeMs
    assert.deepEqual(baselineGateDecision([], freshSuccessRun, 'invalid-now'), {
      pass: false,
      reasons: ['Invalid clock/max age'],
    });
    assert.deepEqual(baselineGateDecision([], freshSuccessRun, nowIso, 0), {
      pass: false,
      reasons: [
        'Invalid clock/max age',
        'Baseline is stale or has an invalid creation time',
      ],
    });

    // 8. Open blocking issue
    assert.deepEqual(
      baselineGateDecision([{ number: 99, state: 'open' }], freshSuccessRun, nowIso),
      {
        pass: false,
        reasons: [`Open ${BLOCKING_LABEL} issue`],
      },
    );

    // 9. Non-array blockingIssues
    assert.deepEqual(baselineGateDecision(null, freshSuccessRun, nowIso), {
      pass: false,
      reasons: ['Invalid blocking issue response'],
    });
  });

  it('baselineGate() against fake GitHub API (node:http on 127.0.0.1) blocks on open issue, failed/missing/stale baseline, failed PR run, or missing/failed aggregate job, and passes only on full success path', async (t) => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'agy-gate-tests-bg-'));
    t.after(() => rmSync(tmpDir, { recursive: true, force: true }));

    const state = {
      authHeaders: [],
      openIssues: [],
      baselineRuns: [],
      prFiles: [{ filename: 'keeper/js/sim.js' }],
      prMutationRuns: [],
      prMutationJobs: [],
      recheckHook: null,
      baselineCheckCount: 0,
    };

    const server = createServer((req, res) => {
      state.authHeaders.push(req.headers.authorization);
      const url = new URL(req.url, 'http://127.0.0.1');
      res.setHeader('Content-Type', 'application/json');

      if (url.pathname === '/repos/owner/repo/issues') {
        state.baselineCheckCount++;
        if (state.baselineCheckCount === 2 && state.recheckHook) {
          state.recheckHook();
        }
        res.end(JSON.stringify(state.openIssues));
        return;
      }
      if (url.pathname === '/repos/owner/repo/actions/workflows/keeper-mutation-baseline.yml/runs') {
        res.end(JSON.stringify({ workflow_runs: state.baselineRuns }));
        return;
      }
      if (url.pathname === '/repos/owner/repo/pulls/145/files') {
        const page = Number(url.searchParams.get('page') || '1');
        const slice = state.prFiles.slice((page - 1) * 100, page * 100);
        res.end(JSON.stringify(slice));
        return;
      }
      if (url.pathname === '/repos/owner/repo/actions/workflows/keeper-mutation.yml/runs') {
        res.end(JSON.stringify({ workflow_runs: state.prMutationRuns }));
        return;
      }
      if (url.pathname === '/repos/owner/repo/actions/runs/555/jobs') {
        res.end(JSON.stringify({ jobs: state.prMutationJobs }));
        return;
      }

      res.statusCode = 500;
      res.end(JSON.stringify({ secret: 'should-never-be-echoed' }));
    });

    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    t.after(() => server.close());
    const { port } = server.address();

    const freshBaselineRun = () => ({
      id: 101,
      status: 'completed',
      conclusion: 'success',
      created_at: new Date(Date.now() - 60 * 1000).toISOString(),
    });

    const eventPath = writeEventFile(tmpDir);
    const env = {
      GITHUB_API_URL: `http://127.0.0.1:${port}`,
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_TOKEN: 'test-dummy',
      GITHUB_EVENT_PATH: eventPath,
    };

    await withEnvAsync(env, async () => {
      // Case 1: Red on open blocking issue
      state.openIssues = [{ number: 1, state: 'open' }];
      state.baselineRuns = [freshBaselineRun()];
      await assert.rejects(
        () => baselineGate(),
        /^Error: Open keeper-mutation-baseline-blocking issue$/,
      );

      // Case 2: Red on missing baseline run
      state.openIssues = [];
      state.baselineRuns = [];
      await assert.rejects(() => baselineGate(), /^Error: No baseline run$/);

      // Case 3: Red on failed / cancelled / in-progress baseline run
      for (const conclusion of ['failure', 'cancelled', null]) {
        state.baselineRuns = [{ ...freshBaselineRun(), conclusion }];
        await assert.rejects(() => baselineGate(), /^Error: Latest baseline did not succeed$/);
      }

      // Case 4: Red on stale baseline run (> 8 days old)
      state.baselineRuns = [
        {
          ...freshBaselineRun(),
          created_at: new Date(Date.now() - BASELINE_MAX_AGE_MS - 60_000).toISOString(),
        },
      ];
      await assert.rejects(
        () => baselineGate(),
        /^Error: Baseline is stale or has an invalid creation time$/,
      );

      // Case 5: Red when PR changed_files count does not match returned file list
      state.baselineRuns = [freshBaselineRun()];
      writeEventFile(tmpDir, { changed_files: 2 });
      await assert.rejects(() => baselineGate(), /^Error: PR changed-file list is incomplete$/);

      // Case 6: Red when event is not a pull_request
      writeEventFile(tmpDir, null);
      await assert.rejects(
        () => baselineGate(),
        /^Error: Baseline merge gate requires a pull_request event$/,
      );
      writeEventFile(tmpDir, { changed_files: 1 });

      // Case 7: Red when in-scope PR's keeper-mutation workflow concluded failure or cancelled
      for (const conclusion of ['failure', 'cancelled']) {
        state.prMutationRuns = [
          {
            id: 555,
            head_sha: 'sha145head',
            status: 'completed',
            conclusion,
            pull_requests: [{ number: 145 }],
          },
        ];
        await assert.rejects(
          () => baselineGate(),
          /^Error: PR mutation workflow failed or was cancelled$/,
        );
      }

      // Case 8: Red when PR's keeper-mutation workflow succeeded, but keeper-mutation-aggregate job is missing or unsuccessful
      state.prMutationRuns = [
        {
          id: 555,
          head_sha: 'sha145head',
          status: 'completed',
          conclusion: 'success',
          pull_requests: [{ number: 145 }],
        },
      ];
      state.prMutationJobs = [{ name: 'plan', conclusion: 'success' }];
      await assert.rejects(
        () => baselineGate(),
        /^Error: Missing or unsuccessful PR mutation aggregate$/,
      );

      state.prMutationJobs = [
        { name: 'keeper-mutation-aggregate', conclusion: 'failure' },
      ];
      await assert.rejects(
        () => baselineGate(),
        /^Error: Missing or unsuccessful PR mutation aggregate$/,
      );

      // Case 9: Red when baseline turns red before the post-PR-check re-verification
      state.prMutationJobs = [
        { name: 'keeper-mutation-aggregate', conclusion: 'success' },
      ];
      state.baselineCheckCount = 0;
      state.recheckHook = () => {
        state.openIssues = [{ number: 88, state: 'open' }];
      };
      await assert.rejects(
        () => baselineGate(),
        /^Error: Open keeper-mutation-baseline-blocking issue$/,
      );
      state.recheckHook = null;
      state.openIssues = [];

      // Case 10: Green on full success path (including fallback fork/branch run matching and pagination > 100 files)
      const paginatedFiles = Array.from({ length: 105 }, (_, i) => ({
        filename: i === 104 ? 'keeper/js/sim.js' : `keeper/tests/t${i}.test.mjs`,
      }));
      state.prFiles = paginatedFiles;
      writeEventFile(tmpDir, { changed_files: 105 });
      state.prMutationRuns = [
        {
          id: 555,
          head_sha: 'sha145head',
          status: 'completed',
          conclusion: 'success',
          pull_requests: [],
          head_repository: { full_name: 'owner/repo' },
          head_branch: 'feat/keeper-145',
          created_at: '2026-10-28T07:00:00Z',
        },
      ];
      state.prMutationJobs = [
        { name: 'plan', conclusion: 'success' },
        { name: 'keeper-mutation-aggregate', conclusion: 'success' },
      ];

      await baselineGate();
      assert.ok(state.authHeaders.every((h) => h === 'Bearer test-dummy'));
    });
  });

  it('notifyBaselineFailure() against fake GitHub API (node:http on 127.0.0.1) creates label when absent, opens one blocking issue, and comments when one is already open', async (t) => {
    const state = {
      openIssues: [],
      labelExists: false,
      createdLabels: [],
      createdIssues: [],
      createdComments: [],
    };

    const server = createServer(async (req, res) => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const chunks = [];
      for await (const chunk of req) chunks.push(chunk);
      const bodyText = Buffer.concat(chunks).toString('utf8');
      const body = bodyText ? JSON.parse(bodyText) : null;

      res.setHeader('Content-Type', 'application/json');

      if (req.method === 'GET' && url.pathname === '/repos/owner/repo/issues') {
        res.end(JSON.stringify(state.openIssues));
        return;
      }
      if (
        req.method === 'GET' &&
        url.pathname === `/repos/owner/repo/labels/${BLOCKING_LABEL}`
      ) {
        if (!state.labelExists) {
          res.statusCode = 404;
          res.end(JSON.stringify({ message: 'Not Found' }));
          return;
        }
        res.end(JSON.stringify({ name: BLOCKING_LABEL, color: 'b60205' }));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/repos/owner/repo/labels') {
        state.createdLabels.push(body);
        state.labelExists = true;
        res.statusCode = 201;
        res.end(JSON.stringify(body));
        return;
      }
      if (req.method === 'POST' && url.pathname === '/repos/owner/repo/issues') {
        const issue = { number: 40 + state.createdIssues.length + 1, state: 'open', ...body };
        state.createdIssues.push(issue);
        state.openIssues.push(issue);
        res.statusCode = 201;
        res.end(JSON.stringify(issue));
        return;
      }
      const commentMatch = /^\/repos\/owner\/repo\/issues\/(\d+)\/comments$/.exec(url.pathname);
      if (req.method === 'POST' && commentMatch) {
        const entry = { issueNumber: Number(commentMatch[1]), body: body.body };
        state.createdComments.push(entry);
        res.statusCode = 201;
        res.end(JSON.stringify(entry));
        return;
      }

      res.statusCode = 404;
      res.end(JSON.stringify({ message: 'Unexpected route' }));
    });

    await new Promise((resolveListen) => server.listen(0, '127.0.0.1', resolveListen));
    t.after(() => server.close());
    const { port } = server.address();

    const env = {
      GITHUB_API_URL: `http://127.0.0.1:${port}`,
      GITHUB_SERVER_URL: 'https://github.com',
      GITHUB_REPOSITORY: 'owner/repo',
      GITHUB_RUN_ID: '777888',
      GITHUB_TOKEN: 'test-dummy',
    };

    await withEnvAsync(env, async () => {
      // 1. First failure: only a labelled PR exists (ignored), label is absent (404) -> creates label and opens issue #41.
      state.openIssues = [{ number: 12, state: 'open', pull_request: {} }];
      await notifyBaselineFailure();

      assert.deepEqual(state.createdLabels, [{ name: BLOCKING_LABEL, color: 'b60205' }]);
      assert.equal(state.createdIssues.length, 1);
      assert.equal(state.createdIssues[0].title, 'Keeper mutation baseline is blocking merges');
      assert.deepEqual(state.createdIssues[0].labels, [BLOCKING_LABEL]);
      assert.match(
        state.createdIssues[0].body,
        /https:\/\/github\.com\/owner\/repo\/actions\/runs\/777888/,
      );
      assert.equal(state.createdComments.length, 0);

      // 2. Second failure while issue #41 is still open -> comments on #41, does NOT create a second issue or label.
      await notifyBaselineFailure();
      assert.equal(state.createdLabels.length, 1);
      assert.equal(state.createdIssues.length, 1);
      assert.equal(state.createdComments.length, 1);
      assert.equal(state.createdComments[0].issueNumber, 41);
      assert.match(
        state.createdComments[0].body,
        /https:\/\/github\.com\/owner\/repo\/actions\/runs\/777888/,
      );

      // 3. If issue is closed and label already exists -> opens one new issue without recreating label.
      state.openIssues = [];
      await notifyBaselineFailure();
      assert.equal(state.createdLabels.length, 1);
      assert.equal(state.createdIssues.length, 2);
      assert.equal(state.createdComments.length, 1);
    });
  });
});
