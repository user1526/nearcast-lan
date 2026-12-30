using System;
using System.Runtime.InteropServices;
using System.Threading;
using System.Threading.Tasks;

namespace Nearcast {
    // Audioclientactivationparams.h, mmdeviceapi.h. Nearcast Windows is x64.
    [StructLayout(LayoutKind.Explicit, Size = 24)]
    struct ActivationBlob {
        [FieldOffset(0)] internal ushort type;
        [FieldOffset(8)] internal uint size;
        [FieldOffset(16)] internal IntPtr data;
    }
    [ComImport, Guid("72A22D78-CDE4-431D-B8CC-843A71199B6D"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IActivateAudioInterfaceAsyncOperation {
        void GetActivateResult(out int result, [MarshalAs(UnmanagedType.IUnknown)] out object service);
    }
    [ComVisible(true), Guid("41D949AB-9862-444A-80F6-C261334DA5EB"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IActivateAudioInterfaceCompletionHandler {
        [PreserveSig] int ActivateCompleted(IntPtr operation);
    }
    [ComVisible(true), Guid("94EA2B94-E9CC-49E0-C0FF-EE64CA8F5B90"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    public interface IAgileObject { }
    [ComImport, Guid("C8ADBD64-E71E-48A0-A4DE-185C395CD317"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface IAudioCaptureClient {
        void GetBuffer(out IntPtr data, out uint frames, out uint flags, IntPtr position, IntPtr timestamp);
        void ReleaseBuffer(uint frames);
        void GetNextPacketSize(out uint frames);
    }
    [ComImport, Guid("87CE5498-68D6-44E5-9215-6DA47EF883D8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
    interface ISimpleAudioVolume {
        void SetMasterVolume(float level, IntPtr context);
        void GetMasterVolume(out float level);
        void SetMute([MarshalAs(UnmanagedType.Bool)] bool mute, IntPtr context);
        void GetMute([MarshalAs(UnmanagedType.Bool)] out bool mute);
    }

    [ComVisible(true), ClassInterface(ClassInterfaceType.None)]
    public sealed class AppActivation : IActivateAudioInterfaceCompletionHandler, IAgileObject {
        [DllImport("Mmdevapi.dll", ExactSpelling = true, CharSet = CharSet.Unicode)]
        static extern int ActivateAudioInterfaceAsync(string path, ref Guid id, ref ActivationBlob parameters,
            IActivateAudioInterfaceCompletionHandler completion, out IActivateAudioInterfaceAsyncOperation operation);

        readonly TaskCompletionSource<bool> completed = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        public int ActivateCompleted(IntPtr operation) {
            completed.TrySetResult(true);
            return 0;
        }
        internal static IAudioClient Open(int pid) {
            if (Program.Test || pid <= 0 || IntPtr.Size != 8) throw new InvalidOperationException();
            var signal = new AppActivation();
            var id = typeof(IAudioClient).GUID;
            var blob = new ActivationBlob { type = 65, size = 12, data = Marshal.AllocCoTaskMem(12) };
            IActivateAudioInterfaceAsyncOperation op = null;
            try {
                // VT_BLOB with PROCESS_LOOPBACK and INCLUDE_TARGET_PROCESS_TREE.
                // Never fall back to an endpoint mix, microphone or exclude mode.
                Marshal.WriteInt32(blob.data, 0, 1);
                Marshal.WriteInt32(blob.data, 4, pid);
                Marshal.WriteInt32(blob.data, 8, 0);
                Marshal.ThrowExceptionForHR(ActivateAudioInterfaceAsync(@"VAD\Process_Loopback", ref id, ref blob, signal, out op));
                if (!signal.completed.Task.Wait(5000)) throw new TimeoutException();
                op.GetActivateResult(out int hr, out object result);
                Marshal.ThrowExceptionForHR(hr);
                return (IAudioClient)result;
            } finally {
                Devices.Release(op);
                Marshal.FreeCoTaskMem(blob.data);
            }
        }
    }

    // Sole owner of both WASAPI interfaces on one MTA worker. Packet callbacks
    // run after ReleaseBuffer, so processing never retains a borrowed pointer.
    sealed class AppLoopback : IDisposable {
        const uint Loopback = 0x20000, EventCallback = 0x40000, AutoConvert = 0x80000000;
        readonly AutoResetEvent ready = new AutoResetEvent(false);
        readonly IAudioClient client;
        readonly IAudioCaptureClient reader;
        readonly float[] packet;
        bool started;
        internal AppLoopback(int pid, IAudioClient simulation = null) {
            try {
                client = simulation ?? AppActivation.Open(pid);
                var format = new WaveFormat { tag = 3, channels = 2, rate = 48000, bytesPerSecond = 384000, align = 8, bits = 32 };
                client.Initialize(0, Loopback | EventCallback | AutoConvert, 0, 0, ref format, IntPtr.Zero);
                client.GetBufferSize(out uint capacity);
                if (capacity == 0 || capacity > 48000) throw new InvalidOperationException();
                packet = new float[capacity * 2];
                var id = typeof(IAudioCaptureClient).GUID;
                client.GetService(ref id, out object capture);
                reader = (IAudioCaptureClient)capture;
                client.SetEventHandle(ready.SafeWaitHandle.DangerousGetHandle());
                client.Start();
                started = true;
            } catch { Dispose(); throw; }
        }
        internal void Pump(Action<float[], int, bool> consume, int timeout = 50) {
            ready.WaitOne(timeout);
            // Bound each drain to leave time for cancellation and health checks.
            for (int i = 0; i < 32; i++) {
                reader.GetNextPacketSize(out uint size);
                if (size == 0) break;
                reader.GetBuffer(out var data, out uint count, out uint flags, IntPtr.Zero, IntPtr.Zero);
                if (count == 0) break;
                int samples;
                try {
                    if (count > packet.Length / 2) throw new InvalidOperationException();
                    samples = (int)count * 2;
                    if ((flags & 2) != 0) Array.Clear(packet, 0, samples);
                    else Marshal.Copy(data, packet, 0, samples);
                } finally { reader.ReleaseBuffer(count); }
                consume(packet, samples, (flags & 1) != 0);
            }
        }
        public void Dispose() {
            try { if (started) client.Stop(); }
            catch (COMException) { }
            finally {
                Devices.Release(reader);
                Devices.Release(client);
                ready.Dispose();
            }
        }
    }
}
