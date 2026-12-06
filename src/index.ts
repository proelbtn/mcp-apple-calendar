import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {verifyCloudflareAccessRequest} from './auth/access.js';
import {createCalDAVClient} from './caldav/client.js';
import {createMcpServer} from './mcp/server.js';
import {createConsoleAuditLogger} from './observability/audit.js';
import type {Env} from './types.js';

const MCP_ENDPOINT_PATH = '/mcp';

function jsonResponse(body: Record<string, unknown>, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {'Content-Type': 'application/json; charset=utf-8'},
  });
}

/**
 * Cloudflare Worker fetch handler enforcing Cloudflare Access authentication
 * and routing /mcp requests to a stateless Streamable HTTP MCP server.
 */
export async function handleFetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname !== MCP_ENDPOINT_PATH) {
    return jsonResponse({error: 'Not Found'}, 404);
  }

  const requestId = crypto.randomUUID();
  const startedAt = Date.now();
  const auditLogger = createConsoleAuditLogger();

  const authResult = await verifyCloudflareAccessRequest(request, env);

  if (!authResult.ok) {
    auditLogger.log({
      event: 'auth.denied',
      requestId,
      method: request.method,
      path: url.pathname,
      status: 'denied',
      reason: authResult.reason,
      durationMs: Date.now() - startedAt,
    });
    return jsonResponse({error: 'Authentication failed', reason: authResult.reason}, authResult.status);
  }

  const {user} = authResult;
  auditLogger.log({
    event: user.authMode === 'local-bypass' ? 'auth.bypass' : 'auth.success',
    requestId,
    userEmail: user.email,
    method: request.method,
    path: url.pathname,
    status: 'ok',
  });

  const appleId = env.APPLE_ID?.trim() ?? '';
  const appSpecificPassword = env.APPLE_APP_SPECIFIC_PASSWORD?.trim() ?? '';
  if (appleId === '' || appSpecificPassword === '') {
    auditLogger.log({
      event: 'mcp.request',
      requestId,
      userEmail: user.email,
      method: request.method,
      path: url.pathname,
      status: 'error',
      reason: 'misconfigured_apple_credentials',
      durationMs: Date.now() - startedAt,
    });
    return jsonResponse({error: 'Server Misconfiguration', reason: 'misconfigured_apple_credentials'}, 500);
  }

  try {
    const caldavClient = createCalDAVClient({
      appleId,
      appSpecificPassword,
      baseUrl: env.APPLE_CALDAV_BASE_URL,
    });

    const server = createMcpServer({
      requestId,
      userEmail: user.email,
      auditLogger,
      caldavClient,
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    await server.connect(transport);
    const response = await transport.handleRequest(request);

    auditLogger.log({
      event: 'mcp.request',
      requestId,
      userEmail: user.email,
      method: request.method,
      path: url.pathname,
      status: response.status,
      durationMs: Date.now() - startedAt,
    });

    return response;
  } catch (error: unknown) {
    auditLogger.log({
      event: 'mcp.request',
      requestId,
      userEmail: user.email,
      method: request.method,
      path: url.pathname,
      status: 'error',
      reason: error instanceof Error ? error.message : 'unknown_error',
      durationMs: Date.now() - startedAt,
    });
    return jsonResponse({error: 'Internal Server Error'}, 500);
  }
}

export default {
  fetch: handleFetch,
} satisfies ExportedHandler<Env>;
