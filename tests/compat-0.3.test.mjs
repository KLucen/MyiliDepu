// DSH 0.3.0 准入迁移（2026-12-14 适配）
//   v0.2.2-rc.2 起 Connection 移除了 `requestRejection`：准入搬到 WebServer，
//   路由注册声明 `auth: 'required'`（默认），准入后的 PeerScope 作为 handler 第三参传入。
//   旧代码在 0.3.0 里会走 "栅栏不可用 → fail-closed 503" 分支 → 设置页所有接口都挂。
//   这里守三件事：
//     ① 每条路由都显式声明 auth:'required'（管理接口只认主人）
//     ② 0.3.0 形态（没有 connection 服务）下，owner Peer 能正常读写
//     ③ 非 owner Peer → 403；既没有 Peer 也没有旧栅栏 → 503（fail-closed，不静默放行）
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import assert from 'node:assert/strict'
import {test, after} from 'node:test'
import {Readable} from 'node:stream'

// 配置隔离：必须在 import lib/index.js **之前**设 —— paths.mjs 在模块加载时就定了 DSH_HOME ✓
const BOX = fs.mkdtempSync(path.join(os.tmpdir(), 'myilidepu-compat03-'))
process.env.DSH_HOME = path.join(BOX, 'dsh')
fs.mkdirSync(process.env.DSH_HOME, {recursive: true})

// 调度器会在 apply() 里起定时器；测试里把定时器打桩，避免进程挂住 ✓
const fakeHandle = () => ({unref() {}, ref() {}})
globalThis.setInterval = fakeHandle
globalThis.setTimeout = fakeHandle
globalThis.clearInterval = () => {}
globalThis.clearTimeout = () => {}

const registered = []
const routes = new Map()
const {default: plugin} = await import('../lib/index.js')

// 0.3.0 形态：**没有** connection 服务（也没有 requestRejection）——
//   身份完全由 WebServer 准入后的 Peer 传进来 ✓
plugin.apply({
  get: () => null,
  webServer: {
    register(r) {
      registered.push(r)
      routes.set(r.path, r.handler)
      return () => {}
    },
  },
  effect: () => {},
})

after(() => fs.rmSync(BOX, {recursive: true, force: true}))

async function call(p, {peer = undefined, method = 'GET', body = {}} = {}) {
  const pathname = p.split('?')[0]
  const handler = routes.get(pathname)
  assert.ok(handler, `路由没注册：${pathname}`)
  const req = Readable.from([Buffer.from(JSON.stringify(body))])
  req.method = method
  req.headers = {host: '127.0.0.1:1234'}
  req.url = p
  const out = {status: 200, text: ''}
  const res = {
    statusCode: 200,
    writeHead(code) { this.statusCode = code },
    end(text) { out.status = this.statusCode; out.text = text == null ? '' : String(text) },
  }
  await handler(req, res, peer)
  let data = null
  try { data = JSON.parse(out.text) } catch {}
  return {status: out.status, data, text: out.text}
}

const OWNER = {id: 'peer-owner', principal: {kind: 'owner'}, interactions: 'answer'}

test('0.3.0：所有路由都显式声明 auth:required（含 /dsh-myilidepu 别名）', () => {
  assert.ok(registered.length > 0, '一条路由都没注册？')
  for (const r of registered) {
    assert.equal(r.auth, 'required', `${r.path} 没声明 auth:required`)
    assert.equal(typeof r.handler, 'function', `${r.path} handler 不是函数`)
  }
})

test('0.3.0：owner Peer 能读设置（不依赖已移除的 connection 服务）', async () => {
  const r = await call('/dsh-bili/api/settings', {peer: OWNER})
  assert.equal(r.status, 200)
  assert.equal(r.data.ok, true)
})

test('0.3.0：非 owner Peer 一律 403', async () => {
  const r = await call('/dsh-bili/api/settings', {peer: {id: 'p2', principal: {kind: 'user'}}})
  assert.equal(r.status, 403)
  assert.match(r.data.error, /主人|owner/)
})

test('0.3.0：既没有 Peer 也没有旧栅栏 → fail-closed 503（绝不静默放行）', async () => {
  const r = await call('/dsh-bili/api/settings')
  assert.equal(r.status, 503)
  assert.match(r.data.error, /准入栅栏/)
})

test('0.3.0：非回环 Host 一律 403（保留原来的兜底）', async () => {
  const pathname = '/dsh-bili/api/settings'
  const handler = routes.get(pathname)
  const req = Readable.from([])
  req.method = 'GET'
  req.headers = {host: '192.168.1.9:1234'}
  const out = {status: 200}
  const res = {statusCode: 200, writeHead(c) { this.statusCode = c }, end(t) { out.status = this.statusCode }}
  await handler(req, res, OWNER)
  assert.equal(out.status, 403)
})
