import { execFile } from 'node:child_process'
import { generateKeyPair, X509Certificate } from 'node:crypto'
import { isAbsolute, join } from 'node:path'
import { promisify } from 'node:util'

// Use the built-in .NET certificate API without importing anything into a
// certificate store. Only the public key and addresses cross the process boundary.
const issue = `
using namespace System.Security.Cryptography
using namespace System.Security.Cryptography.X509Certificates
$ErrorActionPreference = 'Stop'
$issuer = [RSACng]::new(3072)
$publicKey = [RSACng]::new()
try {
  $parameters = [RSAParameters]::new()
  $parameters.Modulus = [Convert]::FromBase64String($env:NEARCAST_MODULUS)
  $parameters.Exponent = [Convert]::FromBase64String($env:NEARCAST_EXPONENT)
  $publicKey.ImportParameters($parameters)
  $hash = [HashAlgorithmName]::SHA256
  $pad = [RSASignaturePadding]::Pkcs1
  $now = [DateTimeOffset]::UtcNow
  $from = $now.AddMinutes(-1)
  $ca = [CertificateRequest]::new('CN=Nearcast LAN ' + $env:NEARCAST_SERIAL, $issuer, $hash, $pad)
  $ca.CertificateExtensions.Add([X509BasicConstraintsExtension]::new($true, $true, 0, $true))
  $ca.CertificateExtensions.Add([X509KeyUsageExtension]::new([X509KeyUsageFlags]'KeyCertSign, CrlSign', $true))
  $ca.CertificateExtensions.Add([X509SubjectKeyIdentifierExtension]::new($ca.PublicKey, $false))
  $root = $ca.CreateSelfSigned($from, $now.AddDays(365))
  $req = [CertificateRequest]::new('CN=Nearcast host ' + $env:NEARCAST_SERIAL, $publicKey, $hash, $pad)
  $req.CertificateExtensions.Add([X509BasicConstraintsExtension]::new($false, $false, 0, $true))
  $req.CertificateExtensions.Add([X509KeyUsageExtension]::new([X509KeyUsageFlags]'DigitalSignature, KeyEncipherment', $true))
  $uses = [OidCollection]::new()
  [void]$uses.Add([Oid]::new('1.3.6.1.5.5.7.3.1'))
  $req.CertificateExtensions.Add([X509EnhancedKeyUsageExtension]::new($uses, $false))
  $req.CertificateExtensions.Add([X509SubjectKeyIdentifierExtension]::new($req.PublicKey, $false))
  $names = [SubjectAlternativeNameBuilder]::new()
  $names.AddDnsName('localhost')
  foreach ($ip in $env:NEARCAST_ADDRESSES.Split(',')) {
    $names.AddIpAddress([System.Net.IPAddress]::Parse($ip))
  }
  $req.CertificateExtensions.Add($names.Build())
  $serial = [Text.Encoding]::ASCII.GetBytes($env:NEARCAST_SERIAL)
  $leaf = $req.Create($root, $from, $now.AddDays(360), $serial)
  [Convert]::ToBase64String($leaf.RawData)
  [Convert]::ToBase64String($root.RawData)
} finally {
  if ($leaf) { $leaf.Dispose() }
  if ($root) { $root.Dispose() }
  $publicKey.Dispose()
  $issuer.Dispose()
}
`

export async function issueWindowsIdentity(ips: string[], serial: string) {
  const windows = process.env.SystemRoot
  if (!windows || !isAbsolute(windows)) throw new Error('找不到 Windows 系统目录')
  const shell = join(windows, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')
  const pair = await promisify(generateKeyPair)('rsa', { modulusLength: 2048 })
  const { n, e } = pair.publicKey.export({ format: 'jwk' })
  const { stdout } = await promisify(execFile)(
    shell,
    ['-NoProfile', '-NonInteractive', '-Command', issue],
    {
      windowsHide: true,
      timeout: 30_000,
      env: {
        ...process.env,
        NEARCAST_SERIAL: serial,
        NEARCAST_ADDRESSES: ips.join(','),
        NEARCAST_MODULUS: Buffer.from(n!, 'base64url').toString('base64'),
        NEARCAST_EXPONENT: Buffer.from(e!, 'base64url').toString('base64'),
      },
    },
  )
  const [leaf, root] = stdout.trim().split(/\s+/)
  return {
    key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
    cert: new X509Certificate(Buffer.from(leaf!, 'base64')).toString(),
    ca: new X509Certificate(Buffer.from(root!, 'base64')).toString(),
  }
}
