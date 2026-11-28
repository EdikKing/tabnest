import { createServer } from 'node:http'

const host = '127.0.0.1'
const port = 4178
const server = createServer((request, response) => {
  const match = /^\/m0\/([a-z0-9-]+)$/.exec(request.url ?? '')
  if (!match) {
    response.writeHead(404).end()
    return
  }

  const page = match[1]
  response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
  response.end(`<!doctype html>
<html lang="zh-CN">
  <meta charset="utf-8">
  <title>TabNest M0 · ${page}</title>
  <h1>TabNest M0 · ${page}</h1>
  <button type="button" onclick="this.textContent = '已点击'">记录页内点击</button>
</html>`)
})

server.listen(port, host, () => console.log(`TabNest M0 fixtures: http://${host}:${port}/m0/a`))
