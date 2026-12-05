package io.github.risyadul.lionscope.gradle.compat;

import com.android.build.api.instrumentation.AsmClassVisitorFactory;
import com.android.build.api.instrumentation.ClassContext;
import com.android.build.api.instrumentation.ClassData;
import com.android.build.api.instrumentation.InstrumentationParameters;
import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.StandardOpenOption;
import org.gradle.api.provider.Property;
import org.gradle.api.tasks.Internal;
import org.objectweb.asm.ClassVisitor;
import org.objectweb.asm.MethodVisitor;
import org.objectweb.asm.Opcodes;

/**
 * Read-only test-only {@link AsmClassVisitorFactory} registered in Lionscope's apply-order slot to empirically
 * record what bytecode (superclasses and method call targets) reaches Lionscope's visitor position relative to
 * third-party bytecode plugins.
 *
 * <p>Delegates every ASM event unchanged to {@code nextClassVisitor}.
 */
public abstract class LionscopeOrderProbeVisitorFactory
        implements AsmClassVisitorFactory<LionscopeOrderProbeVisitorFactory.Params> {

    private static final Object WRITE_LOCK = new Object();

    public interface Params extends InstrumentationParameters {
        @Internal
        Property<String> getObservationFilePath();
    }

    @Override
    public ClassVisitor createClassVisitor(ClassContext classContext, ClassVisitor nextClassVisitor) {
        String path = getParameters().get().getObservationFilePath().getOrElse("");
        return new ObservingClassVisitor(Opcodes.ASM9, nextClassVisitor, path);
    }

    @Override
    public boolean isInstrumentable(ClassData classData) {
        String name = classData.getClassName();
        return name.equals("com.example.testapp.CompatNetworkFixtures")
                || name.equals("com.example.testapp.CompatHiltActivity")
                || name.equals("com.example.testapp.CompatHiltFragment")
                || name.equals("com.example.testapp.MainActivity");
    }

    private static void appendLine(String filePath, String line) {
        if (filePath == null || filePath.isEmpty()) {
            return;
        }
        synchronized (WRITE_LOCK) {
            try {
                Path target = Path.of(filePath);
                if (target.getParent() != null) {
                    Files.createDirectories(target.getParent());
                }
                Files.writeString(
                        target,
                        line + "\n",
                        StandardCharsets.UTF_8,
                        StandardOpenOption.CREATE,
                        StandardOpenOption.APPEND);
            } catch (IOException e) {
                throw new RuntimeException("Failed to write compatibility probe observation to " + filePath, e);
            }
        }
    }

    private static final class ObservingClassVisitor extends ClassVisitor {
        private final String observationFilePath;
        private String currentClass = "";

        ObservingClassVisitor(int api, ClassVisitor next, String observationFilePath) {
            super(api, next);
            this.observationFilePath = observationFilePath;
        }

        @Override
        public void visit(
                int version,
                int access,
                String name,
                String signature,
                String superName,
                String[] interfaces) {
            this.currentClass = name;
            appendLine(observationFilePath, "CLASS " + name + " super=" + superName);
            super.visit(version, access, name, signature, superName, interfaces);
        }

        @Override
        public MethodVisitor visitMethod(
                int access, String name, String descriptor, String signature, String[] exceptions) {
            MethodVisitor next = super.visitMethod(access, name, descriptor, signature, exceptions);
            if ("openUrlConnection".equals(name)
                    || "openUrlConnectionWithProxy".equals(name)
                    || "openUrlStream".equals(name)
                    || "executeOkHttp".equals(name)
                    || "executeSqlite".equals(name)
                    || "onCreate".equals(name)) {
                return new ObservingMethodVisitor(api, next, observationFilePath, currentClass, name);
            }
            return next;
        }
    }

    private static final class ObservingMethodVisitor extends MethodVisitor {
        private final String observationFilePath;
        private final String ownerClass;
        private final String methodName;

        ObservingMethodVisitor(
                int api, MethodVisitor next, String observationFilePath, String ownerClass, String methodName) {
            super(api, next);
            this.observationFilePath = observationFilePath;
            this.ownerClass = ownerClass;
            this.methodName = methodName;
        }

        @Override
        public void visitMethodInsn(
                int opcode, String owner, String name, String descriptor, boolean isInterface) {
            if (isInterestingCall(owner, name)) {
                appendLine(
                        observationFilePath,
                        "CALL " + ownerClass + "." + methodName + " -> " + owner + "." + name + descriptor);
            }
            super.visitMethodInsn(opcode, owner, name, descriptor, isInterface);
        }

        private static boolean isInterestingCall(String owner, String name) {
            if (owner.equals("java/net/URL")
                    && (name.equals("openConnection") || name.equals("openStream"))) {
                return true;
            }
            if (owner.contains("FirebasePerf")
                    || owner.contains("newrelic")
                    || owner.contains("sentry")
                    || owner.contains("lionscope")) {
                return true;
            }
            if (owner.startsWith("okhttp3/")) {
                return name.equals("build") || name.equals("newCall") || name.equals("execute") || name.equals("enqueue");
            }
            if (owner.startsWith("androidx/sqlite/") || owner.startsWith("android/database/sqlite/")) {
                return name.equals("rawQuery") || name.equals("execSQL") || name.equals("query");
            }
            return false;
        }
    }
}
