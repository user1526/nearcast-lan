using System;
using System.IO;
using System.Net;
using System.Net.Security;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading.Tasks;

namespace Nearcast {
    sealed partial class MainWindow {
        static async Task RelayImageCheck(Microsoft.Web.WebView2.WinForms.WebView2 web) {
            // Synthesize a two-colour image in the hidden test page. No screen,
            // camera, microphone or real room data is used.
            await web.ExecuteScriptAsync(@"void (async()=>{
                const canvas=document.createElement('canvas');
                canvas.width=32; canvas.height=18;
                const ctx=canvas.getContext('2d',{willReadFrequently:true});
                ctx.fillStyle='#ff0000'; ctx.fillRect(0,0,16,18);
                ctx.fillStyle='#0000ff'; ctx.fillRect(16,0,16,18);
                const data=await new Promise(resolve=>canvas.toBlob(resolve,'image/jpeg',0.95));
                const path='/api/screen/roundtrip';
                const headers={'Authorization':'Bearer fixture-frame-token','X-Nearcast':'1'};
                const opts={mode:'same-origin',cache:'no-store',redirect:'error',headers};
                const sent=await fetch(path,{...opts,method:'POST',body:data,
                    headers:{...headers,'Content-Type':'image/jpeg'},referrerPolicy:'origin'});
                const stamp=sent.headers.get('X-Frame-Time');
                const response=await fetch(path+'?after=0',opts);
                const seq=Number(response.headers.get('X-Frame-Seq'));
                if(sent.status!==204 || response.status!==200 || !(Number(stamp)>0) ||
                    stamp!==response.headers.get('X-Frame-Time') || !Number.isSafeInteger(seq) || seq<1 ||
                    response.headers.get('Content-Type')!=='image/jpeg') return;
                const blob=await response.blob();
                if(blob.size!==data.size) return;
                const image=await createImageBitmap(blob);
                ctx.clearRect(0,0,32,18); ctx.drawImage(image,0,0);
                const left=ctx.getImageData(4,9,1,1).data, right=ctx.getImageData(27,9,1,1).data;
                const decoded=image.width===32 && image.height===18 &&
                    left[0]>220 && left[2]<30 && right[2]>220 && right[0]<30;
                image.close();
                const next=await fetch(path+'?after='+seq,opts);
                window.jpegVerified=decoded && next.status===204;
            })()");
            await Dom(web, "window.jpegVerified===true", "HTTPS JPEG upload, timestamps, sequence polling and WebView2 pixel decode");
        }

        async Task GatewayChecks() {
            if (!Program.Test) throw new InvalidOperationException();
            var ip = IPAddress.Loopback;
            using (var key = new RSACng(2048)) {
                var req = new CertificateRequest("CN=Nearcast isolated test",key,HashAlgorithmName.SHA256,RSASignaturePadding.Pkcs1);
                req.CertificateExtensions.Add(new X509BasicConstraintsExtension(false,false,0,true));
                var names = new SubjectAlternativeNameBuilder();
                names.AddIpAddress(ip);
                req.CertificateExtensions.Add(names.Build());
                req.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(
                    new OidCollection { new Oid("1.3.6.1.5.5.7.3.1") }, false));
                var now = DateTimeOffset.UtcNow;
                using var current = req.CreateSelfSigned(now.AddMinutes(-5), now.AddDays(1));
                using var expired = req.CreateSelfSigned(now.AddHours(-2), now.AddMinutes(-15));
                using var future = req.CreateSelfSigned(now.AddDays(1), now.AddDays(2));
                var chain = SslPolicyErrors.RemoteCertificateChainErrors;
                var untrusted = X509ChainStatusFlags.UntrustedRoot;
                Verify(HostCertificate.Inspect(current, ip, chain, untrusted) != null &&
                    HostCertificate.Inspect(expired, ip, chain, untrusted) == null &&
                    HostCertificate.Inspect(future, ip, chain, untrusted) == null &&
                    HostCertificate.Inspect(current, ip, chain, X509ChainStatusFlags.Revoked) == null &&
                    HostCertificate.Inspect(current, ip, SslPolicyErrors.RemoteCertificateNameMismatch, untrusted) == null,
                    "reject expired, future, revoked and mismatched identities");
            }
            Verify(HostCertificate.HasIP(new byte[] {48,9,130,1,49,135,4,127,0,0,1},ip) &&
                !HostCertificate.HasIP(new byte[] {48,6,135,4,127,0,0,2},ip) &&
                !HostCertificate.HasIP(new byte[] {48,6,130,4,127,0,0,1},ip) &&
                !HostCertificate.HasIP(new byte[] {48,7,135,4,127,0,0,1,135},ip),
                "only exact iPAddress SAN, malformed extension fails closed");
            string source = Environment.GetEnvironmentVariable("NEARCAST_TEST_GATEWAY");
            if (source == null) {
                Program.Log("TLS fixture requires test.ps1 -Bundle");
                return;
            }
            if (!Regex.IsMatch(source, @"\Ahttps://127\.0\.0\.1:[0-9]{4,5} [A-F0-9]{64}\z"))
                throw new InvalidDataException("Expected isolated test endpoint.");
            string[] parts = source.Split(' ');
            var uri = new Uri(parts[0]);
            var record = new HostTrust(parts[0]);
            var other = new HostTrust("https://127.0.0.1:" + (uri.Port == 4777 ? 4778 : 4777));
            var cancel = new GuestGateway(uri);
            bool prompted = false;
            try {
                try {
                    await cancel.StartAsync((title, message) => {
                        prompted = title.Contains("高风险") && message.Contains(parts[1].Substring(0,12)) &&
                            message.Replace(" ","").Replace("\n","").Contains(parts[1]);
                        return false;
                    });
                    throw new InvalidOperationException("Should cancel.");
                } catch (InvalidDataException ex) {
                    if (!prompted) Program.Log("TLS fixture probe " + ex.Message);
                    Verify(prompted, "first-use warning contains full SHA256 and short code");
                }
                record.Load();
                Verify(record.Pin == null, "negative confirmation saves nothing");
            } finally { await cancel.StopAsync(); }

            string previous = null;
            for (int pass = 0; pass < 3; pass++) {
                var channel = new GuestGateway(uri);
                var web = Browser.Create(false);
                System.Net.Sockets.TcpListener collision = null;
                try {
                    if (pass == 2) {
                        collision = new System.Net.Sockets.TcpListener(ip, new Uri(previous).Port);
                        collision.Start();
                    }
                    await channel.StartAsync((title, message) => pass == 0);
                    var target = channel.Room;
                    if (pass == 0) previous = target.Origin;
                    else if (pass == 1) Verify(previous == target.Origin, "same trusted host retains isolated browser origin");
                    else Verify(previous != target.Origin && new Uri(previous).Host != target.Page.Host,
                        "occupied port switches to a new private browser origin");
                    Verify(target.Plain && !target.Local && target.Page.Host.EndsWith(".localhost") &&
                        channel.Upstream == parts[0], "distinct guest loopback avoids admin rights");
                    Controls.Add(web);
                    web.Bounds = ClientRectangle;
                    await web.EnsureCoreWebView2Async(environment);
                    var core = web.CoreWebView2;
                    channel.Attach(core);
                    Browser.Restrict(web, target, _ => {}, _ => {});
                    using var preferences = channel.OpenPreferences();
                    if (pass == 2)
                        await core.AddScriptToExecuteOnDocumentCreatedAsync(preferences.RestoreScript(target));
                    bool attemptedRestore = false;
                    core.WebResourceRequested += (_, e) => {
                        if (e.Request.Method == "POST" && e.Request.Uri == target.Origin + "/api/device")
                            attemptedRestore = true;
                        if (pass == 1 && target.PageAllowed(e.Request.Uri))
                            e.Response = core.Environment.CreateWebResourceResponse(
                                new MemoryStream(Encoding.UTF8.GetBytes("<!doctype html><title>Nearcast isolated TLS test</title>")),
                                200, "OK", "Content-Type: text/html\r\nCache-Control: no-store");
                    };
                    await Browser.LoadAsync(web,target);
                    if (pass == 0) {
                        await Dom(web, "document.querySelector('input.pin') && !document.querySelector('.pair-code')",
                            "packaged HTTPS guest reaches pairing screen without local admin");
                        await web.ExecuteScriptAsync("localStorage.setItem('nearcast.native.liveDelay','-150');" +
                            "localStorage.setItem('nearcast.native.playlistDelay','500')");
                        foreach (var item in new[] {
                            new {key="native.liveDelay", value="-150"}, new {key="native.playlistDelay", value="500"},
                            new {key="guestName", value="访客测试"}, new {key="guestSpeaker.role", value="left"},
                            new {key="speaker.role", value="right"}, new {key="name", value="forbidden"}
                        }) preferences.Update(Messages.Read(Messages.Json(item)));
                    } else await Dom(web, "localStorage.getItem('nearcast.native.liveDelay')==='-150' && " +
                        "localStorage.getItem('nearcast.native.playlistDelay')==='500'", "independent HTTPS guest delays survive restart");
                    if (pass == 2) await Dom(web, "localStorage.getItem('nearcast.guestName')==='访客测试' && " +
                        "localStorage.getItem('nearcast.guestSpeaker.role')==='left' && !localStorage.getItem('nearcast.name') && " +
                        "!localStorage.getItem('nearcast.speaker.role')", "new guest origin restores only per-certificate guest choices");
                    Program.Log("display capture hints " + await web.ExecuteScriptAsync(
                        "(()=>{const m=navigator.mediaDevices,c=m?.getSupportedConstraints?.();return {" +
                        "display:!!m?.getDisplayMedia,suppress:!!c?.suppressLocalAudioPlayback,restrictOwn:!!c?.restrictOwnAudio}})()"));
                    await Dom(web, "window.isSecureContext && !document.cookie.includes('nc-session')",
                        "loopback secure context, session remains HttpOnly");
                    await web.ExecuteScriptAsync("fetch('/api/info').then(r=>r.json()).then(v=>window.info=v)");
                    await Dom(web, "window.info && info.tls && !info.local && info.remembered===" +
                        (pass == 0 ? "false" : "true"), pass == 0 ? "HTTPS room status through bound proxy" :
                            "DPAPI device cookie restored after gateway restart");
                    if (pass == 2) {
                        await Dom(web, "localStorage.getItem('nearcast.skipDevice')==='1' && document.querySelector('input.pin')",
                            "offline exit survives a gateway port change despite a valid remembered credential");
                        Verify(!attemptedRestore, "packaged guest makes no automatic restore request after offline exit");
                        // Successful manual pairing clears localStorage before
                        // sending the null preference. Read a fresh DPAPI copy.
                        await web.ExecuteScriptAsync("localStorage.removeItem('nearcast.skipDevice')");
                        preferences.Update(Messages.Read(@"{""key"":""skipDevice"",""value"":null}"));
                        using var cleared = channel.OpenPreferences();
                        await web.ExecuteScriptAsync(cleared.RestoreScript(target));
                        await Dom(web, "localStorage.getItem('nearcast.skipDevice')===null && " +
                            "localStorage.getItem('nearcast.native.liveDelay')==='-150'",
                            "explicit pairing clears only the persisted offline-exit marker");
                    }
                    await web.ExecuteScriptAsync("window.sock=new WebSocket('ws://'+location.host+'/ws');" +
                        "sock.onopen=()=>sock.send('local-echo');sock.onmessage=e=>{window.echo=e.data;sock.close()}");
                    await Dom(web, "window.echo==='local-echo'", "WebView2 WebSocket uses pinned WSS");
                    await RelayImageCheck(web);
                    var command = pass < 2
                        ? "fetch('/api/device/remember?permanent=1',{method:'POST'})"
                        : "fetch('/api/device',{method:'DELETE'})";
                    await web.ExecuteScriptAsync(command + ".then(r=>window.changed=r.ok)");
                    await Dom(web,"window.changed","device remember or revoke response");
                    if (pass == 1) {
                        // Simulate leaving while the upstream is offline. The
                        // native login cookie remains valid for the next pass.
                        await web.ExecuteScriptAsync("localStorage.setItem('nearcast.skipDevice','1')");
                        foreach (var value in new object[] { "1", "0", "true", 1, false })
                            preferences.Update(Messages.Read(Messages.Json(new { key = "skipDevice", value })));
                    }
                } finally {
                    collision?.Stop();
                    await channel.StopAsync();
                    Controls.Remove(web);
                    web.Dispose();
                }
                record.Load();
                other.Load();
                Verify(other.Pin == null && record.Pin == parts[1] && record.Until == 0 &&
                    record.Value.Length == (pass < 2 ? 43 : 0), "user-bound state, per origin, explicit clear");
            }
            Verify(File.Exists(record.PreferencePath) && record.Clear() && !File.Exists(record.PreferencePath),
                "explicit removal clears origin identity and guest preferences");
            record.Save(new string('0',64),"",0);
            var replaced = new GuestGateway(uri);
            try {
                try {
                    await replaced.StartAsync((title,body) => throw new InvalidOperationException("Unexpected trust prompt"));
                    throw new InvalidOperationException("Must stop before replaying authorization.");
                } catch (InvalidDataException ex) {
                    Verify(ex.Message.Contains("证书已变化"), "replacement leaf blocks before app data");
                }
            } finally {
                await replaced.StopAsync();
                record.Clear();
            }
        }
    }
}
