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

  const auditLogger = createConsoleAuditLogger();

  const authResult = await verifyCloudflareAccessRequest(request, env);

  if (!authResult.ok) {
    auditLogger.warn('auth.denied', {reason: authResult.reason});
    return jsonResponse({error: 'Authentication failed', reason: authResult.reason}, authResult.status);
  }

  const {user} = authResult;
  auditLogger.info(user.authMode === 'local-bypass' ? 'auth.bypass' : 'auth.success', {
    userEmail: user.email,
  });

  const appleId = env.APPLE_ID?.trim() ?? '';
  const appSpecificPassword = env.APPLE_APP_SPECIFIC_PASSWORD?.trim() ?? '';
  if (appleId === '' || appSpecificPassword === '') {
    auditLogger.error('mcp.request', {reason: 'misconfigured_apple_credentials'});
    return jsonResponse({error: 'Server Misconfiguration', reason: 'misconfigured_apple_credentials'}, 500);
  }

  try {
    const caldavClient = createCalDAVClient({
      appleId,
      appSpecificPassword,
      baseUrl: env.APPLE_CALDAV_BASE_URL,
    });

    const server = createMcpServer({
      auditLogger,
      caldavClient,
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    await server.connect(transport);
    const response = await transport.handleRequest(request);

    if (response.status >= 500) {
      auditLogger.error('mcp.request', {httpStatus: response.status});
    } else if (response.status >= 400) {
      auditLogger.warn('mcp.request', {httpStatus: response.status});
    } else {
      auditLogger.info('mcp.request', {httpStatus: response.status});
    }

    return response;
  } catch (error: unknown) {
    auditLogger.error('mcp.request', {
      reason: error instanceof Error ? error.message : 'unknown_error',
    });
    return jsonResponse({error: 'Internal Server Error'}, 500);
  }
}

export default {
  fetch: handleFetch,
} satisfies ExportedHandler<Env>;
