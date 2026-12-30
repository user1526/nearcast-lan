// One loopback-only test NAS, anonymous unless testing a disposable DAV login.
// All hrefs and DLNA resources are relative. No SSDP, multicast, proxy, redirects or disk paths.
import assert from 'node:assert/strict'
import { once } from 'node:events'
import { createServer } from 'node:http'

const type = 'urn:schemas-upnp-org:service:ContentDirectory:1'
const descriptor = `<?xml version="1.0" encoding="utf-8"?>
  <root xmlns="urn:schemas-upnp-org:device-1-0">
    <device><deviceType>urn:schemas-upnp-org:device:MediaServer:1</deviceType>
      <friendlyName>Nearcast QA</friendlyName><serviceList>
        <service><serviceType>${type}</serviceType><controlURL>/browse</controlURL></service>
      </serviceList>
    </device>
  </root>`

function browse(child, file) {
  const entry = child
    ? `<item id="qa-film" parentID="qa" restricted="1"><dc:title>${file}</dc:title>
         <upnp:class>object.item.videoItem</upnp:class>
         <res protocolInfo="http-get:*:video/mp4:*">/media/${file}</res></item>`
    : `<container id="qa" parentID="0" restricted="1"><dc:title>QA DLNA</dc:title>
         <upnp:class>object.container</upnp:class></container>`
  const didl = `<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/"
     xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">
     ${entry}</DIDL-Lite>`
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
  return `<?xml version="1.0" encoding="utf-8"?>
    <s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/"><s:Body>
      <u:BrowseResponse xmlns:u="${type}"><Result>${didl}</Result>
        <NumberReturned>1</NumberReturned><TotalMatches>1</TotalMatches><UpdateID>1</UpdateID>
      </u:BrowseResponse>
    </s:Body></s:Envelope>`
}

function dav(child, file) {
  const dir = child ? '/dav/videos/' : '/dav/'
  const entry = (path, title, folder) => `
    <d:response><d:href>${path}</d:href><d:propstat><d:prop>
      <d:displayname>${title}</d:displayname>
      <d:resourcetype>${folder ? '<d:collection/>' : ''}</d:resourcetype>
      ${folder ? '' : '<d:getcontenttype>video/mp4</d:getcontenttype>'}
    </d:prop><d:status>HTTP/1.1 200 OK</d:status></d:propstat></d:response>`
  return `<?xml version="1.0" encoding="utf-8"?>
    <d:multistatus xmlns:d="DAV:">
      ${entry(dir, 'Self', true)}
      ${child ? entry(dir + file, file, false) : entry('/dav/videos/', 'QA DAV', true)}
    </d:multistatus>`
}

export async function directoryNas(bytes, file, davLogin = null) {
  assert.match(file, /^qa[0-9a-f]{8}\.mp4$/)
  assert.ok(bytes.length > 524288)
  const log = {
    dav: { operations: [], ranges: [] },
    dlna: { operations: [], ranges: [] },
  }
  const tag = '"qa-video"'
  let fault
  const server = createServer(async (req, res) => {
    try {
      const xml = (status, body) =>
        res
          .writeHead(status, {
            'Content-Type': 'text/xml; charset=utf-8',
            'Content-Length': Buffer.byteLength(body),
          })
          .end(body)
      const listing = req.method === 'PROPFIND' && ['/dav/', '/dav/videos/'].includes(req.url)
      const mode =
        req.url === '/dav/videos/' + file ? 'dav' : req.url === '/media/' + file ? 'dlna' : null
      if (davLogin) {
        const reading = req.method === 'GET' && mode === 'dav'
        assert.ok(listing || reading, '登录测试只允许访问本次 WebDAV 目录和影片')
        assert.ok(!req.headers.cookie && !req.headers['x-nearcast'], '模拟 NAS 收到房间请求头')
        // Compare in place so neither the request nor the expected header appears in errors or logs.
        if (
          req.headers.authorization !==
          'Basic ' + Buffer.from(davLogin.user + ':' + davLogin.password).toString('base64')
        ) {
          fault ??= Error(
            listing ? '目录请求缺少正确的临时 Basic 登录' : '影片分段未沿用临时 Basic 登录',
          )
          return res.writeHead(401, { 'WWW-Authenticate': 'Basic realm="QA"' }).end()
        }
        if (reading) assert.equal(log.dav.operations.length, 2, '浏览完成前开始读取影片')
      } else {
        assert.ok(
          !req.headers.cookie && !req.headers.authorization && !req.headers['x-nearcast'],
          '匿名 NAS 收到意外凭证或房间请求头',
        )
      }
      let body = ''
      for await (const chunk of req) {
        assert.ok(body.length + chunk.length < 8192)
        body += chunk
      }
      if (listing) {
        assert.equal(req.headers.depth, '1')
        assert.ok(
          body.includes('propfind') && body.includes('resourcetype') && body.includes('getcontenttype'),
        )
        const child = req.url === '/dav/videos/'
        log.dav.operations.push(child ? 'PROPFIND videos' : 'PROPFIND root')
        return xml(207, dav(child, file))
      }
      if (req.method === 'GET' && req.url === '/root.xml') {
        log.dlna.operations.push('GET descriptor')
        return xml(200, descriptor)
      }
      if (req.method === 'POST' && req.url === '/browse') {
        assert.ok(req.headers.soapaction === '"' + type + '#Browse"')
        assert.ok(body.includes('<BrowseFlag>BrowseDirectChildren</BrowseFlag>'))
        assert.ok(body.includes('<StartingIndex>0</StartingIndex>'))
        const object = /<ObjectID>(0|qa)<\/ObjectID>/.exec(body)?.[1]
        assert.ok(object)
        log.dlna.operations.push('Browse ' + object)
        return xml(200, browse(object === 'qa', file))
      }
      assert.ok(mode && req.method === 'GET', '模拟 NAS 收到非预期请求')
      const match = /^bytes=(\d+)-(\d+)$/.exec(req.headers.range ?? '')
      assert.ok(match, '必须通过 Range 读取影片')
      const start = Number(match[1]),
        end = Math.min(Number(match[2]), bytes.length - 1)
      assert.ok(start <= end && end - start < 262144)
      if (start > 0) assert.ok(req.headers['if-range'] === tag, '分段读取未核对 ETag')
      log[mode].ranges.push([start, end])
      res
        .writeHead(206, {
          'Content-Type': 'video/mp4',
          'Accept-Ranges': 'bytes',
          ETag: tag,
          'Content-Length': end - start + 1,
          'Content-Range': 'bytes ' + start + '-' + end + '/' + bytes.length,
        })
        .end(bytes.subarray(start, end + 1))
    } catch (error) {
      fault ??= error
      res.writeHead(400).end()
    }
  })
  // Leave time to inspect and click the next row on a slow software-rendered AVD.
  server.keepAliveTimeout = 30000
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = 'http://10.0.2.2:' + server.address().port
  return {
    dav: origin + '/dav/',
    dlna: origin + '/root.xml',
    check() {
      if (fault) throw fault
    },
    verify(mode) {
      this.check()
      const { operations, ranges } = log[mode]
      assert.deepEqual(
        operations,
        mode === 'dav'
          ? ['PROPFIND root', 'PROPFIND videos']
          : ['GET descriptor', 'Browse 0', 'Browse qa'],
      )
      assert.equal(ranges[0]?.[0], 0)
      const tail = ranges.find(([start]) => start > ranges[0][1])
      assert.equal(tail?.[1], bytes.length - 1)
      return { operations, requests206: ranges.length }
    },
    async close() {
      const done = once(server, 'close')
      server.close()
      server.closeAllConnections()
      await done
    },
  }
}
