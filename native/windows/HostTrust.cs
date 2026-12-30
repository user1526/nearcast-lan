using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Security;
using System.Net.Sockets;
using System.Security.Authentication;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;

namespace Nearcast {
    // Probe the TLS handshake only. No HTTP, cookie, pairing code or other
    // application data is sent until the user has checked the peer identity.
    sealed class HostCertificate {
        internal readonly string Fingerprint, Encoded;
        internal readonly bool SystemTrusted;
        internal string ShortCode => Fingerprint.Substring(0, 12);
        internal string Display => string.Join("\n", Enumerable.Range(0, 2).Select(i =>
            string.Join(" ", Enumerable.Range(0, 8).Select(j => Fingerprint.Substring(32 * i + 4 * j, 4)))));
        internal static string Digest(byte[] raw) {
            using var sha = SHA256.Create();
            return BitConverter.ToString(sha.ComputeHash(raw)).Replace("-", "");
        }
        HostCertificate(byte[] raw, bool trusted) {
            Fingerprint = Digest(raw);
            Encoded = Convert.ToBase64String(raw);
            SystemTrusted = trusted;
        }
        // IP literals must match an iPAddress SAN. Localized formatted strings,
        // CN fallback, wildcard DNS names and prefix matches are not identities.
        static int Length(byte[] data, ref int p) {
            if (p >= data.Length) return -1;
            int n = data[p++];
            if (n < 128) return n;
            int count = n - 128;
            if (count < 1 || count > 3 || p + count > data.Length || data[p] == 0) return -1;
            n = 0;
            for (int i = 0; i < count; i++) n = (n << 8) + data[p++];
            return n >= 128 ? n : -1;
        }
        internal static bool HasIP(byte[] san, IPAddress address) {
            if (address.AddressFamily != AddressFamily.InterNetwork ||
                san == null || san.Length < 2 || san[0] != 0x30) return false;
            int p = 1;
            int size = Length(san, ref p);
            if (size < 1 || size != san.Length - p) return false;
            bool found = false;
            while (p < san.Length) {
                int tag = san[p++];
                int length = Length(san, ref p);
                if (length < 1 || length > san.Length - p) return false;
                if (tag == 0x87) {
                    if (length != 4 && length != 16) return false;
                    if (length == 4 && address.GetAddressBytes().SequenceEqual(san.Skip(p).Take(4))) found = true;
                }
                p += length;
            }
            return found;
        }
        internal static HostCertificate Inspect(X509Certificate2 cert, IPAddress ip, SslPolicyErrors errors,
            X509ChainStatusFlags chainStatus) {
            var now = DateTime.UtcNow;
            var allowed = X509ChainStatusFlags.PartialChain | X509ChainStatusFlags.UntrustedRoot;
            if (cert == null || now < cert.NotBefore.ToUniversalTime() || now >= cert.NotAfter.ToUniversalTime() ||
                !HasIP(cert.Extensions["2.5.29.17"]?.RawData, ip) ||
                (errors & ~SslPolicyErrors.RemoteCertificateChainErrors) != 0 ||
                (chainStatus & ~allowed) != 0 ||
                (errors == SslPolicyErrors.RemoteCertificateChainErrors && chainStatus == 0) ||
                !(cert.Extensions["2.5.29.19"] is X509BasicConstraintsExtension constraints) || constraints.CertificateAuthority ||
                !(cert.Extensions["2.5.29.37"] is X509EnhancedKeyUsageExtension usage) ||
                !usage.EnhancedKeyUsages.Cast<Oid>().Any(oid => oid.Value == "1.3.6.1.5.5.7.3.1") ||
                (cert.Extensions["2.5.29.15"] is X509KeyUsageExtension keys &&
                    (keys.KeyUsages & X509KeyUsageFlags.DigitalSignature) == 0))
                return null;
            return new HostCertificate(cert.RawData, errors == SslPolicyErrors.None && chainStatus == 0);
        }
        internal static async Task<HostCertificate> ProbeAsync(Uri address, CancellationToken cancellation) {
            var ip = IPAddress.Parse(address.Host);
            var allowed = RoomAddress.Guest(address.GetLeftPart(UriPartial.Authority));
            if ((!Program.Test || !IPAddress.IsLoopback(ip)) && (allowed == null || allowed.Plain))
                throw new InvalidDataException("请输入主机显示的局域网 HTTPS 地址。");
            using var limit = CancellationTokenSource.CreateLinkedTokenSource(cancellation);
            limit.CancelAfter(9000);
            using var client = new TcpClient(AddressFamily.InterNetwork);
            using var cancel = limit.Token.Register(client.Close);
            HostCertificate candidate = null;
            bool inspected = false;
            try {
                await client.ConnectAsync(ip, address.Port);
                using var tls = new SslStream(client.GetStream(), false, (_, remote, chain, errors) => {
                    inspected = true;
                    if (remote == null || chain == null) return false;
                    using var leaf = new X509Certificate2(remote);
                    var flags = X509ChainStatusFlags.NoError;
                    foreach (var item in chain.ChainStatus) flags |= item.Status;
                    candidate = Inspect(leaf, ip, errors, flags);
                    // Unknown chains can only be considered later, by the explicit
                    // trust prompt. They are never accepted on the probe socket.
                    return candidate?.SystemTrusted == true;
                });
                await tls.AuthenticateAsClientAsync(address.Host, new X509CertificateCollection(), SslProtocols.Tls12, false);
            } catch (AuthenticationException) when (inspected && candidate?.SystemTrusted != true) {
                // Expected rejection for a private CA not installed in Windows.
            } catch (Exception ex) when (ex is SocketException || ex is IOException ||
                ex is AuthenticationException || ex is ObjectDisposedException) {
                cancellation.ThrowIfCancellationRequested();
                throw new InvalidDataException("连接 HTTPS 主机失败。请核对网络、端口和主机证书。");
            }
            cancellation.ThrowIfCancellationRequested();
            if (candidate == null)
                throw new InvalidDataException("主机证书无效。请核对有效期、系统时间、服务器用途和证书中的 IP 地址。");
            return candidate;
        }
    }

    // ProtectedData defaults are user-bound. Origin-specific entropy and the
    // bound fingerprint prevent one server's credential from going to another.
    sealed class HostTrust {
        internal readonly string Origin;
        readonly byte[] entropy;
        readonly string location;
        internal string PreferencePath => location + ".ui.dat";
        internal string Pin { get; private set; }
        internal string Value { get; private set; } = "";
        internal string PageOrigin { get; private set; }
        internal long Until { get; private set; }
        internal HostTrust(string origin) {
            Origin = origin;
            entropy = Encoding.UTF8.GetBytes("Nearcast/HTTPS/1/" + origin);
            var folder = Directory.CreateDirectory(Path.Combine(Program.Home, "TrustedHosts"));
            if ((folder.Attributes & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException("主机信任目录必须位于本机。");
            location = Path.Combine(folder.FullName, HostCertificate.Digest(entropy) + ".dat");
        }
        internal FileStream Lease() {
            // Prevent a second instance from overwriting or clearing an
            // active connection's certificate or persistent authorization.
            try {
                var path = location + ".lock";
                if (File.Exists(path) && (File.GetAttributes(path) & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException();
                return new FileStream(path, FileMode.OpenOrCreate, FileAccess.ReadWrite, FileShare.None, 1, FileOptions.DeleteOnClose);
            } catch (IOException) {
                throw new InvalidDataException("此电脑已在连接该主机。请先在另一个窗口断开。");
            }
        }
        internal void Load() {
            if (!File.Exists(location)) return;
            try {
                var file = new FileInfo(location);
                if ((file.Attributes & FileAttributes.ReparsePoint) != 0 || file.Length > 16384) throw new InvalidDataException();
                var data = ProtectedData.Unprotect(File.ReadAllBytes(location), entropy, DataProtectionScope.CurrentUser);
                var row = Messages.Read(Encoding.UTF8.GetString(data));
                if (row == null || row.Text("origin") != Origin ||
                    !Regex.IsMatch(row.Text("pin") ?? "", @"\A[A-F0-9]{64}\z") ||
                    !Valid(row.Text("value"), row.Long("until"))) throw new InvalidDataException();
                Pin = row.Text("pin");
                PageOrigin = row.Text("page");
                if (!string.IsNullOrEmpty(PageOrigin)) RoomAddress.Proxied(PageOrigin, "");
                Until = row.Long("until");
                if (Until > 0 && Until <= Clock.Milliseconds) Save(Pin, "", 0);
                else Value = row.Text("value");
            } catch (Exception ex) when (ex is IOException || ex is CryptographicException || ex is InvalidDataException) {
                throw new InvalidDataException("无法验证此地址的信任记录。请核对主机后清除旧记录，再重新连接。");
            }
        }
        static bool Valid(string value, long until) => until >= 0 &&
            (value == "" || Regex.IsMatch(value ?? "", @"\A[A-Za-z0-9_-]{43}\z"));
        internal void Save(string pin, string value, long until, string page = null) {
            if ((Pin != null && Pin != pin) || !Valid(value, until) || !Regex.IsMatch(pin ?? "", @"\A[A-F0-9]{64}\z"))
                throw new InvalidDataException("主机记录格式不正确。");
            page ??= PageOrigin;
            var data = Encoding.UTF8.GetBytes(Messages.Json(new { origin = Origin, pin, value, until, page }));
            var protectedData = ProtectedData.Protect(data, entropy, DataProtectionScope.CurrentUser);
            var temp = location + "." + Guid.NewGuid().ToString("N");
            try {
                using (var stream = new FileStream(temp, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                    stream.Write(protectedData, 0, protectedData.Length);
                if (File.Exists(location)) File.Replace(temp, location, null);
                else File.Move(temp, location);
            } finally { if (File.Exists(temp)) File.Delete(temp); }
            Pin = pin;
            PageOrigin = page;
            Value = value;
            Until = until;
        }
        internal bool Clear() {
            using var lease = Lease();
            if (!File.Exists(location)) return false;
            if ((File.GetAttributes(location) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
            if (File.Exists(PreferencePath)) {
                if ((File.GetAttributes(PreferencePath) & FileAttributes.ReparsePoint) != 0) throw new InvalidDataException();
                File.Delete(PreferencePath);
            }
            File.Delete(location);
            Pin = null;
            PageOrigin = null;
            Value = "";
            Until = 0;
            return true;
        }
    }
}
