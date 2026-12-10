#!/usr/bin/env bun
import { runRelayCommand } from "./core/relay-command";

runRelayCommand(process.argv.slice(2));
await new Promise(() => {});
