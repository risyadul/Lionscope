import { useEffect } from 'react';
import '../../src/reports/styles/tailwind.css';
import { ReportsApp } from '../../src/reports/ReportsApp.tsx';
import { EvidenceLabel } from '../../src/reports/console/index.ts';
import { initReportsTheme, useReportsTheme } from '../../src/reports/lib/theme.ts';
import {
  Badge,
  Card,
  FileDropzone,
  StatCard,
  Table,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
  Textarea,
  AlertDialog,
  AlertDialogClose,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogTitle,
  AlertDialogTrigger,
  Button,
  Input,
  ReportsCspProvider,
  TooltipProvider,
} from '../../src/reports/primitives/index.ts';

function ensureColorSchemeMeta() {
  if (document.querySelector('meta[name="color-scheme"]')) return;
  const meta = document.createElement('meta');
  meta.name = 'color-scheme';
  meta.content = 'light dark';
  document.head.appendChild(meta);
}

function ReportsKitFixture() {
  const { mode, cycleTheme } = useReportsTheme();

  return (
    <ReportsCspProvider>
      <TooltipProvider delay={0}>
        <main className="mx-auto flex max-w-3xl flex-col gap-4 p-4 text-ink">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h1 className="m-0 text-lg font-semibold text-ink-strong">Reports primitives fixture</h1>
            <Button type="button" variant="secondary" onClick={cycleTheme}>
              Theme: {mode}
            </Button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <Input aria-label="Filter screens (kit)" placeholder="Search screens…" />
            <Button type="button" variant="default">
              Primary action
            </Button>
            <Button type="button" variant="secondary">
              Secondary action
            </Button>
            <Button type="button" size="sm">
              Compact action
            </Button>
            <EvidenceLabel level="MEASURED" />
            <AlertDialog>
              <AlertDialogTrigger render={<Button type="button" variant="outline" />}>
                Open tall alert
              </AlertDialogTrigger>
              <AlertDialogContent>
                <AlertDialogTitle>Confirm removing older sessions</AlertDialogTitle>
                <AlertDialogDescription>
                  Synthetic long confirmation text to verify viewport clamping and internal scroll on 320 px
                  screens.
                </AlertDialogDescription>
                <div className="space-y-2 text-sm text-ink-muted">
                  {Array.from({ length: 12 }, (_, idx) => (
                    <p key={idx} className="m-0">
                      Synthetic detail paragraph {idx + 1}: deleting this copy frees storage without touching
                      active recordings.
                    </p>
                  ))}
                </div>
                <AlertDialogClose render={<Button type="button" variant="secondary" />}>
                  Done reading
                </AlertDialogClose>
              </AlertDialogContent>
            </AlertDialog>
          </div>
          <Card className="grid gap-3">
            <div className="flex flex-wrap gap-2">
              <Button variant="primary" shape="pill">
                Record trace
              </Button>
              <Button variant="danger" shape="pill">
                Discard
              </Button>
              <Button variant="primary" disabled>
                Unavailable
              </Button>
            </div>
            <div className="flex flex-wrap gap-2">
              <Badge>Idle</Badge>
              <Badge variant="amber">Recording</Badge>
              <Badge variant="ok">Connected</Badge>
              <Badge variant="slow">Slow</Badge>
              <Badge variant="cerulean">IO wait</Badge>
            </div>
            <StatCard label="Memory" value="186 MB">
              <Badge variant="ok">Stable</Badge>
            </StatCard>
            {(['segmented', 'underline'] as const).map((variant) => (
              <Tabs key={variant} defaultValue="all">
                <TabsList variant={variant} aria-label={variant}>
                  <TabsTrigger value="all">All visits</TabsTrigger>
                  <TabsTrigger value="slow">Slow visits</TabsTrigger>
                </TabsList>
                <TabsContent value="all">3 visits</TabsContent>
                <TabsContent value="slow">1 visit</TabsContent>
              </Tabs>
            ))}
            <Table aria-label="Trace samples">
              <tbody>
                <tr>
                  <th scope="row">CPU</th>
                  <td>24.8%</td>
                </tr>
              </tbody>
            </Table>
            <Textarea aria-label="Query" placeholder="SQL query" />
            <FileDropzone label="APK file" accept=".apk" file={null} onFile={() => {}} />
          </Card>
        </main>
      </TooltipProvider>
    </ReportsCspProvider>
  );
}

export function ReportsFixture({ mode }: { mode: 'reports' | 'reports-kit' }) {
  useEffect(() => {
    ensureColorSchemeMeta();
    initReportsTheme();
  }, []);

  return mode === 'reports-kit' ? <ReportsKitFixture /> : <ReportsApp />;
}

export default ReportsFixture;
