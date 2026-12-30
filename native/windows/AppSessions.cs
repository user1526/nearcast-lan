using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.Diagnostics;
using System.Linq;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;

namespace Nearcast {
    // Audiopolicy.h. Keep GetProcessId's HRESULT: a successful
    // AUDCLNT_S_NO_SINGLE_PROCESS is not an independently controllable source.
    [ComImport, Guid("77AA99A0-1BD6-484F-8BC7-2C654C9A9B6F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionManager2 {
        void GetAudioSessionControl(IntPtr id, uint flags, out IntPtr control);
        void GetSimpleAudioVolume(IntPtr id, uint flags, out IntPtr volume);
        void GetSessionEnumerator(out IAudioSessionEnumerator sessions);
    }
    [ComImport, Guid("E2F5BB11-0570-40CA-ACDD-3AA01277DEE8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionEnumerator {
        void GetCount(out int count);
        void GetSession(int index, [MarshalAs(UnmanagedType.IUnknown)] out object session);
    }
    [ComImport, Guid("BFB7FF88-7239-4FC9-8FA2-07C950BE9C6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioSessionControl2 {
        void GetState(out int state);
        void GetDisplayName(out IntPtr name);
        void SetDisplayName(IntPtr name, IntPtr context);
        void GetIconPath(out IntPtr icon);
        void SetIconPath(IntPtr icon, IntPtr context);
        void GetGroupingParam(out Guid id);
        void SetGroupingParam(ref Guid id, IntPtr context);
        void RegisterAudioSessionNotification(IntPtr events);
        void UnregisterAudioSessionNotification(IntPtr events);
        void GetSessionIdentifier(out IntPtr id);
        void GetSessionInstanceIdentifier([MarshalAs(UnmanagedType.LPWStr)] out string id);
        [PreserveSig] int GetProcessId(out int pid);
        [PreserveSig] int IsSystemSoundsSession();
    }

    // Keep the picker on the native side. No process IDs, paths, device IDs,
    // session identifiers or window titles cross the WebView message channel.
    sealed class AppChoice {
        internal readonly int Pid;
        internal readonly long Birth;
        internal readonly string Instance;
        readonly string label;
        internal AppChoice(int pid, long birth, string instance, string label = null) {
            Pid = pid;
            Birth = birth;
            Instance = instance;
            this.label = label;
        }
        public override string ToString() => label;
    }

    sealed class ProcessTree {
        [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
        struct Entry {
            internal uint size, usage;
            internal int pid;
            internal UIntPtr heap;
            internal uint module, threads;
            internal int parent, priority;
            internal uint flags;
            [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 260)] internal string exe;
        }
        [DllImport("kernel32.dll")] static extern SafeFileHandle CreateToolhelp32Snapshot(uint flags, uint process);
        [DllImport("kernel32.dll")] static extern bool Process32FirstW(SafeFileHandle snapshot, ref Entry entry);
        [DllImport("kernel32.dll")] static extern bool Process32NextW(SafeFileHandle snapshot, ref Entry entry);
        internal readonly int Self;
        readonly Dictionary<int, int> parents;
        internal ProcessTree(int pid, Dictionary<int, int> map) { Self = pid; parents = map; }
        internal static ProcessTree Snapshot() {
            using var me = Process.GetCurrentProcess();
            using var snapshot = CreateToolhelp32Snapshot(2, 0);
            var entry = new Entry { size = (uint)Marshal.SizeOf(typeof(Entry)) };
            if (snapshot.IsInvalid || !Process32FirstW(snapshot, ref entry)) throw new InvalidOperationException();
            var parents = new Dictionary<int, int>();
            do { parents[entry.pid] = entry.parent; } while (Process32NextW(snapshot, ref entry));
            if (!parents.ContainsKey(me.Id)) throw new InvalidOperationException();
            return new ProcessTree(me.Id, parents);
        }
        internal int Parent => parents[Self];
        internal bool Includes(int root, int pid) {
            for (int depth = 0; depth < 128 && pid > 0; depth++) {
                if (root == pid) return true;
                if (!parents.TryGetValue(pid, out pid)) return false;
            }
            return pid > 0; // Reject ambiguous ancestry.
        }
        internal bool Allowed(int pid) => pid > 0 && parents.ContainsKey(pid) &&
            !Includes(pid, Self) && !Includes(Self, pid);
    }

    // A media pause may keep a session active while rendering digital silence.
    // Only sustained absence/inactivity of the chosen session counts as loss.
    sealed class SessionActivity {
        long missingSince = -1;
        internal void Observe(bool active, long now, bool required = false) {
            if (active) { missingSince = -1; return; }
            if (missingSince < 0) missingSince = now;
            if (required || now - missingSince >= 8000)
                throw new AppAudioFailure("原音频会话已停止。请恢复播放后重新选择音源。");
        }
    }

    sealed class AppSession : IDisposable {
        [DllImport("kernel32.dll")] static extern SafeProcessHandle OpenProcess(uint access, bool inheritHandle, int pid);
        [DllImport("kernel32.dll")] static extern bool GetProcessTimes(SafeProcessHandle handle, out long creation,
            out long exit, out long kernel, out long user);
        [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(SafeProcessHandle handle, uint timeout);
        readonly SafeProcessHandle process;
        readonly IAudioSessionControl2 control;
        readonly Stopwatch elapsed = Stopwatch.StartNew();
        readonly SessionActivity stateActivity = new SessionActivity(), treeActivity = new SessionActivity();
        internal readonly AppChoice Choice;
        internal readonly ISimpleAudioVolume Volume;
        AppSession(AppChoice choice, IAudioSessionControl2 control) {
            Choice = choice;
            this.control = control;
            Volume = (ISimpleAudioVolume)control;
            process = OpenProcess(0x101000, false, choice.Pid); // SYNCHRONIZE | PROCESS_QUERY_LIMITED_INFORMATION
            try {
                // Hold a handle for the lifetime of the engine. Never follow a
                // restart, another instance with the same name, or PID reuse.
                if (process.IsInvalid || !GetProcessTimes(process, out long creation, out _, out _, out _) ||
                    DateTime.FromFileTimeUtc(creation).Ticks != choice.Birth)
                    throw new InvalidOperationException();
                Check();
            } catch { process.Dispose(); throw; }
        }
        internal void Check() {
            control.GetState(out int state);
            if (WaitForSingleObject(process, 0) != 258 || state == 2 || control.GetProcessId(out int pid) != 0 || pid != Choice.Pid)
                throw new AppAudioFailure("音源已关闭或音频会话已改变，请重新选择。");
            control.GetSessionInstanceIdentifier(out string instance);
            if (instance != Choice.Instance) throw new AppAudioFailure("音源已切换，请重新选择。");
            stateActivity.Observe(state == 1, elapsed.ElapsedMilliseconds);
        }
        public void Dispose() { process.Dispose(); Devices.Release(control); }

        // Return true from visit only to take ownership of the COM reference.
        static void Visit(Func<IAudioSessionControl2, int, int, bool, bool> visit) {
            if (Program.Test) throw new InvalidOperationException();
            var api = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            IMMDeviceCollection devices = null;
            try {
                api.EnumAudioEndpoints(0, 1, out devices); // render only, active endpoints
                devices.GetCount(out uint count);
                for (uint d = 0; d < count; d++) {
                    IMMDevice device = null;
                    object manager = null;
                    IAudioSessionEnumerator sessions = null;
                    try {
                        devices.Item(d, out device);
                        var iid = typeof(IAudioSessionManager2).GUID;
                        device.Activate(ref iid, 23, IntPtr.Zero, out manager);
                        ((IAudioSessionManager2)manager).GetSessionEnumerator(out sessions);
                        sessions.GetCount(out int n);
                        for (int i = 0; i < n; i++) {
                            sessions.GetSession(i, out object owner);
                            try {
                                var control = (IAudioSessionControl2)owner;
                                control.GetState(out int state);
                                if (state == 2) continue;
                                int status = control.GetProcessId(out int pid);
                                if (pid <= 0 || status < 0) continue;
                                if (visit(control, pid, state, status == 0 && control.IsSystemSoundsSession() == 1))
                                    owner = null;
                            } finally { Devices.Release(owner); }
                        }
                    } finally { Devices.Release(sessions); Devices.Release(manager); Devices.Release(device); }
                }
            } finally { Devices.Release(devices); Devices.Release(api); }
        }
        internal static List<AppChoice> List() {
            var tree = ProcessTree.Snapshot();
            using var self = Process.GetCurrentProcess();
            var result = new List<AppChoice>();
            var active = new List<int>();
            Visit((control, pid, state, single) => {
                if (state != 1) return false;
                active.Add(pid);
                if (!single || !tree.Allowed(pid)) return false;
                try {
                    using var candidate = Process.GetProcessById(pid);
                    string name = candidate.ProcessName;
                    if (candidate.SessionId != self.SessionId || name.Equals("msedgewebview2", StringComparison.OrdinalIgnoreCase) ||
                        name.Equals(self.ProcessName, StringComparison.OrdinalIgnoreCase)) return false;
                    control.GetSessionInstanceIdentifier(out string id);
                    if (!string.IsNullOrEmpty(id)) result.Add(new AppChoice(pid, candidate.StartTime.ToUniversalTime().Ticks,
                        id, name + ".exe    ·    PID " + pid));
                } catch (Exception ex) when (ex is InvalidOperationException || ex is Win32Exception || ex is ArgumentException) { }
                return false;
            });
            return result.Where(c => active.Count(p => tree.Includes(c.Pid, p)) == 1).OrderBy(c => c.ToString()).ToList();
        }
        internal static AppSession Open(AppChoice choice) {
            var tree = ProcessTree.Snapshot();
            if (!tree.Allowed(choice.Pid)) throw new InvalidOperationException();
            AppSession result = null;
            try {
                Visit((control, pid, state, single) => {
                    if (state != 1 || !tree.Includes(choice.Pid, pid)) return false;
                    control.GetSessionInstanceIdentifier(out string instance);
                    if (!single || pid != choice.Pid || instance != choice.Instance || result != null)
                        throw new AppAudioFailure("应用正在使用多个音频会话或已切换输出，请只保留一个音源。");
                    result = new AppSession(choice, control);
                    return true;
                });
                return result ?? throw new AppAudioFailure("音源已改变，请在播放时重新选择。");
            } catch { result?.Dispose(); throw; }
        }
        internal void CheckTree(bool required = false) {
            var tree = ProcessTree.Snapshot();
            if (!tree.Allowed(Choice.Pid)) throw new InvalidOperationException();
            bool present = false;
            Visit((candidate, pid, state, single) => {
                if (state != 1 || !tree.Includes(Choice.Pid, pid)) return false;
                candidate.GetSessionInstanceIdentifier(out string instance);
                if (present || !single || pid != Choice.Pid || instance != Choice.Instance)
                    throw new AppAudioFailure("音源新增了音频会话或已换输出，请重新选择。");
                present = true;
                return false;
            });
            treeActivity.Observe(present, elapsed.ElapsedMilliseconds, required);
            Check();
        }
    }
}
