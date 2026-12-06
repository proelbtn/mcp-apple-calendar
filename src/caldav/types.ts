/**
 * Error categories returned by the CalDAV client.
 */
export type CalDAVErrorCode =
  'unauthorized' | 'forbidden' | 'not_found' | 'conflict' | 'validation_error' | 'upstream_error' | 'parse_error';

/**
 * Structured error thrown by CalDAVClient implementations.
 */
export class CalDAVError extends Error {
  readonly code: CalDAVErrorCode;
  readonly status?: number;

  constructor(code: CalDAVErrorCode, message: string, status?: number) {
    super(message);
    this.name = 'CalDAVError';
    this.code = code;
    this.status = status;
  }
}

/**
 * Metadata for an Apple Calendar collection supporting VEVENT items.
 */
export interface AppleCalendar {
  readonly calendarId: string;
  readonly name: string;
  readonly color?: string;
  readonly description?: string;
  readonly readOnly: boolean;
}

/**
 * Input payload for Apple Calendar structured location metadata (X-APPLE-STRUCTURED-LOCATION).
 */
export interface StructuredLocationInput {
  readonly title: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly radius?: number;
}

/**
 * Parsed structured location metadata extracted from X-APPLE-STRUCTURED-LOCATION.
 */
export interface StructuredLocation {
  readonly title?: string;
  readonly latitude: number;
  readonly longitude: number;
  readonly radius?: number;
}

/**
 * Strictly allowlisted editable fields shared by create_event and update_event.
 * Other properties (such as VALARM and ATTENDEE) are preserved during updates.
 */
export interface EditableEventFields {
  readonly summary?: string;
  readonly start?: string;
  readonly end?: string;
  readonly allDay?: boolean;
  readonly description?: string | null;
  readonly location?: string | null;
  readonly structuredLocation?: StructuredLocationInput | null;
  readonly url?: string | null;
}

/**
 * Read-only representation of an iCalendar VEVENT property not modeled as a typed CalendarEvent field.
 */
export interface ICalExtraProperty {
  readonly value: string;
  readonly parameters?: Readonly<Record<string, string | readonly string[]>>;
}

/**
 * Canonical representation of a calendar event returned to MCP tools.
 * Datetimes are normalized to UTC ISO 8601 strings; all-day dates use YYYY-MM-DD.
 */
export interface CalendarEvent {
  readonly calendarId: string;
  readonly eventId: string;
  readonly etag?: string;
  readonly summary: string;
  readonly start: string;
  readonly end: string;
  readonly allDay: boolean;
  readonly description?: string;
  readonly location?: string;
  readonly structuredLocation?: StructuredLocation;
  readonly url?: string;
  readonly recurrenceRule?: string;
  readonly isRecurring: boolean;
  readonly recurrenceId?: string;
  readonly extraProperties?: Readonly<Record<string, readonly ICalExtraProperty[]>>;
}

/**
 * Input required to create a new calendar event.
 */
export interface CreateEventInput {
  readonly recurrenceRule?: string;
  readonly calendarId: string;
  readonly summary: string;
  readonly start: string;
  readonly end: string;
  readonly allDay?: boolean;
  readonly description?: string | null;
  readonly location?: string | null;
  readonly structuredLocation?: StructuredLocationInput | null;
  readonly url?: string | null;
}

/**
 * Input required to update an existing calendar event via Read-Modify-Write.
 */
export interface UpdateEventInput extends EditableEventFields {
  readonly recurrenceId?: string;
  readonly calendarId: string;
  readonly eventId: string;
  readonly etag: string;
}

/**
 * Input required to delete an event.
 */
export interface DeleteEventInput {
  readonly recurrenceId?: string;
  readonly calendarId: string;
  readonly eventId: string;
  readonly etag: string;
}

export interface DeleteEventResult {
  readonly deleted: true;
  readonly calendarId: string;
  readonly eventId: string;
  readonly recurrenceId?: string;
}

/**
 * Options for listing events across one or all calendars.
 */
export interface ListEventsOptions {
  readonly calendarId?: string;
  readonly timeMin: string;
  readonly timeMax: string;
  readonly expandRecurring?: boolean;
  readonly maxResults?: number;
}

/**
 * Options for searching events by keyword.
 */
export interface SearchEventsOptions {
  readonly recurringOnly?: boolean;
  readonly query: string;
  readonly calendarId?: string;
  readonly timeMin?: string;
  readonly timeMax?: string;
  readonly maxResults?: number;
}

/**
 * Abstract client interface for Apple Calendar (CalDAV) operations.
 * MCP tools depend solely on this interface for decoupling and testability.
 */
export interface CalDAVClient {
  listCalendars(): Promise<readonly AppleCalendar[]>;
  listEvents(options: ListEventsOptions): Promise<readonly CalendarEvent[]>;
  getEvent(calendarId: string, eventId: string): Promise<CalendarEvent>;
  searchEvents(options: SearchEventsOptions): Promise<readonly CalendarEvent[]>;
  createEvent(input: CreateEventInput): Promise<CalendarEvent>;
  updateEvent(input: UpdateEventInput): Promise<CalendarEvent>;
  deleteEvent(input: DeleteEventInput): Promise<DeleteEventResult>;
}
