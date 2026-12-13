import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlameCanvas } from '../src/reports/components/FlameCanvas.tsx';
import { buildTimeOrderFlameLayout, type FlameLayout } from '../src/reports/lib/flameGraph.ts';
import { buildScreensSession } from './reportsScreensFixtures.ts';

function Harness({ layout }: { layout: FlameLayout }) {
  const [selected, setSelected] = useState<string | null>(null);
  return (
    <FlameCanvas
      layout={layout}
      title="Flame graph, time order"
      resolvedTheme="light"
      selectedNodeId={selected}
      onSelectNode={(node) => setSelected(node?.id ?? null)}
    />
  );
}

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe('Reports FlameCanvas zoom readout', () => {
  it('calls only real ancestors of the zoomed frame a zoom parent', () => {
    // jsdom has no canvas backend; drawing is skipped and the readout still updates.
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
    const detail = buildScreensSession().details[0]!;
    render(<Harness layout={buildTimeOrderFlameLayout(detail, { visitDurationMs: 2_260 })} />);
    const surface = screen.getByRole('application', { name: /Flame graph, time order/ });
    const readout = () => document.querySelector('.r-flame-readout')!.textContent ?? '';

    fireEvent.keyDown(surface, { key: 'ArrowRight' });
    expect(readout()).toContain('OrdersActivity.onCreate');
    fireEvent.keyDown(surface, { key: 'ArrowDown' });
    expect(readout()).toContain('inflate activity_orders');
    fireEvent.keyDown(surface, { key: 'Enter' });
    expect(screen.getByRole('button', { name: 'Reset zoom' })).toBeTruthy();

    fireEvent.keyDown(surface, { key: 'ArrowUp' });
    expect(readout()).toContain('OrdersActivity.onCreate');
    expect(readout()).toContain('zoom parent');

    fireEvent.keyDown(surface, { key: 'ArrowRight' });
    expect(readout()).toContain('OrderDao.recent()');
    expect(readout()).not.toContain('zoom parent');
  });
});
