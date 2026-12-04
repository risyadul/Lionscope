package io.github.risyadul.lionscope.gradle;

import java.io.IOException;
import java.io.InputStream;
import java.nio.ByteBuffer;
import java.nio.ByteOrder;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Arrays;
import java.util.Enumeration;
import java.util.List;
import java.util.Locale;
import java.util.zip.ZipEntry;
import java.util.zip.ZipFile;

/**
 * Pure-Java DEX bytecode inspector used by {@link LionscopeReleaseCheckTask}.
 *
 * <p>Checks packaged DEX files (inside APKs, AABs, or standalone {@code .dex} files) for:
 * <ul>
 *   <li>Debug-only Lionscope classes ({@code LionscopeRuntime}, {@code LionscopeInitializer}).</li>
 *   <li>Calls into {@code io.github.risyadul.lionscope.probe.*} or
 *       {@code io.github.risyadul.lionscope.hooks.*} from any class outside
 *       {@code io.github.risyadul.lionscope.*}.</li>
 * </ul>
 *
 * <p>Classes in {@code io.github.risyadul.lionscope.*} (such as {@code lionscope-noop} stubs)
 * are allowed as long as they are not debug-only classes and are not called from outside
 * Lionscope's own packages.
 */
final class DexInspector {

    static final String LIONSCOPE_PACKAGE_PREFIX = "Lio/github/risyadul/lionscope/";
    static final String PROBE_PACKAGE_PREFIX = "Lio/github/risyadul/lionscope/probe/";
    static final String HOOKS_PACKAGE_PREFIX = "Lio/github/risyadul/lionscope/hooks/";
    static final String RUNTIME_CLASS = "Lio/github/risyadul/lionscope/LionscopeRuntime;";
    static final String INITIALIZER_CLASS = "Lio/github/risyadul/lionscope/LionscopeInitializer;";

    private static final int[] OPCODE_WIDTHS = buildOpcodeWidthTable();

    private DexInspector() {}

    /**
     * Inspects an APK, AAB, or raw DEX file and returns all release-safety violations found.
     *
     * @param file path to an {@code .apk}, {@code .aab}, or {@code .dex} file
     * @return list of human-readable violation descriptions (empty when clean)
     * @throws IOException if the file cannot be read
     */
    static List<String> inspectFile(Path file) throws IOException {
        String lower = file.getFileName().toString().toLowerCase(Locale.ROOT);
        if (lower.endsWith(".dex")) {
            return inspectDexBytes(file.getFileName().toString(), Files.readAllBytes(file));
        }
        if (lower.endsWith(".apk") || lower.endsWith(".aab") || lower.endsWith(".zip")) {
            List<String> violations = new ArrayList<>();
            int dexCount = 0;
            try (ZipFile zip = new ZipFile(file.toFile())) {
                Enumeration<? extends ZipEntry> entries = zip.entries();
                while (entries.hasMoreElements()) {
                    ZipEntry entry = entries.nextElement();
                    if (!entry.isDirectory() && isPackagedDexEntry(entry.getName())) {
                        dexCount++;
                        try (InputStream in = zip.getInputStream(entry)) {
                            byte[] bytes = in.readAllBytes();
                            violations.addAll(inspectDexBytes(file.getFileName() + "!" + entry.getName(), bytes));
                        }
                    }
                }
            }
            if (dexCount == 0) {
                throw new IOException("No classes*.dex entries found in archive: " + file);
            }
            return violations;
        }
        throw new IOException("Unsupported artifact for DEX inspection: " + file);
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

    /**
     * Inspects raw DEX bytes for debug-only Lionscope classes and external calls to probe/hook packages.
     *
     * @param sourceName label used in violation messages
     * @param dex raw DEX file bytes
     * @return list of violations found
     * @throws IOException if the DEX header is malformed
     */
    static List<String> inspectDexBytes(String sourceName, byte[] dex) throws IOException {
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

        boolean[] forbiddenMethods = new boolean[methodIdsSize];
        boolean hasAnyForbiddenMethod = false;
        for (int i = 0; i < methodIdsSize; i++) {
            int off = methodIdsOff + i * 8;
            int classIdx = buf.getShort(off) & 0xFFFF;
            String owner = types[classIdx];
            if (isForbiddenTargetType(owner)) {
                forbiddenMethods[i] = true;
                hasAnyForbiddenMethod = true;
            }
        }

        List<String> violations = new ArrayList<>();
        for (int i = 0; i < classDefsSize; i++) {
            int defOff = classDefsOff + i * 32;
            int classIdx = buf.getInt(defOff);
            String classType = types[classIdx];

            if (RUNTIME_CLASS.equals(classType) || INITIALIZER_CLASS.equals(classType)) {
                violations.add(
                        "Found debug-only Lionscope class " + formatDescriptor(classType) + " in " + sourceName);
            }

            if (!hasAnyForbiddenMethod) {
                continue;
            }
            if (isLionscopeSdkPackage(classType)) {
                continue;
            }

            int classDataOff = buf.getInt(defOff + 24);
            if (classDataOff == 0) {
                continue;
            }
            scanClassMethods(
                    sourceName,
                    classType,
                    dex,
                    buf,
                    classDataOff,
                    strings,
                    types,
                    methodIdsOff,
                    forbiddenMethods,
                    violations);
        }
        return violations;
    }

    /**
     * Returns {@code true} only for Lionscope's own SDK packages (the root {@code io.github.risyadul.lionscope}
     * classes plus {@code probe}, {@code hooks}, and {@code internal} subpackages), never for sibling subpackages
     * such as {@code io.github.risyadul.lionscope.sample}.
     */
    static boolean isLionscopeSdkPackage(String typeDescriptor) {
        if (!typeDescriptor.startsWith(LIONSCOPE_PACKAGE_PREFIX)) {
            return false;
        }
        String rest = typeDescriptor.substring(LIONSCOPE_PACKAGE_PREFIX.length());
        int nextSlash = rest.indexOf('/');
        if (nextSlash < 0) {
            return true;
        }
        String subpackage = rest.substring(0, nextSlash);
        return "probe".equals(subpackage) || "hooks".equals(subpackage) || "internal".equals(subpackage);
    }

    private static boolean isForbiddenTargetType(String typeDescriptor) {
        return typeDescriptor.startsWith(PROBE_PACKAGE_PREFIX)
                || typeDescriptor.startsWith(HOOKS_PACKAGE_PREFIX);
    }

    private static void scanClassMethods(
            String sourceName,
            String callerClass,
            byte[] dex,
            ByteBuffer buf,
            int classDataOff,
            String[] strings,
            String[] types,
            int methodIdsOff,
            boolean[] forbiddenMethods,
            List<String> violations) {
        int[] cursor = new int[] {classDataOff};
        int staticFieldsSize = readUleb128(dex, cursor);
        int instanceFieldsSize = readUleb128(dex, cursor);
        int directMethodsSize = readUleb128(dex, cursor);
        int virtualMethodsSize = readUleb128(dex, cursor);

        // Skip encoded_field entries (field_idx_diff, access_flags).
        for (int i = 0; i < staticFieldsSize + instanceFieldsSize; i++) {
            readUleb128(dex, cursor);
            readUleb128(dex, cursor);
        }

        scanEncodedMethods(
                sourceName,
                callerClass,
                dex,
                buf,
                cursor,
                directMethodsSize,
                strings,
                types,
                methodIdsOff,
                forbiddenMethods,
                violations);
        scanEncodedMethods(
                sourceName,
                callerClass,
                dex,
                buf,
                cursor,
                virtualMethodsSize,
                strings,
                types,
                methodIdsOff,
                forbiddenMethods,
                violations);
    }

    private static void scanEncodedMethods(
            String sourceName,
            String callerClass,
            byte[] dex,
            ByteBuffer buf,
            int[] cursor,
            int count,
            String[] strings,
            String[] types,
            int methodIdsOff,
            boolean[] forbiddenMethods,
            List<String> violations) {
        int methodIdx = 0;
        for (int i = 0; i < count; i++) {
            methodIdx += readUleb128(dex, cursor);
            readUleb128(dex, cursor); // access_flags
            int codeOff = readUleb128(dex, cursor);
            if (codeOff == 0) {
                continue;
            }
            int insnsSize = buf.getInt(codeOff + 12);
            int insnsByteOff = codeOff + 16;
            scanInstructions(
                    sourceName,
                    callerClass,
                    methodIdx,
                    buf,
                    insnsByteOff,
                    insnsSize,
                    strings,
                    types,
                    methodIdsOff,
                    forbiddenMethods,
                    violations);
        }
    }

    private static void scanInstructions(
            String sourceName,
            String callerClass,
            int callerMethodIdx,
            ByteBuffer buf,
            int insnsByteOff,
            int insnsSize,
            String[] strings,
            String[] types,
            int methodIdsOff,
            boolean[] forbiddenMethods,
            List<String> violations) {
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
                if (targetMethodIdx < forbiddenMethods.length && forbiddenMethods[targetMethodIdx]) {
                    String callerMethodName = readMethodName(buf, strings, methodIdsOff, callerMethodIdx);
                    String targetDesc = readMethodDescription(buf, strings, types, methodIdsOff, targetMethodIdx);
                    violations.add(
                            "Found forbidden Lionscope call from "
                                    + formatDescriptor(callerClass)
                                    + "."
                                    + callerMethodName
                                    + " to "
                                    + targetDesc
                                    + " in "
                                    + sourceName);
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
            // packed-switch-payload: 4 + size * 2 code units
            int size = buf.getShort(insnsByteOff + (pc + 1) * 2) & 0xFFFF;
            return 4 + size * 2;
        }
        if (ident == 0x0200) {
            // sparse-switch-payload: 2 + size * 4 code units
            int size = buf.getShort(insnsByteOff + (pc + 1) * 2) & 0xFFFF;
            return 2 + size * 4;
        }
        if (ident == 0x0300) {
            // fill-array-data-payload: 4 + (size * element_width + 1) / 2 code units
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

    private static String readMethodName(ByteBuffer buf, String[] strings, int methodIdsOff, int methodIdx) {
        int nameIdx = buf.getInt(methodIdsOff + methodIdx * 8 + 4);
        return strings[nameIdx];
    }

    private static String readMethodDescription(
            ByteBuffer buf, String[] strings, String[] types, int methodIdsOff, int methodIdx) {
        int off = methodIdsOff + methodIdx * 8;
        int classIdx = buf.getShort(off) & 0xFFFF;
        int nameIdx = buf.getInt(off + 4);
        return formatDescriptor(types[classIdx]) + "." + strings[nameIdx];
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

        // 2-unit instructions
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

        // 3-unit instructions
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

        // 4-unit instructions
        setRange(widths, 0xfa, 0xfb, 4);

        // 5-unit instructions
        setRange(widths, 0x18, 0x18, 5);

        return widths;
    }

    private static void setRange(int[] widths, int fromInclusive, int toInclusive, int width) {
        for (int i = fromInclusive; i <= toInclusive; i++) {
            widths[i] = width;
        }
    }
}
