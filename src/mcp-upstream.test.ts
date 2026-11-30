import assert from "node:assert/strict";
import test from "node:test";
import type { ServerContext } from "@modelcontextprotocol/server";
import type { JsonObject } from "./json-value.js";
import type { LoggingConfig } from "./logger.js";
import {
  UpstreamMcpManager,
  upstreamToolName,
  type UpstreamMcpClient,
  type UpstreamMcpConnection,
  type UpstreamMcpServerConfig,
  type UpstreamMcpTool,
} from "./mcp-upstream.js";

const logging: LoggingConfig = {
  level: "silent",
  format: "json",
  requests: false,
  assets: false,
  toolCalls: false,
  shellCommands: false,
  trustProxy: false,
};

test("upstream MCP tools are namespaced and forwarded with the request signal", async () => {
  const server: UpstreamMcpServerConfig = {
    name: "jadx",
    enabled: true,
    command: "python",
    args: [],
    env: {},
  };
  const tools: UpstreamMcpTool[] = [{
    name: "search_class",
    title: "Search class",
    description: "Search classes in the active APK.",
    inputSchema: {
      type: "object",
      properties: { query: { type: "string" } },
      required: ["query"],
    },
  }];

  const calls: Array<{
    name: string;
    arguments: JsonObject;
    signal?: AbortSignal;
  }> = [];
  let closed = false;

  const client: UpstreamMcpClient = {
    listTools: async () => ({ tools }),
    callTool: async (params, _resultSchema, options) => {
      calls.push({
        name: params.name,
        arguments: params.arguments,
        signal: options?.signal,
      });

      return { content: [{ type: "text", text: "Search complete" }] };
    },
    close: async () => {
      closed = true;
    },
  };

  const connection: UpstreamMcpConnection = { client, tools };
  const manager = new UpstreamMcpManager(
    [server],
    logging,
    async () => connection,
  );

  const registered: Array<{
    name: string;
    definition: JsonObject;
    handler: (input: {} | null | undefined, context: ServerContext) => {} | null | undefined;
  }> = [];

  await manager.registerTools((name, definition, handler) => {
    registered.push({ name, definition, handler });
  });

  assert.equal(registered.length, 1);
  assert.equal(registered[0]?.name, "mcp_jadx_search_class");
  assert.deepEqual(registered[0]?.definition.inputSchema, tools[0]?.inputSchema);

  const signal = new AbortController().signal;
  const result = await registered[0]!.handler(
    { query: "MainActivity" },
    { mcpReq: { signal } } as unknown as ServerContext,
  );

  assert.deepEqual(calls, [{
    name: "search_class",
    arguments: { query: "MainActivity" },
    signal,
  }]);
  assert.deepEqual(result, { content: [{ type: "text", text: "Search complete" }] });

  await manager.close();
  assert.equal(closed, true);
});

test("disabled upstream MCP servers are not connected", async () => {
  let connectCount = 0;
  const manager = new UpstreamMcpManager(
    [{
      name: "jadx",
      enabled: false,
      command: "python",
      args: [],
      env: {},
    }],
    logging,
    async () => {
      connectCount += 1;
      throw new Error("must not connect");
    },
  );

  await manager.registerTools(() => {
    assert.fail("disabled server must not register tools");
  });

  assert.equal(connectCount, 0);
  await manager.close();
});

test("upstream tool names include the configured server namespace", () => {
  assert.equal(upstreamToolName("jadx", "search_class"), "mcp_jadx_search_class");
});
