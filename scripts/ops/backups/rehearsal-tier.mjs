#!/usr/bin/env node
// Selects the weekly restore rehearsal tier by whole UTC weeks since a fixed
// Monday, modulo 4, so the sequence never jumps at a year boundary (#2454).
import process from 'node:process';
import { pathToFileURL } from 'node:url';

export const TIER_ROTATION = ['hourly', 'daily', 'monthly', 'random-daily'];
export const ANCHOR_MONDAY_UTC_MS = Date.UTC(2026, 11, 28); // 2026-12-28T00:00:00Z
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * @param {{ now?: Date | string | number, tier?: string }} [options]
 * @returns {string}
 */
export function selectRehearsalTier(options = {}) {
  const requested = options.tier ?? 'rotation';
  if (requested !== 'rotation') {
    if (!TIER_ROTATION.includes(requested)) {
      throw new Error(`Invalid rehearsal tier: ${requested}`);
    }
    return requested;
  }
  const nowDate =
    options.now === undefined ? new Date() : new Date(options.now);
  const nowMs = nowDate.getTime();
  if (Number.isNaN(nowMs)) {
    throw new Error(`Invalid timestamp: ${String(options.now)}`);
  }
  const wholeWeeks = Math.floor((nowMs - ANCHOR_MONDAY_UTC_MS) / WEEK_MS);
  const index =
    ((wholeWeeks % TIER_ROTATION.length) + TIER_ROTATION.length) %
    TIER_ROTATION.length;
  return TIER_ROTATION[index] ?? 'hourly';
}

/** @param {string[]} argv */
function parseArgs(argv) {
  /** @type {{ now?: string, tier?: string }} */
  const parsed = {};
  for (let index = 0; index < argv.length; index += 1) {
    const flag = argv[index];
    const value = argv[index + 1];
    if (flag === '--now' && value !== undefined) {
      parsed.now = value;
      index += 1;
    } else if (flag === '--tier' && value !== undefined) {
      parsed.tier = value;
      index += 1;
    } else {
      throw new Error(`Unexpected argument: ${String(flag)}`);
    }
  }
  return parsed;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  try {
    console.log(selectRehearsalTier(parseArgs(process.argv.slice(2))));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 2;
  }
}
