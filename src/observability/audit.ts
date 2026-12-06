/**
 * Supported audit event categories emitted by the Worker and MCP tools.
 */
export type AuditEventType = 'auth.success' | 'auth.bypass' | 'auth.denied' | 'mcp.request' | 'mcp.tool_call';

/**
 * Supported audit log levels mapped to console methods.
 */
export type AuditLogLevel = 'info' | 'warn' | 'error';

/**
 * Arbitrary structured metadata attached to an audit record.
 * Never pass raw JWTs, cookies, Apple IDs, or upstream secret values here.
 */
export type AuditFields = Readonly<Record<string, unknown>>;

/**
 * Abstraction for emitting structured audit events.
 */
export interface AuditLogger {
  info(event: AuditEventType, fields?: AuditFields): void;
  warn(event: AuditEventType, fields?: AuditFields): void;
  error(event: AuditEventType, fields?: AuditFields): void;
}

function emitAuditLog(level: AuditLogLevel, event: AuditEventType, fields?: AuditFields): void {
  const line = JSON.stringify({
    ...fields,
    type: 'audit',
    timestamp: new Date().toISOString(),
    level,
    message: event,
    event,
  });

  if (level === 'error') {
    console.error(line);
  } else if (level === 'warn') {
    console.warn(line);
  } else {
    console.log(line);
  }
}

/**
 * Creates an AuditLogger that writes single-line JSON records to console
 * for ingestion by Cloudflare Workers Logs.
 */
export function createConsoleAuditLogger(): AuditLogger {
  return {
    info(event, fields) {
      emitAuditLog('info', event, fields);
    },
    warn(event, fields) {
      emitAuditLog('warn', event, fields);
    },
    error(event, fields) {
      emitAuditLog('error', event, fields);
    },
  };
}
