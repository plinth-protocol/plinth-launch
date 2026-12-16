#!/usr/bin/env node
// stdio entry point. See tools.mjs for the tool definitions and the key principle.
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { buildServer } from "./tools.mjs";

const server = buildServer();
await server.connect(new StdioServerTransport());
