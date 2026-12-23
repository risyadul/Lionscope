import type { DashboardStore } from './store.ts';
import type { AndroidCliStatusView } from '@lionscope/protocol/wire';

/** A broadcast received during a probe takes precedence over a late HTTP snapshot. */
export async function loadCli(store: DashboardStore, refresh = false) {
  const previous = store.getState().androidCli;
  const response = await fetch(refresh ? '/api/status/android-cli/refresh' : '/api/status', {
    method: refresh ? 'POST' : 'GET',
    headers: refresh ? { 'X-Lionscope-Settings': '1' } : {},
    signal: AbortSignal.timeout(10000),
  });
  if (!response.ok) throw new Error('Status unavailable');
  const { androidCli }: { androidCli?: AndroidCliStatusView } = await response.json();
  if (!androidCli?.capabilities || typeof androidCli.installed !== 'boolean')
    throw new Error('Invalid CLI status');
  store.flush();
  if (store.getState().androidCli === previous)
    store.dispatch({ kind: 'server', msg: { type: 'androidCli', androidCli } });
}
