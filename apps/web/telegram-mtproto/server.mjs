import { evidenceGatewayConfig } from './evidence-gateway.mjs';
import { createServer } from 'node:http';
import { dirname, isAbsolute, relative, sep } from 'node:path';
import { Readable } from 'node:stream';
import { mtprotoControl } from './control.mjs';
import { sessionStore } from './session-store.mjs';
import { telegramClient } from './telegram.mjs';
import { forumId as isTopicId } from '../src/rhea/library/forum-contract.mjs';

export function configuration(env) {
  const id = value => /^[1-9][0-9]{1,18}$/.test(value ?? '');
  const key = value => /^[A-Za-z0-9_-]{43}$/.test(value ?? '');
  const apiId = Number(env.RHEA_TELEGRAM_API_ID);
  const port = Number(env.PORT ?? 8789);
  const bindHost = env.RHEA_TELEGRAM_BIND_HOST ?? '127.0.0.1';
  const invite = value => /^https:\/\/t\.me\/\+([A-Za-z0-9_-]{12,128})$/.exec(value ?? '')?.[1];
  const inviteHash = invite(env.RHEA_TELEGRAM_CHANNEL_INVITE);
  const stagingId = env.RHEA_TELEGRAM_STAGING_CHANNEL_ID;
  const stagingInvite = env.RHEA_TELEGRAM_STAGING_CHANNEL_INVITE;
  const forumId = env.RHEA_TELEGRAM_FORUM_ID;
  const forumInvite = env.RHEA_TELEGRAM_FORUM_INVITE;
  const backupId = env.RHEA_TELEGRAM_BACKUP_FORUM_ID;
  const backupInvite = env.RHEA_TELEGRAM_BACKUP_FORUM_INVITE;
  if (env.RHEA_TELEGRAM_MTPROTO_MODE !== 'sandbox' ||
    !/^[1-9][0-9]{0,9}$/.test(env.RHEA_TELEGRAM_API_ID ?? '') || apiId > 0x7fffffff ||
    !/^[a-fA-F0-9]{32}$/.test(env.RHEA_TELEGRAM_API_HASH ?? '') || !id(env.RHEA_TELEGRAM_CHANNEL_ID) ||
    !id(env.RHEA_TELEGRAM_OWNER_ID) || !inviteHash || !/^\+[1-9][0-9]{7,14}$/.test(env.RHEA_TELEGRAM_PHONE ?? '') ||
    !/^[A-Za-z0-9_-]{8,160}$/.test(env.RHEA_TELEGRAM_ACCESS_SUB ?? '') || !key(env.RHEA_TELEGRAM_MTPROTO_KEY) ||
    !key(env.RHEA_TELEGRAM_SESSION_KEY) || env.RHEA_TELEGRAM_SESSION_KEY === env.RHEA_TELEGRAM_MTPROTO_KEY ||
    !isAbsolute(env.RHEA_TELEGRAM_SESSION_FILE ?? '') || !Number.isInteger(port) || port < 1 || port > 65535 ||
    !['127.0.0.1', '0.0.0.0'].includes(bindHost)) {
    throw new Error('Invalid MTProto sandbox configuration.');
  }
  if ((stagingId || stagingInvite) && (!id(stagingId) || !invite(stagingInvite) ||
      stagingId === env.RHEA_TELEGRAM_CHANNEL_ID || invite(stagingInvite) === inviteHash)) {
    throw new Error('Invalid MTProto staging configuration.');
  }
  if ((forumId || forumInvite) && (!id(forumId) || !invite(forumInvite) ||
      [env.RHEA_TELEGRAM_CHANNEL_ID, stagingId].includes(forumId))) {
    throw new Error('Invalid MTProto forum configuration.');
  }
  const backupForum = forumId && id(backupId) && invite(backupInvite) && backupInvite !== forumInvite &&
    ![forumId, env.RHEA_TELEGRAM_CHANNEL_ID, stagingId].includes(backupId) ?
    { channelId: backupId, inviteHash: invite(backupInvite) } : undefined;
  const mirrorScope = side => {
    const prefix = 'RHEA_TELEGRAM_MIRROR_' + side + '_';
    const channelId = env[prefix + 'ID'];
    const hash = invite(env[prefix + 'INVITE']);
    const rawTopic = env[prefix + 'TOPIC_ID'];
    const topicId = Number(rawTopic);
    return id(channelId) && hash && /^[1-9][0-9]{0,9}$/.test(rawTopic ?? '') &&
      isTopicId(topicId) && topicId !== 1 ? { channelId, inviteHash: hash, topicId } : null;
  };
  const mirrorMode = env.RHEA_TELEGRAM_MIRROR_MODE;
  let mirror;
  let invalidMirror = false;
  if (mirrorMode !== 'disabled' && Object.keys(env).some(name => name.startsWith('RHEA_TELEGRAM_MIRROR_') && env[name])) {
    const source = mirrorScope('SOURCE');
    const destination = mirrorScope('DESTINATION');
    const localTopicValue = env.RHEA_TELEGRAM_MIRROR_LOCAL_TOPIC_ID;
    const localTopicId = Number(localTopicValue);
    const dual = mirrorMode === 'synthetic-dual';
    invalidMirror = (!dual && mirrorMode !== 'synthetic') || !source || !destination ||
        (dual ? !/^[1-9][0-9]{0,9}$/.test(localTopicValue ?? '') || !isTopicId(localTopicId) ||
          localTopicId === 1 || localTopicId === source.topicId : Boolean(localTopicValue)) ||
        source.channelId === destination.channelId || source.inviteHash === destination.inviteHash ||
        [source.channelId, destination.channelId].some(value => [env.RHEA_TELEGRAM_CHANNEL_ID, stagingId].includes(value)) ||
        destination.channelId === forumId;
    if (!invalidMirror) mirror = { source, destination, ...(dual && { local: { ...source, topicId: localTopicId } }) };
  }
  const cloudId = env.RHEA_TELEGRAM_CLOUD_ID?.trim().replace(/^-100(?=[1-9]\d+$)/u, '');
  const cloudInvite = env.RHEA_TELEGRAM_CLOUD_INVITE?.trim();
  const cloudHash = /^(?:https:\/\/t\.me\/(?:\+|joinchat\/))?([A-Za-z0-9_-]{12,128})$/u.exec(cloudInvite ?? '')?.[1];
  const invalidCloud = Boolean((cloudId || cloudInvite) && (!id(cloudId) || !cloudHash ||
      [env.RHEA_TELEGRAM_CHANNEL_ID, stagingId, forumId, backupId, env.RHEA_TELEGRAM_MIRROR_SOURCE_ID, env.RHEA_TELEGRAM_MIRROR_DESTINATION_ID].includes(cloudId) ||
      [inviteHash, invite(stagingInvite), invite(forumInvite), invite(backupInvite),
        invite(env.RHEA_TELEGRAM_MIRROR_SOURCE_INVITE), invite(env.RHEA_TELEGRAM_MIRROR_DESTINATION_INVITE)].includes(cloudHash)));
  const forum = forumId ? { channelId: forumId, inviteHash: invite(forumInvite) } : undefined;
  const cloud = cloudId && !invalidCloud ? { channelId: cloudId, inviteHash: cloudHash } :
    forum && { ...forum, readOnly: true };
  const rebuildEnabled = Boolean(forumId && env.RHEA_TELEGRAM_ORGANIZE_MODE === 'approved-pilot');
  if (forumId && env.RAILWAY_ENVIRONMENT_ID) {
    const mount = env.RAILWAY_VOLUME_MOUNT_PATH;
    const directory = isAbsolute(mount ?? '') && relative(mount, dirname(env.RHEA_TELEGRAM_SESSION_FILE));
    if (directory === false || isAbsolute(directory) || directory === '..' || directory.startsWith('..' + sep)) {
      throw new Error('Telegram operations require the session and journals on the Railway Volume.');
    }
  }
  return {
    apiId, apiHash: env.RHEA_TELEGRAM_API_HASH, channelId: env.RHEA_TELEGRAM_CHANNEL_ID,
    ownerId: env.RHEA_TELEGRAM_OWNER_ID, phone: env.RHEA_TELEGRAM_PHONE, inviteHash, actor: env.RHEA_TELEGRAM_ACCESS_SUB,
    key: env.RHEA_TELEGRAM_MTPROTO_KEY, encryptionKey: Buffer.from(env.RHEA_TELEGRAM_SESSION_KEY, 'base64url'),
    file: env.RHEA_TELEGRAM_SESSION_FILE, port, bindHost, mirror, invalidMirror, backupForum,
    // Reuse one authorized connection for a minute and the resolved groups for 15 minutes (see telegram.mjs).
    keepAliveMs: 60_000, peerCacheMs: 15 * 60_000,
    organizationEnabled: Boolean(backupForum && env.RHEA_TELEGRAM_ORGANIZE_MODE === 'approved-pilot'),
    rebuildEnabled,
    staging: stagingId ? { channelId: stagingId, inviteHash: invite(stagingInvite) } : undefined,
    evidenceGateway: evidenceGatewayConfig(env, { connectorKey: env.RHEA_TELEGRAM_MTPROTO_KEY, forum, backupForum }),
    cloud, invalidCloud, cloudViewOnly: env.RHEA_TELEGRAM_CLOUD_VIEW_ONLY === 'true',
    cloudMirror: Boolean(rebuildEnabled && backupForum && cloud && !cloud.readOnly &&
      env.RHEA_TELEGRAM_CLOUD_MIRROR_MODE === 'after-rebuild'),
    forum,
  };
}

async function start() {
  const config = configuration(process.env);
  if (config.invalidMirror) console.warn('Telegram mirror is disabled because its configuration is incomplete or invalid.');
  if (config.invalidCloud) console.warn('Dedicated Telegram cloud configuration is incomplete or invalid. Cloud writes are disabled.');
  const store = sessionStore(config.file, config.encryptionKey, [config.actor, config.ownerId, config.channelId, config.apiId]);
  const handle = mtprotoControl(config, store, telegramClient(config));
  await handle.startInventory();
  void handle.resumeRebuilds();
  createServer({ requestTimeout: 12_000, headersTimeout: 8000, maxHeaderSize: 8192 }, async (incoming, outgoing) => {
    try {
      if (!incoming.url?.startsWith('/') || incoming.url.startsWith('//')) throw new Error('Invalid request target.');
      const hasBody = incoming.headers['transfer-encoding'] || Number(incoming.headers['content-length']) > 0;
      const request = new Request('http://127.0.0.1' + incoming.url, {
        method: incoming.method, headers: incoming.headers,
        ...(hasBody ? { body: Readable.toWeb(incoming), duplex: 'half' } : {}),
      });
      const reply = await handle(request);
      outgoing.writeHead(reply.status, Object.fromEntries(reply.headers));
      outgoing.end(Buffer.from(await reply.arrayBuffer()));
    } catch {
      outgoing.writeHead(400, { 'Cache-Control': 'no-store' });
      outgoing.end();
    }
  }).listen(config.port, config.bindHost);
}

if (import.meta.main) await start();
