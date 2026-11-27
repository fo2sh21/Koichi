#!/usr/bin/env bun
import { koichiMain } from "../src/runtime/koichi-main.ts";

process.exit(await koichiMain(process.argv.slice(2)));
