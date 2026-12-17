// lib.mjs: small pieces with no knowledge of agents: hashing, a semaphore, the journal, time
// budgets, schema checks.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { FORCE_SETTLE_MS, SIGKILL_GRACE_MS } from './spawn.mjs';

export const sha256 = (value) => createHash('sha256').update(value).digest('hex');

// Writes a file in a folder that an agent may have been able to write to. crossflow writes from
// outside the sandbox, so it must never write through a link planted under the file's name: the
// text goes into a new file of its own, and that file then takes the name.
export function writeFileSafely(file, text) {
  const draft = `${file}.${process.pid}.${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(draft, text, { flag: 'wx' });
  fs.renameSync(draft, file);
}

// Same text whatever order the keys were written in, so reordering options keeps the cache.
export function stableStringify(value) {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  return `{${Object.keys(value).sort().map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
}

export class Semaphore {
  constructor(max) {
    this.max = max;
    this.active = 0;
    this.queue = [];
  }
  async acquire() {
    if (this.active < this.max) {
      this.active += 1;
      return;
    }
    // A freed slot goes straight to the next waiter, so nobody can take it in between.
    await new Promise((resolve) => this.queue.push(resolve));
  }
  release() {
    const next = this.queue.shift();
    if (next) next();
    else this.active -= 1;
  }
}

export class Journal {
  constructor(file, onAppend = null) {
    this.file = file;
    this.onAppend = onAppend;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    // A run killed in the middle of a line leaves no line break, and the next event would be glued
    // to the broken one and lost.
    if (fs.existsSync(file)) {
      const text = fs.readFileSync(file, 'utf8');
      if (text && !text.endsWith('\n')) fs.appendFileSync(file, '\n');
    }
  }
  append(event) {
    fs.appendFileSync(this.file, `${JSON.stringify({ t: Date.now(), ...event })}\n`);
    try {
      this.onAppend?.(event);
    } catch {
      /* the status badge must never break a run */
    }
  }
  static read(file) {
    if (!fs.existsSync(file)) return [];
    return fs.readFileSync(file, 'utf8').split('\n').filter(Boolean).flatMap((line) => {
      try {
        const event = JSON.parse(line);
        return event && typeof event === 'object' ? [event] : []; // `null` and `7` are JSON too
      } catch {
        return []; // a line still being written
      }
    });
  }
}

// Tokens that count against a budget: cached input is close to free, so it is left out.
export const billable = (u) => (u ? Math.max(0, u.in - u.cachedIn) + u.out : 0);

// Time an attempt may take under an overall deadline, or null when no useful attempt fits. An
// attempt can overrun by the kill grace plus the settle wait, so both come off first. A retry needs
// at least a minute (or its own timeout) left; a first attempt runs unless the deadline has passed.
export const DEADLINE_RESERVE_MS = SIGKILL_GRACE_MS + FORCE_SETTLE_MS + 3_000;
export function attemptBudget({ deadlineAt, now, timeoutMs, attempt }) {
  if (deadlineAt == null) return timeoutMs; // 0 is a deadline, and it has passed
  if (now >= deadlineAt) return null;
  const left = deadlineAt - now - DEADLINE_RESERVE_MS;
  if (attempt > 1 && left < Math.min(60_000, timeoutMs)) return null;
  return Math.max(1_000, Math.min(timeoutMs, left));
}

const TYPE_CHECKS = {
  object: (v) => v !== null && typeof v === 'object' && !Array.isArray(v),
  array: Array.isArray,
  string: (v) => typeof v === 'string',
  number: (v) => typeof v === 'number' && Number.isFinite(v),
  integer: (v) => Number.isInteger(v),
  boolean: (v) => typeof v === 'boolean',
  null: (v) => v === null,
};
const typeName = (v) => (v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v);

// Checks the parts of JSON Schema run scripts use: type, enum, const, anyOf, required, properties,
// additionalProperties: false, items. Returns null, or a message naming the exact bad path. Both
// CLIs enforce the full schema themselves; this decides whether an answer needs a retry.
export function validateAgainstSchema(value, schema, at = '$') {
  if (!schema || typeof schema !== 'object') return null;
  const types = schema.type === undefined ? [] : [].concat(schema.type);
  if (types.length && !types.some((t) => TYPE_CHECKS[t]?.(value) ?? true)) {
    return `${at}: expected ${types.join('|')}, got ${typeName(value)}`;
  }
  if (Array.isArray(schema.enum) && !schema.enum.some((e) => stableStringify(e) === stableStringify(value))) {
    return `${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(schema.enum)}`;
  }
  if (schema.const !== undefined && stableStringify(schema.const) !== stableStringify(value)) {
    return `${at}: ${JSON.stringify(value)} is not ${JSON.stringify(schema.const)}`;
  }
  if (Array.isArray(schema.anyOf) && !schema.anyOf.some((s) => validateAgainstSchema(value, s, at) === null)) {
    return `${at}: matches none of the allowed shapes`;
  }
  if (TYPE_CHECKS.object(value)) {
    const properties = schema.properties ?? {};
    for (const key of schema.required ?? []) {
      if (!Object.hasOwn(value, key)) return `${at}: missing required key "${key}"`;
    }
    for (const [key, item] of Object.entries(value)) {
      if (Object.hasOwn(properties, key)) {
        const problem = validateAgainstSchema(item, properties[key], `${at}.${key}`);
        if (problem) return problem;
      } else if (schema.additionalProperties === false) return `${at}: unexpected key "${key}"`;
    }
  }
  if (Array.isArray(value) && schema.items) {
    for (let i = 0; i < value.length; i += 1) {
      const problem = validateAgainstSchema(value[i], schema.items, `${at}[${i}]`);
      if (problem) return problem;
    }
  }
  return null;
}

