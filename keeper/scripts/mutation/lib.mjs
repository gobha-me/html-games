/**
 * Pure mutation-gate API (no git, filesystem, clock, process or network access).
 * All invalid/empty scope or report inputs throw Error; low scores return pass:false.
 * buildDiffScope(mergeBase, changedPaths: string|string[]) -> {mergeBase, mutate:string[]}.
 * evaluateReport(report: object|JSON string, min=MIN) -> Score (defined below).
 * mergeShardReports(expectedIds:string[], shards:{id:string, report:object|string}[], min=MIN)
 *   -> Score & {shardIds:string[]}; rejects missing/unexpected/duplicate/empty shards.
 * baselineGateDecision(blockingIssues:object[], latestRun:object|null,
 *   now:ISO string|number|Date, maxAgeMs=BASELINE_MAX_AGE_MS) -> {pass:boolean, reasons:string[]}.
 *   Issues are the API's open issues with BLOCKING_LABEL (PRs are ignored).
 *   Run uses GitHub fields conclusion and created_at; age is measured from creation.
 * buildBaselinePlan(currentPaths:string|string[]) -> {include:{id,file}[]}.
 * makeShardMatrix(mutate:string[]) -> {include:{id,file}[]}.
 * Score = {pass,min,score,killed,timedOut,survived,noCoverage,detected,total}.
 * Only Killed, TimedOut, Survived, NoCoverage enter total, matching the old gate.
 */
export const MIN = 90;
export const BLOCKING_LABEL = 'keeper-mutation-baseline-blocking';
export const BASELINE_MAX_AGE_MS = 8 * 24 * 60 * 60 * 1000;
export const BASELINE_FILES = Object.freeze([
  'js/audio.js', 'js/keys.js', 'js/log.js', 'js/main.js', 'js/morse.js',
  'js/physics.js', 'js/record.js', 'js/renderer.js', 'js/sim.js',
]);

function scopePaths(paths) {
  if (typeof paths === 'string') paths = paths.split(/\r?\n/);
  if (!Array.isArray(paths) || paths.some((p) => typeof p !== 'string')) {
    throw new Error('Changed paths must be a string or string array');
  }
  // Preserve the original scope regex, including nested js directories.
  return [...new Set(paths.map((p) => p.trim().replace(/^keeper\//, ''))
    .filter((p) => /^js\/.+\.js$/.test(p)))].sort();
}

export function buildDiffScope(mergeBase, changedPaths) {
  if (typeof mergeBase !== 'string' || !mergeBase.trim()) throw new Error('Missing merge base');
  const mutate = scopePaths(changedPaths);
  if (!mutate.length) throw new Error('Zero mutate targets');
  return { mergeBase: mergeBase.trim(), mutate };
}

export function makeShardMatrix(mutate) {
  const files = scopePaths(mutate);
  if (!files.length) throw new Error('Zero mutate targets');
  return { include: files.map((file, index) => ({ id: `shard-${index + 1}`, file })) };
}

export function buildBaselinePlan(currentPaths) {
  const files = scopePaths(currentPaths);
  if (JSON.stringify(files) !== JSON.stringify(BASELINE_FILES)) {
    throw new Error(`Fixed baseline partitions differ from current scope: ${JSON.stringify(files)}`);
  }
  return makeShardMatrix(files);
}

function reportEntries(report) {
  if (typeof report === 'string') report = JSON.parse(report);
  if (!report || !report.files || typeof report.files !== 'object' || Array.isArray(report.files)) {
    throw new Error('Missing or invalid report.files');
  }
  return Object.entries(report.files).flatMap(([file, info]) => {
    if (!info || !Array.isArray(info.mutants)) throw new Error(`Invalid mutants for ${file}`);
    return info.mutants.map((mutant) => {
      if (!mutant || typeof mutant.status !== 'string') throw new Error('Invalid mutant');
      return { file, mutant };
    });
  });
}

function scoreEntries(entries, min) {
  if (!Number.isFinite(min) || min < 0 || min > 100) throw new Error('Invalid minimum');
  const counts = { killed: 0, timedOut: 0, survived: 0, noCoverage: 0 };
  const statuses = { Killed: 'killed', TimedOut: 'timedOut', Survived: 'survived', NoCoverage: 'noCoverage' };
  for (const { mutant } of entries) {
    if (Object.hasOwn(statuses, mutant.status)) counts[statuses[mutant.status]]++;
  }
  const detected = counts.killed + counts.timedOut;
  // perTest exposes NoCoverage; it still counts AGAINST the score, never a loosening.
  const total = detected + counts.survived + counts.noCoverage;
  if (!total) throw new Error('Zero scored mutants');
  const score = 100 * detected / total;
  return { pass: score >= min, min, score, ...counts, detected, total };
}

export function evaluateReport(report, min = MIN) {
  return scoreEntries(reportEntries(report), min);
}

function mutantKey(file, mutant) {
  const { start, end } = mutant.location ?? {};
  if (typeof mutant.mutatorName !== 'string' || !start || !end ||
      ![start.line, start.column, end.line, end.column].every(Number.isInteger)) {
    throw new Error('Mutant identity requires mutatorName and start/end location');
  }
  return JSON.stringify([file, mutant.mutatorName, start.line, start.column,
    end.line, end.column, mutant.replacement ?? null]);
}

export function mergeShardReports(expectedIds, shards, min = MIN) {
  if (!Array.isArray(expectedIds) || !expectedIds.length ||
      expectedIds.some((id) => typeof id !== 'string' || !id) ||
      new Set(expectedIds).size !== expectedIds.length || !Array.isArray(shards)) {
    throw new Error('Invalid expected shards');
  }
  const seenIds = new Set();
  const seenMutants = new Set();
  const entries = [];
  for (const { id, report } of shards) {
    if (!expectedIds.includes(id) || seenIds.has(id)) throw new Error(`Unexpected/duplicate shard: ${id}`);
    seenIds.add(id);
    const shardEntries = reportEntries(report);
    scoreEntries(shardEntries, min); // Empty or unscored shards cannot hide in a nonempty merge.
    for (const entry of shardEntries) {
      const key = mutantKey(entry.file, entry.mutant);
      if (seenMutants.has(key)) throw new Error(`Duplicate mutant: ${key}`);
      seenMutants.add(key);
      entries.push(entry);
    }
  }
  const missing = expectedIds.filter((id) => !seenIds.has(id));
  if (missing.length) throw new Error(`Missing shards: ${missing.join(', ')}`);
  return { ...scoreEntries(entries, min), shardIds: [...expectedIds] };
}

export function baselineGateDecision(blockingIssues, latestRun, now, maxAgeMs = BASELINE_MAX_AGE_MS) {
  const reasons = [];
  if (!Array.isArray(blockingIssues)) reasons.push('Invalid blocking issue response');
  else if (blockingIssues.some((issue) => !issue.pull_request && issue.state !== 'closed')) {
    reasons.push(`Open ${BLOCKING_LABEL} issue`);
  }
  const nowMs = new Date(now).getTime();
  if (!Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs) || maxAgeMs <= 0) reasons.push('Invalid clock/max age');
  if (!latestRun) reasons.push('No baseline run');
  else {
    if (latestRun.conclusion !== 'success') reasons.push('Latest baseline did not succeed');
    const created = new Date(latestRun.created_at).getTime();
    if (!Number.isFinite(created) || created > nowMs || nowMs - created > maxAgeMs) {
      reasons.push('Baseline is stale or has an invalid creation time');
    }
  }
  return { pass: reasons.length === 0, reasons };
}
