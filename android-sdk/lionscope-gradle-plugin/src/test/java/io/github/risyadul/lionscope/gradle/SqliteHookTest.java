package io.github.risyadul.lionscope.gradle;

import static org.junit.Assert.assertEquals;
import static org.junit.Assert.assertFalse;
import static org.junit.Assert.assertTrue;

import io.github.risyadul.lionscope.gradle.hooks.HookConfig;
import io.github.risyadul.lionscope.gradle.hooks.SqliteHook;
import java.lang.reflect.InvocationTargetException;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import org.junit.Test;
import org.objectweb.asm.Opcodes;

/**
 * Golden-bytecode, exception-path, non-duplication, and switch tests for {@link SqliteHook}.
 */
public class SqliteHookTest {

    private static final String SQLITE_HOOKS_STUB = """
            package io.github.risyadul.lionscope.hooks;
            import java.util.ArrayList;
            import java.util.List;
            public final class SqliteHooks {
                public static final List<String> LOG = new ArrayList<String>();
                public static void onCompileStatement(String sql, Object stmt) {
                    LOG.add("compile:" + sql);
                }
                public static Object beginQuery(Object db, Object query) {
                    LOG.add("beginQuery:" + query);
                    return "tok-query";
                }
                public static Object beginSql(Object db, String sql) {
                    LOG.add("beginSql:" + sql);
                    return "tok-sql";
                }
                public static Object beginInsert(Object db, String table) {
                    LOG.add("beginInsert:" + table);
                    return "tok-insert";
                }
                public static Object beginStatement(Object stmt) {
                    LOG.add("beginStmt:" + stmt);
                    return "tok-stmt";
                }
                public static void end(Object token) {
                    LOG.add("end:" + token);
                }
            }
            """;

    private static final String ANDROID_STUBS_CURSOR = """
            package android.database;
            public interface Cursor {}
            """;

    private static final String ANDROID_STUBS_SIGNAL = """
            package android.os;
            public final class CancellationSignal {}
            """;

    private static final String ANDROID_STUBS_VALUES = """
            package android.content;
            public final class ContentValues {}
            """;

    private static final String SUPPORT_QUERY_STUB = """
            package androidx.sqlite.db;
            public interface SupportSQLiteQuery {
                String getSql();
            }
            """;

    private static final String SUPPORT_STATEMENT_STUB = """
            package androidx.sqlite.db;
            public interface SupportSQLiteStatement {
                void execute();
                int executeUpdateDelete();
                long executeInsert();
                long simpleQueryForLong();
                String simpleQueryForString();
            }
            """;

    private static final String FRAMEWORK_DB_FIXTURE = """
            package androidx.sqlite.db.framework;
            import android.content.ContentValues;
            import android.database.Cursor;
            import android.os.CancellationSignal;
            import androidx.sqlite.db.SupportSQLiteQuery;
            import androidx.sqlite.db.SupportSQLiteStatement;
            public final class FrameworkSQLiteDatabase {
                public boolean failNext = false;
                public SupportSQLiteStatement compileStatement(String sql) {
                    return new FrameworkSQLiteStatement(sql);
                }
                public Cursor query(String sql) {
                    return query(new SupportSQLiteQuery() {
                        @Override public String getSql() { return sql; }
                        @Override public String toString() { return sql; }
                    });
                }
                public Cursor query(SupportSQLiteQuery query) {
                    if (failNext) { throw new IllegalStateException("query boom"); }
                    return null;
                }
                public Cursor query(SupportSQLiteQuery query, CancellationSignal signal) {
                    return null;
                }
                public void execSQL(String sql) {
                    if (failNext) { throw new IllegalStateException("exec boom"); }
                }
                public void execSQL(String sql, Object[] bindArgs) {}
                public long insert(String table, int conflictAlgorithm, ContentValues values) {
                    return 42L;
                }
                public int delete(String table, String whereClause, Object[] whereArgs) {
                    return compileStatement("DELETE FROM " + table).executeUpdateDelete();
                }
            }
            """;

    private static final String FRAMEWORK_STMT_FIXTURE = """
            package androidx.sqlite.db.framework;
            import androidx.sqlite.db.SupportSQLiteStatement;
            public final class FrameworkSQLiteStatement implements SupportSQLiteStatement {
                private final String label;
                public boolean failNext = false;
                public FrameworkSQLiteStatement(String label) { this.label = label; }
                @Override public void execute() {
                    if (failNext) { throw new IllegalStateException("stmt boom"); }
                }
                @Override public int executeUpdateDelete() { return 3; }
                @Override public long executeInsert() { return 9L; }
                @Override public long simpleQueryForLong() { return 7L; }
                @Override public String simpleQueryForString() { return "ok"; }
                @Override public String toString() { return label; }
            }
            """;

    @Test
    public void instrumentsDatabaseAndStatementMatchesGoldensAndClosesSpanOnThrow() throws Exception {
        Map<String, String> sources = new LinkedHashMap<>();
        sources.put("io/github/risyadul/lionscope/hooks/SqliteHooks.java", SQLITE_HOOKS_STUB);
        sources.put("android/database/Cursor.java", ANDROID_STUBS_CURSOR);
        sources.put("android/os/CancellationSignal.java", ANDROID_STUBS_SIGNAL);
        sources.put("android/content/ContentValues.java", ANDROID_STUBS_VALUES);
        sources.put("androidx/sqlite/db/SupportSQLiteQuery.java", SUPPORT_QUERY_STUB);
        sources.put("androidx/sqlite/db/SupportSQLiteStatement.java", SUPPORT_STATEMENT_STUB);
        sources.put("androidx/sqlite/db/framework/FrameworkSQLiteDatabase.java", FRAMEWORK_DB_FIXTURE);
        sources.put("androidx/sqlite/db/framework/FrameworkSQLiteStatement.java", FRAMEWORK_STMT_FIXTURE);
        Map<String, byte[]> compiled = BytecodeGoldenHarness.compileJava8(sources);

        SqliteHook hook = new SqliteHook();
        HookConfig config = HookConfig.defaults(LibraryTable.empty());

        byte[] transformedDb = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("androidx/sqlite/db/framework/FrameworkSQLiteDatabase"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);
        byte[] transformedStmt = BytecodeGoldenHarness.transformAndVerify(
                compiled.get("androidx/sqlite/db/framework/FrameworkSQLiteStatement"),
                cv -> hook.createClassVisitor(Opcodes.ASM9, cv, null, config),
                compiled);

        BytecodeGoldenHarness.assertMatchesGolden("sqlite-database-hook", transformedDb);
        BytecodeGoldenHarness.assertMatchesGolden("sqlite-statement-hook", transformedStmt);

        // Execute transformed classes at runtime to verify non-duplication and exception-path span close.
        Map<String, byte[]> runtime = new LinkedHashMap<>(compiled);
        runtime.put("androidx/sqlite/db/framework/FrameworkSQLiteDatabase", transformedDb);
        runtime.put("androidx/sqlite/db/framework/FrameworkSQLiteStatement", transformedStmt);
        ClassLoader cl = BytecodeGoldenHarness.loadInMemory(runtime);

        Class<?> dbClass = cl.loadClass("androidx.sqlite.db.framework.FrameworkSQLiteDatabase");
        Class<?> stmtClass = cl.loadClass("androidx.sqlite.db.framework.FrameworkSQLiteStatement");
        Class<?> valuesClass = cl.loadClass("android.content.ContentValues");
        Class<?> hooksClass = cl.loadClass("io.github.risyadul.lionscope.hooks.SqliteHooks");

        Object db = dbClass.getDeclaredConstructor().newInstance();
        dbClass.getMethod("query", String.class).invoke(db, "SELECT 1");
        dbClass.getMethod("execSQL", String.class).invoke(db, "PRAGMA wal_checkpoint");
        assertEquals(
                42L,
                dbClass.getMethod("insert", String.class, int.class, valuesClass).invoke(db, "items", 0, null));
        assertEquals(
                3,
                dbClass.getMethod("delete", String.class, String.class, Object[].class)
                        .invoke(db, "items", null, null));

        // Throwing execSQL must still close the span via the catch-all handler and rethrow unchanged.
        dbClass.getField("failNext").setBoolean(db, true);
        boolean threw = false;
        try {
            dbClass.getMethod("execSQL", String.class).invoke(db, "BAD SQL");
        } catch (InvocationTargetException e) {
            threw = "exec boom".equals(e.getTargetException().getMessage());
        }
        assertTrue("Expected original exception to rethrow", threw);

        // Exercise statement execute + throwing execute.
        Object stmt = stmtClass.getDeclaredConstructor(String.class).newInstance("INSERT INTO t");
        stmtClass.getMethod("execute").invoke(stmt);
        assertEquals(9L, stmtClass.getMethod("executeInsert").invoke(stmt));
        assertEquals(7L, stmtClass.getMethod("simpleQueryForLong").invoke(stmt));
        assertEquals("ok", stmtClass.getMethod("simpleQueryForString").invoke(stmt));
        stmtClass.getField("failNext").setBoolean(stmt, true);
        boolean stmtThrew = false;
        try {
            stmtClass.getMethod("execute").invoke(stmt);
        } catch (InvocationTargetException e) {
            stmtThrew = "stmt boom".equals(e.getTargetException().getMessage());
        }
        assertTrue("Expected statement exception to rethrow", stmtThrew);

        @SuppressWarnings("unchecked")
        List<String> log = (List<String>) hooksClass.getField("LOG").get(null);
        assertEquals(
                List.of(
                        // query(String) delegates to query(SupportSQLiteQuery): only 1 beginQuery/end pair.
                        "beginQuery:SELECT 1",
                        "end:tok-query",
                        "beginSql:PRAGMA wal_checkpoint",
                        "end:tok-sql",
                        "beginInsert:items",
                        "end:tok-insert",
                        // delete() delegates to compileStatement + executeUpdateDelete: 1 compile + 1 stmt pair.
                        "compile:DELETE FROM items",
                        "beginStmt:DELETE FROM items",
                        "end:tok-stmt",
                        // Throwing execSQL still calls end.
                        "beginSql:BAD SQL",
                        "end:tok-sql",
                        // Statement methods + throwing execute.
                        "beginStmt:INSERT INTO t",
                        "end:tok-stmt",
                        "beginStmt:INSERT INTO t",
                        "end:tok-stmt",
                        "beginStmt:INSERT INTO t",
                        "end:tok-stmt",
                        "beginStmt:INSERT INTO t",
                        "end:tok-stmt",
                        "beginStmt:INSERT INTO t",
                        "end:tok-stmt"),
                log);
    }

    @Test
    public void respectsSemanticSqliteSwitch() {
        SqliteHook hook = new SqliteHook();
        HookConfig disabled = new HookConfig(
                true, true, true, true, true, Set.of(), Set.of(), true, true, false, true, true, LibraryTable.empty());
        assertFalse(hook.isEnabled(disabled));
        assertTrue(hook.isEnabled(HookConfig.defaults(LibraryTable.empty())));
    }
}
