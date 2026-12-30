// The desktop host owns the write end of stdin. Closing it follows the
// standard host shutdown path, including file-store and WebSocket cleanup.
let closing = false
function stop() {
  if (closing) return
  closing = true
  process.stdin.destroy()
  if (process.listenerCount('SIGINT') > 0) process.emit('SIGINT')
  else process.exit(0)
}
process.stdin.once('data', stop)
process.stdin.once('end', stop)
process.stdin.once('error', stop)
process.stdin.resume()
process.stdin.unref?.()
