/**
 * Interned string tables for Protocol 16 spans, method statistics and library labels.
 *
 * Distinct span names, method labels and wire `lib` coordinates are deduplicated and reference-counted so
 * store byte caps (`SpanStore` 16 MB, `MethodStatsStore` 4 MB) charge each distinct string once while live
 * and reclaim its bytes when the last referencing record is evicted or replaced.
 */

/** Per-entry overhead charged alongside UTF-8 string bytes for map/record bookkeeping. */
export const LABEL_ENTRY_OVERHEAD_BYTES = 32;

interface LabelEntry {
  readonly id: number;
  readonly value: string;
  readonly bytes: number;
  refs: number;
}

export interface InternResult {
  readonly id: number;
  /** Newly charged bytes (0 when the string was already interned). */
  readonly addedBytes: number;
}

/** Reference-counted interning table for distinct span names and method labels. */
export class LabelTable {
  private readonly byValue = new Map<string, LabelEntry>();
  private readonly byId = new Map<number, LabelEntry>();
  private nextId = 1;
  private bytes = 0;

  /** Distinct strings currently live in the table. */
  get size(): number {
    return this.byId.size;
  }

  /** Total bytes charged for all distinct live strings (each counted once). */
  get totalBytes(): number {
    return this.bytes;
  }

  /** Intern `value` and increment its reference count. */
  intern(value: string): InternResult {
    const existing = this.byValue.get(value);
    if (existing) {
      existing.refs += 1;
      return { id: existing.id, addedBytes: 0 };
    }
    const id = this.nextId++;
    const entryBytes = Buffer.byteLength(value, 'utf8') + LABEL_ENTRY_OVERHEAD_BYTES;
    const entry: LabelEntry = { id, value, bytes: entryBytes, refs: 1 };
    this.byValue.set(value, entry);
    this.byId.set(id, entry);
    this.bytes += entryBytes;
    return { id, addedBytes: entryBytes };
  }

  /** Decrement the reference count of `id`; evicts the string and returns freed bytes when it reaches 0. */
  release(id: number): number {
    const entry = this.byId.get(id);
    if (!entry) return 0;
    entry.refs -= 1;
    if (entry.refs > 0) return 0;
    this.byId.delete(id);
    this.byValue.delete(entry.value);
    this.bytes -= entry.bytes;
    return entry.bytes;
  }

  get(id: number): string | undefined {
    return this.byId.get(id)?.value;
  }

  idOf(value: string): number | undefined {
    return this.byValue.get(value)?.id;
  }

  has(value: string): boolean {
    return this.byValue.has(value);
  }

  values(): string[] {
    return [...this.byValue.keys()];
  }
}

export type LibraryKind = 'app' | 'androidx' | 'third_party';

/** Derived display metadata for one wire `lib` string (app package or Maven library coordinate). */
export interface LibraryEntry {
  readonly id: number;
  /** Exact wire `lib` string (e.g. `com.example.shop`, `com.squareup.okhttp3:okhttp`, `androidx.room:room-runtime`). */
  readonly lib: string;
  /** Short display label derived from `lib` (artifact name for Maven coordinates, otherwise `lib`). */
  readonly displayName: string;
  /** True when `lib` belongs to the profiled app's own code. */
  readonly isApp: boolean;
  /** True when `lib` is not app code (AndroidX or a third-party library/SDK). */
  readonly isThirdParty: boolean;
  /** Coarse classification for display and summary grouping. */
  readonly kind: LibraryKind;
  /** Maven group when `lib` is `group:artifact[:version]`, else null. */
  readonly group: string | null;
  /** Maven artifact when `lib` is `group:artifact[:version]`, else null. */
  readonly artifact: string | null;
  /** Maven version when `lib` is `group:artifact:version`, else null. */
  readonly version: string | null;
}

/** Derive display and ownership metadata from a wire `lib` label and the session's `packageName`. */
export function classifyLibrary(lib: string, packageName: string): Omit<LibraryEntry, 'id'> {
  const parts = lib.split(':');
  const hasCoordinate =
    (parts.length === 2 || parts.length === 3) && (parts[0]?.length ?? 0) > 0 && (parts[1]?.length ?? 0) > 0;
  const group = hasCoordinate ? parts[0]! : null;
  const artifact = hasCoordinate ? parts[1]! : null;
  const version = hasCoordinate && parts[2] !== undefined && parts[2].length > 0 ? parts[2] : null;
  const displayName = artifact ?? lib;

  const isApp =
    lib === 'app' ||
    (packageName.length > 0 && group === null && (lib === packageName || lib.startsWith(`${packageName}.`)));
  const isAndroidX =
    !isApp &&
    (lib.startsWith('androidx.') || group === 'androidx' || (group?.startsWith('androidx.') ?? false));
  const kind: LibraryKind = isApp ? 'app' : isAndroidX ? 'androidx' : 'third_party';

  return {
    lib,
    displayName,
    isApp,
    isThirdParty: !isApp,
    kind,
    group,
    artifact,
    version,
  };
}

interface InternalLibraryEntry {
  readonly entry: LibraryEntry;
  readonly bytes: number;
  refs: number;
}

export interface LibraryInternResult {
  readonly id: number;
  readonly entry: LibraryEntry;
  /** Newly charged bytes (0 when `lib` was already interned). */
  readonly addedBytes: number;
}

export interface LibraryTableOptions {
  /** Profiled app package name used to distinguish app code from third-party libraries. */
  packageName?: string;
  /** Optional entry cap for non-ref-counted session catalogs (`record()`). */
  maxEntries?: number;
}

/**
 * Interned library table keyed by the wire `lib` string, recording derived display classification
 * (`app`, `androidx`, `third_party`, parsed Maven coordinate) and deduplicating strings for byte-cap accounting.
 */
export class LibraryTable {
  private readonly packageName: string;
  private readonly maxEntries: number;
  private readonly byLib = new Map<string, InternalLibraryEntry>();
  private readonly byId = new Map<number, InternalLibraryEntry>();
  private nextId = 1;
  private bytes = 0;

  constructor(options: LibraryTableOptions = {}) {
    this.packageName = options.packageName ?? '';
    this.maxEntries = options.maxEntries ?? Infinity;
  }

  /** Distinct libraries currently live in the table. */
  get size(): number {
    return this.byId.size;
  }

  /** Total bytes charged for all distinct live library entries (each counted once). */
  get totalBytes(): number {
    return this.bytes;
  }

  /** Intern `lib` with reference counting (for byte-capped stores like `SpanStore` and `MethodStatsStore`). */
  intern(lib: string): LibraryInternResult {
    const existing = this.byLib.get(lib);
    if (existing) {
      existing.refs += 1;
      return { id: existing.entry.id, entry: existing.entry, addedBytes: 0 };
    }
    const created = this.insert(lib);
    return { id: created.entry.id, entry: created.entry, addedBytes: created.bytes };
  }

  /** Decrement reference count for `id`; removes the entry and returns freed bytes when it reaches 0. */
  release(id: number): number {
    const existing = this.byId.get(id);
    if (!existing) return 0;
    existing.refs -= 1;
    if (existing.refs > 0) return 0;
    this.byId.delete(id);
    this.byLib.delete(existing.entry.lib);
    this.bytes -= existing.bytes;
    return existing.bytes;
  }

  /**
   * Record `lib` in a session-level display catalog without per-item release. Respects `maxEntries` by
   * evicting the oldest entry if the catalog is full.
   */
  record(lib: string): LibraryEntry {
    const existing = this.byLib.get(lib);
    if (existing) return existing.entry;
    if (this.byLib.size >= this.maxEntries) {
      const oldest = this.byLib.values().next().value;
      if (oldest) {
        this.byLib.delete(oldest.entry.lib);
        this.byId.delete(oldest.entry.id);
        this.bytes -= oldest.bytes;
      }
    }
    return this.insert(lib).entry;
  }

  get(id: number): LibraryEntry | undefined {
    return this.byId.get(id)?.entry;
  }

  lookup(lib: string): LibraryEntry | undefined {
    return this.byLib.get(lib)?.entry;
  }

  list(): LibraryEntry[] {
    return [...this.byLib.values()].map((item) => item.entry);
  }

  private insert(lib: string): InternalLibraryEntry {
    const id = this.nextId++;
    const entry: LibraryEntry = { id, ...classifyLibrary(lib, this.packageName) };
    const entryBytes = Buffer.byteLength(lib, 'utf8') + LABEL_ENTRY_OVERHEAD_BYTES;
    const internal: InternalLibraryEntry = { entry, bytes: entryBytes, refs: 1 };
    this.byLib.set(lib, internal);
    this.byId.set(id, internal);
    this.bytes += entryBytes;
    return internal;
  }
}
