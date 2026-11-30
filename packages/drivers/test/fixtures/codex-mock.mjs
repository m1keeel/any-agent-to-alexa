#!/usr/bin/env node
/* Minimal Codex CLI JSONL mock for tests. */
import { writeFileSync } from "node:fs";

const argv = process.argv.slice(2);

if (argv.includes("--version")) {
  process.stdout.write("codex-cli 0.5.0\n");
  process.exit(0);
}

if (process.env.CODEX_ARGS_FILE) {
  writeFileSync(process.env.CODEX_ARGS_FILE, JSON.stringify(argv));
}

const prompt = argv[argv.length - 1] ?? "";
const resumedThread = argv.includes("resume") ? argv[argv.length - 2] : "thread-1";

function send(payload) {
  process.stdout.write(`${JSON.stringify(payload)}\n`);
}

if (prompt.includes("hang")) {
  setInterval(() => {}, 1000);
} else if (prompt.includes("error")) {
  send({ type: "thread.started", thread_id: resumedThread });
  send({ type: "error", message: "mock codex failure" });
} else if (prompt.includes("exit")) {
  process.stderr.write("mock exit failure\n");
  process.exit(3);
} else {
  send({ type: "thread.started", thread_id: resumedThread });
  send({
    type: "item.started",
    item: { id: "cmd-1", type: "command_execution", command: "npm test" },
  });
  send({
    type: "item.completed",
    item: { id: "cmd-1", type: "command_execution", command: "npm test" },
  });
  send({
    type: "item.started",
    item: { id: "patch-1", type: "file_change", path: "src/app.ts" },
  });
  send({
    type: "item.completed",
    item: { id: "msg-1", type: "agent_message", text: "**All tests pass.**" },
  });
  send({ type: "turn.completed" });
}
