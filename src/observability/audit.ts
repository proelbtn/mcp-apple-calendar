/**
 * Supported audit event categories emitted by the Worker and MCP tools.
 */
export type AuditEventType = 'auth.success' | 'auth.bypass' | 'auth.denied' | 'mcp.request' | 'mcp.tool_call';

/**
 * Structured audit payload recorded to Workers Logs.
 * Never store raw JWTs, cookies, Apple IDs, or upstream secret values here.
 */
export interface AuditLogEntry {
  readonly event: AuditEventType;
  readonly requestId: string;
  readonly userEmail?: string;
  readonly method?: string;
  readonly path?: string;
  readonly toolName?: string;
  readonly status: 'ok' | 'denied' | 'error' | number;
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
 * Creates an AuditLogger that writes single-line JSON records to console.log
 * for ingestion by Cloudflare Workers Logs.
 */
export function createConsoleAuditLogger(): AuditLogger {
  return {
    log(entry: AuditLogEntry): void {
      const record = {
        type: 'audit',
        timestamp: new Date().toISOString(),
        ...entry,
      };
      console.log(JSON.stringify(record));
    },
  };
}
