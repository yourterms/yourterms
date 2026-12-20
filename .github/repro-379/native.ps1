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
