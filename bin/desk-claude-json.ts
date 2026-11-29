#!/usr/bin/env bun
import { parseArgs } from "node:util";
import { claudeJsonMain } from "../src/claude-json";
import { spawnRunner } from "../src/run";

const { values } = parseArgs({ options: { model: { type: "string", default: "haiku" }, claude: { type: "string", default: "claude" } } });
const result = await claudeJsonMain({ model: values.model ?? "haiku", claude: values.claude ?? "claude", stdin: await new Response(Bun.stdin.stream()).text(), run: spawnRunner });
process.stdout.write(result.stdout);
process.stderr.write(result.stderr);
process.exitCode = result.code;
