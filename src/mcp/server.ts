import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CalDAVClient} from '../caldav/types.js';
import type {AuditLogger} from '../observability/audit.js';
import {registerCalendarTools} from './tools/calendars.js';
import {registerEventTools} from './tools/events.js';

/**
 * Dependencies required to construct an auth-independent McpServer instance.
 */
export interface CreateMcpServerDependencies {
  readonly traceId: string;
  readonly requestId?: string;
  readonly cfRay?: string;
  readonly userEmail: string;
  readonly auditLogger: AuditLogger;
  readonly caldavClient: CalDAVClient;
}

/**
 * Builds a fresh stateless McpServer instance with all Apple Calendar tools registered.
 * Depends only on CalDAVClient and has no coupling to Cloudflare Access or HTTP headers.
 */
export function createMcpServer(deps: CreateMcpServerDependencies): McpServer {
  const server = new McpServer({
    name: 'mcp-apple-calendar',
    title: 'Apple Calendar MCP',
    version: '1.0.0',
  });

  const requestId = deps.requestId ?? deps.traceId;
  const cfRayField = deps.cfRay !== undefined ? {cfRay: deps.cfRay} : {};

  server.server.onerror = (error: Error) => {
    deps.auditLogger.log({
      event: 'mcp.error',
      traceId: deps.traceId,
      requestId,
      ...cfRayField,
      userEmail: deps.userEmail,
      status: 'error',
      errorCode: 'protocol_error',
      reason: error.message,
    });
  };

  const toolContext = {
    traceId: deps.traceId,
    requestId,
    ...cfRayField,
    userEmail: deps.userEmail,
    auditLogger: deps.auditLogger,
    caldavClient: deps.caldavClient,
  };

  registerCalendarTools(server, toolContext);
  registerEventTools(server, toolContext);

  return server;
}
