# The Windows part of limit.ts: runs a command that never gets more than a fixed amount of memory,
# together with everything that it starts.
#
#   limit.ps1 <MB> <file for the peak, or -> <program> [arguments]
#
# Windows enforces the limit through a job object. When this script ends, for whatever reason, Windows
# also ends everything that is left in the job.

# Without a "param" block, PowerShell leaves arguments such as "-e" alone.
$Megabytes, $PeakFile, $Program, $Arguments = $args
$Arguments = @($Arguments) # Also if there is only one.
$ErrorActionPreference = 'Stop'

Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;

public static class MemoryLimit {
    [StructLayout(LayoutKind.Sequential)]
    struct Basic {
        public long ProcessTime, JobTime;
        public uint Flags;
        public UIntPtr MinimumWorkingSet, MaximumWorkingSet;
        public uint ActiveProcesses;
        public UIntPtr Affinity;
        public uint PriorityClass, SchedulingClass;
    }

    [StructLayout(LayoutKind.Sequential)]
    struct Extended {
        public Basic Basic;
        public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WrittenBytes, OtherBytes;
        public UIntPtr ProcessMemory, JobMemory, PeakProcessMemory, PeakJobMemory;
    }

    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr CreateJobObject(IntPtr security, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int kind, ref Extended info, int size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int kind, ref Extended info, int size, IntPtr returned);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();

    const int ExtendedLimit = 9;
    const uint LimitJobMemory = 0x200, KillOnClose = 0x2000;
    static IntPtr job;

    // Everything that this process starts from now on is in the job too. 0 means no limit.
    public static void Set(long bytes) {
        job = CreateJobObject(IntPtr.Zero, null);
        var info = new Extended();
        info.Basic.Flags = KillOnClose | (bytes > 0 ? LimitJobMemory : 0);
        info.JobMemory = (UIntPtr)(ulong)bytes;
        if (job == IntPtr.Zero || !SetInformationJobObject(job, ExtendedLimit, ref info, Marshal.SizeOf(info)) || !AssignProcessToJobObject(job, GetCurrentProcess()))
            throw new Win32Exception();
    }

    public static ulong Peak() {
        var info = new Extended();
        QueryInformationJobObject(job, ExtendedLimit, ref info, Marshal.SizeOf(info), IntPtr.Zero);
        return (ulong)info.PeakJobMemory;
    }
}
'@

# If this fails, the script ends here and the program never starts.
[MemoryLimit]::Set([long]$Megabytes * 1MB)
& $Program @Arguments
$code = $LASTEXITCODE
if ($PeakFile -ne '-') { [System.IO.File]::WriteAllText($PeakFile, [string][math]::Round([MemoryLimit]::Peak() / 1MB)) }
exit $code
