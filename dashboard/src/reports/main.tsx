import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '../styles/tokens.css';
import './styles/tokens.css';
import './styles/base.css';
import './styles/tailwind.css';
import { ReportsApp } from './ReportsApp.tsx';
import { ReportsErrorBoundary } from './components/ReportsErrorBoundary.tsx';
import { initReportsTheme } from './lib/theme.ts';

initReportsTheme();

const root = document.getElementById('root');
if (!root) throw new Error('#root is missing from reports.html');

createRoot(root).render(
  <StrictMode>
    <ReportsErrorBoundary>
      <ReportsApp />
    </ReportsErrorBoundary>
  </StrictMode>,
);
