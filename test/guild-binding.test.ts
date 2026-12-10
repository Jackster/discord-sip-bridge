import { test } from 'node:test';
import assert from 'node:assert/strict';
import { guildBindingAllows, isBotOwner, canAdminister, canControl } from '../src/discord/client';
import { DEFAULT_PROFILE, EnvConfig, SipProfileConfig } from '../src/core/types';
import type { GuildMember } from 'discord.js';

function envWith(patch: Partial<EnvConfig>): EnvConfig {
  return {
    discordToken: 't', discordClientId: '1', discordGuildId: '', discordOwnerId: '',
    sipHost: '', sipPort: 5060, sipUsername: '', sipAuthUsername: '', sipPassword: '',
    sipDomain: '', sipTransport: 'udp', sipOutboundProxy: '', sipDisplayName: 'x',
    sipRegisterInterval: 300, sipKeepAliveInterval: 30,
    sipLocalPort: 5060, rtpPortMin: 10000, rtpPortMax: 10010,
    sipPublicAddress: '', stunServer: 'stun.l.google.com:19302',
    logLevel: 'info', configPath: './data/config.json',
    ...patch,
  };
}

function profileWith(patch: Partial<SipProfileConfig>): SipProfileConfig {
  return { ...DEFAULT_PROFILE, ...patch };
}

function fakeMember(opts: { admin?: boolean; roles?: string[] } = {}): GuildMember {
  const roleSet = new Set(opts.roles ?? []);
  return {
    permissions: { has: () => opts.admin === true },
    roles: { cache: { has: (id: string) => roleSet.has(id) } },
  } as unknown as GuildMember;
}

test('binding: env hard-bind wins over profile', () => {
  const env = envWith({ discordGuildId: '111' });
  const profile = profileWith({ guildId: '222' });
  assert.equal(guildBindingAllows(env, profile, '111'), true);
  assert.equal(guildBindingAllows(env, profile, '222'), false, 'profile guild must not override env hard bind');
  assert.equal(guildBindingAllows(env, profile, null), false);
});

test('binding: profile guild binds when env unset', () => {
  const env = envWith({});
  const profile = profileWith({ guildId: '222' });
  assert.equal(guildBindingAllows(env, profile, '222'), true);
  assert.equal(guildBindingAllows(env, profile, '333'), false);
});

test('binding: unbound bot allows first guild (setup), rejects DMs', () => {
  const env = envWith({});
  const profile = profileWith({ guildId: '' });
  assert.equal(guildBindingAllows(env, profile, '999'), true);
  assert.equal(guildBindingAllows(env, profile, null), false);
});

test('owner: recognised only when DISCORD_OWNER_ID set and matching', () => {
  assert.equal(isBotOwner(envWith({ discordOwnerId: '42' }), '42'), true);
  assert.equal(isBotOwner(envWith({ discordOwnerId: '42' }), '7'), false);
  assert.equal(isBotOwner(envWith({}), '42'), false);
  assert.equal(isBotOwner(envWith({ discordOwnerId: '42' }), undefined), false);
});

test('owner can administer/control without Administrator permission or roles', () => {
  const env = envWith({ discordOwnerId: '42' });
  const profile = profileWith({ allowedRoleIds: [] });
  const plain = fakeMember({});
  assert.equal(canAdminister(env, plain, profile, '42'), true);
  assert.equal(canControl(env, plain, profile, '42'), true);
  assert.equal(canAdminister(env, plain, profile, '7'), false);
  assert.equal(canControl(env, plain, profile, '7'), false);
});

test('admin/role paths unchanged when no owner configured', () => {
  const env = envWith({});
  const profile = profileWith({ allowedRoleIds: ['r1'] });
  assert.equal(canAdminister(env, fakeMember({ admin: true }), profile, '7'), true);
  assert.equal(canAdminister(env, fakeMember({ roles: ['r1'] }), profile, '7'), false, 'role alone does not administer');
  assert.equal(canControl(env, fakeMember({ roles: ['r1'] }), profile, '7'), true);
  assert.equal(canAdminister(env, null, profile, '7'), false);
});
