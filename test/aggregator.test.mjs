// 基础测试：聚合逻辑
import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import { loadAllRecords, buildStats } from "../src/aggregator.mjs";

async function setupFixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokamak-test-"));
  const projDir = path.join(root, "--my-project--");
  await fs.mkdir(projDir, { recursive: true });

  const lines = [
    JSON.stringify({
      type: "session",
      version: 3,
      id: "s1",
      timestamp: "2026-06-10T01:00:00.000Z",
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-06-10T01:01:00.000Z",
      message: {
        role: "assistant",
        provider: "deepseek",
        model: "deepseek-v4-pro",
        usage: {
          input: 100,
          output: 200,
          cacheRead: 1000,
          cacheWrite: 0,
          cost: { total: 0.05 },
        },
      },
    }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-06-11T02:00:00.000Z",
      message: {
        role: "assistant",
        provider: "deepseek",
        model: "deepseek-v4-flash",
        usage: {
          input: 50,
          output: 80,
          cacheRead: 200,
          cacheWrite: 0,
          cost: { total: 0.01 },
        },
      },
    }),
    // user message without usage — should be ignored
    JSON.stringify({
      type: "message",
      timestamp: "2026-06-11T02:00:30.000Z",
      message: { role: "user", content: [] },
    }),
  ];
  await fs.writeFile(path.join(projDir, "s1.jsonl"), lines.join("\n"));
  return root;
}

test("loadAllRecords extracts only assistant messages with usage", async () => {
  const root = await setupFixture();
  const records = await loadAllRecords(root);
  assert.equal(records.length, 2);
  assert.equal(records[0].provider, "deepseek");
  assert.equal(records[0].input, 100);
  assert.equal(records[0].date, "2026-06-10");
  assert.equal(records[1].date, "2026-06-11");
});

test("buildStats aggregates by day, project, model, provider", async () => {
  const root = await setupFixture();
  const stats = await (async () => {
    const records = await loadAllRecords(root);
    return buildStats(records);
  })();

  assert.equal(stats.summary.messages, 2);
  assert.equal(stats.summary.sessions, 1);
  assert.equal(stats.summary.input, 150);
  assert.equal(stats.summary.output, 280);
  assert.equal(stats.summary.cacheRead, 1200);
  assert.equal(Number(stats.summary.cost.toFixed(4)), 0.06);
  assert.equal(stats.summary.firstDate, "2026-06-10");
  assert.equal(stats.summary.lastDate, "2026-06-11");

  assert.equal(Object.keys(stats.byDay).length, 2);
  assert.equal(stats.byDay["2026-06-10"].input, 100);
  assert.equal(stats.byDay["2026-06-11"].input, 50);

  assert.equal(stats.byProject.length, 1);
  assert.equal(stats.byProject[0].name, "my-project");
  assert.equal(stats.byProject[0].messages, 2);

  assert.equal(stats.byModel.length, 2);
  // Sorted by cost desc — pro (0.05) before flash (0.01)
  assert.equal(stats.byModel[0].model, "deepseek-v4-pro");
  assert.equal(stats.byModel[1].model, "deepseek-v4-flash");

  assert.equal(stats.byProvider.length, 1);
  assert.equal(stats.byProvider[0].name, "deepseek");
});

test("loads nested subagent transcripts, filters roles, and deduplicates responseId", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokamak-subagents-test-"));
  const projDir = path.join(root, "--nested-project--");
  const artifactsDir = path.join(projDir, "subagent-artifacts", "nested");
  await fs.mkdir(artifactsDir, { recursive: true });

  const duplicateMessage = {
    role: "assistant",
    provider: "openai",
    model: "gpt-main",
    content: [{ type: "text", text: "shared response" }],
    usage: {
      input: 10,
      output: 20,
      cacheRead: 30,
      cacheWrite: 0,
      cost: { total: 0.01 },
    },
  };
  await fs.writeFile(path.join(projDir, "main.jsonl"), [
    JSON.stringify({ type: "session", id: "main-session" }),
    JSON.stringify({
      type: "message",
      timestamp: "2026-07-01T01:00:00.000Z",
      responseId: "resp-shared",
      message: duplicateMessage,
    }),
  ].join("\n"));

  const transcript = [
    // Same model response copied into the transcript: count it only once.
    {
      recordType: "message",
      runId: "child-run",
      timestamp: "2026-07-01T01:00:01.000Z",
      role: "assistant",
      model: "gpt-main",
      // Real pi-subagents transcripts can omit the canonical entry-level
      // responseId and provider while retaining the same assistant payload.
      message: { ...duplicateMessage, provider: undefined },
    },
    // A different provider/model with top-level transcript usage.
    {
      recordType: "message",
      runId: "child-run",
      timestamp: "2026-07-02T02:00:00.000Z",
      role: "assistant",
      provider: "anthropic",
      model: "claude-child",
      usage: { input: 5, output: 7, cacheRead: 11, cacheWrite: 2, cost: 0.02 },
      message: { role: "assistant", responseId: "resp-child", content: [] },
    },
    {
      recordType: "message",
      runId: "child-run",
      timestamp: "2026-07-02T02:00:01.000Z",
      role: "user",
      usage: { input: 999, cost: 9 },
      message: { role: "user" },
    },
    {
      recordType: "message",
      runId: "child-run",
      timestamp: "2026-07-02T02:00:02.000Z",
      role: "toolResult",
      usage: { output: 999, cost: 9 },
      message: { role: "toolResult" },
    },
  ];
  await fs.writeFile(
    path.join(artifactsDir, "child_transcript.jsonl"),
    transcript.map(JSON.stringify).join("\n"),
  );

  const records = await loadAllRecords(root);
  assert.equal(records.length, 2);

  const main = records.find((record) => record.model === "gpt-main");
  assert.equal(main.sessionId, "main");
  assert.equal(main.provider, "openai");
  assert.equal(main.timestamp, "2026-07-01T01:00:00.000Z");

  const child = records.find((record) => record.model === "claude-child");
  assert.equal(child.sessionId, "child-run");
  assert.equal(child.provider, "anthropic");
  assert.equal(child.project, "nested-project");
  assert.equal(child.cost, 0.02);

  const stats = buildStats(records);
  assert.equal(stats.summary.messages, 2);
  assert.equal(stats.summary.sessions, 2);
  assert.equal(stats.summary.input, 15);
  assert.deepEqual(
    stats.byModel.map(({ provider, model }) => ({ provider, model })),
    [
      { provider: "anthropic", model: "claude-child" },
      { provider: "openai", model: "gpt-main" },
    ],
  );
});

test("does not collapse same-schema messages without responseId", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokamak-no-response-id-test-"));
  const projDir = path.join(root, "--same-payload-project--");
  const artifactsDir = path.join(projDir, "subagent-artifacts");
  await fs.mkdir(artifactsDir, { recursive: true });

  const message = {
    role: "assistant",
    provider: "openai",
    model: "gpt-same",
    content: [{ type: "text", text: "identical" }],
    usage: { input: 4, output: 2, cacheRead: 0, cacheWrite: 0, cost: { total: 0.01 } },
  };

  await fs.writeFile(path.join(projDir, "first.jsonl"), JSON.stringify({
    type: "message",
    timestamp: "2026-07-03T01:00:00.000Z",
    message,
  }));
  await fs.writeFile(path.join(projDir, "second.jsonl"), JSON.stringify({
    type: "message",
    timestamp: "2026-07-03T02:00:00.000Z",
    message,
  }));

  const transcriptRecord = (timestamp) => JSON.stringify({
    recordType: "message",
    runId: `run-${timestamp}`,
    timestamp,
    role: "assistant",
    model: "gpt-transcript-same",
    usage: { input: 3, output: 1, cacheRead: 0, cacheWrite: 0, cost: 0.005 },
    message: { role: "assistant", content: [{ type: "text", text: "same transcript" }] },
  });
  await fs.writeFile(path.join(artifactsDir, "transcripts.jsonl"), [
    transcriptRecord("2026-07-04T01:00:00.000Z"),
    transcriptRecord("2026-07-04T02:00:00.000Z"),
  ].join("\n"));

  const records = await loadAllRecords(root);
  assert.equal(records.length, 4);
  assert.equal(records.filter((record) => record.model === "gpt-same").length, 2);
  assert.equal(records.filter((record) => record.model === "gpt-transcript-same").length, 2);
});

test("respects distinct responseIds and project boundaries during fallback", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "tokamak-authoritative-id-test-"));
  const projectA = path.join(root, "--project-a--");
  const projectBArtifacts = path.join(root, "--project-b--", "subagent-artifacts");
  await fs.mkdir(path.join(projectA, "subagent-artifacts"), { recursive: true });
  await fs.mkdir(projectBArtifacts, { recursive: true });

  const sharedMessage = {
    role: "assistant",
    provider: "openai",
    model: "gpt-authoritative",
    content: [{ type: "text", text: "same payload" }],
    usage: { input: 8, output: 3, cacheRead: 1, cacheWrite: 0, cost: { total: 0.02 } },
  };
  await fs.writeFile(path.join(projectA, "canonical.jsonl"), JSON.stringify({
    type: "message",
    timestamp: "2026-07-05T01:00:00.000Z",
    responseId: "resp-a",
    message: sharedMessage,
  }));
  await fs.writeFile(
    path.join(projectA, "subagent-artifacts", "distinct-id.jsonl"),
    JSON.stringify({
      recordType: "message",
      runId: "run-distinct",
      timestamp: "2026-07-05T01:00:01.000Z",
      responseId: "resp-b",
      role: "assistant",
      message: sharedMessage,
    }),
  );
  await fs.writeFile(
    path.join(projectBArtifacts, "other-project.jsonl"),
    JSON.stringify({
      recordType: "message",
      runId: "run-other-project",
      timestamp: "2026-07-05T01:00:01.000Z",
      role: "assistant",
      message: sharedMessage,
    }),
  );

  const records = await loadAllRecords(root);
  assert.equal(records.length, 3);
  assert.equal(records.filter((record) => record.project === "project-a").length, 2);
  assert.equal(records.filter((record) => record.project === "project-b").length, 1);
});

test("loadAllRecords handles missing sessions dir gracefully", async () => {
  const records = await loadAllRecords("/nonexistent/path/that/does/not/exist");
  assert.deepEqual(records, []);
});

test("buildStats handles empty input", () => {
  const stats = buildStats([]);
  assert.equal(stats.summary.messages, 0);
  assert.equal(stats.summary.sessions, 0);
  assert.deepEqual(stats.byDay, {});
  assert.deepEqual(stats.byProject, []);
});
