import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { ServerContext } from "@modelcontextprotocol/server";
import { jsonObject, optionalFields } from "./json-value.js";
import type { JsonObject, WireInput } from "./json-value.js";
import type { StdioMcpServerConfig } from "./config-schema.js";
import { logEvent } from "./logger.js";
import type { LoggingConfig } from "./logger.js";
import { expandHomePath } from "./roots.js";
import { unsafeNarrow } from "./unsafe-narrow.js";
import { DEVSPACE_VERSION } from "./version.js";
import type { JsonSchemaToolRegistrar } from "./mcp-modern-server.js";

export interface UpstreamMcpServerConfig extends StdioMcpServerConfig {
  name: string;
}

export interface UpstreamMcpTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: WireInput;
  outputSchema?: WireInput;
  annotations?: WireInput;
  _meta?: WireInput;
}

export interface UpstreamMcpClient {
  listTools(params?: { cursor?: string }): Promise<{
    tools: UpstreamMcpTool[];
    nextCursor?: string;
  }>;
  callTool(
    params: { name: string; arguments: JsonObject },
    resultSchema?: undefined,
    options?: { signal?: AbortSignal },
  ): Promise<WireInput>;
  close(): Promise<void>;
}

export interface UpstreamMcpConnection {
  client: UpstreamMcpClient;
  tools: UpstreamMcpTool[];
}

export type UpstreamMcpConnector = (
  server: UpstreamMcpServerConfig,
) => Promise<UpstreamMcpConnection>;

export function upstreamToolName(serverName: string, toolName: string): string {
  return `mcp_${serverName}_${toolName}`;
}

export class UpstreamMcpManager {
  private readonly connections = new Map<string, Promise<UpstreamMcpConnection>>();
  private closed = false;

  constructor(
    private readonly servers: readonly UpstreamMcpServerConfig[],
    private readonly logging: LoggingConfig,
    private readonly connector: UpstreamMcpConnector = connectStdioMcpServer,
  ) {}

  async registerTools(registerTool: JsonSchemaToolRegistrar): Promise<void> {
    const enabledServers = this.servers.filter((server) => server.enabled);

    await Promise.all(enabledServers.map(async (server) => {
      let connection: UpstreamMcpConnection;

      try {
        connection = await this.getConnection(server);
      } catch (error) {
        logEvent(this.logging, "warn", "upstream_mcp_connect_failed", {
          server: server.name,
          error: errorMessage(error),
        });

        return;
      }

      for (const tool of connection.tools) {
        const exposedName = upstreamToolName(server.name, tool.name);

        if (exposedName.length > 128) {
          logEvent(this.logging, "warn", "upstream_mcp_tool_skipped", {
            server: server.name,
            tool: tool.name,
            reason: "exposed tool name exceeds 128 characters",
          });

          continue;
        }

        try {
          const definition = toolDefinition(server, tool);
          registerTool(exposedName, definition, (input, context) =>
            this.forwardTool(server, tool, input, context.mcpReq.signal));
        } catch (error) {
          logEvent(this.logging, "warn", "upstream_mcp_tool_registration_failed", {
            server: server.name,
            tool: tool.name,
            error: errorMessage(error),
          });
        }
      }

      logEvent(this.logging, "info", "upstream_mcp_tools_registered", {
        server: server.name,
        toolCount: connection.tools.length,
      });
    }));
  }

  async close(): Promise<void> {
    this.closed = true;

    const pendingConnections = Array.from(this.connections.values());
    this.connections.clear();

    const settled = await Promise.allSettled(pendingConnections);
    await Promise.allSettled(
      settled
        .filter((result): result is PromiseFulfilledResult<UpstreamMcpConnection> =>
          result.status === "fulfilled")
        .map((result) => result.value.client.close()),
    );
  }

  private getConnection(server: UpstreamMcpServerConfig): Promise<UpstreamMcpConnection> {
    if (this.closed) {
      return Promise.reject(new Error("Upstream MCP manager is closed."));
    }

    const existing = this.connections.get(server.name);
    if (existing) return existing;

    const pending = this.connector(server);
    this.connections.set(server.name, pending);

    void pending.catch(() => {
      if (this.connections.get(server.name) === pending) {
        this.connections.delete(server.name);
      }
    });

    return pending;
  }

  private async forwardTool(
    server: UpstreamMcpServerConfig,
    tool: UpstreamMcpTool,
    input: WireInput,
    signal: AbortSignal,
  ): Promise<WireInput> {
    let connection: UpstreamMcpConnection | undefined;

    try {
      const args = input === undefined || input === null
        ? {}
        : jsonObject(input, `Arguments for ${server.name}/${tool.name}`);

      connection = await this.getConnection(server);

      return await connection.client.callTool(
        { name: tool.name, arguments: args },
        undefined,
        { signal },
      );
    } catch (error) {
      if (connection && !signal.aborted) {
        this.connections.delete(server.name);
        await connection.client.close().catch(() => undefined);
      }

      logEvent(this.logging, "warn", "upstream_mcp_tool_call_failed", {
        server: server.name,
        tool: tool.name,
        error: errorMessage(error),
      });

      return {
        isError: true,
        content: [{
          type: "text",
          text: `Upstream MCP tool ${server.name}/${tool.name} failed: ${errorMessage(error)}`,
        }],
      };
    }
  }
}

async function connectStdioMcpServer(
  server: UpstreamMcpServerConfig,
): Promise<UpstreamMcpConnection> {
  const transport = new StdioClientTransport({
    command: server.command,
    args: server.args,
    env: processEnvironment(server.env),
    stderr: "inherit",
    ...optionalFields(server.cwd
      ? { cwd: resolve(expandHomePath(server.cwd)) }
      : undefined),
  });

  const client = new Client({
    name: `devspace-${server.name}-client`,
    version: DEVSPACE_VERSION,
  });

  try {
    await client.connect(transport);

    const tools: UpstreamMcpTool[] = [];
    let cursor: string | undefined;

    do {
      const page = await client.listTools(cursor ? { cursor } : undefined);

      tools.push(...page.tools.map((tool) => ({
        name: tool.name,
        ...optionalFields(tool.title === undefined ? undefined : { title: tool.title }),
        ...optionalFields(tool.description === undefined ? undefined : { description: tool.description }),
        inputSchema: unsafeNarrow<WireInput>(tool.inputSchema),
        ...optionalFields(tool.outputSchema === undefined
          ? undefined
          : { outputSchema: unsafeNarrow<WireInput>(tool.outputSchema) }),
        ...optionalFields(tool.annotations === undefined
          ? undefined
          : { annotations: unsafeNarrow<WireInput>(tool.annotations) }),
        ...optionalFields(tool._meta === undefined
          ? undefined
          : { _meta: unsafeNarrow<WireInput>(tool._meta) }),
      })));

      cursor = page.nextCursor;
    } while (cursor);

    return {
      client: unsafeNarrow<UpstreamMcpClient>(client),
      tools,
    };
  } catch (error) {
    await client.close().catch(() => undefined);
    throw error;
  }
}

function processEnvironment(overrides: Record<string, string>): Record<string, string> {
  const environment: Record<string, string> = {};

  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) environment[key] = value;
  }

  return { ...environment, ...overrides };
}

function toolDefinition(
  server: UpstreamMcpServerConfig,
  tool: UpstreamMcpTool,
): JsonObject {
  return {
    title: tool.title ?? `${server.name}: ${tool.name}`,
    description: tool.description ?? `Forwarded from the ${server.name} MCP server.`,
    inputSchema: jsonObject(tool.inputSchema, `Input schema for ${server.name}/${tool.name}`),
    ...optionalFields(tool.outputSchema === undefined
      ? undefined
      : { outputSchema: jsonObject(tool.outputSchema, `Output schema for ${server.name}/${tool.name}`) }),
    ...optionalFields(tool.annotations === undefined
      ? undefined
      : { annotations: jsonObject(tool.annotations, `Annotations for ${server.name}/${tool.name}`) }),
    ...optionalFields(tool._meta === undefined
      ? undefined
      : { _meta: jsonObject(tool._meta, `Metadata for ${server.name}/${tool.name}`) }),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
