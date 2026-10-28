#!/usr/bin/env node
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { emitPlan, runShard, aggregate, baselineGate, notifyBaselineFailure } from './io.mjs';

export async function main(command = process.argv[2]) {
  try {
    switch (command) {
      case 'plan-changed': emitPlan('changed'); break;
      case 'plan-baseline': emitPlan('baseline'); break;
      case 'changed': runShard('changed'); break;
      case 'baseline-shard': runShard('baseline'); break;
      case 'aggregate': aggregate(); break;
      case 'baseline-gate': await baselineGate(); break;
      case 'notify-baseline-failure': await notifyBaselineFailure(); break;
      default: throw new Error(`Unknown mutation gate command: ${command}`);
    }
  } catch (error) {
    console.error(`mutation-gate: FAIL: ${error.message}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
