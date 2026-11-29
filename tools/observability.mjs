import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
export const DEFAULT_EVENTS_FILE = path.join(ROOT, 'state', 'events.jsonl');

export function appendEvent(file, event) {
  const target = file ?? DEFAULT_EVENTS_FILE;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const record = {
    ts: new Date().toISOString(),
    ...event,
  };
  fs.appendFileSync(target, `${JSON.stringify(record)}\n`, 'utf8');
  return record;
}

export function readEvents(file) {
  const target = file ?? DEFAULT_EVENTS_FILE;
  if (!fs.existsSync(target)) return [];
  return fs
    .readFileSync(target, 'utf8')
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => {
      try {
        return JSON.parse(line);
      } catch {
        return { malformed: true, raw: line };
      }
    });
}

export function summarizeEvents(events) {
  const byEvent = {};
  const byStatus = {};
  const tasks = new Set();
  const nodes = new Set();
  let malformed = 0;
  let evidenceCount = 0;
  let failureCount = 0;
  let totalDuration = 0;
  let durationSamples = 0;

  for (const event of events) {
    if (event.malformed) {
      malformed += 1;
      continue;
    }
    if (event.event) byEvent[event.event] = (byEvent[event.event] ?? 0) + 1;
    if (event.status) byStatus[event.status] = (byStatus[event.status] ?? 0) + 1;
    if (event.task_id) tasks.add(event.task_id);
    if (event.node_id) nodes.add(`${event.task_id ?? '?'}:${event.node_id}`);
    if (Array.isArray(event.evidence)) evidenceCount += event.evidence.length;
    if (event.event === 'fail' || event.status === 'failed') failureCount += 1;
    if (typeof event.duration_ms === 'number' && event.duration_ms >= 0) {
      totalDuration += event.duration_ms;
      durationSamples += 1;
    }
  }

  return {
    total: events.length,
    malformed,
    tasks: tasks.size,
    nodes: nodes.size,
    evidence: evidenceCount,
    failures: failureCount,
    by_event: byEvent,
    by_status: byStatus,
    avg_duration_ms: durationSamples ? Math.round(totalDuration / durationSamples) : null,
    first_ts: events.find((event) => !event.malformed)?.ts ?? null,
    last_ts: [...events].reverse().find((event) => !event.malformed)?.ts ?? null,
  };
}

export function summarizeFile(file) {
  return summarizeEvents(readEvents(file));
}

const isMain =
  process.argv[1] &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isMain) {
  const [, , command = 'summary', ...rest] = process.argv;
  const fileIndex = rest.indexOf('--file');
  const file = fileIndex >= 0 ? rest[fileIndex + 1] : undefined;
  const events = readEvents(file);

  if (command === 'summary') {
    console.log(JSON.stringify(summarizeEvents(events), null, 2));
  } else if (command === 'tail') {
    const nIndex = rest.indexOf('--n');
    const n = nIndex >= 0 ? Number(rest[nIndex + 1]) || 20 : 20;
    console.log(JSON.stringify(events.slice(-n), null, 2));
  } else {
    console.error(`unknown command: ${command}`);
    process.exit(1);
  }
}