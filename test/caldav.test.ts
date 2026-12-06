import {describe, expect, it} from 'vitest';
import {createCalDAVClient} from '../src/caldav/client.js';
import {buildNewEventIcs, mergeUpdateEventIcs, mutateOccurrenceIcs, parseCalendarEventsFromIcs} from '../src/caldav/ical.js';
import {CalDAVError} from '../src/caldav/types.js';
import {parseCalendarHomeHref, parseCalendarQueryReport, parseCalendars, parsePrincipalHref} from '../src/caldav/xml.js';

const CALENDAR_HOME_URL = 'https://p01-caldav.icloud.com/123456789/calendars/';

describe('CalDAV XML parsers', () => {
  it('parses principal and calendar-home-set hrefs', () => {
    const principalXml = `<?xml version="1.0" encoding="utf-8"?>
      <multistatus xmlns="DAV:">
        <response>
          <href>/</href>
          <propstat>
            <prop>
              <current-user-principal>
                <href>/123456789/principal/</href>
              </current-user-principal>
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
      </multistatus>`;

    const homeXml = `<?xml version="1.0" encoding="utf-8"?>
      <multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
        <response>
          <href>/123456789/principal/</href>
          <propstat>
            <prop>
              <c:calendar-home-set>
                <href>https://p01-caldav.icloud.com/123456789/calendars/</href>
              </c:calendar-home-set>
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
      </multistatus>`;

    expect(parsePrincipalHref(principalXml)).toBe('/123456789/principal/');
    expect(parseCalendarHomeHref(homeXml)).toBe('https://p01-caldav.icloud.com/123456789/calendars/');
  });

  it('filters out VTODO, inbox/outbox, and home collections when listing calendars', () => {
    const calendarsXml = `<?xml version="1.0" encoding="utf-8"?>
      <multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav" xmlns:a="http://apple.com/ns/ical/">
        <response>
          <href>/123456789/calendars/</href>
          <propstat>
            <prop>
              <resourcetype><collection/></resourcetype>
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
        <response>
          <href>/123456789/calendars/inbox/</href>
          <propstat>
            <prop>
              <displayname>Inbox</displayname>
              <resourcetype><collection/><c:calendar/><c:schedule-inbox/></resourcetype>
              <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
        <response>
          <href>/123456789/calendars/tasks/</href>
          <propstat>
            <prop>
              <displayname>Reminders</displayname>
              <resourcetype><collection/><c:calendar/></resourcetype>
              <c:supported-calendar-component-set><c:comp name="VTODO"/></c:supported-calendar-component-set>
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
        <response>
          <href>/123456789/calendars/home/</href>
          <propstat>
            <prop>
              <displayname>Home</displayname>
              <resourcetype><collection/><c:calendar/></resourcetype>
              <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
              <a:calendar-color>#0E61B9FF</a:calendar-color>
              <current-user-privilege-set>
                <privilege><read/></privilege>
                <privilege><write/></privilege>
              </current-user-privilege-set>
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
        <response>
          <href>/123456789/calendars/holidays/</href>
          <propstat>
            <prop>
              <displayname>Holidays</displayname>
              <resourcetype><collection/><c:calendar/></resourcetype>
              <c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set>
              <current-user-privilege-set>
                <privilege><read/></privilege>
              </current-user-privilege-set>
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
      </multistatus>`;

    const calendars = parseCalendars(calendarsXml, CALENDAR_HOME_URL);
    expect(calendars).toEqual([
      {
        calendarId: 'home',
        name: 'Home',
        color: '#0E61B9FF',
        readOnly: false,
      },
      {
        calendarId: 'holidays',
        name: 'Holidays',
        readOnly: true,
      },
    ]);
  });

  it('parses single-item REPORT response cleanly', () => {
    const reportXml = `<?xml version="1.0" encoding="utf-8"?>
      <multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav">
        <response>
          <href>/123456789/calendars/home/event-1.ics</href>
          <propstat>
            <prop>
              <getetag>"etag-1"</getetag>
              <c:calendar-data>BEGIN:VCALENDAR\r\nVERSION:2.0\r\nEND:VCALENDAR</c:calendar-data>
            </prop>
            <status>HTTP/1.1 200 OK</status>
          </propstat>
        </response>
      </multistatus>`;

    expect(parseCalendarQueryReport(reportXml)).toEqual([
      {
        href: '/123456789/calendars/home/event-1.ics',
        etag: '"etag-1"',
        calendarData: 'BEGIN:VCALENDAR\nVERSION:2.0\nEND:VCALENDAR',
      },
    ]);
  });
});

describe('iCalendar parsing, building, and Read-Modify-Write merging', () => {
  it('normalizes VTIMEZONE events to UTC and expands RRULE with EXDATE and overrides', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Example//Test//EN',
      'BEGIN:VTIMEZONE',
      'TZID:Asia/Tokyo',
      'BEGIN:STANDARD',
      'DTSTART:19700101T000000',
      'TZOFFSETFROM:+0900',
      'TZOFFSETTO:+0900',
      'TZNAME:JST',
      'END:STANDARD',
      'END:VTIMEZONE',
      'BEGIN:VEVENT',
      'UID:recur-1',
      'DTSTAMP:20260601T000000Z',
      'DTSTART;TZID=Asia/Tokyo:20260601T090000',
      'DTEND;TZID=Asia/Tokyo:20260601T100000',
      'SUMMARY:Daily Standup',
      'RRULE:FREQ=DAILY;COUNT=4',
      'EXDATE;TZID=Asia/Tokyo:20260602T090000',
      'END:VEVENT',
      'BEGIN:VEVENT',
      'UID:recur-1',
      'RECURRENCE-ID;TZID=Asia/Tokyo:20260603T090000',
      'DTSTAMP:20260601T000000Z',
      'DTSTART;TZID=Asia/Tokyo:20260603T110000',
      'DTEND;TZID=Asia/Tokyo:20260603T120000',
      'SUMMARY:Daily Standup (Shifted)',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const events = parseCalendarEventsFromIcs({
      icsText: ics,
      calendarId: 'work',
      etag: '"etag-recur"',
      expandRecurring: true,
      rangeStart: new Date('2026-06-01T00:00:00Z'),
      rangeEnd: new Date('2026-06-05T00:00:00Z'),
    });

    expect(events).toHaveLength(3);
    expect(events[0]).toMatchObject({
      eventId: 'recur-1',
      summary: 'Daily Standup',
      start: '2026-06-01T00:00:00.000Z',
      end: '2026-06-01T01:00:00.000Z',
      isRecurring: true,
    });
    expect(events[1]).toMatchObject({
      summary: 'Daily Standup (Shifted)',
      start: '2026-06-03T02:00:00.000Z',
      end: '2026-06-03T03:00:00.000Z',
      isRecurring: true,
    });
    expect(events[2]).toMatchObject({
      summary: 'Daily Standup',
      start: '2026-06-04T00:00:00.000Z',
      end: '2026-06-04T01:00:00.000Z',
      isRecurring: true,
    });
  });

  it('preserves DATE identifiers when excluding an all-day occurrence', () => {
    const icsText = buildNewEventIcs('holiday', {
      summary: 'Holiday',
      start: '2026-06-01',
      end: '2026-06-02',
      allDay: true,
      recurrenceRule: 'FREQ=DAILY;UNTIL=20260603',
    });
    const excluded = mutateOccurrenceIcs(icsText, '2026-06-01');
    expect(excluded.icsText).toContain('EXDATE;VALUE=DATE:20260601');
    const events = parseCalendarEventsFromIcs({
      icsText: excluded.icsText,
      calendarId: 'home',
      expandRecurring: true,
      rangeStart: new Date('2026-06-01'),
      rangeEnd: new Date('2026-06-04'),
    });
    expect(events.map(({recurrenceId}) => recurrenceId)).toEqual(['2026-06-02', '2026-06-03']);
  });

  it('builds valid timed and all-day events and rejects invalid ranges', () => {
    const timedIcs = buildNewEventIcs('evt-timed', {
      summary: 'Planning',
      start: '2026-06-10T10:00:00Z',
      end: '2026-06-10T11:00:00Z',
      description: 'Quarterly sync',
      location: 'Room A',
      url: 'https://example.com/meeting',
    });

    const parsedTimed = parseCalendarEventsFromIcs({
      icsText: timedIcs,
      calendarId: 'work',
      expandRecurring: false,
    });
    expect(parsedTimed[0]).toMatchObject({
      eventId: 'evt-timed',
      summary: 'Planning',
      start: '2026-06-10T10:00:00.000Z',
      end: '2026-06-10T11:00:00.000Z',
      allDay: false,
      description: 'Quarterly sync',
      location: 'Room A',
      url: 'https://example.com/meeting',
    });

    const allDayIcs = buildNewEventIcs('evt-allday', {
      summary: 'Offsite',
      start: '2026-06-15',
      end: '2026-06-16',
      allDay: true,
    });
    const parsedAllDay = parseCalendarEventsFromIcs({
      icsText: allDayIcs,
      calendarId: 'work',
      expandRecurring: false,
    });
    expect(parsedAllDay[0]).toMatchObject({
      eventId: 'evt-allday',
      summary: 'Offsite',
      start: '2026-06-15',
      end: '2026-06-16',
      allDay: true,
    });

    expect(() =>
      buildNewEventIcs('bad', {
        summary: 'Invalid',
        start: '2026-06-10T12:00:00Z',
        end: '2026-06-10T11:00:00Z',
      }),
    ).toThrow(CalDAVError);
  });

  it('merges only allowlisted fields while preserving Apple-specific properties, alarms, attendees, and RRULE', () => {
    const existingIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//iCloud Calendar//EN',
      'BEGIN:VEVENT',
      'UID:keep-props-1',
      'DTSTAMP:20260601T000000Z',
      'DTSTART:20260610T090000Z',
      'DTEND:20260610T100000Z',
      'SUMMARY:Original Title',
      'DESCRIPTION:Original Description',
      'LOCATION:Old Room',
      'SEQUENCE:2',
      'RRULE:FREQ=WEEKLY;COUNT=5',
      'ORGANIZER;CN="Organizer":mailto:organizer@example.com',
      'ATTENDEE;CN="Guest":mailto:guest@example.com',
      'X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC',
      'BEGIN:VALARM',
      'ACTION:DISPLAY',
      'DESCRIPTION:Reminder',
      'TRIGGER:-PT15M',
      'END:VALARM',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const updatedIcs = mergeUpdateEventIcs(existingIcs, {
      summary: 'Updated Title',
      location: null,
    });

    expect(updatedIcs).toContain('SUMMARY:Updated Title');
    expect(updatedIcs).toContain('DESCRIPTION:Original Description');
    expect(updatedIcs).not.toContain('LOCATION:Old Room');
    expect(updatedIcs).toContain('SEQUENCE:3');
    expect(updatedIcs).toContain('RRULE:FREQ=WEEKLY;COUNT=5');
    expect(updatedIcs).toContain('ORGANIZER');
    expect(updatedIcs).toContain('ATTENDEE');
    expect(updatedIcs).toContain('X-APPLE-TRAVEL-ADVISORY-BEHAVIOR:AUTOMATIC');
    expect(updatedIcs).toContain('BEGIN:VALARM');
    expect(updatedIcs).toContain('DTSTART:20260610T090000Z');
  });

  it('deserializes and roundtrips RFC 6868 parameters (X-APPLE-STRUCTURED-LOCATION, ATTENDEE CN, multi-value) when location fields are omitted on update', () => {
    const existingIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//macOS 15.0//EN',
      'BEGIN:VEVENT',
      'UID:evt-structured-1',
      'DTSTAMP:20260601T000000Z',
      'DTSTART:20260610T090000Z',
      'DTEND:20260610T100000Z',
      'SUMMARY:Meeting',
      'LOCATION:札幌市時計台',
      'ATTENDEE;CN=George Herman ^\'Babe^\' Ruth;DELEGATED-TO="mailto:a^\',^\'b@example.com","mailto:c@example.com":mailto:babe@example.com',
      'X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS=1-1-1 Example\\nFloor 2;X-APPLE-RADIUS=100;X-APPLE-REFERENCEFRAME=1;X-TITLE="札幌市時計台^n北海道札幌市中央区北1条西2丁目":geo:43.062571,141.353495',
      'SEQUENCE:1',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const updatedIcs = mergeUpdateEventIcs(existingIcs, {
      summary: 'Updated Meeting',
    });

    const unfoldedUpdatedIcs = updatedIcs.replace(/\r\n[ \t]|\n[ \t]/g, '');
    expect(unfoldedUpdatedIcs).toContain('SUMMARY:Updated Meeting');
    expect(unfoldedUpdatedIcs).toContain('LOCATION:札幌市時計台');
    expect(unfoldedUpdatedIcs).toContain('X-TITLE="札幌市時計台^n北海道札幌市中央区北1条西2丁目"');
    expect(unfoldedUpdatedIcs).toContain('X-ADDRESS=1-1-1 Example\\nFloor 2');
    expect(unfoldedUpdatedIcs).not.toContain('^^n');

    const [parsed] = parseCalendarEventsFromIcs({
      icsText: updatedIcs,
      calendarId: 'cal-1',
      etag: '"etag-2"',
    });

    expect(parsed.summary).toBe('Updated Meeting');
    expect(parsed.location).toBe('札幌市時計台');
    expect(parsed.structuredLocation).toEqual({
      title: '札幌市時計台\n北海道札幌市中央区北1条西2丁目',
      latitude: 43.062571,
      longitude: 141.353495,
      radius: 100,
    });
    expect(parsed.extraProperties?.ATTENDEE).toEqual([
      {
        value: 'mailto:babe@example.com',
        parameters: {
          CN: 'George Herman "Babe" Ruth',
          'DELEGATED-TO': ['mailto:a","b@example.com', 'mailto:c@example.com'],
        },
      },
    ]);
    expect(parsed.extraProperties?.['X-APPLE-STRUCTURED-LOCATION']).toEqual([
      {
        value: 'geo:43.062571,141.353495',
        parameters: {
          'X-ADDRESS': '1-1-1 Example\\nFloor 2',
          'X-APPLE-RADIUS': '100',
          'X-APPLE-REFERENCEFRAME': '1',
          'X-TITLE': '札幌市時計台\n北海道札幌市中央区北1条西2丁目',
        },
      },
    ]);
  });

  it('builds X-APPLE-STRUCTURED-LOCATION with RFC 6868 encoding without X-ADDRESS and preserves title verbatim in X-TITLE', () => {
    const structuredIcs = buildNewEventIcs('evt-sloc-1', {
      summary: 'Visit',
      start: '2026-06-10T09:00:00Z',
      end: '2026-06-10T10:00:00Z',
      location: '札幌市時計台',
      structuredLocation: {
        title: '札幌市時計台\n北海道札幌市中央区北1条西2丁目',
        latitude: 43.062571,
        longitude: 141.353495,
        radius: 100,
      },
    });

    const unfolded = structuredIcs.replace(/\r\n[ \t]|\n[ \t]/g, '');
    expect(unfolded).toContain('LOCATION:札幌市時計台');
    expect(unfolded).toContain('X-APPLE-STRUCTURED-LOCATION;VALUE=URI;');
    expect(unfolded).not.toContain('X-ADDRESS=');
    expect(unfolded).toContain('X-APPLE-RADIUS=100');
    expect(unfolded).toContain('X-APPLE-REFERENCEFRAME=1');
    expect(unfolded).toContain('X-TITLE="札幌市時計台^n北海道札幌市中央区北1条西2丁目":geo:43.062571,141.353495');

    const [parsed] = parseCalendarEventsFromIcs({icsText: structuredIcs, calendarId: 'home'});
    expect(parsed.structuredLocation).toEqual({
      title: '札幌市時計台\n北海道札幌市中央区北1条西2丁目',
      latitude: 43.062571,
      longitude: 141.353495,
      radius: 100,
    });
    expect(parsed.extraProperties?.['X-APPLE-STRUCTURED-LOCATION']).toHaveLength(1);

    const withoutAddressIcs = buildNewEventIcs('evt-sloc-2', {
      summary: 'Pin Drop',
      start: '2026-06-10T09:00:00Z',
      end: '2026-06-10T10:00:00Z',
      structuredLocation: {
        title: 'Meeting Spot',
        latitude: 35.681236,
        longitude: 139.767125,
      },
    });
    const [parsedNoAddr] = parseCalendarEventsFromIcs({icsText: withoutAddressIcs, calendarId: 'home'});
    expect(parsedNoAddr.location).toBeUndefined();
    expect(parsedNoAddr.structuredLocation).toEqual({
      title: 'Meeting Spot',
      latitude: 35.681236,
      longitude: 139.767125,
    });
  });

  it('applies location and structuredLocation transition rules and rejects contradictory inputs', () => {
    const baseIcs = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//macOS 15.0//EN',
      'BEGIN:VEVENT',
      'UID:evt-loc-matrix',
      'DTSTAMP:20260601T000000Z',
      'DTSTART:20260610T090000Z',
      'DTEND:20260610T100000Z',
      'SUMMARY:Matrix',
      'LOCATION:Old Place',
      'X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-APPLE-MAPKIT-HANDLE=stale-handle;X-TITLE=Old Place:geo:35.0,139.0',
      'SEQUENCE:1',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    // 1. location only -> updates LOCATION and removes X-APPLE-STRUCTURED-LOCATION
    const locationOnly = mergeUpdateEventIcs(baseIcs, {location: 'Zoom'});
    const [parsedLocationOnly] = parseCalendarEventsFromIcs({icsText: locationOnly, calendarId: 'home'});
    expect(parsedLocationOnly.location).toBe('Zoom');
    expect(parsedLocationOnly.structuredLocation).toBeUndefined();
    expect(parsedLocationOnly.extraProperties?.['X-APPLE-STRUCTURED-LOCATION']).toBeUndefined();

    // 2. structuredLocation only -> removes LOCATION and replaces X-APPLE-STRUCTURED-LOCATION (dropping stale MapKit handle)
    const structuredOnly = mergeUpdateEventIcs(baseIcs, {
      structuredLocation: {
        title: 'Tokyo Station',
        latitude: 35.681236,
        longitude: 139.767125,
      },
    });
    const [parsedStructuredOnly] = parseCalendarEventsFromIcs({icsText: structuredOnly, calendarId: 'home'});
    expect(parsedStructuredOnly.location).toBeUndefined();
    expect(parsedStructuredOnly.structuredLocation).toEqual({
      title: 'Tokyo Station',
      latitude: 35.681236,
      longitude: 139.767125,
    });
    expect(
      parsedStructuredOnly.extraProperties?.['X-APPLE-STRUCTURED-LOCATION']?.[0].parameters?.['X-APPLE-MAPKIT-HANDLE'],
    ).toBeUndefined();

    // 3. both provided -> updates both
    const both = mergeUpdateEventIcs(baseIcs, {
      location: 'Tokyo Station',
      structuredLocation: {
        title: 'Tokyo Station',
        latitude: 35.681236,
        longitude: 139.767125,
      },
    });
    const [parsedBoth] = parseCalendarEventsFromIcs({icsText: both, calendarId: 'home'});
    expect(parsedBoth.location).toBe('Tokyo Station');
    expect(parsedBoth.structuredLocation?.title).toBe('Tokyo Station');

    // 4. location: "" -> clears both LOCATION and X-APPLE-STRUCTURED-LOCATION
    const cleared = mergeUpdateEventIcs(baseIcs, {location: ''});
    const [parsedCleared] = parseCalendarEventsFromIcs({icsText: cleared, calendarId: 'home'});
    expect(parsedCleared.location).toBeUndefined();
    expect(parsedCleared.structuredLocation).toBeUndefined();
    expect(parsedCleared.extraProperties?.['X-APPLE-STRUCTURED-LOCATION']).toBeUndefined();

    // 5. location: "" with structuredLocation -> validation_error
    expect(() =>
      mergeUpdateEventIcs(baseIcs, {
        location: '',
        structuredLocation: {title: 'Invalid', latitude: 35.0, longitude: 139.0},
      }),
    ).toThrow(CalDAVError);
  });
});

describe('CalDAVClient HTTP flows', () => {
  it('performs discovery once, queries events, creates, updates with If-Match, and deletes', async () => {
    const recordedCalls: Array<{
      method: string;
      url: string;
      headers: Record<string, string>;
      body?: string;
    }> = [];
    let storedVersion = 1;
    let storedEtag = '"etag-v1"';
    let storedIcs = buildNewEventIcs('evt-100', {
      summary: 'Initial Event',
      start: '2026-06-20T09:00:00Z',
      end: '2026-06-20T10:00:00Z',
      location: 'Tokyo',
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headersObj = new Headers(init?.headers);
      const headers: Record<string, string> = {};
      headersObj.forEach((v, k) => {
        headers[k] = v;
      });
      const body = typeof init?.body === 'string' ? init.body : undefined;
      recordedCalls.push({method, url, headers, body});

      if (method === 'PROPFIND' && url === 'https://caldav.icloud.com/') {
        return new Response(
          `<?xml version="1.0"?><multistatus xmlns="DAV:"><response><href>/</href><propstat><prop><current-user-principal><href>/123456789/principal/</href></current-user-principal></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          {status: 207},
        );
      }
      if (method === 'PROPFIND' && url === 'https://caldav.icloud.com/123456789/principal/') {
        return new Response(
          `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><response><href>/123456789/principal/</href><propstat><prop><c:calendar-home-set><href>${CALENDAR_HOME_URL}</href></c:calendar-home-set></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          {status: 207},
        );
      }
      if (method === 'PROPFIND' && url === CALENDAR_HOME_URL) {
        return new Response(
          `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><response><href>/123456789/calendars/home/</href><propstat><prop><displayname>Home</displayname><resourcetype><collection/><c:calendar/></resourcetype><c:supported-calendar-component-set><c:comp name="VEVENT"/></c:supported-calendar-component-set></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          {status: 207},
        );
      }
      if (method === 'REPORT' && url === `${CALENDAR_HOME_URL}home/`) {
        return new Response(
          `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><response><href>/123456789/calendars/home/evt-100.ics</href><propstat><prop><getetag>${storedEtag}</getetag><c:calendar-data>${storedIcs}</c:calendar-data></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          {status: 207},
        );
      }
      if (method === 'GET' && url === `${CALENDAR_HOME_URL}home/evt-100.ics`) {
        return new Response(storedIcs, {status: 200, headers: {ETag: storedEtag}});
      }
      if (method === 'PUT' && url === `${CALENDAR_HOME_URL}home/evt-100.ics`) {
        expect(headers['if-match']).toBe(storedEtag);
        storedIcs = body ?? storedIcs;
        storedVersion += 1;
        storedEtag = `"etag-v${storedVersion}"`;
        return new Response(null, {status: 204, headers: {ETag: storedEtag}});
      }
      if (method === 'PUT' && url.startsWith(`${CALENDAR_HOME_URL}home/`) && url.endsWith('.ics')) {
        expect(headers['if-none-match']).toBe('*');
        return new Response(null, {status: 201, headers: {ETag: '"etag-created"'}});
      }
      if (method === 'DELETE' && url === `${CALENDAR_HOME_URL}home/evt-100.ics`) {
        expect(headers['if-match']).toBe(storedEtag);
        return new Response(null, {status: 204});
      }

      return new Response('Not Found', {status: 404});
    };

    const client = createCalDAVClient({
      appleId: 'user@example.com',
      appSpecificPassword: 'aaaa-bbbb-cccc-dddd',
      fetchImpl: mockFetch,
    });

    const calendars = await client.listCalendars();
    expect(calendars).toHaveLength(1);
    expect(calendars[0].calendarId).toBe('home');
    expect(recordedCalls[0].headers.authorization).toBe(`Basic ${btoa('user@example.com:aaaa-bbbb-cccc-dddd')}`);

    const events = await client.listEvents({
      timeMin: '2026-06-01T00:00:00Z',
      timeMax: '2026-06-30T23:59:59Z',
    });
    expect(events).toHaveLength(1);
    expect(events[0].summary).toBe('Initial Event');

    // Principal discovery was cached and only executed once.
    const principalCalls = recordedCalls.filter((c) => c.method === 'PROPFIND' && c.url === 'https://caldav.icloud.com/');
    expect(principalCalls).toHaveLength(1);

    const matched = await client.searchEvents({query: 'tokyo'});
    expect(matched).toHaveLength(1);
    expect(await client.searchEvents({query: 'tokyo', recurringOnly: true})).toEqual([]);

    const created = await client.createEvent({
      calendarId: 'home',
      summary: 'New Meeting',
      start: '2026-06-21T10:00:00Z',
      end: '2026-06-21T11:00:00Z',
      recurrenceRule: 'FREQ=DAILY;COUNT=3',
    });
    expect(created).toMatchObject({etag: '"etag-created"', isRecurring: true, recurrenceRule: 'FREQ=DAILY;COUNT=3'});

    const updated = await client.updateEvent({
      calendarId: 'home',
      eventId: 'evt-100',
      etag: '"etag-v1"',
      summary: 'Renamed Event',
    });
    expect(updated.summary).toBe('Renamed Event');
    expect(updated.etag).toBe('"etag-v2"');

    const createCall = recordedCalls.find((call) => call.headers['if-none-match'] === '*');
    expect(createCall?.body).toContain('RRULE:FREQ=DAILY;COUNT=3');
    if (createCall?.body === undefined) {
      throw new Error('Expected a CalDAV PUT body for the new series');
    }
    storedIcs = createCall.body;

    const recurrenceId = '2026-06-23T10:00:00.000Z';
    const exception = await client.updateEvent({
      calendarId: 'home',
      eventId: 'evt-100',
      etag: '"etag-v2"',
      recurrenceId,
      start: '2026-06-20T12:00:00Z',
      end: '2026-06-20T13:00:00Z',
    });
    expect(exception).toMatchObject({recurrenceId, start: '2026-06-20T12:00:00.000Z', etag: '"etag-v3"'});

    const search = {
      query: 'New Meeting',
      calendarId: 'home',
      recurringOnly: true,
      timeMin: '2026-06-20T00:00:00Z',
      timeMax: '2026-06-21T00:00:00Z',
    };
    expect(await client.searchEvents(search)).toMatchObject([{recurrenceId}]);

    const target = {calendarId: 'home', eventId: 'evt-100'};
    await expect(client.deleteEvent({...target, etag: '"etag-v2"', recurrenceId})).rejects.toMatchObject({code: 'conflict'});
    await expect(client.deleteEvent({...target, etag: '"etag-v3"', recurrenceId})).resolves.toMatchObject({deleted: true, recurrenceId});
    expect(await client.searchEvents(search)).toEqual([]);
    const remaining = await client.searchEvents({...search, timeMax: '2026-06-24T00:00:00Z'});
    expect(remaining.map((event) => event.recurrenceId)).toEqual(['2026-06-21T10:00:00.000Z', '2026-06-22T10:00:00.000Z']);

    const deleted = await client.deleteEvent({...target, etag: '"etag-v4"'});
    expect(deleted).toEqual({deleted: true, calendarId: 'home', eventId: 'evt-100'});
  });

  it('rejects path traversal segments and maps 412 conflict errors', async () => {
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      if (method === 'PROPFIND' && url === 'https://caldav.icloud.com/') {
        return new Response(
          `<?xml version="1.0"?><multistatus xmlns="DAV:"><response><href>/</href><propstat><prop><current-user-principal><href>/123456789/principal/</href></current-user-principal></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          {status: 207},
        );
      }
      if (method === 'PROPFIND' && url === 'https://caldav.icloud.com/123456789/principal/') {
        return new Response(
          `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><response><href>/123456789/principal/</href><propstat><prop><c:calendar-home-set><href>${CALENDAR_HOME_URL}</href></c:calendar-home-set></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          {status: 207},
        );
      }
      if (method === 'GET') {
        const ics = buildNewEventIcs('evt-1', {
          summary: 'A',
          start: '2026-06-01T00:00:00Z',
          end: '2026-06-01T01:00:00Z',
        });
        return new Response(ics, {status: 200, headers: {ETag: '"etag-server"'}});
      }
      if (method === 'PUT') {
        return new Response('Precondition Failed', {status: 412});
      }
      return new Response('Not Found', {status: 404});
    };

    const client = createCalDAVClient({
      appleId: 'user@example.com',
      appSpecificPassword: 'aaaa-bbbb-cccc-dddd',
      fetchImpl: mockFetch,
    });

    await expect(client.getEvent('../etc', 'evt-1')).rejects.toMatchObject({
      code: 'validation_error',
    });

    await expect(
      client.updateEvent({
        calendarId: 'home',
        eventId: 'evt-1',
        etag: '"etag-stale"',
        summary: 'B',
      }),
    ).rejects.toMatchObject({
      code: 'conflict',
      status: 412,
    });
  });

  it('extracts non-typed VEVENT properties (including X-* extensions) into extraProperties as read-only metadata', () => {
    const ics = [
      'BEGIN:VCALENDAR',
      'VERSION:2.0',
      'PRODID:-//Apple Inc.//macOS 15.0//EN',
      'BEGIN:VEVENT',
      'UID:evt-xprop-1',
      'DTSTART:20260401T010000Z',
      'DTEND:20260401T020000Z',
      'SUMMARY:Lunch at Apple Park',
      'LOCATION:Apple Park',
      'STATUS:CONFIRMED',
      'X-APPLE-STRUCTURED-LOCATION;VALUE=URI;X-ADDRESS="One Apple Park Way^nCupertino CA 95014";X-APPLE-RADIUS=72;X-TITLE=Apple Park:geo:37.334606,-122.009102',
      'X-CUSTOM-FLAG:true',
      'END:VEVENT',
      'END:VCALENDAR',
    ].join('\r\n');

    const events = parseCalendarEventsFromIcs({
      icsText: ics,
      calendarId: 'home',
      expandRecurring: false,
    });

    expect(events).toHaveLength(1);
    expect(events[0].location).toBe('Apple Park');
    expect(events[0].structuredLocation).toEqual({
      title: 'Apple Park',
      latitude: 37.334606,
      longitude: -122.009102,
      radius: 72,
    });
    expect(events[0].extraProperties).toEqual({
      STATUS: [
        {
          value: 'CONFIRMED',
        },
      ],
      'X-APPLE-STRUCTURED-LOCATION': [
        {
          value: 'geo:37.334606,-122.009102',
          parameters: {
            'X-ADDRESS': 'One Apple Park Way\nCupertino CA 95014',
            'X-APPLE-RADIUS': '72',
            'X-TITLE': 'Apple Park',
          },
        },
      ],
      'X-CUSTOM-FLAG': [
        {
          value: 'true',
        },
      ],
    });
  });

  it('strips weak ETag prefix W/ before sending If-Match on PUT', async () => {
    let seenIfMatch: string | undefined;
    const ics = buildNewEventIcs('evt-weak', {
      summary: 'Weak ETag Event',
      start: '2026-06-01T00:00:00Z',
      end: '2026-06-01T01:00:00Z',
    });

    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      const method = init?.method ?? 'GET';
      const headers = new Headers(init?.headers);
      if (method === 'PROPFIND' && url === 'https://caldav.icloud.com/') {
        return new Response(
          `<?xml version="1.0"?><multistatus xmlns="DAV:"><response><href>/</href><propstat><prop><current-user-principal><href>/123456789/principal/</href></current-user-principal></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          {status: 207},
        );
      }
      if (method === 'PROPFIND' && url === 'https://caldav.icloud.com/123456789/principal/') {
        return new Response(
          `<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:c="urn:ietf:params:xml:ns:caldav"><response><href>/123456789/principal/</href><propstat><prop><c:calendar-home-set><href>${CALENDAR_HOME_URL}</href></c:calendar-home-set></prop><status>HTTP/1.1 200 OK</status></propstat></response></multistatus>`,
          {status: 207},
        );
      }
      if (method === 'GET') {
        expect(headers.get('accept-encoding')).toBe('identity');
        return new Response(ics, {status: 200, headers: {ETag: 'W/"etag-weak"'}});
      }
      if (method === 'PUT') {
        seenIfMatch = headers.get('if-match') ?? undefined;
        return new Response(null, {status: 204, headers: {ETag: 'W/"etag-weak-v2"'}});
      }
      return new Response('Not Found', {status: 404});
    };

    const client = createCalDAVClient({
      appleId: 'user@example.com',
      appSpecificPassword: 'aaaa-bbbb-cccc-dddd',
      fetchImpl: mockFetch,
    });

    const updated = await client.updateEvent({
      calendarId: 'home',
      eventId: 'evt-weak',
      etag: 'W/"etag-weak"',
      summary: 'Updated Weak ETag Event',
    });

    expect(seenIfMatch).toBe('"etag-weak"');
    expect(updated.etag).toBe('"etag-weak-v2"');

    await expect(
      client.updateEvent({
        calendarId: 'home',
        eventId: 'evt-weak',
        etag: '   ',
        summary: 'Empty ETag',
      }),
    ).rejects.toMatchObject({
      code: 'validation_error',
    });

    await expect(
      client.deleteEvent({
        calendarId: 'home',
        eventId: 'evt-weak',
        etag: '   ',
      }),
    ).rejects.toMatchObject({
      code: 'validation_error',
    });
  });
});
