import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {InMemoryTransport} from '@modelcontextprotocol/sdk/inMemory.js';
import {describe, expect, it} from 'vitest';
import {CalDAVError, type CalDAVClient, type CalendarEvent} from '../src/caldav/types.js';
import {createMcpServer} from '../src/mcp/server.js';
import {createConsoleAuditLogger} from '../src/observability/audit.js';

function createMockCalDAVClient(): CalDAVClient {
  const sampleEvent: CalendarEvent = {
    calendarId: 'home',
    eventId: 'evt-1',
    etag: '"etag-1"',
    summary: 'Team Sync',
    start: '2026-06-10T09:00:00.000Z',
    end: '2026-06-10T10:00:00.000Z',
    allDay: false,
    description: 'Weekly agenda',
    location: 'Online',
    isRecurring: false,
  };

  return {
    async listCalendars() {
      return [
        {
          calendarId: 'home',
          name: 'Home',
          color: '#0E61B9FF',
          readOnly: false,
        },
      ];
    },
    async listEvents() {
      return [sampleEvent];
    },
    async getEvent(_calendarId, eventId) {
      if (eventId === 'missing') {
        throw new CalDAVError('not_found', 'Event not found', 404);
      }
      return sampleEvent;
    },
    async searchEvents() {
      return [sampleEvent];
    },
    async createEvent(input) {
      return {
        calendarId: input.calendarId,
        eventId: 'evt-created',
        etag: '"etag-created"',
        summary: input.summary,
        start: input.start,
        end: input.end,
        allDay: input.allDay ?? false,
        ...(input.description ? {description: input.description} : {}),
        ...(input.location ? {location: input.location} : {}),
        ...(input.structuredLocation ? {structuredLocation: input.structuredLocation} : {}),
        ...(input.url ? {url: input.url} : {}),
        isRecurring: false,
      };
    },
    async updateEvent(input) {
      return {
        ...sampleEvent,
        calendarId: input.calendarId,
        eventId: input.eventId,
        etag: '"etag-2"',
        ...(input.summary !== undefined ? {summary: input.summary} : {}),
        ...(input.location === '' || input.location === null
          ? {location: undefined}
          : input.location !== undefined
            ? {location: input.location}
            : {}),
      };
    },
    async deleteEvent(input) {
      return {
        deleted: true,
        calendarId: input.calendarId,
        eventId: input.eventId,
      };
    },
  };
}

function parseTextPayload(result: Awaited<ReturnType<Client['callTool']>>): Record<string, unknown> {
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  if (first === undefined || !('text' in first) || typeof first.text !== 'string') {
    throw new Error('Expected text content in MCP tool response');
  }
  return JSON.parse(first.text) as Record<string, unknown>;
}

describe('MCP server (auth-free InMemoryTransport execution)', () => {
  it('registers all 7 tools with expected annotations and executes CRUD workflows', async () => {
    const server = createMcpServer({
      auditLogger: createConsoleAuditLogger(),
      caldavClient: createMockCalDAVClient(),
    });

    const client = new Client({name: 'test-client', version: '1.0.0'});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const listedTools = await client.listTools();
      const toolNames = listedTools.tools.map((t) => t.name).sort();
      expect(toolNames).toEqual([
        'create_event',
        'delete_event',
        'get_event',
        'list_calendars',
        'list_events',
        'search_events',
        'update_event',
      ]);

      const deleteTool = listedTools.tools.find((t) => t.name === 'delete_event');
      expect(deleteTool?.annotations?.destructiveHint).toBe(true);

      // Ensure every tool property uses single-type JSON Schema (no type arrays like ["string", "null"]).
      for (const tool of listedTools.tools) {
        const properties = tool.inputSchema.properties as Record<string, {type?: unknown}> | undefined;
        if (properties !== undefined) {
          for (const propSchema of Object.values(properties)) {
            expect(Array.isArray(propSchema.type)).toBe(false);
          }
        }
      }

      const calendarsPayload = parseTextPayload(await client.callTool({name: 'list_calendars', arguments: {}}));
      expect(calendarsPayload.calendars).toHaveLength(1);

      const eventsPayload = parseTextPayload(
        await client.callTool({
          name: 'list_events',
          arguments: {
            timeMin: '2026-06-01T00:00:00Z',
            timeMax: '2026-06-30T23:59:59Z',
          },
        }),
      );
      expect(eventsPayload.events).toHaveLength(1);

      const getPayload = parseTextPayload(
        await client.callTool({
          name: 'get_event',
          arguments: {calendarId: 'home', eventId: 'evt-1'},
        }),
      );
      expect(getPayload.event).toMatchObject({eventId: 'evt-1'});

      const searchPayload = parseTextPayload(
        await client.callTool({
          name: 'search_events',
          arguments: {query: 'Sync'},
        }),
      );
      expect(searchPayload.events).toHaveLength(1);

      const createdPayload = parseTextPayload(
        await client.callTool({
          name: 'create_event',
          arguments: {
            calendarId: 'home',
            summary: 'New Event',
            start: '2026-06-11T09:00:00Z',
            end: '2026-06-11T10:00:00Z',
            structuredLocation: {
              title: 'Apple Park',
              address: 'One Apple Park Way',
              latitude: 37.3346,
              longitude: -122.009,
              radius: 100,
            },
          },
        }),
      );
      expect(createdPayload.event).toMatchObject({
        eventId: 'evt-created',
        summary: 'New Event',
        structuredLocation: {
          title: 'Apple Park',
          address: 'One Apple Park Way',
          latitude: 37.3346,
          longitude: -122.009,
          radius: 100,
        },
      });

      const updatedPayload = parseTextPayload(
        await client.callTool({
          name: 'update_event',
          arguments: {
            calendarId: 'home',
            eventId: 'evt-1',
            etag: '"etag-1"',
            summary: 'Updated Sync',
            location: '',
          },
        }),
      );
      expect(updatedPayload.event).toMatchObject({summary: 'Updated Sync', etag: '"etag-2"'});
      expect((updatedPayload.event as Record<string, unknown>).location).toBeUndefined();

      const deletedPayload = parseTextPayload(
        await client.callTool({
          name: 'delete_event',
          arguments: {calendarId: 'home', eventId: 'evt-1', etag: '"etag-2"'},
        }),
      );
      expect(deletedPayload).toEqual({
        deleted: true,
        calendarId: 'home',
        eventId: 'evt-1',
      });
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });

  it('rejects non-allowlisted fields on create_event and update_event and normalizes errors', async () => {
    const server = createMcpServer({
      auditLogger: createConsoleAuditLogger(),
      caldavClient: createMockCalDAVClient(),
    });

    const client = new Client({name: 'test-client', version: '1.0.0'});
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);

    try {
      const rejectedUpdate = await client.callTool({
        name: 'update_event',
        arguments: {
          calendarId: 'home',
          eventId: 'evt-1',
          etag: '"etag-1"',
          summary: 'Attempt RRULE Injection',
          rrule: 'FREQ=DAILY',
        },
      });
      expect(rejectedUpdate.isError).toBe(true);

      const missingEtagUpdate = await client.callTool({
        name: 'update_event',
        arguments: {
          calendarId: 'home',
          eventId: 'evt-1',
          summary: 'Missing ETag',
        },
      });
      expect(missingEtagUpdate.isError).toBe(true);

      const missingEtagDelete = await client.callTool({
        name: 'delete_event',
        arguments: {
          calendarId: 'home',
          eventId: 'evt-1',
        },
      });
      expect(missingEtagDelete.isError).toBe(true);

      const rejectedCreate = await client.callTool({
        name: 'create_event',
        arguments: {
          calendarId: 'home',
          summary: 'Attempt Attendee Injection',
          start: '2026-06-11T09:00:00Z',
          end: '2026-06-11T10:00:00Z',
          attendees: ['other@example.com'],
        },
      });
      expect(rejectedCreate.isError).toBe(true);

      const notFoundResult = await client.callTool({
        name: 'get_event',
        arguments: {calendarId: 'home', eventId: 'missing'},
      });
      expect(notFoundResult.isError).toBe(true);
      expect(parseTextPayload(notFoundResult)).toEqual({
        error: {
          code: 'not_found',
          message: 'Event not found',
          status: 404,
        },
      });
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});
