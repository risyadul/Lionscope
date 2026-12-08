import { describe, expect, it } from 'vitest';
import {
  initialViewMode,
  parseReportCompareQuery,
  parseReportSourceParam,
  parseViewMode,
  searchWithReportCompare,
  searchWithReportId,
  searchWithViewMode,
} from '../src/lib/viewMode.ts';

describe('parseViewMode', () => {
  it('accepts the six workspaces and nothing else', () => {
    expect(parseViewMode('profile')).toBe('profile');
    expect(parseViewMode('inspect')).toBe('inspect');
    expect(parseViewMode('device')).toBe('device');
    expect(parseViewMode('network')).toBe('network');
    expect(parseViewMode('storage')).toBe('storage');
    expect(parseViewMode('report')).toBe('report');
    expect(parseViewMode('Inspect')).toBeNull();
    expect(parseViewMode('Report')).toBeNull();
    expect(parseViewMode('')).toBeNull();
    expect(parseViewMode(null)).toBeNull();
    expect(parseViewMode('constructor')).toBeNull();
  });
});

describe('initialViewMode', () => {
  it('prefers the URL, then the remembered mode, then the profiler', () => {
    expect(initialViewMode('?view=device', 'inspect')).toBe('device');
    expect(initialViewMode('', 'inspect')).toBe('inspect');
    expect(initialViewMode('', null)).toBe('profile');
  });

  it('ignores an unknown URL value and falls back to the remembered one', () => {
    expect(initialViewMode('?view=charts', 'device')).toBe('device');
    expect(initialViewMode('?view=charts', 'bogus')).toBe('profile');
  });
});

describe('searchWithViewMode', () => {
  it('sets the parameter and keeps the others', () => {
    expect(searchWithViewMode('', 'inspect')).toBe('?view=inspect');
    expect(searchWithViewMode('?a=1', 'device')).toBe('?a=1&view=device');
    expect(searchWithViewMode('?view=device&a=1', 'inspect')).toBe('?view=inspect&a=1');
  });

  it('leaves the parameter out for the profiler and clears stale reportId and compare params when leaving report', () => {
    expect(searchWithViewMode('?view=inspect', 'profile')).toBe('');
    expect(searchWithViewMode('?a=1&view=device', 'profile')).toBe('?a=1');
    expect(searchWithViewMode('?view=report&reportId=rpt_m123456_abcdef01', 'profile')).toBe('');
    expect(searchWithViewMode('?view=report&reportId=rpt_m123456_abcdef01&a=1', 'network')).toBe(
      '?view=network&a=1',
    );
    expect(
      searchWithViewMode('?view=report&compare=1&before=rpt_m123456_abcdef01&after=live&a=1', 'network'),
    ).toBe('?view=network&a=1');
    expect(searchWithViewMode('?view=report&reportId=rpt_m123456_abcdef01', 'report')).toBe(
      '?view=report&reportId=rpt_m123456_abcdef01',
    );
    expect(
      searchWithViewMode('?view=report&compare=1&before=rpt_m123456_abcdef01&after=live', 'report'),
    ).toBe('?view=report&compare=1&before=rpt_m123456_abcdef01&after=live');
  });
});

describe('searchWithReportId', () => {
  it('sets valid report IDs, clears compare params, and removes invalid values while preserving other params', () => {
    expect(searchWithReportId('?view=report', 'rpt_m123456_abcdef01')).toBe(
      '?view=report&reportId=rpt_m123456_abcdef01',
    );
    expect(searchWithReportId('?view=report&reportId=rpt_m123456_abcdef01', 'rpt_m999999_00112233')).toBe(
      '?view=report&reportId=rpt_m999999_00112233',
    );
    expect(
      searchWithReportId(
        '?view=report&compare=1&before=rpt_m123456_abcdef01&after=live',
        'rpt_m999999_00112233',
      ),
    ).toBe('?view=report&reportId=rpt_m999999_00112233');
    expect(searchWithReportId('?view=report&compare=1&before=rpt_m123456_abcdef01&after=live', null)).toBe(
      '?view=report',
    );
    expect(searchWithReportId('?view=report&reportId=rpt_m123456_abcdef01', null)).toBe('?view=report');
    expect(searchWithReportId('?view=report&reportId=rpt_m123456_abcdef01', 'live')).toBe('?view=report');
    expect(searchWithReportId('?view=report&reportId=rpt_m123456_abcdef01', '../bad')).toBe('?view=report');
  });
});

describe('report compare URL helpers', () => {
  it('validates report source params and parses compare query state', () => {
    expect(parseReportSourceParam('live')).toBe('live');
    expect(parseReportSourceParam('rpt_m123456_abcdef01')).toBe('rpt_m123456_abcdef01');
    expect(parseReportSourceParam('../evil')).toBeNull();
    expect(parseReportSourceParam('')).toBeNull();
    expect(parseReportSourceParam(null)).toBeNull();

    expect(parseReportCompareQuery('?view=report')).toEqual({
      active: false,
      before: null,
      after: null,
    });
    expect(parseReportCompareQuery('?view=report&compare=1&before=rpt_m123456_abcdef01&after=live')).toEqual({
      active: true,
      before: 'rpt_m123456_abcdef01',
      after: 'live',
    });
    expect(
      parseReportCompareQuery('?view=report&before=rpt_m123456_abcdef01&after=rpt_m223456_12345678'),
    ).toEqual({
      active: true,
      before: 'rpt_m123456_abcdef01',
      after: 'rpt_m223456_12345678',
    });
    expect(parseReportCompareQuery('?view=report&compare=1&before=bad&after=also-bad')).toEqual({
      active: true,
      before: null,
      after: null,
    });
  });

  it('sets compare query params and clears reportId', () => {
    expect(
      searchWithReportCompare('?view=report&reportId=rpt_m123456_abcdef01', 'rpt_m123456_abcdef01', 'live'),
    ).toBe('?view=report&compare=1&before=rpt_m123456_abcdef01&after=live');

    expect(searchWithReportCompare('?view=report', 'rpt_m123456_abcdef01', '../bad')).toBe(
      '?view=report&compare=1&before=rpt_m123456_abcdef01',
    );
    expect(searchWithReportCompare('?view=report&before=rpt_m123456_abcdef01&after=live', null, null)).toBe(
      '?view=report&compare=1',
    );
  });
});
