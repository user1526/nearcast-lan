using System;
using System.Diagnostics;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Security.Cryptography;
using System.Windows.Forms;

namespace Nearcast {
    // This file is compiled separately. Only files from the embedded, allowlisted
    // archive are unpacked. User settings and host keys live outside the cache.
    static class Portable {
        [STAThread]
        static int Main(string[] args) {
            bool test = args.Length == 1 && args[0] == "--self-test";
            try {
                string home = test ? Path.Combine(Environment.CurrentDirectory, "Portable-test-" + Guid.NewGuid().ToString("N"))
                    : Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Nearcast", "Runtime");
                Directory.CreateDirectory(home);
                string installed;
                using var embedded = Assembly.GetExecutingAssembly().GetManifestResourceStream("portable.zip");
                using var sha = SHA256.Create();
                installed = Path.Combine(home, BitConverter.ToString(sha.ComputeHash(embedded)).Replace("-", "").Substring(0, 24));
                embedded.Position = 0;
                using var zip = new ZipArchive(embedded, ZipArchiveMode.Read);
                if (!Directory.Exists(installed)) {
                    string stage = Path.Combine(home, Guid.NewGuid().ToString("N"));
                    Directory.CreateDirectory(stage);
                    foreach (var entry in zip.Entries) entry.ExtractToFile(FilePath(stage, entry));
                    try { Directory.Move(stage, installed); }
                    catch (IOException) when (Directory.Exists(installed)) {
                        // Another instance won the installation race.
                        foreach (var entry in zip.Entries) File.Delete(FilePath(stage, entry));
                        Directory.Delete(stage);
                    }
                }
                Verify(installed, zip);
                var start = new ProcessStartInfo {
                    FileName = Path.Combine(installed, "Nearcast.exe"),
                    Arguments = test ? "--self-test" : (args.Length == 1 && args[0] == "--diagnostics" ? "--diagnostics" : ""),
                    WorkingDirectory = test ? Environment.CurrentDirectory : installed,
                    UseShellExecute = false,
                    CreateNoWindow = true
                };
                using var app = Process.Start(start);
                if (!test) return 0;
                app.WaitForExit();
                return app.ExitCode;
            } catch (Exception ex) {
                if (!test) MessageBox.Show("无法展开或验证邻享运行文件。请确认本机有足够空间，或完整解压便携 ZIP 后运行其中的 Nearcast.exe。\n\n" + ex.Message,
                    "邻享 Nearcast", MessageBoxButtons.OK, MessageBoxIcon.Error);
                return 1;
            }
        }
        static string FilePath(string directory, ZipArchiveEntry entry) {
            if (entry.Name.Length == 0 || entry.Name.IndexOfAny(Path.GetInvalidFileNameChars()) >= 0 ||
                entry.Name == "." || entry.Name == ".." || entry.FullName != "Nearcast/" + entry.Name)
                throw new InvalidDataException("便携运行文件不完整。");
            return Path.Combine(directory, entry.Name);
        }
        static void Verify(string directory, ZipArchive zip) {
            if ((File.GetAttributes(directory) & FileAttributes.ReparsePoint) != 0 ||
                Directory.GetFileSystemEntries(directory).Length != zip.Entries.Count)
                throw new InvalidDataException("缓存目录有变动，请使用便携 ZIP。");
            using var sha = SHA256.Create();
            foreach (var entry in zip.Entries) {
                var file = new FileInfo(FilePath(directory, entry));
                if (!file.Exists || file.Length != entry.Length || (file.Attributes & FileAttributes.ReparsePoint) != 0)
                    throw new InvalidDataException("缺少运行文件，或文件有变动。");
                using var source = entry.Open();
                using var target = file.OpenRead();
                if (BitConverter.ToString(sha.ComputeHash(source)) != BitConverter.ToString(sha.ComputeHash(target)))
                    throw new InvalidDataException("运行文件校验失败。");
            }
        }
    }
}
