#!/usr/bin/env node
/* Mock generic CLI agent used by driver tests. */
const args = process.argv.slice(2);
const mode = args[0] ?? "echo";

if (mode === "--version") {
  process.stdout.write("mock-cli 1.0.0\n");
  process.exit(0);
}

if (mode === "echo") {
  process.stdout.write(args[1] ?? "");
  process.exit(0);
}

if (mode === "args") {
  process.stdout.write(JSON.stringify(args.slice(1)));
  process.exit(0);
}

if (mode === "json") {
  process.stdout.write(
    JSON.stringify({
      session: { id: "json-session" },
      response: { text: "JSON answer" },
    })
  );
  process.exit(0);
}

if (mode === "json-lines") {
  process.stdout.write("starting...\n");
  process.stdout.write(`${JSON.stringify({ session: { id: "line-session" }, response: "line answer" })}\n`);
  process.exit(0);
}

if (mode === "invalid-json") {
  process.stdout.write("this is not json\n");
  process.exit(0);
}

if (mode === "fail") {
  process.stderr.write("generic failure\n");
  process.exit(2);
}

if (mode === "hang") {
  const timer = setInterval(() => {}, 1000);
  process.on("SIGTERM", () => {
    clearInterval(timer);
    process.exit(0);
  });
} else {
  process.stdout.write("unknown mode\n");
  process.exit(0);
}
