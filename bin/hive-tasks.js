#!/usr/bin/env node
import { run } from "../src/cli.js";

try {
  run(process.argv.slice(2));
} catch (error) {
  process.stderr.write("hive-tasks: " + (error && error.message ? error.message : String(error)) + "\n");
  process.exit(1);
}
