package io.github.risyadul.lionscope.hooks;

/** Release no-op ABI stub for SupportSQLite semantic hooks. */
public final class SqliteHooks {

    private SqliteHooks() {}

    /** No-op in release builds. */
    public static void onCompileStatement(String sql, Object statement) {}

    /** No-op in release builds. */
    public static Object beginQuery(Object database, Object supportQuery) {
        return null;
    }

    /** No-op in release builds. */
    public static Object beginSql(Object database, String sql) {
        return null;
    }

    /** No-op in release builds. */
    public static Object beginInsert(Object database, String table) {
        return null;
    }

    /** No-op in release builds. */
    public static Object beginStatement(Object statement) {
        return null;
    }

    /** No-op in release builds. */
    public static void end(Object token) {}
}
