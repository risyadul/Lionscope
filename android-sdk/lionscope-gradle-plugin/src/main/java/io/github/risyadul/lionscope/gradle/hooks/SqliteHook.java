package io.github.risyadul.lionscope.gradle.hooks;

import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import io.github.risyadul.lionscope.gradle.LionscopeExtension;
import io.github.risyadul.lionscope.gradle.LionscopePackages;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.Label;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;
import org.objectweb.asm.Type;
import org.objectweb.asm.commons.AdviceAdapter;

/**
 * Callee-side semantic {@link ClassHook} for SupportSQLite execution (ADR 0005, issue #82).
 *
 * <p>Instruments {@code androidx.sqlite.db.framework.FrameworkSQLiteDatabase} ({@code compileStatement},
 * {@code query(SupportSQLiteQuery[, CancellationSignal])}, {@code execSQL}, and {@code insert}) and
 * {@code androidx.sqlite.db.framework.FrameworkSQLiteStatement} ({@code execute}, {@code executeUpdateDelete},
 * {@code executeInsert}, {@code simpleQueryForLong}, {@code simpleQueryForString}) to emit {@code db} spans via
 * {@code io.github.risyadul.lionscope.hooks.SqliteHooks}.
 *
 * <p>Methods that delegate to other hooked methods ({@code query(String)}, {@code query(String, Object[])},
 * {@code delete}, {@code update}) are intentionally left unhooked to prevent duplicate nested spans. Kept
 * completely separate from Room database registration (#80).
 */
public final class SqliteHook implements ClassHook {

    /** Stable hook identifier. */
    public static final String ID = "semantic.sqlite";

    /** Target {@code FrameworkSQLiteDatabase} class name in dot notation. */
    public static final String FRAMEWORK_DB_CLASS = "androidx.sqlite.db.framework.FrameworkSQLiteDatabase";

    /** Target {@code FrameworkSQLiteStatement} class name in dot notation. */
    public static final String FRAMEWORK_STMT_CLASS = "androidx.sqlite.db.framework.FrameworkSQLiteStatement";

    /** JVM internal name of the runtime ABI hook class. */
    public static final String HOOK_OWNER = LionscopePackages.HOOKS_INTERNAL_PREFIX + "SqliteHooks";

    private static final Type OBJECT_TYPE = Type.getObjectType("java/lang/Object");

    private static final String COMPILE_STATEMENT_NAME = "compileStatement";
    private static final String COMPILE_STATEMENT_DESC =
            "(Ljava/lang/String;)Landroidx/sqlite/db/SupportSQLiteStatement;";

    private static final String QUERY_DESC = "(Landroidx/sqlite/db/SupportSQLiteQuery;)Landroid/database/Cursor;";
    private static final String QUERY_CANCEL_DESC =
            "(Landroidx/sqlite/db/SupportSQLiteQuery;Landroid/os/CancellationSignal;)Landroid/database/Cursor;";
    private static final String EXEC_SQL_DESC = "(Ljava/lang/String;)V";
    private static final String EXEC_SQL_ARGS_DESC = "(Ljava/lang/String;[Ljava/lang/Object;)V";
    private static final String INSERT_DESC = "(Ljava/lang/String;ILandroid/content/ContentValues;)J";

    private static final String END_METHOD_NAME = "end";
    private static final String END_METHOD_DESC = "(Ljava/lang/Object;)V";

    @Override
    public String id() {
        return ID;
    }

    @Override
    public boolean isDslEnabled(LionscopeExtension extension) {
        return extension.getSemantic().getSqlite().get();
    }

    @Override
    public boolean isEnabled(HookConfig config) {
        return config.isSemanticSqlite();
    }

    @Override
    public boolean matchesClass(ClassData classData, HookConfig config) {
        if (classData == null) {
            return false;
        }
        String className = classData.getClassName();
        return FRAMEWORK_DB_CLASS.equals(className) || FRAMEWORK_STMT_CLASS.equals(className);
    }

    @Override
    public ClassVisitor createClassVisitor(
            int api, ClassVisitor next, ClassContext classContext, HookConfig config) {
        return new SqliteClassVisitor(api, next);
    }

    static final class SqliteClassVisitor extends ClassVisitor {

        private String internalName = "";

        SqliteClassVisitor(int api, ClassVisitor next) {
            super(api, next);
        }

        @Override
        public void visit(
                int version,
                int access,
                String name,
                String signature,
                String superName,
                String[] interfaces) {
            this.internalName = name == null ? "" : name;
            super.visit(version, access, name, signature, superName, interfaces);
        }

        @Override
        public MethodVisitor visitMethod(
                int access, String name, String descriptor, String signature, String[] exceptions) {
            MethodVisitor mv = super.visitMethod(access, name, descriptor, signature, exceptions);
            if (mv == null
                    || (access & (Opcodes.ACC_ABSTRACT | Opcodes.ACC_NATIVE | Opcodes.ACC_STATIC)) != 0) {
                return mv;
            }
            String dotName = internalName.replace('/', '.');
            if (FRAMEWORK_DB_CLASS.equals(dotName)) {
                return wrapDatabaseMethod(api, mv, access, name, descriptor);
            }
            if (FRAMEWORK_STMT_CLASS.equals(dotName)) {
                return wrapStatementMethod(api, mv, access, name, descriptor);
            }
            return mv;
        }

        private static MethodVisitor wrapDatabaseMethod(
                int api, MethodVisitor mv, int access, String name, String descriptor) {
            if (COMPILE_STATEMENT_NAME.equals(name) && COMPILE_STATEMENT_DESC.equals(descriptor)) {
                return new CompileStatementAdapter(api, mv, access, name, descriptor);
            }
            if ("query".equals(name) && (QUERY_DESC.equals(descriptor) || QUERY_CANCEL_DESC.equals(descriptor))) {
                return new TimedMethodAdapter(
                        api,
                        mv,
                        access,
                        name,
                        descriptor,
                        "beginQuery",
                        "(Ljava/lang/Object;Ljava/lang/Object;)Ljava/lang/Object;",
                        true);
            }
            if ("execSQL".equals(name)
                    && (EXEC_SQL_DESC.equals(descriptor) || EXEC_SQL_ARGS_DESC.equals(descriptor))) {
                return new TimedMethodAdapter(
                        api,
                        mv,
                        access,
                        name,
                        descriptor,
                        "beginSql",
                        "(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;",
                        true);
            }
            if ("insert".equals(name) && INSERT_DESC.equals(descriptor)) {
                return new TimedMethodAdapter(
                        api,
                        mv,
                        access,
                        name,
                        descriptor,
                        "beginInsert",
                        "(Ljava/lang/Object;Ljava/lang/String;)Ljava/lang/Object;",
                        true);
            }
            return mv;
        }

        private static MethodVisitor wrapStatementMethod(
                int api, MethodVisitor mv, int access, String name, String descriptor) {
            if (("execute".equals(name) && "()V".equals(descriptor))
                    || ("executeUpdateDelete".equals(name) && "()I".equals(descriptor))
                    || ("executeInsert".equals(name) && "()J".equals(descriptor))
                    || ("simpleQueryForLong".equals(name) && "()J".equals(descriptor))
                    || ("simpleQueryForString".equals(name) && "()Ljava/lang/String;".equals(descriptor))) {
                return new TimedMethodAdapter(
                        api,
                        mv,
                        access,
                        name,
                        descriptor,
                        "beginStatement",
                        "(Ljava/lang/Object;)Ljava/lang/Object;",
                        false);
            }
            return mv;
        }
    }

    /**
     * Observes the normal return of {@code FrameworkSQLiteDatabase.compileStatement(String)} and calls
     * {@code SqliteHooks.onCompileStatement(sql, statement)} without altering the returned statement.
     */
    private static final class CompileStatementAdapter extends AdviceAdapter {

        CompileStatementAdapter(int api, MethodVisitor next, int access, String name, String descriptor) {
            super(api, next, access, name, descriptor);
        }

        @Override
        protected void onMethodExit(int opcode) {
            if (opcode != ARETURN) {
                return;
            }
            // Stack: [stmt] -> [stmt, stmt] -> [stmt, stmt, sql] -> [stmt, sql, stmt] -> [stmt]
            mv.visitInsn(DUP);
            mv.visitVarInsn(ALOAD, 1);
            mv.visitInsn(SWAP);
            mv.visitMethodInsn(
                    INVOKESTATIC,
                    HOOK_OWNER,
                    "onCompileStatement",
                    "(Ljava/lang/String;Ljava/lang/Object;)V",
                    false);
        }
    }

    /**
     * Entry-and-exit timing adapter that starts a {@code db} span on method entry and closes it on every normal
     * return and via a catch-all handler appended last in {@link #visitMaxs(int, int)} so existing handlers (such
     * as Sentry's SQLite spans) retain precedence.
     */
    private static final class TimedMethodAdapter extends AdviceAdapter {

        private final String beginMethodName;
        private final String beginMethodDescriptor;
        private final boolean passFirstArg;
        private final Label tryStart = new Label();
        private final Label catchHandler = new Label();
        private int tokenLocal = -1;

        TimedMethodAdapter(
                int api,
                MethodVisitor next,
                int access,
                String name,
                String descriptor,
                String beginMethodName,
                String beginMethodDescriptor,
                boolean passFirstArg) {
            super(api, next, access, name, descriptor);
            this.beginMethodName = beginMethodName;
            this.beginMethodDescriptor = beginMethodDescriptor;
            this.passFirstArg = passFirstArg;
        }

        @Override
        protected void onMethodEnter() {
            mv.visitVarInsn(ALOAD, 0);
            if (passFirstArg) {
                mv.visitVarInsn(ALOAD, 1);
            }
            mv.visitMethodInsn(INVOKESTATIC, HOOK_OWNER, beginMethodName, beginMethodDescriptor, false);
            tokenLocal = newLocal(OBJECT_TYPE);
            mv.visitVarInsn(ASTORE, tokenLocal);
            mv.visitLabel(tryStart);
        }

        @Override
        protected void onMethodExit(int opcode) {
            if (opcode != ATHROW && tokenLocal >= 0) {
                emitEnd();
            }
        }

        @Override
        public void visitMaxs(int maxStack, int maxLocals) {
            if (tokenLocal >= 0) {
                mv.visitLabel(catchHandler);
                emitEnd();
                mv.visitInsn(ATHROW);
                // Appended after the method's own exception handlers so they retain precedence.
                mv.visitTryCatchBlock(tryStart, catchHandler, catchHandler, null);
            }
            int adjustedStack = tokenLocal >= 0 ? maxStack + 2 : maxStack;
            int adjustedLocals = tokenLocal >= 0 ? Math.max(maxLocals, tokenLocal + 1) : maxLocals;
            super.visitMaxs(adjustedStack, adjustedLocals);
        }

        private void emitEnd() {
            mv.visitVarInsn(ALOAD, tokenLocal);
            mv.visitMethodInsn(INVOKESTATIC, HOOK_OWNER, END_METHOD_NAME, END_METHOD_DESC, false);
        }
    }
}
