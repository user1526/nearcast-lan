using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Threading;

namespace Nearcast {
    // Minimal Windows SDK bindings for shared-mode render endpoints only.
    // mmdeviceapi.h and Audioclient.h in Microsoft's win32metadata repository.
    [ComImport, Guid("BCDE0395-E52F-467C-8E3D-C4579291692E")]
    class MMDeviceEnumerator { }

    [ComImport, Guid("A95664D2-9614-4F35-A746-DE8DB63617E6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceEnumerator {
        void EnumAudioEndpoints(int flow, uint mask, out IMMDeviceCollection devices);
        void GetDefaultAudioEndpoint(int flow, int role, out IMMDevice device);
        void GetDevice([MarshalAs(UnmanagedType.LPWStr)] string id, out IMMDevice device);
    }
    [ComImport, Guid("0BD7A1BE-7A1A-44DB-8397-CC5392387B5E"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDeviceCollection {
        void GetCount(out uint count);
        void Item(uint index, out IMMDevice device);
    }
    [ComImport, Guid("D666063F-1587-4E43-81F1-B948E807363F"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IMMDevice {
        void Activate(ref Guid id, int context, IntPtr parameters, [MarshalAs(UnmanagedType.IUnknown)] out object result);
        void OpenPropertyStore(int access, out IPropertyStore properties);
        void GetId([MarshalAs(UnmanagedType.LPWStr)] out string id);
        void GetState(out uint state);
    }
    [StructLayout(LayoutKind.Sequential)]
    struct PropertyKey { internal Guid format; internal int id; }
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct PropVariant {
        [FieldOffset(0)] internal ushort type;
        [FieldOffset(8)] internal IntPtr value;
    }
    [ComImport, Guid("886D8EEB-8CF2-4446-8D02-CDBA1DBDCF99"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IPropertyStore {
        void GetCount(out uint count);
        void GetAt(uint index, out PropertyKey key);
        void GetValue(ref PropertyKey key, out PropVariant value);
    }
    [StructLayout(LayoutKind.Sequential, Pack = 2)]
    struct WaveFormat {
        internal ushort tag, channels;
        internal uint rate, bytesPerSecond;
        internal ushort align, bits, extra;
    }
    [ComImport, Guid("1CB9AD4C-DBFA-4C32-B178-C2F568A703B2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioClient {
        void Initialize(int shareMode, uint flags, long duration, long period, ref WaveFormat format, IntPtr session);
        void GetBufferSize(out uint frames);
        void GetStreamLatency(out long latency);
        void GetCurrentPadding(out uint frames);
        void IsFormatSupported(int mode, IntPtr format, IntPtr closest);
        void GetMixFormat(out IntPtr format);
        void GetDevicePeriod(out long normal, out long minimum);
        void Start();
        void Stop();
        void Reset();
        void SetEventHandle(IntPtr handle);
        void GetService(ref Guid id, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }
    [ComImport, Guid("F294ACFC-3146-4483-A7BF-ADDCA7C260E2"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioRenderClient {
        void GetBuffer(uint frames, out IntPtr data);
        void ReleaseBuffer(uint frames, uint flags);
    }

    sealed class Endpoint {
        public string key { get; }
        public string name { get; }
        public bool primary { get; }
        internal Endpoint(string key, string name, bool primary) { this.key = key; this.name = name; this.primary = primary; }
    }

    static class Devices {
        [DllImport("ole32.dll")] static extern int PropVariantClear(ref PropVariant variant);
        internal static void Release(object value) {
            if (value != null && Marshal.IsComObject(value)) Marshal.ReleaseComObject(value);
        }
        internal static List<Endpoint> Enumerate() {
            var result = new List<Endpoint>();
            var api = (IMMDeviceEnumerator)new MMDeviceEnumerator();
            IMMDeviceCollection collection = null;
            IMMDevice primary = null;
            try {
                string preferred = null;
                try { api.GetDefaultAudioEndpoint(0, 1, out primary); primary.GetId(out preferred); }
                catch (COMException) { /* The system may currently have no default endpoint. */ }
                api.EnumAudioEndpoints(0, 1, out collection); // eRender | DEVICE_STATE_ACTIVE
                collection.GetCount(out var count);
                for (uint i = 0; i < count; i++) {
                    IMMDevice device = null;
                    IPropertyStore props = null;
                    try {
                        collection.Item(i, out device);
                        device.GetId(out string key);
                        device.OpenPropertyStore(0, out props);
                        var label = new PropertyKey { format = new Guid("A45C254E-DF1C-4EFD-8020-67D146A850E0"), id = 14 };
                        props.GetValue(ref label, out PropVariant value);
                        try {
                            string name = value.type == 31 ? Marshal.PtrToStringUni(value.value) : null;
                            result.Add(new Endpoint(key, string.IsNullOrWhiteSpace(name) ? "音频设备 " + (i + 1) : name, key == preferred));
                        } finally { PropVariantClear(ref value); }
                    } catch (COMException) { /* An endpoint can disappear during enumeration. */ }
                    finally { Release(props); Release(device); }
                }
            } finally { Release(collection); Release(primary); Release(api); }
            return result;
        }
    }

    interface IOutput : IDisposable {
        WaitHandle Ready { get; }
        void Write(Timeline timeline);
    }

    // One shared-mode WASAPI client per (bus, endpoint). The renderer never
    // changes the system default, endpoint volume, audio policy or device state.
    sealed class WasapiOutput : IOutput {
        const uint AutoConvert = 0x80000000, GoodQuality = 0x08000000, EventCallback = 0x00040000;
        readonly AutoResetEvent ready = new AutoResetEvent(false);
        readonly Route route;
        readonly FrameCursor cursor = new FrameCursor();
        IAudioClient client;
        IAudioRenderClient renderer;
        short[] output;
        uint target;
        bool running;
        public WaitHandle Ready => ready;

        internal WasapiOutput(Route route, IAudioClient simulation = null) {
            this.route = route;
            IMMDeviceEnumerator api = null;
            IMMDevice device = null;
            try {
                if (Program.Test) {
                    client = simulation ?? throw new InvalidOperationException("自检只允许模拟输出。");
                } else {
                    api = (IMMDeviceEnumerator)new MMDeviceEnumerator();
                    if (route.key == "default") api.GetDefaultAudioEndpoint(0, 1, out device);
                    else api.GetDevice(route.key, out device);
                    device.GetState(out uint state);
                    if (state != 1) throw new InvalidOperationException("音频设备已断开。");
                    var interfaceId = typeof(IAudioClient).GUID;
                    device.Activate(ref interfaceId, 23, IntPtr.Zero, out object audio);
                    client = (IAudioClient)audio;
                }
                var format = new WaveFormat { tag = 1, channels = 2, rate = 48000, bytesPerSecond = 192000, align = 4, bits = 16 };
                client.Initialize(0, AutoConvert | GoodQuality | EventCallback, 600000, 0, ref format, IntPtr.Zero);
                client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
                client.GetBufferSize(out uint capacity);
                if (capacity == 0) throw new InvalidOperationException("设备缓冲不可用。");
                target = Math.Min(capacity, 1920u); // up to 40 ms are committed to hardware
                output = new short[target * 2];
                var renderId = typeof(IAudioRenderClient).GUID;
                client.GetService(ref renderId, out object render);
                renderer = (IAudioRenderClient)render;
                renderer.GetBuffer(target, out _);
                renderer.ReleaseBuffer(target, 2); // AUDCLNT_BUFFERFLAGS_SILENT
                client.Start();
                running = true;
            } catch { Dispose(); throw; }
            finally { Devices.Release(device); Devices.Release(api); }
        }
        public void Write(Timeline timeline) {
            client.GetCurrentPadding(out uint padding);
            if (padding >= target) return;
            uint count = target - padding;
            long frame = cursor.Advance(Clock.Frame + padding, (int)count, padding == 0);
            timeline.Fill(route, frame, output, (int)count);
            renderer.GetBuffer(count, out var destination);
            try { Marshal.Copy(output, 0, destination, (int)count * 2); }
            finally { renderer.ReleaseBuffer(count, 0); }
        }
        public void Dispose() {
            try {
                if (running) { client.Stop(); client.Reset(); }
            } catch (COMException) { /* A disconnected endpoint may already be invalid. */ }
            finally {
                running = false;
                Devices.Release(renderer); renderer = null;
                Devices.Release(client); client = null;
                ready.Dispose();
            }
        }
    }
}
