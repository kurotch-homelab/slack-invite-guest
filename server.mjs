import { createServer } from 'node:http'
import { readFileSync } from 'node:fs'
import { authentic, invite, parseCommand, slackClient, validatePolicy } from './invite.mjs'

const denied = '招待条件を確認できませんでした。対象者とチャンネルを管理者に確認してください。'
const ephemeral = text => JSON.stringify({ response_type: 'ephemeral', text })

export function commandServer({ secret, policy, slack, request = fetch }) {
  if (!secret) throw new Error('Missing SLACK_SIGNING_SECRET')
  validatePolicy(policy)
  const seen = new Map()
  async function processJob(job) {
    let message
    try {
      message = await invite(job, policy, slack) ? 'ゲストを招待しました。' : denied
    } catch {
      message = '照会または招待の結果を確認できませんでした。チャンネルの参加者を確認してください。'
    }
    const response = await request(job.responseUrl, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: ephemeral(message),
      redirect: 'error', signal: AbortSignal.timeout(5000)
    })
    if (!response.ok) throw new Error('Notification failed')
  }
  return createServer(async (req, res) => {
    const finish = (status, body = '') => {
      res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
      res.end(body)
    }
    if (req.url !== '/slack/commands' || req.method !== 'POST') return finish(404)
    if (req.headers['content-type']?.split(';')[0] !== 'application/x-www-form-urlencoded') return finish(415)
    const chunks = []
    let size = 0
    try {
      for await (const chunk of req) {
        size += chunk.length
        if (size > 65536) return finish(413)
        chunks.push(chunk)
      }
      const raw = Buffer.concat(chunks)
      const timestamp = req.headers['x-slack-request-timestamp']
      const signature = req.headers['x-slack-signature']
      const now = Date.now()
      if (!authentic(raw, timestamp, signature, secret, now)) return finish(401)
      const job = parseCommand(raw, policy)
      if (!job) return finish(200, ephemeral(denied))
      for (const [key, expiry] of seen) if (expiry < now) seen.delete(key)
      if (seen.has(signature)) return finish(200)
      seen.set(signature, (Number(timestamp) + 300) * 1000)
      finish(200, ephemeral('受付しました。招待条件を確認します。'))
      void processJob(job).catch(() => console.error('Slack result notification failed'))
    } catch {
      if (!res.headersSent) finish(400)
    }
  })
}

if (import.meta.main) {
  const policy = JSON.parse(readFileSync(process.env.POLICY_FILE || 'policy.json', 'utf8').replace(/^\uFEFF/, ''))
  commandServer({
    secret: process.env.SLACK_SIGNING_SECRET, policy,
    slack: slackClient(process.env.SLACK_BOT_TOKEN, process.env.SLACK_ADMIN_TOKEN)
  }).listen(Number(process.env.PORT || 3000), '127.0.0.1')
}
