import {describe, expect, it} from 'vitest';
import {
  Rfc6868ParseError,
  deserializeContentLine,
  deserializeRfc6868,
  serializeContentLine,
  serializeRfc6868,
  type IcsContentLine,
} from '../src/caldav/rfc6868.js';

const utf8Encoder = new TextEncoder();

describe('RFC 6868 parameter value codec', () => {
  it("deserializes ^n, ^^, and ^' in a single pass while leaving unknown or trailing carets intact", () => {
    expect(deserializeRfc6868("line1^nline2^^caret^'quote^'")).toBe('line1\nline2^caret"quote"');

    // Single-pass guarantee (RFC 6868 Section 4: prevent double-decoding of ^^n / ^^').
    expect(deserializeRfc6868('^^n')).toBe('^n');
    expect(deserializeRfc6868('^^^n')).toBe('^\n');
    expect(deserializeRfc6868("^^'")).toBe("^'");
    expect(deserializeRfc6868("^^^'")).toBe('^"');

    // RFC 6868 Section 3: unrecognized sequences (including uppercase ^N) and trailing ^ stay verbatim.
    expect(deserializeRfc6868('Foo^NBar^xBaz^')).toBe('Foo^NBar^xBaz^');
  });

  it('serializes LF, CRLF, CR, ^, and " according to RFC 6868 Section 3', () => {
    expect(serializeRfc6868('George Herman "Babe" Ruth')).toBe("George Herman ^'Babe^' Ruth");
    expect(serializeRfc6868('a\r\nb\nc\rd^e')).toBe('a^nb^nc^nd^^e');
  });

  it('roundtrips arbitrary parameter values including chained carets, quotes, newlines, and backslashes', () => {
    const samples = [
      '',
      'Simple ASCII',
      'George Herman "Babe" Ruth',
      'Pittsburgh Pirates\n115 Federal St\nPittsburgh, PA 15212',
      '札幌市時計台\n北海道札幌市中央区北1条西2丁目',
      '^',
      '^^',
      '^n',
      '^\n',
      "^'",
      '^"',
      'trailing^',
      'unknown^x^N',
      String.raw`C:\new\folder\file"1"^2`,
    ];

    for (const sample of samples) {
      expect(deserializeRfc6868(serializeRfc6868(sample))).toBe(sample);
    }
  });
});

describe('RFC 6868 Section 3 examples and RFC 5545 content-line handling', () => {
  it('parses RFC 6868 Section 3.1 iCalendar ATTENDEE example', () => {
    const line = "ATTENDEE;CN=George Herman ^'Babe^' Ruth:mailto:babe@example.com";
    const parsed = deserializeContentLine(line);

    expect(parsed).toEqual({
      name: 'ATTENDEE',
      parameters: {
        CN: 'George Herman "Babe" Ruth',
      },
      value: 'mailto:babe@example.com',
    });
  });

  it('parses RFC 6868 Section 3.2 folded GEO X-ADDRESS example', () => {
    const foldedLine = ['GEO;X-ADDRESS="Pittsburgh Pirates^n115 Federal St^nPitt', ' sburgh, PA 15212":37.386013;-122.082932'].join('\r\n');

    const parsed = deserializeContentLine(foldedLine);
    expect(parsed).toEqual({
      name: 'GEO',
      parameters: {
        'X-ADDRESS': 'Pittsburgh Pirates\n115 Federal St\nPittsburgh, PA 15212',
      },
      value: '37.386013;-122.082932',
    });
  });

  it('handles multi-valued parameters with RFC 6868 escapes, delimiters inside quotes, and folded escape sequences', () => {
    // Splitting on ',' must happen before ^' is decoded to '"', and folding inside ^\r\n n must unfold cleanly.
    const folded = [
      'ATTENDEE;DELEGATED-TO="mailto:a^\',^\'b@example.com","mailto:c@example.com";',
      ' X-META="k=1;v=2:3^',
      ' nline2":mailto:dest@example.com?a=1',
    ].join('\r\n');

    const parsed = deserializeContentLine(folded);
    expect(parsed).toEqual({
      name: 'ATTENDEE',
      parameters: {
        'DELEGATED-TO': ['mailto:a","b@example.com', 'mailto:c@example.com'],
        'X-META': 'k=1;v=2:3\nline2',
      },
      value: 'mailto:dest@example.com?a=1',
    });
  });

  it('roundtrips complex content lines while folding physical lines within 75 UTF-8 octets', () => {
    const cases: readonly IcsContentLine[] = [
      {
        name: 'ATTENDEE',
        parameters: {
          CN: 'George Herman "Babe" Ruth',
          'DELEGATED-FROM': ['mailto:a@example.com', 'mailto:b@example.com'],
          PARTSTAT: 'ACCEPTED',
        },
        value: 'mailto:babe@example.com',
      },
      {
        name: 'X-APPLE-STRUCTURED-LOCATION',
        parameters: {
          VALUE: 'URI',
          'X-ADDRESS': String.raw`One Apple Park Way\nCupertino, CA 95014`,
          'X-APPLE-RADIUS': '100',
          'X-TITLE': '札幌市時計台\n北海道札幌市中央区北1条西2丁目 "Clock Tower" ^1',
        },
        value: 'geo:43.062571,141.353495;u=10',
      },
      {
        group: 'ITEM1',
        name: 'X-CUSTOM',
        parameters: {
          'X-LIST': ['', 'a,b', 'c:d;e', 'line1\nline2', 'literal^n'],
        },
        value: 'raw:value;with=delimiters',
      },
    ];

    for (const original of cases) {
      const serialized = serializeContentLine(original);
      for (const physicalLine of serialized.split('\r\n')) {
        expect(utf8Encoder.encode(physicalLine).length).toBeLessThanOrEqual(75);
      }
      expect(deserializeContentLine(serialized)).toEqual(original);
    }
  });

  it('rejects malformed content lines and invalid parameter quoting', () => {
    expect(() => deserializeContentLine('SUMMARY_WITHOUT_COLON')).toThrow(Rfc6868ParseError);
    expect(() => deserializeContentLine('ATTENDEE;CN="unterminated:mailto:a@b.com')).toThrow(Rfc6868ParseError);
    expect(() => deserializeContentLine('ATTENDEE;CN=raw"quote:mailto:a@b.com')).toThrow(Rfc6868ParseError);
    expect(() => deserializeContentLine('ATTENDEE;CN="ok"trailing:mailto:a@b.com')).toThrow(Rfc6868ParseError);
    expect(() => deserializeContentLine('ATTENDEE;MISSING_EQUALS:mailto:a@b.com')).toThrow(Rfc6868ParseError);
  });
});
