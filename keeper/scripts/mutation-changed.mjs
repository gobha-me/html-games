#!/usr/bin/env node
// PR entry point: plan against an explicit merge base, then run one shard.
import { main } from './mutation/cli.mjs';
await main('changed');
