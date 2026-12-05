package io.github.risyadul.lionscope.gradle.compat;

import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Collections;
import java.util.Enumeration;
import java.util.LinkedHashMap;
import java.util.LinkedHashSet;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Pure-Java DEX bytecode inspector for compatibility tests.
 *
 * <p>Extracts defined classes, superclasses, method names, and invoked method references from packaged
 * {@code classes*.dex} entries in an APK so each plugin row and later hook PR can assert exact bytecode outcomes
 * without requiring an emulator or external DEX tools.
 */
public final class CompatDexInspector {

    private static final int[] OPCODE_WIDTHS = buildOpcodeWidthTable();

    private final Map<String, String> classToSuperclass;
    private final Map<String, Set<String>> classMethods;
    private final Map<String, Set<String>> classInvocations;
    private final Map<String, Map<String, List<String>>> methodInvocations;
    private final int dexFileCount;

    private CompatDexInspector(
            Map<String, String> classToSuperclass,
            Map<String, Set<String>> classMethods,
            Map<String, Set<String>> classInvocations,
            Map<String, Map<String, List<String>>> methodInvocations,
            int dexFileCount) {
        this.classToSuperclass = Collections.unmodifiableMap(classToSuperclass);
        this.classMethods = Collections.unmodifiableMap(classMethods);
        this.classInvocations = Collections.unmodifiableMap(classInvocations);
        this.methodInvocations = Collections.unmodifiableMap(methodInvocations);
        this.dexFileCount = dexFileCount;
    }

    public static CompatDexInspector inspectApk(Path apkFile) throws IOException {
        Map<String, String> superclasses = new LinkedHashMap<>();
        Map<String, Set<String>> methods = new LinkedHashMap<>();
        Map<String, Set<String>> invocations = new LinkedHashMap<>();
        Map<String, Map<String, List<String>>> perMethodInvocations = new LinkedHashMap<>();
        int dexCount = 0;

        try (ZipFile zip = new ZipFile(apkFile.toFile())) {
            Enumeration<? extends ZipEntry> entries = zip.entries();
            while (entries.hasMoreElements()) {
                ZipEntry entry = entries.nextElement();
                if (!entry.isDirectory() && isPackagedDexEntry(entry.getName())) {
                    dexCount++;
                    try (InputStream in = zip.getInputStream(entry)) {
                        parseDex(
                                entry.getName(),
                                in.readAllBytes(),
                                superclasses,
                                methods,
                                invocations,
                                perMethodInvocations);
                    }
                }
            }
        }
        if (dexCount == 0) {
            throw new IOException("No classes*.dex entries found in APK: " + apkFile);
        }
        return new CompatDexInspector(superclasses, methods, invocations, perMethodInvocations, dexCount);
    }

    public static CompatDexInspector inspectDexBytes(String label, byte[] dex) throws IOException {
        Map<String, String> superclasses = new LinkedHashMap<>();
        Map<String, Set<String>> methods = new LinkedHashMap<>();
        Map<String, Set<String>> invocations = new LinkedHashMap<>();
        Map<String, Map<String, List<String>>> perMethodInvocations = new LinkedHashMap<>();
        parseDex(label, dex, superclasses, methods, invocations, perMethodInvocations);
        return new CompatDexInspector(superclasses, methods, invocations, perMethodInvocations, 1);
    }

    public int dexFileCount() {
        return dexFileCount;
    }

    public boolean hasClass(String fqcn) {
        return classToSuperclass.containsKey(fqcn);
    }

    public String superclassOf(String fqcn) {
        return classToSuperclass.get(fqcn);
    }

    public Set<String> methodsOf(String fqcn) {
        return classMethods.getOrDefault(fqcn, Collections.emptySet());
    }

    /**
     * Returns every invoked method signature ({@code fqcn.methodName}) called from bytecode inside {@code callerFqcn}.
     */
    public Set<String> invocationsFrom(String callerFqcn) {
        return classInvocations.getOrDefault(callerFqcn, Collections.emptySet());
    }

    /**
     * Returns invoked method signatures ({@code fqcn.methodName}) in bytecode instruction order for every method
     * on {@code callerFqcn} whose name starts with {@code methodNamePrefix}.
     */
    public Map<String, List<String>> methodInvocationsMatching(String callerFqcn, String methodNamePrefix) {
        Map<String, List<String>> byMethod = methodInvocations.get(callerFqcn);
        if (byMethod == null || byMethod.isEmpty()) {
            return Collections.emptyMap();
        }
        Map<String, List<String>> matched = new LinkedHashMap<>();
        for (Map.Entry<String, List<String>> entry : byMethod.entrySet()) {
            if (entry.getKey().startsWith(methodNamePrefix)) {
                matched.put(entry.getKey(), Collections.unmodifiableList(entry.getValue()));
            }
        }
        return matched;
    }

    /** Returns {@code true} if any class matching {@code callerPrefix} invokes a target matching {@code targetPrefix}. */
    public boolean anyClassMatchingInvokesPrefix(String callerPrefix, String targetPrefix) {
        for (Map.Entry<String, Set<String>> entry : classInvocations.entrySet()) {
            if (entry.getKey().startsWith(callerPrefix)) {
                for (String target : entry.getValue()) {
                    if (target.startsWith(targetPrefix)) {
                        return true;
                    }
                }
            }
        }
        return false;
    }

    /** Returns all targets matching {@code targetPrefix} invoked from classes matching {@code callerPrefix}. */
    public Set<String> invocationsMatching(String callerPrefix, String targetPrefix) {
        Set<String> matches = new LinkedHashSet<>();
        for (Map.Entry<String, Set<String>> entry : classInvocations.entrySet()) {
            if (entry.getKey().startsWith(callerPrefix)) {
                for (String target : entry.getValue()) {
                    if (target.startsWith(targetPrefix)) {
                        matches.add(entry.getKey() + " -> " + target);
                    }
                }
            }
        }
        return matches;
    }

    public Set<String> classesMatchingPrefix(String prefix) {
        Set<String> matches = new LinkedHashSet<>();
        for (String cls : classToSuperclass.keySet()) {
            if (cls.startsWith(prefix)) {
                matches.add(cls);
            }
        }
        return matches;
    }

    private static boolean isPackagedDexEntry(String entryName) {
        if (!entryName.endsWith(".dex")) {
            return false;
        }
        String fileName = entryName;
        int slash = entryName.lastIndexOf('/');
        if (slash >= 0) {
            fileName = entryName.substring(slash + 1);
        }
        return fileName.startsWith("classes");
    }

    private static void parseDex(
            String sourceName,
            byte[] dex,
            Map<String, String> superclasses,
            Map<String, Set<String>> methods,
            Map<String, Set<String>> invocations,
            Map<String, Map<String, List<String>>> perMethodInvocations)
            throws IOException {
        if (dex.length < 112 || dex[0] != 'd' || dex[1] != 'e' || dex[2] != 'x' || dex[3] != '\n') {
            throw new IOException("Invalid DEX header in " + sourceName);
        }

        ByteBuffer buf = ByteBuffer.wrap(dex).order(ByteOrder.LITTLE_ENDIAN);
        int stringIdsSize = buf.getInt(56);
        int stringIdsOff = buf.getInt(60);
        int typeIdsSize = buf.getInt(64);
        int typeIdsOff = buf.getInt(68);
        int methodIdsSize = buf.getInt(88);
        int methodIdsOff = buf.getInt(92);
        int classDefsSize = buf.getInt(96);
        int classDefsOff = buf.getInt(100);

        String[] strings = readStrings(dex, buf, stringIdsSize, stringIdsOff);
        String[] types = readTypes(buf, strings, typeIdsSize, typeIdsOff);
        String[] methodNames = new String[methodIdsSize];
        String[] methodFullNames = new String[methodIdsSize];
        for (int i = 0; i < methodIdsSize; i++) {
            int off = methodIdsOff + i * 8;
            int classIdx = buf.getShort(off) & 0xFFFF;
            int nameIdx = buf.getInt(off + 4);
            methodNames[i] = strings[nameIdx];
            methodFullNames[i] = formatDescriptor(types[classIdx]) + "." + strings[nameIdx];
        }

        for (int i = 0; i < classDefsSize; i++) {
            int defOff = classDefsOff + i * 32;
            int classIdx = buf.getInt(defOff);
            int superIdx = buf.getInt(defOff + 8);
            String className = formatDescriptor(types[classIdx]);
            String superName = (superIdx >= 0 && superIdx < types.length) ? formatDescriptor(types[superIdx]) : "";
            superclasses.put(className, superName);

            int classDataOff = buf.getInt(defOff + 24);
            if (classDataOff == 0) {
                continue;
            }
            Set<String> classMethodSet = methods.computeIfAbsent(className, k -> new LinkedHashSet<>());
            Set<String> classInvokeSet = invocations.computeIfAbsent(className, k -> new LinkedHashSet<>());
            Map<String, List<String>> classMethodInvokeMap =
                    perMethodInvocations.computeIfAbsent(className, k -> new LinkedHashMap<>());
            scanClassData(
                    dex,
                    buf,
                    classDataOff,
                    methodNames,
                    methodFullNames,
                    classMethodSet,
                    classInvokeSet,
                    classMethodInvokeMap);
        }
    }

    private static void scanClassData(
            byte[] dex,
            ByteBuffer buf,
            int classDataOff,
            String[] methodNames,
            String[] methodFullNames,
            Set<String> classMethodSet,
            Set<String> classInvokeSet,
            Map<String, List<String>> classMethodInvokeMap) {
        int[] cursor = new int[] {classDataOff};
        int staticFieldsSize = readUleb128(dex, cursor);
        int instanceFieldsSize = readUleb128(dex, cursor);
        int directMethodsSize = readUleb128(dex, cursor);
        int virtualMethodsSize = readUleb128(dex, cursor);

        for (int i = 0; i < staticFieldsSize + instanceFieldsSize; i++) {
            readUleb128(dex, cursor);
            readUleb128(dex, cursor);
        }
        scanEncodedMethods(
                dex,
                buf,
                cursor,
                directMethodsSize,
                methodNames,
                methodFullNames,
                classMethodSet,
                classInvokeSet,
                classMethodInvokeMap);
        scanEncodedMethods(
                dex,
                buf,
                cursor,
                virtualMethodsSize,
                methodNames,
                methodFullNames,
                classMethodSet,
                classInvokeSet,
                classMethodInvokeMap);
    }

    private static void scanEncodedMethods(
            byte[] dex,
            ByteBuffer buf,
            int[] cursor,
            int count,
            String[] methodNames,
            String[] methodFullNames,
            Set<String> classMethodSet,
            Set<String> classInvokeSet,
            Map<String, List<String>> classMethodInvokeMap) {
        int methodIdx = 0;
        for (int i = 0; i < count; i++) {
            methodIdx += readUleb128(dex, cursor);
            readUleb128(dex, cursor); // access_flags
            int codeOff = readUleb128(dex, cursor);
            String currentMethodName = null;
            if (methodIdx >= 0 && methodIdx < methodNames.length) {
                currentMethodName = methodNames[methodIdx];
                classMethodSet.add(currentMethodName);
            }
            if (codeOff == 0) {
                continue;
            }
            List<String> methodCalls = currentMethodName != null
                    ? classMethodInvokeMap.computeIfAbsent(currentMethodName, k -> new ArrayList<>())
                    : null;
            int insnsSize = buf.getInt(codeOff + 12);
            int insnsByteOff = codeOff + 16;
            scanInstructions(buf, insnsByteOff, insnsSize, methodFullNames, classInvokeSet, methodCalls);
        }
    }

    private static void scanInstructions(
            ByteBuffer buf,
            int insnsByteOff,
            int insnsSize,
            String[] methodFullNames,
            Set<String> classInvokeSet,
            List<String> methodCalls) {
        int pc = 0;
        while (pc < insnsSize) {
            int firstUnit = buf.getShort(insnsByteOff + pc * 2) & 0xFFFF;
            int opcode = firstUnit & 0xFF;

            if (opcode == 0x00 && firstUnit != 0x0000) {
                int payloadWidth = payloadWidthInCodeUnits(firstUnit, buf, insnsByteOff, pc);
                pc += Math.max(1, payloadWidth);
                continue;
            }

            if (isMethodInvokeOpcode(opcode) && pc + 1 < insnsSize) {
                int targetMethodIdx = buf.getShort(insnsByteOff + (pc + 1) * 2) & 0xFFFF;
                if (targetMethodIdx < methodFullNames.length) {
                    String target = methodFullNames[targetMethodIdx];
                    classInvokeSet.add(target);
                    if (methodCalls != null) {
                        methodCalls.add(target);
                    }
                }
            }

            pc += OPCODE_WIDTHS[opcode];
        }
    }

    private static boolean isMethodInvokeOpcode(int opcode) {
        return (opcode >= 0x6e && opcode <= 0x72)
                || (opcode >= 0x74 && opcode <= 0x78)
                || opcode == 0xfa
                || opcode == 0xfb;
    }

    private static int payloadWidthInCodeUnits(int ident, ByteBuffer buf, int insnsByteOff, int pc) {
        if (ident == 0x0100) {
            int size = buf.getShort(insnsByteOff + (pc + 1) * 2) & 0xFFFF;
            return 4 + size * 2;
        }
        if (ident == 0x0200) {
            int size = buf.getShort(insnsByteOff + (pc + 1) * 2) & 0xFFFF;
            return 2 + size * 4;
        }
        if (ident == 0x0300) {
            int elementWidth = buf.getShort(insnsByteOff + (pc + 1) * 2) & 0xFFFF;
            int size = buf.getInt(insnsByteOff + (pc + 2) * 2);
            long totalBytes = (long) size * (long) elementWidth;
            return (int) (4 + (totalBytes + 1) / 2);
        }
        return 1;
    }

    private static String[] readStrings(byte[] dex, ByteBuffer buf, int size, int off) {
        String[] result = new String[size];
        for (int i = 0; i < size; i++) {
            int dataOff = buf.getInt(off + i * 4);
            result[i] = readMutf8String(dex, dataOff);
        }
        return result;
    }

    private static String[] readTypes(ByteBuffer buf, String[] strings, int size, int off) {
        String[] result = new String[size];
        for (int i = 0; i < size; i++) {
            int descIdx = buf.getInt(off + i * 4);
            result[i] = strings[descIdx];
        }
        return result;
    }

    private static String readMutf8String(byte[] dex, int offset) {
        int[] cursor = new int[] {offset};
        int utf16Len = readUleb128(dex, cursor);
        char[] out = new char[utf16Len];
        int outIdx = 0;
        int pos = cursor[0];
        while (pos < dex.length) {
            int a = dex[pos++] & 0xFF;
            if (a == 0) {
                break;
            }
            if (outIdx >= out.length) {
                out = Arrays.copyOf(out, out.length + 16);
            }
            if (a < 0x80) {
                out[outIdx++] = (char) a;
            } else if ((a & 0xE0) == 0xC0) {
                int b = dex[pos++] & 0xFF;
                out[outIdx++] = (char) (((a & 0x1F) << 6) | (b & 0x3F));
            } else {
                int b = dex[pos++] & 0xFF;
                int c = dex[pos++] & 0xFF;
                out[outIdx++] = (char) (((a & 0x0F) << 12) | ((b & 0x3F) << 6) | (c & 0x3F));
            }
        }
        return new String(out, 0, outIdx);
    }

    private static int readUleb128(byte[] data, int[] cursor) {
        int result = 0;
        int shift = 0;
        int pos = cursor[0];
        while (true) {
            int b = data[pos++] & 0xFF;
            result |= (b & 0x7F) << shift;
            if ((b & 0x80) == 0) {
                break;
            }
            shift += 7;
        }
        cursor[0] = pos;
        return result;
    }

    private static String formatDescriptor(String descriptor) {
        if (descriptor.startsWith("L") && descriptor.endsWith(";")) {
            return descriptor.substring(1, descriptor.length() - 1).replace('/', '.');
        }
        return descriptor;
    }

    private static int[] buildOpcodeWidthTable() {
        int[] widths = new int[256];
        Arrays.fill(widths, 1);

        setRange(widths, 0x02, 0x02, 2);
        setRange(widths, 0x05, 0x05, 2);
        setRange(widths, 0x08, 0x08, 2);
        setRange(widths, 0x13, 0x13, 2);
        setRange(widths, 0x15, 0x16, 2);
        setRange(widths, 0x19, 0x1a, 2);
        setRange(widths, 0x1c, 0x1c, 2);
        setRange(widths, 0x1f, 0x20, 2);
        setRange(widths, 0x22, 0x23, 2);
        setRange(widths, 0x29, 0x29, 2);
        setRange(widths, 0x2d, 0x3d, 2);
        setRange(widths, 0x44, 0x6d, 2);
        setRange(widths, 0x90, 0xaf, 2);
        setRange(widths, 0xd0, 0xe2, 2);
        setRange(widths, 0xfe, 0xff, 2);

        setRange(widths, 0x03, 0x03, 3);
        setRange(widths, 0x06, 0x06, 3);
        setRange(widths, 0x09, 0x09, 3);
        setRange(widths, 0x14, 0x14, 3);
        setRange(widths, 0x17, 0x17, 3);
        setRange(widths, 0x1b, 0x1b, 3);
        setRange(widths, 0x24, 0x26, 3);
        setRange(widths, 0x2a, 0x2c, 3);
        setRange(widths, 0x6e, 0x72, 3);
        setRange(widths, 0x74, 0x78, 3);
        setRange(widths, 0xfc, 0xfd, 3);

        setRange(widths, 0xfa, 0xfb, 4);
        setRange(widths, 0x18, 0x18, 5);
        return widths;
    }

    private static void setRange(int[] widths, int fromInclusive, int toInclusive, int width) {
        for (int i = fromInclusive; i <= toInclusive; i++) {
            widths[i] = width;
        }
    }
}
