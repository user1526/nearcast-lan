import { execFile } from 'node:child_process'
import { X509Certificate, createPrivateKey, randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { lanIPs, privateV4 } from './transport.ts'
import { issueWindowsIdentity } from './windows-tls.ts'

const run = promisify(execFile)

export interface LocalIdentity {
  key: Buffer
  cert: Buffer
  root: Buffer
  fingerprint: string
}

async function readIdentity(path: string, ips: string[]): Promise<LocalIdentity> {
  const value = JSON.parse(await readFile(path, 'utf8'))
  const key = Buffer.from(value.key)
  const cert = Buffer.from(value.cert)
  const ca = new X509Certificate(value.ca)
  const leaf = new X509Certificate(cert)
  const expires = Date.now() + 86_400_000
  if (
    !ca.ca ||
    leaf.ca ||
    !leaf.checkHost('localhost') ||
    !leaf.checkIssued(ca) ||
    Date.parse(ca.validFrom) > Date.now() ||
    Date.parse(leaf.validFrom) > Date.now() ||
    !ca.verify(ca.publicKey) ||
    !leaf.verify(ca.publicKey) ||
    !leaf.checkPrivateKey(createPrivateKey(key)) ||
    Date.parse(leaf.validTo) < expires ||
    Date.parse(ca.validTo) < expires ||
    ips.some((ip) => !leaf.checkIP(ip))
  )
    throw new Error('证书已过期或局域网地址已变化')
  return { key, cert, root: ca.raw, fingerprint: ca.fingerprint256 }
}

/**
 * Explicit opt-in, no keychain or device changes. Generate a one-use private CA,
 * sign the current IPs and discard the CA signing key. Only the TLS key persists.
 */
export async function localIdentity(directory: string, addresses = lanIPs()): Promise<LocalIdentity> {
  const ips = ['127.0.0.1', ...new Set(addresses.filter(privateV4))]
  await mkdir(directory, { recursive: true, mode: 0o700 })
  if (!(await lstat(directory)).isDirectory()) throw new Error('请使用本机专用的证书目录')
  await chmod(directory, 0o700)
  const path = join(directory, 'identity.json')
  try {
    if ((await lstat(path)).isFile()) {
      await chmod(path, 0o600)
      return await readIdentity(path, ips)
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EACCES') throw error
  }
  const temp = await mkdtemp(join(directory, 'issue-'))
  const openssl = async (...args: string[]) =>
    run('openssl', args, { cwd: temp, timeout: 30_000, windowsHide: true })
  const serial = randomBytes(8).toString('hex')
  const issueOpenSSL = async () => {
    const name = 'Nearcast LAN ' + serial
    await writeFile(
      join(temp, 'cert.cnf'),
      [
        '[req]',
        'prompt = no',
        'distinguished_name = dn',
        '[dn]',
        'CN = ' + name,
        '[root]',
        'basicConstraints = critical,CA:true,pathlen:0',
        'keyUsage = critical,keyCertSign,cRLSign',
        'subjectKeyIdentifier = hash',
        '[leaf]',
        'basicConstraints = critical,CA:false',
        'keyUsage = critical,digitalSignature,keyEncipherment',
        'extendedKeyUsage = serverAuth',
        'subjectKeyIdentifier = hash',
        'authorityKeyIdentifier = keyid',
        'subjectAltName = DNS:localhost,' + ips.map((ip) => 'IP:' + ip).join(','),
      ].join('\n') + '\n',
    )
    await openssl(
      'req',
      '-x509',
      '-newkey',
      'rsa:3072',
      '-nodes',
      '-sha256',
      '-days',
      '365',
      '-config',
      'cert.cnf',
      '-extensions',
      'root',
      '-keyout',
      'sign.key',
      '-out',
      'root.pem',
    )
    await openssl(
      'req',
      '-new',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-sha256',
      '-config',
      'cert.cnf',
      '-subj',
      '/CN=Nearcast host ' + serial,
      '-keyout',
      'server.key',
      '-out',
      'leaf.csr',
    )
    await openssl(
      'x509',
      '-req',
      '-sha256',
      '-in',
      'leaf.csr',
      '-CA',
      'root.pem',
      '-CAkey',
      'sign.key',
      '-set_serial',
      '0x01' + serial,
      '-days',
      '360',
      '-extfile',
      'cert.cnf',
      '-extensions',
      'leaf',
      '-out',
      'server.pem',
    )
    await rm(join(temp, 'sign.key'))
    const [key, cert, ca] = await Promise.all(
      ['server.key', 'server.pem', 'root.pem'].map((file) => readFile(join(temp, file), 'utf8')),
    )
    return { key, cert, ca }
  }
  try {
    const material = await issueOpenSSL().catch((error: NodeJS.ErrnoException) => {
      if (process.platform === 'win32' && error.code === 'ENOENT' && error.syscall === 'spawn openssl')
        return issueWindowsIdentity(ips, serial)
      throw error
    })
    const next = join(temp, 'next.json')
    await writeFile(next, JSON.stringify(material), { mode: 0o600 })
    const identity = await readIdentity(next, ips)
    await rename(next, path)
    return identity
  } catch (error) {
    if (process.platform === 'win32')
      throw new Error(
        '生成本机证书失败。请检查 Windows PowerShell 和 .NET Framework、OpenSSL 或 .local 目录权限。也可指定现有 TLS 证书。',
        { cause: error },
      )
    if ((error as NodeJS.ErrnoException).code === 'ENOENT')
      throw new Error(
        '本机 HTTPS 模式需要 OpenSSL。也可用 NEARCAST_TLS_KEY 和 NEARCAST_TLS_CERT 指定证书。',
      )
    throw new Error('生成本机证书失败。请检查 OpenSSL 是否可用及 .local 目录权限。', { cause: error })
  } finally {
    await rm(temp, { force: true, recursive: true })
  }
}
