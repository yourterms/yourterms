Add-Type @"
using System;
using System.Runtime.InteropServices;
public static class Native {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, out int returned);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  public static string InJob(int pid) {
    IntPtr h = OpenProcess(0x1000, false, pid);
    if (h == IntPtr.Zero) return "job=?";
    bool r; IsProcessInJob(h, IntPtr.Zero, out r); CloseHandle(h);
    return r ? "job=yes" : "job=no";
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] public struct STARTUPINFO { public int cb; public string lpReserved, lpDesktop, lpTitle; public int dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags; public short wShowWindow, cbReserved2; public IntPtr lpReserved2, hStdInput, hStdOutput, hStdError; }
  [StructLayout(LayoutKind.Sequential)] public struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public int dwProcessId, dwThreadId; }
  [DllImport("kernel32.dll", SetLastError=true, CharSet=CharSet.Unicode)] static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env, string cwd, ref STARTUPINFO si, out PROCESS_INFORMATION pi);
  public static string Breakaway(string cmd) {
    STARTUPINFO si = new STARTUPINFO(); si.cb = Marshal.SizeOf(si);
    PROCESS_INFORMATION pi;
    bool ok = CreateProcess(null, cmd, IntPtr.Zero, IntPtr.Zero, false, 0x01000000 | 0x08000000, IntPtr.Zero, null, ref si, out pi);
    return ok ? ("breakaway pid " + pi.dwProcessId) : ("breakaway error " + Marshal.GetLastWin32Error());
  }
  // The limit flags of the job this process is in (0x2000 kill on job close, 0x800 breakaway ok, 0x1000 silent breakaway).
  public static string MyJob() {
    IntPtr buffer = Marshal.AllocHGlobal(256);
    int returned;
    bool ok = QueryInformationJobObject(IntPtr.Zero, 9, buffer, 144, out returned);
    string result = ok ? ("flags=0x" + Marshal.ReadInt32(buffer, 16).ToString("x")) : ("none (error " + Marshal.GetLastWin32Error() + ")");
    Marshal.FreeHGlobal(buffer);
    return result;
  }
}
"@
