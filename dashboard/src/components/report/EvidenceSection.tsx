import { useState } from 'react';
import { Tabs } from '@base-ui/react/tabs';
import type { ReportEvidenceSets } from '../../lib/reportDerived.ts';
import {
  LayoutEvidenceTable,
  NetworkDbEvidenceTable,
  StallEvidenceTable,
  StartupEvidenceTable,
} from './ReportTables.tsx';
import styles from './ReportWorkspace.module.css';

export type EvidenceTab = 'stalls' | 'network' | 'layouts' | 'startup';

export interface EvidenceSectionProps {
  evidence: ReportEvidenceSets;
}

export function EvidenceSection({ evidence }: EvidenceSectionProps) {
  const [tab, setTab] = useState<EvidenceTab>('stalls');

  return (
    <Tabs.Root
      value={tab}
      onValueChange={(next) => {
        if (next === 'stalls' || next === 'network' || next === 'layouts' || next === 'startup') {
          setTab(next);
        }
      }}
    >
      <Tabs.List className={styles.tabsList} aria-label="Supporting evidence tabs">
        <Tabs.Tab className={styles.tabBtn} value="stalls">
          <span>Stall Offenders</span>
          <span className={styles.mono}>({evidence.stalls.length})</span>
        </Tabs.Tab>
        <Tabs.Tab className={styles.tabBtn} value="network">
          <span>Slow HTTP &amp; DB</span>
          <span className={styles.mono}>({evidence.network.length})</span>
        </Tabs.Tab>
        <Tabs.Tab className={styles.tabBtn} value="layouts">
          <span>Layout Inflations</span>
          <span className={styles.mono}>({evidence.layouts.length})</span>
        </Tabs.Tab>
        <Tabs.Tab className={styles.tabBtn} value="startup">
          <span>Startup Phases</span>
          <span className={styles.mono}>({evidence.startup.length})</span>
        </Tabs.Tab>
      </Tabs.List>

      <Tabs.Panel className={styles.tabPanel} value="stalls">
        <StallEvidenceTable rows={evidence.stalls} />
      </Tabs.Panel>
      <Tabs.Panel className={styles.tabPanel} value="network">
        <NetworkDbEvidenceTable rows={evidence.network} />
      </Tabs.Panel>
      <Tabs.Panel className={styles.tabPanel} value="layouts">
        <LayoutEvidenceTable rows={evidence.layouts} />
      </Tabs.Panel>
      <Tabs.Panel className={styles.tabPanel} value="startup">
        <StartupEvidenceTable rows={evidence.startup} />
      </Tabs.Panel>
    </Tabs.Root>
  );
}
