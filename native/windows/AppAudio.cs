using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;
using System.Windows.Forms;

namespace Nearcast {
    // The process tap supplies 32-bit floats. Never apply an inverse gain
    // to partially inspected data or carry any samples across a level change.
    sealed class AppPcm {
        readonly float[] block = new float[Timeline.Frames * 2];
        readonly short[] samples = new short[Timeline.Frames * 2];
        readonly byte[] bytes = new byte[Timeline.Bytes];
        readonly Action<byte[]> emit;
        int offset, settle, consecutive, fade;
        float original, baseline, validationPeak;
        internal bool Opened { get; private set; }
        internal bool Quiet => original > 0;
        internal bool Verified { get; private set; }
        internal AppPcm(Action<byte[]> emit) { this.emit = emit; }
        internal void BeginFade() { fade = 0; }
        internal void TakeOver(float level) {
            if (!Opened || Quiet || !(level >= 0.0001f && level <= 1)) throw new InvalidOperationException();
            original = level;
            offset = consecutive = 0;
            validationPeak = 0;
            settle = 8; // 320 ms, including queued packets and the mixer ramp
        }
        internal void Push(float[] input, int count, bool gap) {
            if (gap) {
                // WASAPI commonly flags the first packet. Once inverse gain
                // is in use a discontinuity invalidates its safety check.
                if (Verified) throw new AppAudioFailure("应用声音采集中断，已停止共享。请重新选择音源。");
                offset = consecutive = 0;
                validationPeak = 0;
                if (!Quiet) baseline = 0;
            }
            for (int source = 0; source < count;) {
                int n = Math.Min(count - source, block.Length - offset);
                Array.Copy(input, source, block, offset, n);
                offset += n;
                source += n;
                if (offset == block.Length) {
                    offset = 0;
                    Encode();
                }
            }
        }
        void Encode() {
            if (settle > 0) {
                settle--;
                Array.Clear(bytes, 0, bytes.Length);
                emit(bytes);
                return;
            }
            float peak = 0;
            foreach (float sample in block) {
                if (!(sample >= -8 && sample <= 8)) throw new AppAudioFailure("音源包含异常采样，已停止共享。");
                peak = Math.Max(peak, Math.Abs(sample));
            }
            if (Quiet) {
                // Reject a block as a whole *before* multiplying. An unscaled
                // packet, new session or level jump must never turn into noise.
                if (peak > original * 1.25f / AppLevel.Factor)
                    throw new AppAudioFailure("未能隔离原声，已停止共享。可改用独立的静音输出设备。");
                peak *= AppLevel.Factor;
            } else if (Opened) baseline = Math.Max(peak, baseline);
            if (!Opened || (Quiet && !Verified)) {
                if (peak >= 0.0001f) {
                    validationPeak = Math.Max(validationPeak, peak);
                    consecutive++;
                } else {
                    consecutive = 0;
                    validationPeak = 0;
                }
                if (consecutive >= 3) {
                    if (!Quiet) {
                        baseline = validationPeak;
                        Opened = true;
                    }
                    else {
                        if (validationPeak > Math.Max(baseline * 8, 0.05f))
                            throw new AppAudioFailure("音源电平变化过大，请在音量稳定时重新选择。");
                        Verified = true;
                    }
                }
            }
            if (!Opened) return;
            if (Quiet && !Verified) Array.Clear(bytes, 0, bytes.Length);
            else {
                // Limit the entire stereo block to the original session
                // ceiling and fade in over the first 120 ms after validation.
                float ceiling = Quiet ? original : 1;
                float gain = (Quiet ? AppLevel.Factor : 1) * (peak > ceiling ? ceiling / peak : 1);
                for (int i = 0; i < block.Length; i++) {
                    if (Quiet && (i & 1) == 0 && fade < 5760) fade++;
                    double value = block[i] * gain * (Quiet ? fade / 5760.0 : 1);
                    samples[i] = (short)(Math.Max(-1, Math.Min(1, value)) * 32767);
                }
                Buffer.BlockCopy(samples, 0, bytes, 0, bytes.Length);
            }
            emit(bytes);
        }
    }

    sealed class AppRun {
        static readonly string Silence = Convert.ToBase64String(new byte[Timeline.Bytes]);
        const string OutputFailed = "Windows 音箱组没有持续收到同播声音，已停止共享。请检查本机音箱。";
        const string Failed = "应用声音不可用。请确认 Windows 支持按应用采集、音源正在播放且未使用独占模式。";
        internal readonly string Id;
        internal readonly bool Sync;
        readonly Action<object> post;
        readonly Action<string> failure;
        readonly Func<long> monitorClock;
        readonly AppPcm pcm;
        volatile int sent, ack;
        int verifiedSeq;
        volatile bool monitor, cancelled, failed;
        bool requireOutput, reported;
        long monitorAt, lastOutput = -1;
        internal bool Cancelled => cancelled;
        internal bool Closing => cancelled || failed;
        internal bool NativeRequested => monitor && requireOutput;
        internal bool Monitoring => monitor && ack > 0 && (!requireOutput || Volatile.Read(ref lastOutput) >= 0);
        internal AppRun(string id, bool sync, Action<object> post, Action<string> failure = null, Func<long> monitorClock = null) {
            Id = id;
            Sync = sync;
            this.post = post;
            this.failure = failure;
            var time = Stopwatch.StartNew();
            this.monitorClock = monitorClock ?? (() => time.ElapsedMilliseconds);
            pcm = new AppPcm(Frame);
        }
        internal void Cancel() { cancelled = true; }
        internal void Ack(int seq) {
            if (seq > 0 && seq == ack + 1 && seq <= sent) ack = seq;
        }
        internal void Monitor(bool active, bool native = false) {
            if (!Sync || Closing) return;
            if (!active) Cancel();
            else if (sent > 0 && !monitor) {
                requireOutput = native;
                monitorAt = monitorClock();
                monitor = true;
            }
        }
        // Count only a successful live Timeline.Add after the web return
        // handshake. Opening the bus, other buses and capture ACKs do not count.
        internal void OutputAccepted() {
            if (!NativeRequested || Closing) return;
            long now = monitorClock();
            if (now - Math.Max(monitorAt, Volatile.Read(ref lastOutput)) < 2500)
                Volatile.Write(ref lastOutput, now);
        }
        internal void CheckOutput() {
            if (NativeRequested && monitorClock() - Math.Max(monitorAt, Volatile.Read(ref lastOutput)) >= 2500)
                throw new AppAudioFailure(OutputFailed);
        }
        internal void Frame(byte[] bytes) {
            if (Closing || sent - ack >= 4) return;
            if (sent == 0) post(new { v = 1, type = "appOpened", id = Id, sync = Sync });
            int seq = ++sent;
            if (pcm.Verified && verifiedSeq == 0) verifiedSeq = seq;
            string payload = Sync && !reported ? Silence : Convert.ToBase64String(bytes);
            post(new { v = 1, type = "appPcm", id = Id, seq, pcm = payload });
        }
        internal void Drive(AppLevel level, Action check, Action checkTree, Action protect,
            Action<Action<float[], int, bool>> pump, Func<long> clock) {
            try {
                long lastPacket = 0, lastAck = 0, loweredAt = 0, treeCheck = 0;
                int seen = 0;
                void Input(float[] samples, int count, bool gap) {
                    if (cancelled) return;
                    lastPacket = clock();
                    CheckOutput();
                    check();
                    protect();
                    level?.Check();
                    pcm.Push(samples, count, gap);
                }
                while (!cancelled) {
                    long now = clock();
                    CheckOutput();
                    if (now - lastPacket > 2000) throw new AppAudioFailure("Windows 音频采集已中断，请重新选择。");
                    if (ack != seen || sent == 0) { seen = ack; lastAck = now; }
                    if (now - lastAck > 2000) throw new AppAudioFailure("房间已停止接收声音，已结束共享。");
                    if (!pcm.Opened && now > 4500)
                        throw new AppAudioFailure("没有检测到音源。请播放音乐、取消静音并关闭独占模式后重试。");
                    if (Sync && !pcm.Quiet && now > 20000) throw new AppAudioFailure("本机未开始同播，未调整原声。");
                    if (pcm.Quiet && !pcm.Verified && now - loweredAt > 4000)
                        throw new AppAudioFailure("降音后没有检测到可用声音，已停止共享。可改用独立的静音输出设备。");
                    if (Sync && Monitoring && !pcm.Quiet && !cancelled) {
                        checkTree();
                        protect();
                        CheckOutput();
                        if (cancelled || !level.Lower(() => cancelled) || cancelled) break;
                        pcm.TakeOver(level.Original);
                        loweredAt = now;
                    } else if (!Sync && now - treeCheck >= 750) {
                        checkTree();
                        treeCheck = now;
                    }
                    if (cancelled) break;
                    pump(Input);
                    if (verifiedSeq > 0 && ack >= verifiedSeq && !reported && !cancelled) {
                        reported = true;
                        pcm.BeginFade();
                        post(new { v = 1, type = "appSynced", id = Id });
                    }
                }
            } catch (Exception error) {
                // Stop posting queued PCM, schedule the browser flush immediately,
                // and always restore independently of the WebView's response.
                failed = true;
                if (!cancelled) failure?.Invoke(error is AppAudioFailure ? error.Message : Failed);
                throw;
            } finally {
                try { level?.Restore(); }
                catch (Exception) { throw new AppAudioFailure(AppGuard.Recovery); }
            }
        }
        internal string Run(AppChoice choice) {
            if (cancelled) return "";
            try {
                using var session = AppSession.Open(choice);
                if (cancelled) return "";
                var level = Sync ? new AppLevel(session.Volume) : null;
                using var guard = Sync ? new AppGuard(choice, level) : null;
                if (cancelled) return "";
                using var capture = new AppLoopback(choice.Pid);
                var elapsed = Stopwatch.StartNew();
                Drive(level, session.Check, () => session.CheckTree(Sync), () => guard?.Check(),
                    input => capture.Pump(input), () => elapsed.ElapsedMilliseconds);
                return "";
            } catch (AppAudioFailure error) { return error.Message; }
            catch (Exception error) {
                Program.Log("app audio stopped " + error.GetType().Name + " HRESULT=" + error.HResult.ToString("X"));
                return Failed;
            }
        }
    }

    sealed class AppAudioBridge {
        readonly Form owner;
        readonly string origin;
        readonly Action<Action> dispatch;
        readonly Action<string> send;
        readonly Action<string> notice;
        AppRun current;
        AppPicker picker;
        bool workerActive;
        internal AppAudioBridge(Form owner, string origin, Action<Action> dispatch, Action<string> send, Action<string> notice) {
            this.owner = owner;
            this.origin = origin;
            this.dispatch = dispatch;
            this.send = send;
            this.notice = notice;
        }
        internal void Receive(Dictionary<string, object> data, bool nativeOutput, bool reconfiguring) {
            string id = data.Text("id"), type = data.Text("type");
            if (!Guid.TryParseExact(id, "D", out var uuid) || id != uuid.ToString("D") || uuid == Guid.Empty) return;
            if (type == "appOpen") {
                if (data.Count != 4 || !data.TryGetValue("sync", out object request) || !(request is bool sync)) return;
                if (current != null || Program.Test || (sync && reconfiguring)) {
                    if (current?.Id != id) Ended(id, current == null || current.Closing
                        ? "音源或输出正在切换，请稍后重新选择。" : "请先结束当前的 Windows 应用声音共享。");
                    return;
                }
                var run = Prepare(id, sync);
                // Defer modal UI until WebView2 returns from its callback.
                dispatch(() => Choose(run));
                return;
            }
            if (current?.Id != id) return;
            if (type == "appClose") Reset();
            else if (type == "appAck") current.Ack(data.Int("seq"));
            else if (type == "appMonitor" && data.TryGetValue("active", out var raw) && raw is bool active) {
                current.Monitor(active, nativeOutput);
                if (current.Cancelled) Reset();
                else if (reconfiguring) OutputUnavailable(true);
            }
        }
        AppRun Prepare(string id, bool sync, Func<long> clock = null) {
            AppRun run = null;
            run = current = new AppRun(id, sync, packet => {
                string value = Messages.Json(packet);
                dispatch(() => { if (current == run && !run.Closing) send(value); });
            }, message => dispatch(() => Abort(run, message)), clock);
            return run;
        }
        internal AppRun Simulate(string id, Func<long> clock) {
            if (!Program.Test || current != null) throw new InvalidOperationException();
            workerActive = true;
            return Prepare(id, true, clock);
        }
        internal void OutputAccepted() => current?.OutputAccepted();
        internal void OutputUnavailable(bool reconfigured = false) {
            if (current == null || !current.Sync || current.Closing || (!reconfigured && !current.NativeRequested)) return;
            Abort(current, "本机音箱组已关闭或正在切换，已结束同步分享。请重新选择音源。");
        }
        void Choose(AppRun run) {
            if (current != run || run.Cancelled) return;
            try {
                using var form = new AppPicker(origin, run.Sync);
                picker = form;
                var result = form.ShowDialog(owner);
                var choice = form.Selection;
                if (current != run || run.Cancelled) return;
                if (result != DialogResult.OK || choice == null) { Finish(run, ""); return; }
                var worker = new Thread(() => {
                    var error = run.Run(choice);
                    dispatch(() => Finish(run, error));
                }) { IsBackground = true, Name = "Nearcast application audio" };
                worker.SetApartmentState(ApartmentState.MTA);
                workerActive = true;
                worker.Start();
            } catch (Exception) { Finish(run, "无法选择 Windows 音源，请检查音频服务。"); }
            finally { picker = null; }
        }
        void Ended(string id, string message) => send(Messages.Json(new { v = 1, type = "appEnded", id, message }));
        void Abort(AppRun run, string message) {
            if (current != run || run.Cancelled) return;
            Reset();
            Ended(run.Id, message);
        }
        internal void Finish(AppRun run, string message) {
            if (run.Cancelled && message == AppGuard.Recovery) notice(message);
            if (current != run) return;
            workerActive = false;
            current = null;
            if (!run.Cancelled) Ended(run.Id, message);
        }
        internal void Reset() {
            current?.Cancel();
            // Refuse a second picker until the first worker and guard have
            // unwound, even if the web page has already forgotten this ID.
            if (!workerActive) current = null;
            var open = picker;
            picker = null;
            if (open != null && !open.IsDisposed) open.Close();
        }
    }
}
