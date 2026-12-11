import { createHmac, timingSafeEqual } from 'node:crypto'

const ids = { actorIds: /^[UW][A-Z0-9]+$/, groupIds: /^S[A-Z0-9]+$/ }
const channelId = /^C[A-Z0-9]+$/

export function validatePolicy(policy) {
  if (typeof policy?.teamId !== 'string' || !/^T[A-Z0-9]+$/.test(policy.teamId) ||
      typeof policy.enterpriseId !== 'string' || !/^E[A-Z0-9]+$/.test(policy.enterpriseId) ||
      !policy.guests || Array.isArray(policy.guests) || typeof policy.guests !== 'object') {
    throw new Error('Invalid workspace policy')
  }
  for (const [guest, rule] of Object.entries(policy.guests)) {
    if (!ids.actorIds.test(guest)) throw new Error('Invalid guest ID')
    if (Object.hasOwn(rule, 'channelIds')) throw new Error('Remove obsolete channelIds from guest policy: ' + guest)
    for (const [key, pattern] of Object.entries(ids)) {
      if (!Array.isArray(rule[key]) || !rule[key].every(id => typeof id === 'string' && pattern.test(id))) {
        throw new Error('Invalid guest policy: ' + key)
      }
    }
  }
  return policy
}

export function authentic(raw, timestamp, signature, secret, now = Date.now()) {
  if (!/^\d{1,12}$/.test(timestamp) || Math.abs(now / 1000 - Number(timestamp)) > 300 ||
      !/^v0=[a-f0-9]{64}$/.test(signature)) return false
  const expected = createHmac('sha256', secret).update('v0:' + timestamp + ':').update(raw).digest('hex')
  return timingSafeEqual(Buffer.from(expected), Buffer.from(signature.slice(3)))
}

export function parseCommand(raw, policy) {
  const params = new URLSearchParams(raw.toString('utf8'))
  const get = key => params.getAll(key).length === 1 ? params.get(key) : ''
  const match = /^<@([UW][A-Z0-9]+)(?:\|[^<>|\s]+)?>$/.exec(get('text').trim())
  const guest = match?.[1]
  const actor = get('user_id')
  const channel = get('channel_id')
  if (get('command') !== '/invite-guest' || get('team_id') !== policy.teamId ||
      get('enterprise_id') !== policy.enterpriseId || !guest || !ids.actorIds.test(actor) ||
      !channelId.test(channel) || !Object.hasOwn(policy.guests, guest)) return null
  const responseUrl = get('response_url')
  if (!/^https:\/\/hooks\.slack\.com\/commands\/[A-Za-z0-9_/-]+$/.test(responseUrl)) return null
  return { actor, guest, channel, responseUrl }
}

function localHuman(user, id, policy, restricted) {
  const enterprise = user?.enterprise_user
  const local = enterprise
    ? enterprise.enterprise_id === policy.enterpriseId && Array.isArray(enterprise.teams) && enterprise.teams.includes(policy.teamId)
    : user?.team_id === policy.teamId
  return local && user.id === id && user.deleted === false && user.is_bot === false &&
    user.is_app_user === false && user.is_stranger !== true && user.is_invited_user !== true &&
    user.is_restricted === restricted && user.is_ultra_restricted === false
}

export async function invite(job, policy, slack) {
  const { actor, guest, channel } = job
  const rule = policy.guests[guest]
  if (!rule || !channelId.test(channel)) return false
  if (!localHuman((await slack.read('users.info', { user: actor })).user, actor, policy, false)) return false
  if (!rule.actorIds.includes(actor)) {
    let allowed = false
    for (const group of rule.groupIds) {
      const { users } = await slack.read('usergroups.users.list', { usergroup: group, include_disabled: 'false', team_id: policy.teamId })
      if (!Array.isArray(users) || !users.every(id => typeof id === 'string')) return false
      if (users.includes(actor)) { allowed = true; break }
    }
    if (!allowed) return false
  }
  if (!localHuman((await slack.read('users.info', { user: guest })).user, guest, policy, true)) return false
  const info = (await slack.read('conversations.info', { channel })).channel
  if (info?.id !== channel || info.context_team_id !== policy.teamId || info.is_channel !== true ||
      info.is_private !== false || info.is_archived !== false || info.is_ext_shared !== false ||
      info.is_pending_ext_shared !== false || info.is_im !== false || info.is_mpim !== false) return false
  await slack.invite(channel, guest)
  return true
}

export function slackClient(bot, admin, request = fetch) {
  if (!bot?.startsWith('xoxb-') || !admin?.startsWith('xoxp-')) throw new Error('Invalid Slack token configuration')
  async function call(method, token, args, write = false) {
    const url = new URL('https://slack.com/api/' + method)
    const options = { headers: { Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(5000), redirect: 'error' }
    if (write) {
      options.method = 'POST'
      options.headers['Content-Type'] = 'application/json'
      options.body = JSON.stringify(args)
    } else {
      url.search = new URLSearchParams(args)
    }
    const response = await request(url, options)
    if (!response.ok) throw new Error('Slack HTTP failure')
    const data = await response.json()
    if (data.ok !== true) throw new Error('Slack API failure')
    return data
  }
  return {
    read: (method, args) => call(method, bot, args),
    invite: (channel, guest) => call('admin.conversations.invite', admin, { channel_id: channel, user_ids: [guest] }, true)
  }
}
