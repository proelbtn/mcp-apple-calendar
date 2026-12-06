import {WebStandardStreamableHTTPServerTransport} from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import {verifyCloudflareAccessRequest} from './auth/access.js';
import {createCalDAVClient} from './caldav/client.js';
import {createMcpServer} from './mcp/server.js';
import {createConsoleAuditLogger} from './observability/audit.js';
import {resolveTraceContext, TRACE_ID_HEADER, withTraceIdHeader} from './observability/trace.js';
import type {Env} from './types.js';

const MCP_ENDPOINT_PATH = '/mcp';

function jsonResponse(body: Record<string, unknown>, status: number, traceId: string): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      [TRACE_ID_HEADER]: traceId,
    },
  });
}

/**
 * Cloudflare Worker fetch handler enforcing Cloudflare Access authentication
 * and routing /mcp requests to a stateless Streamable HTTP MCP server.
 */
export async function handleFetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  const startedAt = Date.now();
  const trace = resolveTraceContext(request);
  const auditLogger = createConsoleAuditLogger();
  const traceFields = {
    traceId: trace.traceId,
    requestId: trace.requestId,
    ...(trace.cfRay !== undefined ? {cfRay: trace.cfRay} : {}),
  };

  if (url.pathname !== MCP_ENDPOINT_PATH) {
    auditLogger.log({
      event: 'mcp.request',
      ...traceFields,
      method: request.method,
      path: url.pathname,
      status: 404,
      errorCode: 'not_found',
      reason: 'not_found',
      durationMs: Date.now() - startedAt,
    });
    return jsonResponse({error: 'Not Found', traceId: trace.traceId}, 404, trace.traceId);
  }

  const authResult = await verifyCloudflareAccessRequest(request, env);

  if (!authResult.ok) {
    auditLogger.log({
      event: 'auth.denied',
      ...traceFields,
      method: request.method,
      path: url.pathname,
      status: 'denied',
      httpStatus: authResult.status,
      errorCode: authResult.reason,
      reason: authResult.reason,
      durationMs: Date.now() - startedAt,
    });
    return jsonResponse(
      {error: 'Authentication failed', reason: authResult.reason, traceId: trace.traceId},
      authResult.status,
      trace.traceId,
    );
  }

  const {user} = authResult;
  auditLogger.log({
    event: user.authMode === 'local-bypass' ? 'auth.bypass' : 'auth.success',
    ...traceFields,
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
      ...traceFields,
      userEmail: user.email,
      method: request.method,
      path: url.pathname,
      status: 'error',
      httpStatus: 500,
      errorCode: 'misconfigured_apple_credentials',
      reason: 'misconfigured_apple_credentials',
      durationMs: Date.now() - startedAt,
    });
    return jsonResponse(
      {error: 'Server Misconfiguration', reason: 'misconfigured_apple_credentials', traceId: trace.traceId},
      500,
      trace.traceId,
    );
  }

  try {
    const caldavClient = createCalDAVClient({
      appleId,
      appSpecificPassword,
      baseUrl: env.APPLE_CALDAV_BASE_URL,
    });

    const server = createMcpServer({
      ...traceFields,
      userEmail: user.email,
      auditLogger,
      caldavClient,
    });

    const transport = new WebStandardStreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });
    transport.onerror = (error: Error) => {
      auditLogger.log({
        event: 'mcp.error',
        ...traceFields,
        userEmail: user.email,
        method: request.method,
        path: url.pathname,
        status: 'error',
        errorCode: 'transport_error',
        reason: error.message,
      });
    };

    await server.connect(transport);
    const response = await transport.handleRequest(request);
    const tracedResponse = withTraceIdHeader(response, trace.traceId);

    auditLogger.log({
      event: 'mcp.request',
      ...traceFields,
      userEmail: user.email,
      method: request.method,
      path: url.pathname,
      status: tracedResponse.status,
      durationMs: Date.now() - startedAt,
    });

    return tracedResponse;
  } catch (error: unknown) {
    auditLogger.log({
      event: 'mcp.request',
      ...traceFields,
      userEmail: user.email,
      method: request.method,
      path: url.pathname,
      status: 'error',
      httpStatus: 500,
      errorCode: 'internal_error',
      reason: error instanceof Error ? error.message : 'unknown_error',
      durationMs: Date.now() - startedAt,
    });
    return jsonResponse({error: 'Internal Server Error', traceId: trace.traceId}, 500, trace.traceId);
  }
}

export default {
  fetch: handleFetch,
} satisfies ExportedHandler<Env>;
