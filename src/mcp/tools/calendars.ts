import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {CalDAVError, type CalDAVClient} from '../../caldav/types.js';
import type {AuditLogger} from '../../observability/audit.js';

export interface ToolContext {
  readonly requestId: string;
  readonly userEmail: string;
  readonly auditLogger: AuditLogger;
  readonly caldavClient: CalDAVClient;
}

/**
 * Wraps an MCP tool execution with audit logging and normalized error payloads.
 */
export async function executeToolWithAudit<T>(toolName: string, context: ToolContext, handler: () => Promise<T>) {
  const startedAt = Date.now();
  try {
    const result = await handler();
    context.auditLogger.log({
      event: 'mcp.tool_call',
      requestId: context.requestId,
      userEmail: context.userEmail,
      toolName,
      status: 'ok',
      durationMs: Date.now() - startedAt,
    });
    return {
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(result, null, 2),
        },
      ],
    };
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'unknown_error';
    const code = error instanceof CalDAVError ? error.code : 'internal_error';
    const status = error instanceof CalDAVError ? error.status : undefined;

    context.auditLogger.log({
      event: 'mcp.tool_call',
      requestId: context.requestId,
      userEmail: context.userEmail,
      toolName,
      status: 'error',
      reason: `${code}: ${message}`,
      durationMs: Date.now() - startedAt,
    });

    return {
      isError: true,
      content: [
        {
          type: 'text' as const,
          text: JSON.stringify(
            {
              error: {
                code,
                message,
                ...(status !== undefined ? {status} : {}),
              },
            },
            null,
            2,
          ),
        },
      ],
    };
  }
}

/**
 * Registers calendar discovery tools on the MCP server.
 */
export function registerCalendarTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'list_calendars',
    {
      description: 'Lists available Apple calendars (VEVENT collections). Use calendarId values from this tool in event tools.',
      inputSchema: {},
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async () =>
      executeToolWithAudit('list_calendars', context, async () => {
        const calendars = await context.caldavClient.listCalendars();
        return {calendars};
      }),
  );
}
