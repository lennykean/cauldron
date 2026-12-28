# Starts a program that can't use more than LIMIT_MB of memory, together with
# everything it starts. Windows enforces this: requests beyond the limit fail.
# If this script ends for any reason, Windows also ends the program.
# Prints the most memory that was used, in MB.
#
# Reads its input from the environment: LIMIT_MB, LIMITED_PROGRAM and
# LIMITED_ARGS (a JSON list).
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class Job {
  [StructLayout(LayoutKind.Sequential)] struct Basic {
    public long ProcessTime, JobTime; public uint Flags; public UIntPtr MinSet, MaxSet;
    public uint Processes; public UIntPtr Affinity; public uint Priority, Scheduling;
  }
  [StructLayout(LayoutKind.Sequential)] struct Extended {
    public Basic Basic; public ulong Io1, Io2, Io3, Io4, Io5, Io6;
    public UIntPtr ProcessMemory, JobMemory, PeakProcess, PeakJob;
  }
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, int size);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, ref Extended info, int size, IntPtr used);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  static IntPtr job;
  public static void Enter(ulong bytes) {
    job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
    var info = new Extended();
    info.Basic.Flags = 0x200 | 0x2000; // limit the memory of the job, end it with us
    info.JobMemory = (UIntPtr)bytes;
    if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, ref info, Marshal.SizeOf(info)) ||
        !AssignProcessToJobObject(job, GetCurrentProcess())) throw new Win32Exception();
  }
  public static ulong Peak() {
    var info = new Extended();
    if (!QueryInformationJobObject(job, 9, ref info, Marshal.SizeOf(info), IntPtr.Zero)) throw new Win32Exception();
    return (ulong)info.PeakJob;
  }
}
'@
[Job]::Enter([uint64]$env:LIMIT_MB * 1MB)
$list = @((ConvertFrom-Json $env:LIMITED_ARGS) | ForEach-Object { '"' + $_ + '"' })
$p = Start-Process -FilePath $env:LIMITED_PROGRAM -ArgumentList $list -PassThru
$p.WaitForExit()
[Console]::Out.WriteLine([math]::Round([Job]::Peak() / 1MB))
