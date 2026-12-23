// Keep isolated test scenarios off the production server and load only their fixture styles.
const scenario = new URLSearchParams(location.search).get('scenario');
if (scenario === 'reports' || scenario === 'reports-kit') void import('./reportsEntry.tsx');
else void import('./liveEntry.tsx');
