// JSONL 扫描 + token 用量聚合
import { createHash } from "node:crypto";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";

const DEFAULT_SESSION_DIR = path.join(os.homedir(), ".pi", "agent", "sessions");

/**
 * 把 session 目录名（如 "--Volumes-code-com.github-foo--"）反编码成可读的项目名。
 * pi 用 `--` 包裹路径，并把 `/` 替换成 `-`。
 */
function decodeProjectName(dirName) {
  let s = dirName;
  if (s.startsWith("--")) s = s.slice(2);
  if (s.endsWith("--")) s = s.slice(0, -2);
  // 注意：路径中的 `-` 也会被保留，所以无法 100% 还原
  // 这里只做轻量美化：把开头的 Volumes-code-com.X-Y- 缩短
  const short = s
    .replace(/^Volumes-code-com\.codeup\.aliyun-/, "")
    .replace(/^Volumes-code-com\.github-/, "gh:")
    .replace(/^Volumes-code-com\.gitee-/, "gitee:")
    .replace(/^Users-/, "~/");
  return short || dirName;
}

async function findJsonlFiles(dir) {
  const files = [];
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return files;
  }

  for (const entry of entries) {
    const entryPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...await findJsonlFiles(entryPath));
    } else if (entry.isFile() && entry.name.endsWith(".jsonl")) {
      files.push(entryPath);
    }
  }
  return files;
}

function crossSchemaIdentity(entry, message, usage) {
  // This fingerprint is only used to pair one canonical Pi entry with one
  // transcript entry. It must never deduplicate two records from the same
  // schema because independent responses can have identical payloads.
  const payload = JSON.stringify({
    model: message.model || entry.model || null,
    usage: {
      input: usage.input || 0,
      output: usage.output || 0,
      cacheRead: usage.cacheRead || 0,
      cacheWrite: usage.cacheWrite || 0,
      cost: (typeof usage.cost === "number" ? usage.cost : usage.cost?.total) || 0,
    },
    content: message.content ?? entry.content ?? entry.text ?? null,
  });
  return createHash("sha256").update(payload).digest("hex");
}

function parseTimestamp(entry, message) {
  const timestamp = entry.timestamp || message.timestamp || entry.ts;
  if (timestamp === undefined || timestamp === null) return null;
  const parsed = new Date(timestamp);
  if (Number.isNaN(parsed.getTime())) return null;
  return {
    timestamp,
    timestampMs: parsed.getTime(),
    date: parsed.toISOString().slice(0, 10),
  };
}

function extractRecord(entry, project, fallbackSessionId) {
  const isPiMessage = entry.type === "message";
  const isTranscriptMessage = entry.recordType === "message";
  if (!isPiMessage && !isTranscriptMessage) return null;

  const message = entry.message || {};
  const role = entry.role || message.role;
  if (role !== "assistant") return null;

  const usage = entry.usage || message.usage;
  if (!usage) return null;

  const time = parseTimestamp(entry, message);
  if (!time) return null;

  const numericCost = typeof usage.cost === "number" ? usage.cost : usage.cost?.total;
  return {
    project,
    sessionId: entry.runId || fallbackSessionId,
    date: time.date,
    timestamp: time.timestamp,
    timestampMs: time.timestampMs,
    provider: entry.provider || message.provider || "unknown",
    model: entry.model || message.model || "unknown",
    input: usage.input || 0,
    output: usage.output || 0,
    cacheRead: usage.cacheRead || 0,
    cacheWrite: usage.cacheWrite || 0,
    cost: numericCost || 0,
    responseId: entry.responseId || message.responseId || null,
    crossSchemaIdentity: crossSchemaIdentity(entry, message, usage),
    sourceKind: isPiMessage ? "pi" : "transcript",
    // Prefer the canonical Pi session entry if the same response is also in a
    // subagent transcript, preserving ordinary-session metadata.
    sourcePriority: isPiMessage ? 1 : 0,
  };
}

/**
 * 递归扫描所有 session JSONL，提取 Pi 主会话与 pi-subagents transcript
 * 中每条 assistant 模型响应的 usage。
 */
export async function loadAllRecords(sessionDir = DEFAULT_SESSION_DIR) {
  const candidates = [];
  let projectDirs = [];
  try {
    projectDirs = await fs.readdir(sessionDir, { withFileTypes: true });
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }

  for (const ent of projectDirs) {
    if (!ent.isDirectory()) continue;
    const projDir = path.join(sessionDir, ent.name);
    const project = decodeProjectName(ent.name);
    const files = await findJsonlFiles(projDir);

    for (const fpath of files) {
      let raw;
      try {
        raw = await fs.readFile(fpath, "utf8");
      } catch {
        continue;
      }

      const entries = [];
      for (const line of raw.split("\n")) {
        if (!line.trim()) continue;
        try {
          entries.push(JSON.parse(line));
        } catch {
          // Ignore a malformed line without dropping the rest of the session.
        }
      }

      const sessionEntry = entries.find((entry) => entry.type === "session");
      const relativeFile = path.relative(projDir, fpath);
      const fileSessionId = relativeFile.replace(/\.jsonl$/, "");
      // Keep the historical filename-based id for ordinary top-level sessions.
      // Nested raw child sessions use their declared id instead of "session".
      const fallbackSessionId = relativeFile.includes(path.sep)
        ? sessionEntry?.id || fileSessionId
        : fileSessionId;

      for (const entry of entries) {
        const record = extractRecord(entry, project, fallbackSessionId);
        if (record) candidates.push(record);
      }
    }
  }

  // A responseId is an authoritative model-response identity and may safely
  // deduplicate copies from either schema. Keep canonical Pi metadata when a
  // response appears in both places.
  const byResponseId = new Map();
  const withoutResponseId = [];
  for (const record of candidates) {
    if (!record.responseId) {
      withoutResponseId.push(record);
      continue;
    }
    const previous = byResponseId.get(record.responseId);
    if (!previous || record.sourcePriority > previous.sourcePriority) {
      byResponseId.set(record.responseId, record);
    }
  }

  const responseDeduplicated = [...byResponseId.values(), ...withoutResponseId];
  const canonical = responseDeduplicated.filter((record) => record.sourceKind === "pi");
  const transcripts = responseDeduplicated.filter((record) => record.sourceKind === "transcript");

  // Older/sanitized transcripts may omit responseId. Pair those copies with
  // canonical entries only when model, usage, content, and completion time
  // agree. Matching is one-to-one and cross-schema, so two independent Pi
  // entries (or two transcript entries) are never collapsed by payload.
  const canonicalByIdentity = new Map();
  for (const record of canonical) {
    const key = `${record.project}\u0000${record.crossSchemaIdentity}`;
    const matches = canonicalByIdentity.get(key) || [];
    matches.push(record);
    canonicalByIdentity.set(key, matches);
  }

  const matchedCanonical = new Set();
  const unique = [...canonical];
  for (const transcript of transcripts) {
    const key = `${transcript.project}\u0000${transcript.crossSchemaIdentity}`;
    const match = (canonicalByIdentity.get(key) || [])
      .filter((record) => !matchedCanonical.has(record))
      // Distinct non-empty responseIds are authoritative evidence of distinct
      // responses, even when payload and completion time happen to match.
      .filter((record) => !record.responseId || !transcript.responseId)
      .map((record) => ({
        record,
        distance: Math.abs(record.timestampMs - transcript.timestampMs),
      }))
      .filter(({ distance }) => distance <= 5000)
      .sort((a, b) => a.distance - b.distance)[0];

    if (match) {
      matchedCanonical.add(match.record);
    } else {
      unique.push(transcript);
    }
  }

  return unique.map(({
    timestampMs,
    responseId,
    crossSchemaIdentity: _crossSchemaIdentity,
    sourceKind,
    sourcePriority,
    ...record
  }) => record);
}

const emptyAgg = () => ({
  messages: 0,
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  cost: 0,
});

function addInto(agg, r) {
  agg.messages += 1;
  agg.input += r.input;
  agg.output += r.output;
  agg.cacheRead += r.cacheRead;
  agg.cacheWrite += r.cacheWrite;
  agg.cost += r.cost;
}

/** 把 records 聚合成各维度的 stats。 */
export function buildStats(records) {
  const summary = emptyAgg();
  summary.sessions = new Set();
  summary.firstDate = null;
  summary.lastDate = null;

  const byDay = new Map();
  const byProject = new Map();
  const byModel = new Map();
  const byProvider = new Map();

  for (const r of records) {
    addInto(summary, r);
    summary.sessions.add(`${r.project}::${r.sessionId}`);
    if (!summary.firstDate || r.date < summary.firstDate) summary.firstDate = r.date;
    if (!summary.lastDate || r.date > summary.lastDate) summary.lastDate = r.date;

    if (!byDay.has(r.date)) byDay.set(r.date, emptyAgg());
    addInto(byDay.get(r.date), r);

    if (!byProject.has(r.project)) byProject.set(r.project, emptyAgg());
    addInto(byProject.get(r.project), r);

    const modelKey = `${r.provider}/${r.model}`;
    if (!byModel.has(modelKey)) byModel.set(modelKey, { provider: r.provider, model: r.model, ...emptyAgg() });
    addInto(byModel.get(modelKey), r);

    if (!byProvider.has(r.provider)) byProvider.set(r.provider, emptyAgg());
    addInto(byProvider.get(r.provider), r);
  }

  const sessionsCount = summary.sessions.size;
  delete summary.sessions;

  const sortByCost = (a, b) => b.cost - a.cost;

  return {
    summary: {
      sessions: sessionsCount,
      ...summary,
      totalTokens:
        summary.input + summary.output + summary.cacheRead + summary.cacheWrite,
    },
    byDay: Object.fromEntries([...byDay.entries()].sort(([a], [b]) => a.localeCompare(b))),
    byProject: [...byProject.entries()]
      .map(([name, v]) => ({ name, ...v }))
      .sort(sortByCost),
    byModel: [...byModel.values()].sort(sortByCost),
    byProvider: [...byProvider.entries()]
      .map(([name, v]) => ({ name, ...v }))
      .sort(sortByCost),
  };
}

export async function getStats(sessionDir) {
  const records = await loadAllRecords(sessionDir);
  return buildStats(records);
}
