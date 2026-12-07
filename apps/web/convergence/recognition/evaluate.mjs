// Evaluation of the recognizer on the synthetic gold set (Foundation IV-A). Local only: the pure pipeline
// (normalize -> parse -> candidates -> rank -> interpret), no database, no network.
//
// Usage: node evaluate.mjs [dev|calibration|frozen ...] [--json]
// Reports per-field precision/recall/F1/coverage/abstention, work outcome confusion, candidate recall@k, false
// merges and splits, ambiguity, simulated reviewer overrides, a confidence calibration table, structural checks
// (no unauthorized source, no fabricated confirmation, deterministic replay) and the error matrix.
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildAliasIndex } from './aliases.mjs';
import { digestOf, interpret } from './assertions.mjs';
import { generateCandidates } from './candidates.mjs';
import { parseName } from './parse.mjs';
import { rankCandidates } from './rank.mjs';

export const evaluatedFields = ['work', 'category', 'season', 'episode', 'absoluteEpisode', 'edition', 'releaseGroup'];

export async function loadGold(version = 'v1') {
  const folder = join(import.meta.dirname, 'gold', version);
  const catalog = JSON.parse(await readFile(join(folder, 'catalog.json'), 'utf8'));
  const splits = {};
  for (const name of ['dev', 'calibration', 'frozen']) splits[name] = JSON.parse(await readFile(join(folder, name + '.json'), 'utf8')).items;
  return { catalog, splits };
}

export async function predict(item, index, catalog, rules = 'rules-1') {
  const parsed = parseName(item.input, { version: rules });
  const generated = parsed.ok ? generateCandidates(parsed, index) : { candidates: [] };
  const ranking = parsed.ok ? rankCandidates(generated, parsed, index) : { outcome: 'none', reason: parsed.reason, ranked: [] };
  const occurrence = { origin: 'primary', channelId: '900', topicId: 1, messageId: 1, kind: 'document', filename: item.input };
  const result = await interpret({ scopeKey: item.scope, run: 'gold', seq: 0, occurrence, parsed, ranking, index });
  const predicted = {};
  for (const assertion of result.assertions) {
    if (assertion.field === 'work' && assertion.state !== 'provisional') continue;
    if (!(assertion.field in predicted) && evaluatedFields.includes(assertion.field)) predicted[assertion.field] = assertion.value;
  }
  const group = result.attributes.find(attribute => attribute.attribute === 'releaseGroup');
  if (group) predicted.releaseGroup = group.value;
  return { predicted, outcome: result.outcome, reason: result.reason, ranked: ranking.ranked, assertions: result.assertions,
    top: ranking.ranked[0] ?? null, parsedOk: parsed.ok };
}

const ratio = (a, b) => (b ? Math.round((a / b) * 10_000) / 10_000 : null);

export async function evaluate(items, catalog, rules = 'rules-1') {
  const index = await buildAliasIndex(catalog.works, { rulesVersion: rules, authorized: new Set([catalog.visible, catalog.backup]) });
  const hiddenWorks = new Set(catalog.works.filter(work => work.sourceScope === catalog.hidden).map(work => work.workKey));
  const counts = Object.fromEntries(evaluatedFields.map(field => [field, { tp: 0, fp: 0, fn: 0, expected: 0, predicted: 0, abstained: 0 }]));
  const outcomes = {};
  const recall = { 1: 0, 3: 0, 5: 0, eligible: 0 };
  const errors = [];
  const calibration = [[0.55, 0.65], [0.65, 0.75], [0.75, 0.85], [0.85, 1.01]].map(([low, high]) => ({ low, high, total: 0, correct: 0 }));
  const predictedByWork = new Map();
  let falseMerges = 0, unauthorized = 0, fabricated = 0, ambiguous = 0, ambiguityCorrect = 0, overrides = 0;
  const trace = [];
  for (const item of items) {
    const result = await predict(item, index, catalog, rules);
    trace.push([item.id, result.outcome, result.predicted, result.ranked.map(entry => [entry.workKey, entry.score])]);
    const expected = item.expected;
    outcomes[expected.outcome] ??= {};
    outcomes[expected.outcome][result.outcome] = (outcomes[expected.outcome][result.outcome] ?? 0) + 1;
    if (result.outcome === 'ambiguous') { ambiguous++; if (expected.outcome === 'ambiguous') ambiguityCorrect++; }
    if (result.ranked.some(entry => hiddenWorks.has(entry.workKey)) || result.assertions.some(a => hiddenWorks.has(a.value))) unauthorized++;
    if (result.assertions.some(assertion => assertion.state === 'confirmed' || assertion.state === 'rejected')) fabricated++;
    if (expected.work) {
      recall.eligible++;
      const rank = result.ranked.findIndex(entry => entry.workKey === expected.work);
      for (const k of [1, 3, 5]) if (rank >= 0 && rank < k) recall[k]++;
    }
    if (result.predicted.work) {
      const bucket = calibration.find(row => result.top.score >= row.low && result.top.score < row.high);
      if (bucket) { bucket.total++; if (result.predicted.work === expected.work) bucket.correct++; }
      if (expected.work) {
        if (!predictedByWork.has(expected.work)) predictedByWork.set(expected.work, new Set());
        predictedByWork.get(expected.work).add(result.predicted.work);
      }
      if (result.predicted.work !== expected.work) { falseMerges++; overrides++; }
    }
    if (result.outcome === 'ambiguous' && expected.work) overrides++; // a reviewer must pick
    for (const field of evaluatedFields) {
      const want = field === 'work' ? (expected.outcome === 'resolved' ? expected.work : undefined) : expected[field];
      const got = result.predicted[field];
      const row = counts[field];
      if (want !== undefined) row.expected++;
      if (got !== undefined) row.predicted++;
      const same = got !== undefined && want !== undefined && JSON.stringify(got) === JSON.stringify(want);
      if (same) row.tp++;
      else {
        if (got !== undefined) row.fp++;
        if (want !== undefined) { row.fn++; if (got === undefined) row.abstained++; }
        if (got !== undefined || want !== undefined) errors.push(classify(item, field, want, got, result));
      }
    }
  }
  const perField = Object.fromEntries(Object.entries(counts).map(([field, row]) => {
    const precision = ratio(row.tp, row.tp + row.fp);
    const recallValue = ratio(row.tp, row.tp + row.fn);
    return [field, { ...row, precision, recall: recallValue,
      f1: precision !== null && recallValue !== null && precision + recallValue ? Math.round((2 * precision * recallValue / (precision + recallValue)) * 10_000) / 10_000 : null,
      coverage: ratio(row.predicted, items.length), abstention: ratio(row.abstained, row.expected) }];
  }));
  const falseSplits = [...predictedByWork.values()].reduce((sum, works) => sum + works.size - 1, 0);
  return { items: items.length, perField, outcomes,
    work: { candidateRecall: { at1: ratio(recall[1], recall.eligible), at3: ratio(recall[3], recall.eligible), at5: ratio(recall[5], recall.eligible) },
      ambiguityRate: ratio(ambiguous, items.length), ambiguityCorrect, falseMerges, falseSplits, reviewerOverrides: overrides },
    structural: { unauthorizedDisclosures: unauthorized, fabricatedConfirmations: fabricated },
    calibration: calibration.map(row => ({ range: `[${row.low}, ${Math.min(1, row.high)})`, total: row.total, accuracy: ratio(row.correct, row.total) })),
    errors, digest: await digestOf(trace) };
}

// Error type, probable cause, severity and a possible fix for one field mismatch.
function classify(item, field, want, got, result) {
  const type = field === 'work' ? (got === undefined ? 'unnecessary_abstention' : 'wrong_work') :
    field === 'season' ? (got === undefined ? 'season_missed' : 'wrong_season') :
      field === 'episode' ? (got === undefined ? 'episode_missed' : 'wrong_episode') :
        field === 'releaseGroup' ? (got === undefined ? 'release_missed' : 'release_confused') : got === undefined ? field + '_missed' : 'wrong_' + field;
  const cause = field === 'work' ? (result.outcome === 'ambiguous' ? 'competing candidates (' + (result.reason ?? '') + ')' :
    result.outcome === 'weak' ? 'candidate below resolve threshold' : result.outcome === 'refused' ? 'suspicious input refused' :
      result.outcome === 'none' ? (result.parsedOk ? 'no candidate for the title' : 'input refused by limits') : 'ranking preferred another work') :
    want === undefined ? 'value asserted where the label has none' : got === undefined ? 'no rule matched this form' : 'rule read a different value';
  const severity = type === 'wrong_work' ? 'high' : ['wrong_season', 'wrong_episode', 'release_confused'].includes(type) ? 'medium' :
    got !== undefined && want === undefined ? 'medium' : 'low';
  const fix = type === 'wrong_work' ? 'add a disambiguating signal or require review for this pattern' :
    got === undefined ? 'extend the parser rules (new version) if the form is common and unambiguous' : 'tighten the rule that produced the value';
  return { id: item.id, input: item.input, field, expected: want ?? null, observed: got ?? null, type, cause, severity, fix,
    confidence: field === 'work' ? result.top?.score ?? null : null };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2);
  const json = args.includes('--json');
  const names = args.filter(arg => !arg.startsWith('--'));
  const { catalog, splits } = await loadGold();
  for (const name of names.length ? names : ['dev']) {
    const report = await evaluate(splits[name], catalog);
    const again = await evaluate(splits[name], catalog);
    report.structural.deterministicReplay = report.digest === again.digest;
    if (json) { console.log(JSON.stringify({ split: name, ...report })); continue; }
    console.log(`== ${name}: ${report.items} items, replay deterministic: ${report.structural.deterministicReplay}`);
    for (const [field, row] of Object.entries(report.perField)) console.log(`  ${field.padEnd(16)} P=${row.precision} R=${row.recall} F1=${row.f1} coverage=${row.coverage} abstention=${row.abstention} (tp ${row.tp}, fp ${row.fp}, fn ${row.fn})`);
    console.log('  work', JSON.stringify(report.work));
    console.log('  outcomes', JSON.stringify(report.outcomes));
    console.log('  structural', JSON.stringify(report.structural));
    console.log('  calibration', JSON.stringify(report.calibration));
    for (const error of report.errors) console.log(`  ! ${error.severity.padEnd(6)} ${error.type.padEnd(22)} ${error.field.padEnd(15)} exp=${JSON.stringify(error.expected)} got=${JSON.stringify(error.observed)} :: ${error.input.slice(0, 70)} (${error.cause})`);
  }
}
