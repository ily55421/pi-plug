param([Parameter(Mandatory = $true)][string]$RequestPath)
$ErrorActionPreference = 'Stop'

# PS 5 / .NET Framework 兼容；脚本文本固定，命令及参数仅从 JSON 读取。
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.IO;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public sealed class FoeResult {
    public bool ok;
    public bool conflict;
    public bool changed;
    public bool killed;
    public bool timedOut;
    public int? code;
    public string reason;
}

public static class FoeWorker {
    const uint WAIT_TIMEOUT = 258;
    const uint INVALID_ATTRIBUTES = 0xffffffff;
    static readonly IntPtr InvalidHandle = new IntPtr(-1);

    [StructLayout(LayoutKind.Sequential)] struct SECURITY_ATTRIBUTES {
        public int nLength; public IntPtr lpSecurityDescriptor;
        [MarshalAs(UnmanagedType.Bool)] public bool bInheritHandle;
    }
    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)] struct STARTUPINFO {
        public int cb; public string lpReserved; public string lpDesktop; public string lpTitle;
        public uint dwX, dwY, dwXSize, dwYSize, dwXCountChars, dwYCountChars, dwFillAttribute, dwFlags;
        public short wShowWindow, cbReserved2; public IntPtr lpReserved2;
        public IntPtr hStdInput, hStdOutput, hStdError;
    }
    [StructLayout(LayoutKind.Sequential)] struct STARTUPINFOEX { public STARTUPINFO StartupInfo; public IntPtr lpAttributeList; }
    [StructLayout(LayoutKind.Sequential)] struct PROCESS_INFORMATION { public IntPtr hProcess, hThread; public uint dwProcessId, dwThreadId; }
    [StructLayout(LayoutKind.Sequential)] struct BASIC_LIMIT {
        public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags;
        public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit;
        public UIntPtr Affinity; public uint PriorityClass, SchedulingClass;
    }
    [StructLayout(LayoutKind.Sequential)] struct IO_COUNTERS {
        public ulong ReadOperationCount, WriteOperationCount, OtherOperationCount, ReadTransferCount, WriteTransferCount, OtherTransferCount;
    }
    [StructLayout(LayoutKind.Sequential)] struct EXTENDED_LIMIT {
        public BASIC_LIMIT BasicLimitInformation; public IO_COUNTERS IoInfo;
        public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed;
    }
    [StructLayout(LayoutKind.Sequential)] struct FILE_INFORMATION {
        public uint FileAttributes; public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
        public uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
    }

    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObjectW(IntPtr attributes, string name);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref EXTENDED_LIMIT info, uint length);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern bool CreateProcessW(string application, StringBuilder command, IntPtr processAttributes, IntPtr threadAttributes, bool inherit, uint flags, IntPtr environment, string directory, ref STARTUPINFOEX startup, out PROCESS_INFORMATION process);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint ResumeThread(IntPtr thread);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateProcess(IntPtr process, uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetExitCodeProcess(IntPtr process, out uint exitCode);
    [DllImport("kernel32.dll", SetLastError = true)] static extern uint WaitForSingleObject(IntPtr handle, uint milliseconds);
    [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateFileW(string path, uint access, uint share, ref SECURITY_ATTRIBUTES security, uint creation, uint flags, IntPtr template);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileSizeEx(IntPtr file, out long size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool InitializeProcThreadAttributeList(IntPtr list, int count, uint flags, ref IntPtr size);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool UpdateProcThreadAttribute(IntPtr list, uint flags, IntPtr attribute, IntPtr value, IntPtr size, IntPtr previous, IntPtr returnSize);
    [DllImport("kernel32.dll")] static extern void DeleteProcThreadAttributeList(IntPtr list);
    [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(IntPtr file, out FILE_INFORMATION info);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint GetFinalPathNameByHandleW(IntPtr file, StringBuilder path, uint length, uint flags);
    [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern uint GetFileAttributesW(string path);

    static Exception NativeError(string operation) { return new Win32Exception(Marshal.GetLastWin32Error(), operation); }
    static long Now() { return (DateTime.UtcNow.Ticks - 621355968000000000L) / 10000; }
    static bool Valid(IntPtr handle) { return handle != IntPtr.Zero && handle != InvalidHandle; }
    static void Close(ref IntPtr handle) { if (Valid(handle)) CloseHandle(handle); handle = IntPtr.Zero; }
    static string StopReason(string lease, long deadline, IntPtr parent) {
        if (Now() >= deadline) return "Command timed out (deadline exceeded)";
        if (!File.Exists(lease)) return "Command aborted (lease revoked)";
        if (!Valid(parent) || WaitForSingleObject(parent, 0) != WAIT_TIMEOUT) return "Parent process exited";
        return null;
    }
    static void Guard(string lease, long deadline, IntPtr parent) {
        string reason = StopReason(lease, deadline, parent);
        if (reason != null) throw new OperationCanceledException(reason);
    }

    // 遵循 CommandLineToArgvW/CRT 的反斜杠和引号规则，完全不经过 shell。
    static string Quote(string value) {
        StringBuilder result = new StringBuilder("\"");
        int slashes = 0;
        foreach (char ch in value) {
            if (ch == '\\') { slashes++; continue; }
            if (ch == '"') { result.Append('\\', slashes * 2 + 1); result.Append('"'); slashes = 0; continue; }
            result.Append('\\', slashes); slashes = 0; result.Append(ch);
        }
        result.Append('\\', slashes * 2); result.Append('"');
        return result.ToString();
    }
    static IntPtr Redirect(string path, bool input) {
        SECURITY_ATTRIBUTES attributes = new SECURITY_ATTRIBUTES();
        attributes.nLength = Marshal.SizeOf(typeof(SECURITY_ATTRIBUTES)); attributes.bInheritHandle = true;
        IntPtr handle = CreateFileW(path, input ? 0x80000000U : 0xc0000000U, 3, ref attributes, input ? 3U : 2U, 0x80, IntPtr.Zero);
        if (!Valid(handle)) throw NativeError("Opening redirected stdio");
        return handle;
    }
    static long Size(IntPtr handle) { long size; if (!GetFileSizeEx(handle, out size)) throw NativeError("Reading output size"); return size; }

    public static FoeResult Run(string command, string[] args, string cwd, string input, string output, string error, int limit, string lease, long deadline, int parentPid) {
        FoeResult result = new FoeResult();
        IntPtr job = IntPtr.Zero, parent = IntPtr.Zero, stdin = IntPtr.Zero, stdout = IntPtr.Zero, stderr = IntPtr.Zero;
        IntPtr attributes = IntPtr.Zero, handles = IntPtr.Zero;
        bool initialized = false;
        PROCESS_INFORMATION process = new PROCESS_INFORMATION();
        try {
            parent = OpenProcess(0x00100000, false, parentPid);
            Guard(lease, deadline, parent);
            if (command.EndsWith(".cmd", StringComparison.OrdinalIgnoreCase) || command.EndsWith(".bat", StringComparison.OrdinalIgnoreCase)) throw new IOException("Windows .cmd/.bat launchers are not supported");
            job = CreateJobObjectW(IntPtr.Zero, null);
            if (!Valid(job)) throw NativeError("CreateJobObject");
            EXTENDED_LIMIT limits = new EXTENDED_LIMIT();
            limits.BasicLimitInformation.LimitFlags = 0x2000; // JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if (!SetInformationJobObject(job, 9, ref limits, (uint)Marshal.SizeOf(typeof(EXTENDED_LIMIT)))) throw NativeError("Setting job limits");
            stdin = Redirect(input, true); stdout = Redirect(output, false); stderr = Redirect(error, false);
            IntPtr bytes = IntPtr.Zero;
            InitializeProcThreadAttributeList(IntPtr.Zero, 1, 0, ref bytes);
            attributes = Marshal.AllocHGlobal(bytes);
            if (!InitializeProcThreadAttributeList(attributes, 1, 0, ref bytes)) throw NativeError("Initializing inherited handle list");
            initialized = true;
            handles = Marshal.AllocHGlobal(IntPtr.Size * 3);
            Marshal.WriteIntPtr(handles, 0, stdin); Marshal.WriteIntPtr(handles, IntPtr.Size, stdout); Marshal.WriteIntPtr(handles, IntPtr.Size * 2, stderr);
            if (!UpdateProcThreadAttribute(attributes, 0, new IntPtr(0x20002), handles, new IntPtr(IntPtr.Size * 3), IntPtr.Zero, IntPtr.Zero)) throw NativeError("Restricting inherited handles");
            STARTUPINFOEX startup = new STARTUPINFOEX();
            startup.StartupInfo.cb = Marshal.SizeOf(typeof(STARTUPINFOEX)); startup.StartupInfo.dwFlags = 0x100;
            startup.StartupInfo.hStdInput = stdin; startup.StartupInfo.hStdOutput = stdout; startup.StartupInfo.hStdError = stderr; startup.lpAttributeList = attributes;
            StringBuilder commandLine = new StringBuilder(Quote(command));
            foreach (string arg in args) commandLine.Append(" ").Append(Quote(arg));
            Guard(lease, deadline, parent);
            // 先挂起创建，再加入 job，最后恢复：用户代码无法在入组前派生孙进程。
            if (!CreateProcessW(command, commandLine, IntPtr.Zero, IntPtr.Zero, true, 0x08080004, IntPtr.Zero, cwd, ref startup, out process)) throw NativeError("CreateProcessW");
            if (!AssignProcessToJobObject(job, process.hProcess)) throw NativeError("AssignProcessToJobObject");
            Guard(lease, deadline, parent);
            if (ResumeThread(process.hThread) == 0xffffffff) throw NativeError("ResumeThread");
            for (;;) {
                string stop = StopReason(lease, deadline, parent);
                if (stop == null && Size(stdout) + Size(stderr) > limit) stop = "Output limit exceeded";
                if (stop != null) {
                    result.killed = true; result.timedOut = Now() >= deadline; result.reason = stop;
                    break;
                }
                uint wait = WaitForSingleObject(process.hProcess, 10);
                if (wait == 0) {
                    uint exitCode;
                    if (!GetExitCodeProcess(process.hProcess, out exitCode)) throw NativeError("GetExitCodeProcess");
                    result.code = unchecked((int)exitCode); result.ok = exitCode == 0;
                    break;
                }
                if (wait != WAIT_TIMEOUT) throw NativeError("Waiting for process");
            }
        } catch (Exception ex) {
            result.ok = false; result.killed = true; result.timedOut = Now() >= deadline; result.reason = ex.Message;
        } finally {
            // 根进程即使成功退出，也终止 job 中遗留的孙进程。
            if (Valid(job)) TerminateJobObject(job, 1);
            if (Valid(process.hProcess)) { TerminateProcess(process.hProcess, 1); WaitForSingleObject(process.hProcess, 1000); }
            Close(ref job); Close(ref process.hThread); Close(ref process.hProcess);
            if (initialized) DeleteProcThreadAttributeList(attributes);
            if (attributes != IntPtr.Zero) Marshal.FreeHGlobal(attributes);
            if (handles != IntPtr.Zero) Marshal.FreeHGlobal(handles);
            Close(ref stdin); Close(ref stdout); Close(ref stderr); Close(ref parent);
        }
        // 进程退出与轮询之间的最后一批输出也必须计入上限。
        if (File.Exists(output) && File.Exists(error) && new FileInfo(output).Length + new FileInfo(error).Length > limit) {
            result.ok = false; result.killed = true; result.code = null; result.reason = "Output limit exceeded";
        }
        return result;
    }

    static string Normalize(string path) {
        if (path.StartsWith("\\\\?\\UNC\\", StringComparison.OrdinalIgnoreCase)) return "\\\\" + path.Substring(8);
        if (path.StartsWith("\\\\?\\", StringComparison.OrdinalIgnoreCase)) return path.Substring(4);
        return Path.GetFullPath(path);
    }
    static void NoReparse(string path) {
        string current = Path.GetFullPath(path);
        for (;;) {
            uint attributes = GetFileAttributesW(current);
            if (attributes == INVALID_ATTRIBUTES) throw NativeError("Inspecting source path");
            if ((attributes & 0x400) != 0) throw new IOException("Commit refuses symlink/reparse paths");
            string next = Path.GetDirectoryName(current);
            if (String.IsNullOrEmpty(next) || next == current) break;
            current = next;
        }
    }
    static void VerifyIdentity(FileStream file, string path, string device, string inode) {
        FILE_INFORMATION info;
        if (!GetFileInformationByHandle(file.SafeFileHandle.DangerousGetHandle(), out info)) throw NativeError("Inspecting source identity");
        ulong index = ((ulong)info.FileIndexHigh << 32) | info.FileIndexLow;
        if (info.VolumeSerialNumber.ToString() != device || index.ToString() != inode) throw new IOException("Source identity changed before commit");
        if ((info.FileAttributes & (0x400 | 0x10)) != 0 || info.NumberOfLinks != 1) throw new IOException("Commit refuses reparse, directory or multiply-linked source files");
        StringBuilder final = new StringBuilder(32768);
        uint length = GetFinalPathNameByHandleW(file.SafeFileHandle.DangerousGetHandle(), final, (uint)final.Capacity, 0);
        if (length == 0 || length >= final.Capacity) throw NativeError("Resolving locked source path");
        if (!String.Equals(Normalize(final.ToString()), Normalize(path), StringComparison.OrdinalIgnoreCase)) throw new IOException("Locked source resolves to a different path");
        NoReparse(path);
    }
    static bool Equal(byte[] a, byte[] b) {
        if (a.Length != b.Length) return false;
        for (int i = 0; i < a.Length; i++) if (a[i] != b[i]) return false;
        return true;
    }
    static void WriteAll(FileStream file, byte[] bytes, string lease, long deadline, IntPtr parent, bool guarded) {
        file.Position = 0;
        for (int offset = 0; offset < bytes.Length; offset += 65536) {
            if (guarded) Guard(lease, deadline, parent);
            file.Write(bytes, offset, Math.Min(65536, bytes.Length - offset));
        }
        if (guarded) Guard(lease, deadline, parent);
        file.SetLength(bytes.Length); file.Flush(true);
    }

    public static FoeResult Commit(string path, string beforePath, string afterPath, string device, string inode, string lease, long deadline, int parentPid) {
        FoeResult result = new FoeResult();
        IntPtr parent = IntPtr.Zero;
        try {
            parent = OpenProcess(0x00100000, false, parentPid);
            Guard(lease, deadline, parent);
            byte[] before = File.ReadAllBytes(beforePath), after = File.ReadAllBytes(afterPath);
            if (before.Length > 2097152 || after.Length > 2097152) throw new IOException("Commit byte limit exceeded");
            NoReparse(path);
            // Open 不创建源文件；FileShare.Read 排除并行写入和删除/替换。
            using (FileStream file = new FileStream(path, FileMode.Open, FileAccess.ReadWrite, FileShare.Read)) {
                VerifyIdentity(file, path, device, inode);
                Guard(lease, deadline, parent);
                if (file.Length != before.Length) { result.conflict = true; result.reason = "Source content changed before commit"; return result; }
                byte[] current = new byte[before.Length];
                int offset = 0;
                while (offset < current.Length) {
                    Guard(lease, deadline, parent);
                    int count = file.Read(current, offset, current.Length - offset);
                    if (count == 0) throw new EndOfStreamException("Source changed while reading");
                    offset += count;
                }
                if (!Equal(current, before)) { result.conflict = true; result.reason = "Source content changed before commit"; return result; }
                VerifyIdentity(file, path, device, inode);
                Guard(lease, deadline, parent);
                if (Equal(before, after)) { result.ok = true; return result; }
                try {
                    WriteAll(file, after, lease, deadline, parent, true);
                    Guard(lease, deadline, parent);
                    result.ok = true; result.changed = true;
                } catch (Exception writeError) {
                    // 在同一个排他写句柄内尽力还原；进程被杀/掉电不具备事务保证。
                    try { WriteAll(file, current, lease, deadline, parent, false); }
                    catch (Exception restoreError) { throw new IOException("Commit failed: " + writeError.Message + "; original-byte restoration also failed: " + restoreError.Message); }
                    throw new IOException("Commit failed; original bytes restored: " + writeError.Message);
                }
            }
        } catch (Exception ex) {
            result.ok = false; result.reason = ex.Message; result.timedOut = Now() >= deadline;
        } finally { Close(ref parent); }
        return result;
    }
}
'@

$request = $null
try {
    $request = [IO.File]::ReadAllText($RequestPath, [Text.Encoding]::UTF8) | ConvertFrom-Json
    if ($request.mode -eq 'run') {
        $result = [FoeWorker]::Run([string]$request.command, [string[]]@($request.args), [string]$request.cwd, [string]$request.input, [string]$request.stdout, [string]$request.stderr, [int]$request.maxOutputBytes, [string]$request.lease, [long]$request.deadline, [int]$request.parentPid)
    } elseif ($request.mode -eq 'commit') {
        $result = [FoeWorker]::Commit([string]$request.path, [string]$request.before, [string]$request.after, [string]$request.device, [string]$request.inode, [string]$request.lease, [long]$request.deadline, [int]$request.parentPid)
    } else {
        throw 'Unknown worker operation'
    }
    $json = ConvertTo-Json -InputObject $result -Compress
    [IO.File]::WriteAllText([string]$request.result, $json, (New-Object Text.UTF8Encoding($false)))
} catch {
    # 删除临时目录/请求即意味着撤销；绝不在这里重试命令或提交。
    [Console]::Error.WriteLine($_.Exception.Message)
    exit 1
}
finally {
    # API 父进程已退出时，没有 JS finally 可以清理本次工作目录。
    if ($null -ne $request) {
        $parentAlive = $false
        try { $parentAlive = -not ([Diagnostics.Process]::GetProcessById([int]$request.parentPid)).HasExited } catch {}
        if (-not $parentAlive) {
            try { Remove-Item -LiteralPath ([IO.Path]::GetDirectoryName($RequestPath)) -Recurse -Force -ErrorAction Stop } catch {}
        }
    }
}
