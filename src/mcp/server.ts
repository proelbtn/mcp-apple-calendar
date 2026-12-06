import {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import type {CalDAVClient} from '../caldav/types.js';
import type {AuditLogger} from '../observability/audit.js';
import {registerCalendarTools} from './tools/calendars.js';
import {registerEventTools} from './tools/events.js';

/**
 * Dependencies required to construct an auth-independent McpServer instance.
 */
export interface CreateMcpServerDependencies {
  readonly requestId: string;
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

  const toolContext = {
    requestId: deps.requestId,
    userEmail: deps.userEmail,
    auditLogger: deps.auditLogger,
    caldavClient: deps.caldavClient,
  };

  registerCalendarTools(server, toolContext);
  registerEventTools(server, toolContext);

  return server;
}
