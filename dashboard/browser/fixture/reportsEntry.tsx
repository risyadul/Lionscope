import { createRoot } from 'react-dom/client';
import '@fontsource/ibm-plex-sans/latin-400.css';
import '@fontsource/ibm-plex-sans/latin-500.css';
import '@fontsource/ibm-plex-sans/latin-600.css';
import '@fontsource/ibm-plex-mono/latin-400.css';
import '@fontsource/ibm-plex-mono/latin-500.css';
import '../../src/styles/tokens.css';
import { ReportsFixture } from './ReportsFixture.tsx';

const query = new URLSearchParams(location.search);
const container = document.getElementById('root');
if (!container) throw new Error('Fixture root is missing');
const root = createRoot(container);

root.render(<ReportsFixture mode={query.get('scenario') === 'reports-kit' ? 'reports-kit' : 'reports'} />);

if (import.meta.hot) import.meta.hot.dispose(() => root.unmount());
