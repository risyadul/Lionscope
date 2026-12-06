package io.github.risyadul.lionscope.hooks;

import io.github.risyadul.lionscope.SemanticHookSupport;
import io.github.risyadul.lionscope.SqliteSpanTracker;

/**
 * Runtime ABI target for SupportSQLite semantic hooks on {@code FrameworkSQLiteDatabase} and
 * {@code FrameworkSQLiteStatement} (ADR 0005, issue #82).
 *
 * <p>Keeps public method signatures free of {@code androidx.sqlite.*} types so SupportSQLite/Room remain
 * {@code compileOnly}, and contains all non-{@link VirtualMachineError} failures so profiling can never crash
 * host database operations.
 */
public final class SqliteHooks {

    private SqliteHooks() {}

    /** Associates a compiled {@code SupportSQLiteStatement} with its SQL text for later execution spans. */
    public static void onCompileStatement(String sql, Object statement) {
        if (sql == null || statement == null) {
            return;
        }
        try {
            SqliteSpanTracker.onCompileStatement(sql, statement);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("sqlite-compile", t);
        }
    }

    /** Begins a {@code db} span for {@code FrameworkSQLiteDatabase.query(SupportSQLiteQuery[, CancellationSignal])}. */
    public static Object beginQuery(Object database, Object supportQuery) {
        try {
            return SqliteSpanTracker.beginQuery(database, supportQuery);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("sqlite-query", t);
            return null;
        }
    }

    /** Begins a {@code db} span for {@code FrameworkSQLiteDatabase.execSQL(String[, Object[]])}. */
    public static Object beginSql(Object database, String sql) {
        try {
            return SqliteSpanTracker.beginSql(database, sql);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("sqlite-exec", t);
            return null;
        }
    }

    /** Begins a {@code db} span for {@code FrameworkSQLiteDatabase.insert(String, int, ContentValues)}. */
    public static Object beginInsert(Object database, String table) {
        try {
            return SqliteSpanTracker.beginInsert(database, table);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("sqlite-insert", t);
            return null;
        }
    }

    /** Begins a {@code db} span for {@code FrameworkSQLiteStatement.execute* / simpleQuery*}. */
    public static Object beginStatement(Object statement) {
        try {
            return SqliteSpanTracker.beginStatement(statement);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("sqlite-statement", t);
            return null;
        }
    }

    /** Completes a {@code db} span started by one of the {@code begin*} methods (safe with {@code null}). */
    public static void end(Object token) {
        if (token == null) {
            return;
        }
        try {
            SqliteSpanTracker.end(token);
        } catch (VirtualMachineError e) {
            throw e;
        } catch (Throwable t) {
            SemanticHookSupport.logHookFailure("sqlite-end", t);
        }
    }
}
