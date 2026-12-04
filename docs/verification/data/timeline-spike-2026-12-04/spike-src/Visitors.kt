package spike.plugin

import org.objectweb.asm.ClassVisitor
import org.objectweb.asm.Label
import org.objectweb.asm.MethodVisitor
import org.objectweb.asm.Opcodes
import org.objectweb.asm.Type
import org.objectweb.asm.commons.AdviceAdapter
import org.objectweb.asm.tree.InvokeDynamicInsnNode
import org.objectweb.asm.tree.MethodInsnNode
import org.objectweb.asm.tree.MethodNode
import org.objectweb.asm.tree.TypeInsnNode
import org.objectweb.asm.tree.VarInsnNode

private const val PROBE = "spike/probe/Probe"
private const val HOOKS = "spike/probe/Hooks"
private const val API = Opcodes.ASM9

class TraceClassVisitor(
    cv: ClassVisitor,
    private val traced: Boolean,
    /** Boundary mode: null = trace every method; otherwise only methods whose name+descriptor is in this set. */
    private val boundary: Set<String>?,
    private val labels: LabelSink?,
    private val net: Boolean,
    private val trivialMax: Int,
    private val maxInsns: Int,
    private val skipComposable: Boolean,
    private val noCatchAllWithMonitors: Boolean = System.getProperty("spike.monitorCatchAll") != "true",
    private val skipUnusual: Boolean = true,
) : ClassVisitor(API, cv) {
    private var owner = ""

    override fun visit(version: Int, access: Int, name: String, signature: String?, superName: String?, interfaces: Array<out String>?) {
        owner = name
        super.visit(version, access, name, signature, superName, interfaces)
    }

    override fun visitMethod(access: Int, name: String, descriptor: String, signature: String?, exceptions: Array<out String>?): MethodVisitor? {
        var mv = super.visitMethod(access, name, descriptor, signature, exceptions) ?: return null
        if (net) {
            mv = CallSiteRewriter(mv)
            if (owner == "okhttp3/OkHttpClient" && name == "<init>" && descriptor == "(Lokhttp3/OkHttpClient\$Builder;)V") {
                mv = OkHttpCtorHook(mv, access, name, descriptor)
            }
        }
        if (!traced) return mv
        if (access and (Opcodes.ACC_ABSTRACT or Opcodes.ACC_NATIVE or Opcodes.ACC_BRIDGE) != 0) return mv
        if (skipComposable && descriptor.contains("Landroidx/compose/runtime/Composer;")) return mv
        if (boundary != null && (name + descriptor) !in boundary) return mv
        if (boundary != null && access and (Opcodes.ACC_STATIC or Opcodes.ACC_PRIVATE) != 0) return mv
        val label = owner.replace('/', '.') + "." + name
        val id = (owner + "." + name + descriptor).hashCode().let { if (it == 0) 1 else it }
        labels?.add(id, label + descriptor)
        return Buffered(access, name, descriptor, signature, exceptions, mv, label, id)
    }

    /** Buffers the method to decide (trivial / too large) before tracing it. */
    private inner class Buffered(
        access: Int, name: String, desc: String, signature: String?, exceptions: Array<out String>?,
        private val next: MethodVisitor, private val label: String, private val id: Int,
    ) : MethodNode(API, access, name, desc, signature, exceptions) {
        override fun visitEnd() {
            var real = 0
            var invokes = false
            var monitors = false
            var unusual = false
            val argSlots = (Type.getArgumentsAndReturnSizes(desc) shr 2) - (if (access and Opcodes.ACC_STATIC != 0) 1 else 0)
            for (insn in instructions) {
                // Optimizer output javac never emits: an argument slot (or `this`) reused for another value, or an
                // uninitialized `new` stored in a local. ASM's computed frames for these disagree with D8.
                if (insn is VarInsnNode && insn.opcode in Opcodes.ISTORE..Opcodes.ASTORE && insn.`var` < argSlots) unusual = true
                if (insn is TypeInsnNode && insn.opcode == Opcodes.NEW && insn.next?.opcode != Opcodes.DUP) unusual = true
                if (insn.opcode >= 0) real++
                if (insn.opcode == Opcodes.MONITORENTER) monitors = true
                if (insn is MethodInsnNode || insn is InvokeDynamicInsnNode) invokes = true
            }
            // Explicit monitors: injected calls can land inside the compiler's monitor-exit handler range (R8 keeps the
            // return there), which makes ART fail lock verification and interpret the method. Skip them.
            val target = if ((!invokes && real <= trivialMax) || real > maxInsns || (monitors && noCatchAllWithMonitors) || (unusual && skipUnusual)) next
            else TracingAdapter(next, access, name, desc, id, label, catchAll = !(monitors && noCatchAllWithMonitors))
            accept(target)
        }
    }
}

/** enter: long t = Probe.i(); exit (return or any throw): Probe.o(t, id, label). Catch-all appended LAST. */
class TracingAdapter(
    mv: MethodVisitor, access: Int, private val name: String, desc: String,
    private val id: Int, private val label: String, private val catchAll: Boolean = true,
) : AdviceAdapter(API, mv, access, name, desc) {
    private val tryStart = Label()
    private val handler = Label()
    private var start = -1

    override fun onMethodEnter() {
        mv.visitMethodInsn(INVOKESTATIC, PROBE, "i", "()J", false)
        start = newLocal(Type.LONG_TYPE)
        storeLocal(start)
        visitLabel(tryStart)
    }

    override fun onMethodExit(opcode: Int) {
        if (opcode != ATHROW && start >= 0) exit()
    }

    private fun exit() {
        loadLocal(start)
        push(id)
        // Straight to the next visitor: AdviceAdapter's constructor stack simulation must not see injected code.
        mv.visitMethodInsn(INVOKESTATIC, PROBE, "o", "(JI)V", false)
    }

    override fun visitMaxs(maxStack: Int, maxLocals: Int) {
        // No catch-all in constructors: optimized code may place pre-super() blocks after the super() call, inside any
        // contiguous range, where `this` is still uninitialized (D8 rejects that). Constructors record normal exits only.
        if (start >= 0 && catchAll && name != "<init>") {
            visitLabel(handler)
            exit()
            visitInsn(ATHROW)
            // Appended after the method's own handlers so they keep precedence.
            visitTryCatchBlock(tryStart, handler, handler, null)
        }
        super.visitMaxs(maxStack, maxLocals)
    }
}

class OkHttpCtorHook(mv: MethodVisitor, access: Int, name: String, desc: String) : AdviceAdapter(API, mv, access, name, desc) {
    override fun onMethodEnter() {
        loadArg(0)
        mv.visitMethodInsn(INVOKESTATIC, HOOKS, "onOkHttpClient", "(Lokhttp3/OkHttpClient\$Builder;)V", false)
    }
}

class CallSiteRewriter(mv: MethodVisitor) : MethodVisitor(API, mv) {
    override fun visitMethodInsn(opcode: Int, owner: String, name: String, descriptor: String, isInterface: Boolean) {
        if (opcode == Opcodes.INVOKEVIRTUAL && owner == "java/net/URL" && name == "openConnection") {
            when (descriptor) {
                "()Ljava/net/URLConnection;" ->
                    return super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "openConnection", "(Ljava/net/URL;)Ljava/net/URLConnection;", false)
                "(Ljava/net/Proxy;)Ljava/net/URLConnection;" ->
                    return super.visitMethodInsn(Opcodes.INVOKESTATIC, HOOKS, "openConnection", "(Ljava/net/URL;Ljava/net/Proxy;)Ljava/net/URLConnection;", false)
            }
        }
        super.visitMethodInsn(opcode, owner, name, descriptor, isInterface)
    }
}
