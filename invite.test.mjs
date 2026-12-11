import test from 'node:test'
import assert from 'node:assert/strict'
import { createHmac } from 'node:crypto'
import { once } from 'node:events'
import { authentic, invite, parseCommand, slackClient, validatePolicy } from './invite.mjs'
import { commandServer } from './server.mjs'

const policy = { enterpriseId: 'E1', teamId: 'T1', guests: { UG: { actorIds: ['UA'], groupIds: ['S1'] } } }
const job = { actor: 'UA', guest: 'UG', channel: 'C1' }
function fixture(channelId = 'C1') {
  const human = { team_id: 'T1', deleted: false, is_bot: false, is_app_user: false, is_ultra_restricted: false }
  const users = { UA: { ...human, id: 'UA', is_restricted: false }, UG: { ...human, id: 'UG', is_restricted: true } }
  const channel = { id: channelId, context_team_id: 'T1', is_channel: true, is_ext_shared: false, is_pending_ext_shared: false,
    is_private: false, is_archived: false, is_im: false, is_mpim: false }
  const members = ['UA']
  const calls = []
  const slack = slackClient('xoxb-test', 'xoxp-test', async (url, options) => {
    const method = url.pathname.split('/').pop()
    calls.push(method)
    let result
    if (method === 'admin.conversations.invite') {
      assert.equal(options.headers.Authorization, 'Bearer xoxp-test')
      assert.deepEqual(JSON.parse(options.body), { channel_id: channelId, user_ids: ['UG'] })
      result = {}
    } else {
      assert.equal(options.headers.Authorization, 'Bearer xoxb-test')
      if (method === 'users.info') result = { user: users[url.searchParams.get('user')] }
      else if (method === 'conversations.info') {
        assert.equal(url.searchParams.get('channel'), channelId)
        result = { channel }
      }
      else if (method === 'usergroups.users.list') result = { users: [...members] }
      else assert.fail('Unexpected method')
    }
    return Response.json({ ok: true, ...result })
  })
  return { users, channel, calls, slack, members }
}

const groupPolicy = structuredClone(policy)
groupPolicy.guests.UG.actorIds = []
test('current group membership grants access and revocation takes effect immediately', async () => {
  const f = fixture()
  assert.equal(await invite(job, groupPolicy, f.slack), true)
  f.members.length = 0
  assert.equal(await invite(job, groupPolicy, f.slack), false)
  assert.equal(f.calls.filter(m => m === 'admin.conversations.invite').length, 1)
})
for (const [object, changes] of [
  ['actor', { deleted: true }], ['actor', { is_bot: true }], ['actor', { is_restricted: true }],
  ['actor', { team_id: 'T2' }], ['guest', { id: 'UX' }], ['guest', { is_restricted: false }],
  ['guest', { is_ultra_restricted: true }], ['guest', { is_app_user: true }], ['guest', { deleted: true }],
  ['guest', { is_stranger: true }], ['guest', { is_invited_user: true }],
  ['guest', { enterprise_user: { enterprise_id: 'E1', teams: ['T2'] } }],
  ['channel', { is_channel: false }], ['channel', { id: 'C2' }], ['channel', { is_ext_shared: true }],
  ['channel', { is_pending_ext_shared: true }], ['channel', { is_private: true }], ['channel', { is_archived: true }],
  ['channel', { context_team_id: 'T2' }], ['channel', { is_ext_shared: undefined }]
]) {
  test('denies ' + object + ' with changed ' + Object.keys(changes), async () => {
    const f = fixture()
    Object.assign({ actor: f.users.UA, guest: f.users.UG, channel: f.channel }[object], changes)
    assert.equal(await invite(job, policy, f.slack), false)
    assert.ok(!f.calls.includes('admin.conversations.invite'))
  })
}
for (const method of ['users.info', 'conversations.info', 'usergroups.users.list']) {
  test('lookup failure stops invitation at ' + method, async () => {
    const f = fixture()
    const read = f.slack.read
    f.slack.read = (name, args) => {
      if (name === method) throw Error('lookup failure')
      return read(name, args)
    }
    await assert.rejects(invite(job, groupPolicy, f.slack), /lookup failure/)
    assert.ok(!f.calls.includes('admin.conversations.invite'))
  })
}

const fields = { enterprise_id: 'E1', team_id: 'T1', user_id: 'UA', channel_id: 'C1', command: '/invite-guest',
  text: '<@UG|guest>', response_url: 'https://hooks.slack.com/commands/T1/test' }
for (const [channel, rules] of [['CNEW1', policy], ['CNEW2', groupPolicy]]) {
  test('invites into unregistered invocation channel ' + channel, async () => {
    const f = fixture(channel)
    const parsed = parseCommand(new URLSearchParams({ ...fields, channel_id: channel }), rules)
    assert.equal(await invite(parsed, rules, f.slack), true)
    assert.equal(f.calls.at(-1), 'admin.conversations.invite')
  })
}
test('denies a requester authorized only for another guest', async () => {
  const scoped = structuredClone(policy)
  scoped.guests.UOTHER = { actorIds: ['UA'], groupIds: ['S1'] }
  scoped.guests.UG.actorIds = []
  const f = fixture()
  f.members.length = 0
  assert.equal(await invite(job, scoped, f.slack), false)
  assert.ok(!f.calls.includes('admin.conversations.invite'))
})
test('denies an unconfigured guest before any Slack call', async () => {
  const f = fixture()
  assert.equal(parseCommand(new URLSearchParams({ ...fields, text: '<@UUNKNOWN>' }), policy), null)
  assert.equal(await invite({ ...job, guest: 'UUNKNOWN' }, policy, f.slack), false)
  assert.deepEqual(f.calls, [])
})
test('accepts guest permissions and rejects legacy channel restrictions at startup', () => {
  assert.equal(validatePolicy(policy), policy)
  const legacy = structuredClone(policy)
  legacy.guests.UG.channelIds = ['C1']
  assert.throws(() => commandServer({ policy: legacy, secret: 'secret' }), /Remove obsolete channelIds/)
})
test('HTTP and Slack API errors never count as a successful write', async () => {
  for (const response of [new Response(null, { status: 429 }), Response.json({ ok: false, error: 'not_allowed' })]) {
    const client = slackClient('xoxb-test', 'xoxp-test', async () => response)
    await assert.rejects(client.invite('C1', 'UG'), /failure/)
  }
})
for (const [field, value] of Object.entries({ enterprise_id: 'E2', team_id: 'T2', channel_id: 'D1', text: '<@UG> <@UA>',
  command: '/other', response_url: 'https://example.org/commands/T1/test' })) {
  test('rejects incorrect ' + field, () => {
    assert.equal(parseCommand(Buffer.from(new URLSearchParams({ ...fields, [field]: value }).toString()), policy), null)
  })
}
test('rejects invalid policy and stale signatures', () => {
  assert.throws(() => validatePolicy({ ...policy, guests: { UG: { ...policy.guests.UG, actorIds: '*' } } }))
  const raw = Buffer.from('example')
  const sig = 'v0=' + createHmac('sha256', 'secret').update('v0:1:example').digest('hex')
  assert.equal(authentic(raw, '1', sig, 'secret', 1000), true)
  assert.equal(authentic(raw, '1', sig, 'secret', 302000), false)
})
test('signed HTTP command acknowledges, uses separate tokens, reports privately and ignores replay', async t => {
  const f = fixture()
  const notification = Promise.withResolvers()
  const server = commandServer({ policy, secret: 'secret', slack: f.slack, request: async (url, options) => {
    notification.resolve([url, JSON.parse(options.body)])
    return Response.json({})
  } })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => server.close())
  const body = new URLSearchParams(fields).toString()
  const ts = String(Math.floor(Date.now() / 1000))
  const sig = 'v0=' + createHmac('sha256', 'secret').update('v0:' + ts + ':' + body).digest('hex')
  const submit = payload => fetch('http://127.0.0.1:' + server.address().port + '/slack/commands', {
    method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-slack-signature': sig,
      'x-slack-request-timestamp': ts }, body: payload
  })
  assert.equal((await submit(body + '&x=1')).status, 401)
  assert.deepEqual(f.calls, [])
  assert.equal((await (await submit(body)).json()).response_type, 'ephemeral')
  assert.deepEqual(await notification.promise, [fields.response_url, { response_type: 'ephemeral', text: 'ゲストを招待しました。' }])
  assert.equal(await (await submit(body)).text(), '')
  assert.deepEqual(f.calls, ['users.info', 'users.info', 'conversations.info', 'admin.conversations.invite'])
})
