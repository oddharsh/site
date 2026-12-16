// pid-cpu.ts — nanosecond-resolution kernel CPU accounting for a live child PID.
//
// Reads total CPU time (user + system, never idle wall time) directly from the OS
// kernel via bun:ffi:
//   - macOS (darwin): proc_pidinfo(pid, PROC_PIDTASKINFO=4) + mach_timebase_info
//   - Linux (linux):  clock_gettime((~pid << 3) | CPUCLOCK_SCHED=2, &timespec)
//
// Lets cpu-sweep-workerd.ts measure exact per-request V8 CPU time on a real
// workerd serve process without spawning Node or charging process startup.
import { dlopen, FFIType, ptr } from "bun:ffi";

type CpuReader = (pid: number) => number;

let cachedReader: CpuReader | null = null;

function createDarwinReader(): CpuReader {
  const lib = dlopen("libSystem.B.dylib", {
    proc_pidinfo: { args: [FFIType.i32, FFIType.i32, FFIType.u64, FFIType.ptr, FFIType.i32], returns: FFIType.i32 },
    mach_timebase_info: { args: [FFIType.ptr], returns: FFIType.i32 },
  });
  const timebase = new Uint32Array(2);
  if (lib.symbols.mach_timebase_info(ptr(timebase)) !== 0) {
    throw new Error("pid-cpu: mach_timebase_info failed");
  }
  const scale = timebase[0] / timebase[1]; // Mach ticks -> nanoseconds
  const PROC_PIDTASKINFO = 4;
  const STRUCT_BYTES = 96;
  const buf = new ArrayBuffer(STRUCT_BYTES);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  return (pid: number): number => {
    const read = lib.symbols.proc_pidinfo(pid, PROC_PIDTASKINFO, 0n, ptr(bytes), STRUCT_BYTES);
    if (read <= 0) throw new Error(`pid-cpu: proc_pidinfo(${pid}) failed (${read})`);
    // struct proc_taskinfo: pti_total_user @ offset 16 (u64), pti_total_system @ offset 24 (u64).
    const user = Number(view.getBigUint64(16, true));
    const sys = Number(view.getBigUint64(24, true));
    return ((user + sys) * scale) / 1e6;
  };
}

function createLinuxReader(): CpuReader {
  const lib = dlopen("libc.so.6", {
    clock_gettime: { args: [FFIType.i32, FFIType.ptr], returns: FFIType.i32 },
  });
  const buf = new ArrayBuffer(16);
  const bytes = new Uint8Array(buf);
  const view = new DataView(buf);

  return (pid: number): number => {
    // POSIX / Linux per-process CPU clock ID (CPUCLOCK_SCHED = 2).
    const clockId = (~pid << 3) | 2 | 0;
    const rc = lib.symbols.clock_gettime(clockId, ptr(bytes));
    if (rc !== 0) throw new Error(`pid-cpu: clock_gettime(pid=${pid}) failed (${rc})`);
    const sec = Number(view.getBigInt64(0, true));
    const nsec = Number(view.getBigInt64(8, true));
    return sec * 1e3 + nsec / 1e6;
  };
}

/** Returns cumulative user+system CPU milliseconds for `pid` (kernel-accounted). */
export function pidCpuMs(pid: number): number {
  if (!cachedReader) {
    if (process.platform === "darwin") cachedReader = createDarwinReader();
    else if (process.platform === "linux") cachedReader = createLinuxReader();
    else throw new Error(`pid-cpu: unsupported platform ${process.platform}`);
  }
  return cachedReader(pid);
}
