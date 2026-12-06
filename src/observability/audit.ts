/**
 * Supported audit event categories emitted by the Worker and MCP tools.
 */
export type AuditEventType = 'auth.success' | 'auth.bypass' | 'auth.denied' | 'mcp.request' | 'mcp.tool_call' | 'mcp.error';

/**
 * Structured audit payload recorded to Workers Logs.
 * Never store raw JWTs, cookies, Apple IDs, or upstream secret values here.
 */
export interface AuditLogEntry {
  readonly event: AuditEventType;
  readonly traceId: string;
  readonly requestId: string;
  readonly cfRay?: string;
  readonly userEmail?: string;
  readonly method?: string;
  readonly path?: string;
  readonly toolName?: string;
  readonly status: 'ok' | 'denied' | 'error' | number;
  readonly errorCode?: string;
  readonly httpStatus?: number;
  readonly reason?: string;
  readonly durationMs?: number;
}

/**
 * Abstraction for emitting structured audit events.
 */
export interface AuditLogger {
  log(entry: AuditLogEntry): void;
}

/**
 * Creates an AuditLogger that writes single-line JSON records to console
 * using severity-appropriate methods for ingestion by Cloudflare Workers Logs.
 */
export function createConsoleAuditLogger(): AuditLogger {
  return {
    log(entry: AuditLogEntry): void {
      const record = {
        type: 'audit',
        timestamp: new Date().toISOString(),
        ...entry,
      };
      const serialized = JSON.stringify(record);
      if (entry.status === 'error' || (typeof entry.status === 'number' && entry.status >= 500)) {
        console.error(serialized);
        return;
      }
      if (entry.status === 'denied' || (typeof entry.status === 'number' && entry.status >= 400)) {
        console.warn(serialized);
        return;
      }
      console.log(serialized);
    },
  };
}
