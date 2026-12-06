import type {McpServer} from '@modelcontextprotocol/sdk/server/mcp.js';
import {z} from 'zod';
import {executeToolWithAudit, type ToolContext} from './calendars.js';

const UTC_DATETIME_HINT =
  'ISO 8601 UTC date-time string (e.g. "2026-06-01T09:00:00Z"). For all-day events, use "YYYY-MM-DD" (end date is exclusive per RFC 5545).';

const recurrenceIdSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    'Original occurrence start (recurrenceId from list_events or search_events). Use an ISO 8601 UTC date-time, or YYYY-MM-DD for all-day series.',
  );

const structuredLocationSchema = z
  .object({
    title: z
      .string()
      .min(1)
      .describe('Display name of the venue or place (stored in X-TITLE; optionally include address lines separated by newline).'),
    latitude: z.number().min(-90).max(90).describe('WGS84 latitude in decimal degrees.'),
    longitude: z.number().min(-180).max(180).describe('WGS84 longitude in decimal degrees.'),
    radius: z.number().min(0).optional().describe('Optional geofence radius in meters (stored in X-APPLE-RADIUS).'),
  })
  .strict();

const LOCATION_INTERACTION_HINT =
  'Location rules: passing only location sets LOCATION and clears X-APPLE-STRUCTURED-LOCATION; passing only structuredLocation sets X-APPLE-STRUCTURED-LOCATION and clears LOCATION (pass location too if non-Apple clients need plain text); passing both updates both; passing location: "" clears both (cannot be combined with structuredLocation).';

const editableFieldsShape = {
  summary: z.string().min(1).describe('Title of the event.'),
  start: z.string().min(1).describe(`Start time. ${UTC_DATETIME_HINT}`),
  end: z.string().min(1).describe(`End time. ${UTC_DATETIME_HINT}`),
  allDay: z.boolean().optional().describe('Set true for an all-day event using YYYY-MM-DD start and exclusive YYYY-MM-DD end.'),
  description: z.string().optional().describe('Event description.'),
  location: z.string().optional().describe(`Plain-text event location (LOCATION). ${LOCATION_INTERACTION_HINT}`),
  structuredLocation: structuredLocationSchema
    .optional()
    .describe(`Apple Calendar structured location (X-APPLE-STRUCTURED-LOCATION). ${LOCATION_INTERACTION_HINT}`),
  url: z.string().optional().describe('Associated URL.'),
};

const listEventsSchema = z
  .object({
    calendarId: z.string().min(1).optional().describe('Target calendarId from list_calendars. Omit to query across all calendars.'),
    timeMin: z.string().min(1).describe('Inclusive lower bound in ISO 8601 UTC format (e.g. "2026-06-01T00:00:00Z").'),
    timeMax: z.string().min(1).describe('Exclusive upper bound in ISO 8601 UTC format (e.g. "2026-06-30T23:59:59Z").'),
    expandRecurring: z.boolean().optional().describe('Expand recurring RRULE events within the requested range (default: true).'),
    maxResults: z.number().int().min(1).max(500).optional().describe('Maximum number of events to return (default: 100, max: 500).'),
  })
  .strict();

const getEventSchema = z
  .object({
    calendarId: z.string().min(1).describe('Target calendarId from list_calendars.'),
    eventId: z.string().min(1).describe('Event identifier (eventId).'),
  })
  .strict();

const searchEventsSchema = z
  .object({
    recurringOnly: z.boolean().optional().describe('Return only recurring series and occurrences (default: false).'),
    query: z
      .string()
      .min(1)
      .describe('Case-insensitive keyword matched against summary, description, location, and structuredLocation.title.'),
    calendarId: z.string().min(1).optional().describe('Target calendarId from list_calendars. Omit to search across all calendars.'),
    timeMin: z.string().min(1).optional().describe('Optional lower bound in ISO 8601 UTC format (must be paired with timeMax).'),
    timeMax: z.string().min(1).optional().describe('Optional upper bound in ISO 8601 UTC format (must be paired with timeMin).'),
    maxResults: z.number().int().min(1).max(500).optional().describe('Maximum number of events to return (default: 100, max: 500).'),
  })
  .strict();

const createEventSchema = z
  .object({
    calendarId: z.string().min(1).describe('Target calendarId from list_calendars.'),
    ...editableFieldsShape,
    recurrenceRule: z.string().min(1).optional().describe('RFC 5545 RRULE value, for example FREQ=WEEKLY;BYDAY=MO;COUNT=10.'),
  })
  .strict();

const updateEventSchema = z
  .object({
    recurrenceId: recurrenceIdSchema,
    calendarId: z.string().min(1).describe('Target calendarId from list_calendars.'),
    eventId: z.string().min(1).describe('Event identifier (eventId) to update.'),
    etag: z.string().min(1).describe('Required ETag obtained from get_event or list_events for optimistic concurrency control (If-Match).'),
    summary: editableFieldsShape.summary.optional(),
    start: editableFieldsShape.start.optional(),
    end: editableFieldsShape.end.optional(),
    allDay: editableFieldsShape.allDay,
    description: z.string().optional().describe('Event description. Pass "" to clear or omit to leave unchanged.'),
    location: z
      .string()
      .optional()
      .describe(
        `Plain-text event location (LOCATION). Pass "" to clear both location and structuredLocation. ${LOCATION_INTERACTION_HINT}`,
      ),
    structuredLocation: structuredLocationSchema
      .optional()
      .describe(`Apple Calendar structured location (X-APPLE-STRUCTURED-LOCATION). ${LOCATION_INTERACTION_HINT}`),
    url: z.string().optional().describe('Associated URL. Pass "" to clear or omit to leave unchanged.'),
  })
  .strict();

const deleteEventSchema = z
  .object({
    recurrenceId: recurrenceIdSchema,
    calendarId: z.string().min(1).describe('Target calendarId from list_calendars.'),
    eventId: z.string().min(1).describe('Event identifier (eventId) to delete.'),
    etag: z.string().min(1).describe('Required ETag obtained from get_event or list_events for optimistic concurrency control (If-Match).'),
  })
  .strict();

/**
 * Registers event query and mutation tools on the MCP server.
 */
export function registerEventTools(server: McpServer, context: ToolContext): void {
  server.registerTool(
    'list_events',
    {
      description: 'Lists Apple Calendar events within a UTC time range, optionally expanding recurring events.',
      inputSchema: listEventsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      executeToolWithAudit('list_events', context, async () => {
        const events = await context.caldavClient.listEvents({
          calendarId: args.calendarId,
          timeMin: args.timeMin,
          timeMax: args.timeMax,
          expandRecurring: args.expandRecurring,
          maxResults: args.maxResults,
        });
        return {events};
      }),
  );

  server.registerTool(
    'get_event',
    {
      description: 'Retrieves full details and ETag for a single Apple Calendar event.',
      inputSchema: getEventSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      executeToolWithAudit('get_event', context, async () => {
        const event = await context.caldavClient.getEvent(args.calendarId, args.eventId);
        return {event};
      }),
  );

  server.registerTool(
    'search_events',
    {
      description: 'Searches Apple Calendar events by keyword across summary, description, location, and structuredLocation.title.',
      inputSchema: searchEventsSchema,
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      executeToolWithAudit('search_events', context, async () => {
        const events = await context.caldavClient.searchEvents({
          query: args.query,
          recurringOnly: args.recurringOnly,
          calendarId: args.calendarId,
          timeMin: args.timeMin,
          timeMax: args.timeMax,
          maxResults: args.maxResults,
        });
        return {events};
      }),
  );

  server.registerTool(
    'create_event',
    {
      description: 'Creates a new Apple Calendar event. Supply recurrenceRule to create a recurring series.',
      inputSchema: createEventSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    async (args) =>
      executeToolWithAudit('create_event', context, async () => {
        const event = await context.caldavClient.createEvent({
          calendarId: args.calendarId,
          recurrenceRule: args.recurrenceRule,
          summary: args.summary,
          start: args.start,
          end: args.end,
          allDay: args.allDay,
          description: args.description,
          location: args.location,
          structuredLocation: args.structuredLocation,
          url: args.url,
        });
        return {event};
      }),
  );

  server.registerTool(
    'update_event',
    {
      description:
        'Updates only the provided allowlisted fields (summary, start, end, allDay, description, location, structuredLocation, url) on an existing event while preserving all other iCalendar properties. Supply recurrenceId to create or update an exception for one occurrence. Passing only location clears X-APPLE-STRUCTURED-LOCATION; passing only structuredLocation clears LOCATION; passing location: "" clears both.',
      inputSchema: updateEventSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      executeToolWithAudit('update_event', context, async () => {
        const event = await context.caldavClient.updateEvent({
          calendarId: args.calendarId,
          eventId: args.eventId,
          etag: args.etag,
          recurrenceId: args.recurrenceId,
          summary: args.summary,
          start: args.start,
          end: args.end,
          allDay: args.allDay,
          description: args.description,
          location: args.location,
          structuredLocation: args.structuredLocation,
          url: args.url,
        });
        return {event};
      }),
  );

  server.registerTool(
    'delete_event',
    {
      description:
        'Deletes one occurrence when recurrenceId is supplied. Otherwise deletes the event resource, including the entire series for recurring events.',
      inputSchema: deleteEventSchema,
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    async (args) =>
      executeToolWithAudit('delete_event', context, async () => {
        return context.caldavClient.deleteEvent({
          calendarId: args.calendarId,
          eventId: args.eventId,
          etag: args.etag,
          recurrenceId: args.recurrenceId,
        });
      }),
  );
}
