// Side effects live here; gate decisions and report arithmetic live in lib.mjs.
import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  MIN, BLOCKING_LABEL, buildDiffScope, makeShardMatrix, buildBaselinePlan,
  evaluateReport, mergeShardReports, baselineGateDecision,
} from './lib.mjs';

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const REPO = resolve(ROOT, '..');

function git(args) {
  const result = spawnSync('git', args, { cwd: REPO, encoding: 'utf8' });
  if (result.error || result.status !== 0) throw new Error(`git ${args[0]} failed: ${result.stderr || result.error || result.status}`);
  return result.stdout.trim();
}

export function changedPlan() {
  const base = process.env.GITHUB_BASE_REF || 'main';
  // A failed fetch/merge-base/diff is fatal, even if a cached ref exists.
  git(['fetch', '--no-tags', 'origin', `refs/heads/${base}:refs/remotes/origin/${base}`]);
  const mergeBase = git(['merge-base', `origin/${base}`, 'HEAD']);
  const paths = git(['diff', '--name-only', '--diff-filter=ACMR', mergeBase, 'HEAD', '--', 'keeper/js/']);
  return buildDiffScope(mergeBase, paths);
}

function baselinePlan() {
  return buildBaselinePlan(git(['ls-files', '--', 'keeper/js/']));
}

export function emitPlan(kind) {
  const matrix = kind === 'baseline' ? baselinePlan() : makeShardMatrix(changedPlan().mutate);
  const expected = matrix.include.map(({ id }) => id);
  console.log(JSON.stringify({ matrix, expected }));
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT,
    `matrix=${JSON.stringify(matrix)}\nexpected=${JSON.stringify(expected)}\n`);
}

export function runShard(kind) {
  const matrix = kind === 'changed' ? makeShardMatrix(changedPlan().mutate) : baselinePlan();
  const selected = process.env.SHARD_FILE
    ? matrix.include.filter(({ file, id }) => file === process.env.SHARD_FILE && id === process.env.SHARD_ID)
    : matrix.include;
  if (!selected.length) throw new Error('Shard is not in the plan');
  const min = Number(process.env.MUTATION_MIN || MIN);
  if (min !== MIN) throw new Error(`MUTATION_MIN must remain ${MIN}`);
  for (const { id, file } of selected) {
    const reportPath = `reports/mutation/${id}.json`;
    mkdirSync(resolve(ROOT, 'reports/mutation'), { recursive: true });
    rmSync(resolve(ROOT, reportPath), { force: true });
    writeFileSync(resolve(ROOT, 'stryker.shard.ci.mjs'),
      `import { base } from './stryker.base.mjs';\nexport default { ...base,\n` +
      `mutate: ${JSON.stringify([file])}, tap: { testFiles: ['tests/*.test.mjs'] },\n` +
      `jsonReporter: { fileName: ${JSON.stringify(reportPath)} },\n` +
      `thresholds: { high: ${min}, low: ${min}, break: ${min} } };\n`);
    const run = spawnSync('npx', ['--no-install', 'stryker', 'run', 'stryker.shard.ci.mjs'],
      { cwd: ROOT, stdio: 'inherit' });
    // Reading/parsing an absent, invalid, or empty report must fail even after exit 0.
    const score = evaluateReport(readFileSync(resolve(ROOT, reportPath), 'utf8'), min);
    console.log(JSON.stringify({ id, file, ...score }));
    if (run.error || run.status !== 0 || !score.pass) throw new Error(`Shard ${id} failed`);
  }
}

export function aggregate() {
  const expected = JSON.parse(process.env.EXPECTED_SHARDS || 'null');
  const dir = resolve(ROOT, 'reports/mutation');
  const shards = readdirSync(dir).map((name) => {
    if (!name.endsWith('.json')) throw new Error(`Unexpected report artifact: ${name}`);
    return { id: name.slice(0, -5), report: readFileSync(resolve(dir, name), 'utf8') };
  });
  const score = mergeShardReports(expected, shards);
  console.log(JSON.stringify(score));
  if (!score.pass) throw new Error(`Combined score below ${MIN}%`);
  if (process.env.PLAN_RESULT !== 'success' || process.env.SHARDS_RESULT !== 'success') {
    throw new Error('Plan or shard jobs failed, were skipped, or were cancelled');
  }
}

async function api(path, { method = 'GET', body, allow404 = false } = {}) {
  const response = await fetch(`${process.env.GITHUB_API_URL || 'https://api.github.com'}/repos/${process.env.GITHUB_REPOSITORY}/${path}`, {
    method,
    headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28', 'Content-Type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  if (allow404 && response.status === 404) return null;
  // Do not echo headers, token, or untrusted response bodies on failure.
  if (!response.ok) throw new Error(`GitHub API ${method} failed (${response.status})`);
  return response.json();
}

async function pages(path, key) {
  const all = [];
  for (let page = 1; ; page++) {
    const data = await api(`${path}${path.includes('?') ? '&' : '?'}per_page=100&page=${page}`);
    const items = key ? data[key] : data;
    if (!Array.isArray(items)) throw new Error('Invalid GitHub API list');
    all.push(...items);
    if (items.length < 100) return all;
  }
}

async function blockingIssues() {
  return (await pages(`issues?state=open&labels=${encodeURIComponent(BLOCKING_LABEL)}`))
    .filter((issue) => !issue.pull_request);
}

async function checkBaseline() {
  const issues = await blockingIssues();
  // No success/status filter: a newer failed, queued or cancelled run must block.
  const data = await api('actions/workflows/keeper-mutation-baseline.yml/runs?branch=main&per_page=1');
  if (!Array.isArray(data.workflow_runs)) throw new Error('Invalid baseline runs response');
  const decision = baselineGateDecision(issues, data.workflow_runs[0] ?? null, Date.now());
  if (!decision.pass) throw new Error(decision.reasons.join('; '));
  console.log('Latest main baseline is successful, fresh, and has no blocking issue');
}

export async function baselineGate() {
  await checkBaseline();
  const event = JSON.parse(readFileSync(process.env.GITHUB_EVENT_PATH, 'utf8'));
  const pr = event.pull_request;
  if (!pr) throw new Error('Baseline merge gate requires a pull_request event');
  const files = await pages(`pulls/${pr.number}/files`);
  if (!Number.isInteger(pr.changed_files) || files.length !== pr.changed_files) {
    throw new Error('PR changed-file list is incomplete');
  }
  // Mirror the workflow paths filter, including deletions/non-JS additions that fail its plan.
  if (!files.some(({ filename, previous_filename: previous }) =>
    filename.startsWith('keeper/js/') || previous?.startsWith('keeper/js/'))) return;
  const deadline = Date.now() + 135 * 60 * 1000;
  while (Date.now() < deadline) {
    const runs = await pages(`actions/workflows/keeper-mutation.yml/runs?event=pull_request&head_sha=${encodeURIComponent(pr.head.sha)}`, 'workflow_runs');
    const run = runs.find((candidate) => candidate.head_sha === pr.head.sha &&
      (candidate.pull_requests?.some(({ number }) => number === pr.number) ||
        (!candidate.pull_requests?.length && candidate.head_repository?.full_name === pr.head.repo?.full_name &&
          candidate.head_branch === pr.head.ref && new Date(candidate.created_at) >= new Date(pr.created_at))));
    if (run?.status === 'completed') {
      if (run.conclusion !== 'success') throw new Error('PR mutation workflow failed or was cancelled');
      const jobs = await pages(`actions/runs/${run.id}/jobs?filter=latest`, 'jobs');
      const aggregateJob = jobs.find(({ name }) => name === 'keeper-mutation-aggregate');
      if (aggregateJob?.conclusion !== 'success') throw new Error('Missing or unsuccessful PR mutation aggregate');
      await checkBaseline(); // Recheck after the wait: a baseline may have turned red meanwhile.
      console.log('PR keeper-mutation-aggregate succeeded');
      return;
    }
    await new Promise((done) => setTimeout(done, 15000));
  }
  throw new Error('Missing or unfinished PR mutation workflow after 135 minutes');
}

export async function notifyBaselineFailure() {
  const issues = await blockingIssues();
  const body = `Keeper mutation baseline failed, was cancelled, or has missing reports.\n\nRun: ${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${process.env.GITHUB_RUN_ID}\n\nResolve the cause, rerun the full baseline successfully, then close this blocking issue.`;
  if (issues.length) {
    await api(`issues/${issues[0].number}/comments`, { method: 'POST', body: { body } });
  } else {
    if (!await api(`labels/${encodeURIComponent(BLOCKING_LABEL)}`, { allow404: true })) {
      await api('labels', { method: 'POST', body: { name: BLOCKING_LABEL, color: 'b60205' } });
    }
    await api('issues', { method: 'POST', body: {
      title: 'Keeper mutation baseline is blocking merges', body, labels: [BLOCKING_LABEL],
    } });
  }
}
