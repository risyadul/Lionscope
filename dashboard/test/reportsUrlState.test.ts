import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseReportsUrlState,
  serializeReportsUrlState,
  useReportsUrlState,
} from '../src/reports/lib/urlState.ts';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

it('keeps the details drilldown on refresh without dropping unrelated parameters', () => {
  const query = '?extra=x&menu=screens&details=1&session=s&screen=cart';
  const state = parseReportsUrlState(query);
  expect(state.details).toBe(true);
  expect(serializeReportsUrlState(state, query)).toBe(query);
  expect(serializeReportsUrlState({ ...state, menu: 'overview' }, query)).not.toContain('details=');
});
describe('Reports URL state', () => {
  it('parses defaults and falls back to overview on invalid menus', () => {
    expect(parseReportsUrlState('')).toEqual({
      menu: 'overview',
      session: null,
      screen: null,
      before: null,
      after: null,
    });

    expect(parseReportsUrlState('?menu=unknown&session=%20&screen=screen_a')).toEqual({
      menu: 'overview',
      session: null,
      screen: 'screen_a',
      before: null,
      after: null,
    });
  });

  it('preserves and round-trips all five route query parameters', () => {
    const parsed = parseReportsUrlState(
      '?menu=compare&session=ses_02&screen=scr_home&before=ses_01&after=ses_02',
    );
    expect(parsed).toEqual({
      menu: 'compare',
      session: 'ses_02',
      screen: 'scr_home',
      before: 'ses_01',
      after: 'ses_02',
    });
    expect(serializeReportsUrlState(parsed)).toBe(
      '?menu=compare&session=ses_02&screen=scr_home&before=ses_01&after=ses_02',
    );
    expect(serializeReportsUrlState(parsed, '?scenario=reports&menu=overview')).toBe(
      '?scenario=reports&menu=compare&session=ses_02&screen=scr_home&before=ses_01&after=ses_02',
    );
  });

  it('opens the fallback screen on the first explicit details request from a stale details URL', () => {
    window.history.replaceState(null, '', '/reports?menu=screens&session=ses_a&screen=removed&details=1');
    const { result } = renderHook(() => useReportsUrlState());

    act(() => result.current.updateRoute({ screen: 'fallback', details: true }));
    expect(result.current.route).toMatchObject({ screen: 'fallback', details: true });
    expect(window.location.search).toBe('?menu=screens&details=1&session=ses_a&screen=fallback');

    act(() => result.current.updateRoute({ screen: 'another' }));
    expect(result.current.route.details).toBeUndefined();
    expect(window.location.search).not.toContain('details=');
  });

  it('syncs hook state via history pushState and popstate events', () => {
    window.history.replaceState(null, '', '/reports?menu=screens&session=ses_a&screen=main');
    const { result } = renderHook(() => useReportsUrlState());
    expect(result.current.route).toEqual({
      menu: 'screens',
      session: 'ses_a',
      screen: 'main',
      before: null,
      after: null,
    });

    act(() => {
      result.current.updateRoute({ menu: 'compare', before: 'ses_a', after: 'ses_b' });
    });
    expect(window.location.search).toBe('?menu=compare&session=ses_a&screen=main&before=ses_a&after=ses_b');

    act(() => {
      window.history.replaceState(null, '', '/reports?menu=sessions&session=ses_b');
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    expect(result.current.route).toEqual({
      menu: 'sessions',
      session: 'ses_b',
      screen: null,
      before: null,
      after: null,
    });
  });
});
