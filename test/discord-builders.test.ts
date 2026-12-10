import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { GuildMember } from 'discord.js';
import type { SipProfileConfig } from '../src/core/types';
import { canControlCall, isAdminMember } from '../src/discord/client';
import {
  KEYPAD_DIGITS,
  buildCallButtons,
  buildCallEmbed,
  buildKeypadButtons,
  type NotificationState,
} from '../src/discord/notifications';

function state(overrides: Partial<NotificationState>): NotificationState {
  return {
    kind: 'ringing',
    callerNumber: '+123456789',
    showCallerId: true,
    maskCallerId: false,
    voiceChannelName: 'phone-booth',
    ...overrides,
  };
}

function field(embed: ReturnType<typeof buildCallEmbed>, name: string): string {
  const found = embed.toJSON().fields?.find((f) => f.name === name);
  assert.ok(found, `expected embed field "${name}"`);
  return found.value;
}

test('ringing embed: title, masked caller, destination, status', () => {
  const json = buildCallEmbed(
    state({ kind: 'ringing', showCallerId: false }),
  ).toJSON();
  assert.equal(json.title, 'Incoming telephone call');
  assert.equal(field(buildCallEmbed(state({ kind: 'ringing', showCallerId: false })), 'Caller'), '***789');
  assert.equal(field(buildCallEmbed(state({ kind: 'ringing' })), 'Caller'), '+123456789');
  assert.equal(field(buildCallEmbed(state({ kind: 'ringing', maskCallerId: true })), 'Caller'), '***789');
  assert.equal(field(buildCallEmbed(state({ kind: 'ringing' })), 'Destination'), 'phone-booth');
  assert.equal(field(buildCallEmbed(state({ kind: 'ringing' })), 'Status'), 'Ringing');
});

test('active embed: title, answered by, voice channel, duration, muted status', () => {
  const startedAt = Date.now() - 61_000;
  const embed = buildCallEmbed(
    state({ kind: 'active', answeredBy: 'Alice#1234', startedAt, mutedCaller: true, mutedDiscord: true }),
  );
  assert.equal(embed.toJSON().title, 'Telephone call active');
  assert.equal(field(embed, 'Answered by'), 'Alice#1234');
  assert.equal(field(embed, 'Voice channel'), 'phone-booth');
  assert.match(field(embed, 'Duration'), /^0[01]:0[01]/);
  const status = field(embed, 'Status');
  assert.match(status, /caller muted/);
  assert.match(status, /Discord mic muted/);

  const explicit = buildCallEmbed(state({ kind: 'active', durationMs: 125_000 }));
  assert.equal(field(explicit, 'Duration'), '02:05');
});

test('ended embed: titles vary by reason, duration only with startedAt', () => {
  assert.equal(buildCallEmbed(state({ kind: 'ended', endedReason: 'rejected' })).toJSON().title, 'Call rejected');
  assert.equal(buildCallEmbed(state({ kind: 'ended', endedReason: 'missed' })).toJSON().title, 'Missed call');
  assert.equal(buildCallEmbed(state({ kind: 'ended', endedReason: 'cancelled' })).toJSON().title, 'Call cancelled');
  assert.equal(buildCallEmbed(state({ kind: 'ended', endedReason: 'remote-hangup' })).toJSON().title, 'Call ended');

  const withDuration = buildCallEmbed(
    state({ kind: 'ended', endedReason: 'remote-hangup', startedAt: Date.now() - 5_000 }),
  );
  assert.equal(field(withDuration, 'Reason'), 'remote-hangup');
  assert.ok(withDuration.toJSON().fields?.some((f) => f.name === 'Duration'));

  const withoutStart = buildCallEmbed(state({ kind: 'ended', endedReason: null }));
  assert.ok(!withoutStart.toJSON().fields?.some((f) => f.name === 'Duration'));
  assert.equal(field(withoutStart, 'Reason'), '—');
});

test('buttons: ringing has Answer/Reject with expected ids', () => {
  const components = buildCallButtons('ringing').toJSON().components;
  assert.equal(components.length, 2);
  assert.deepEqual(
    components.map((c) => c.custom_id),
    ['call:answer', 'call:reject'],
  );
  assert.equal(components[0]?.label, 'Answer');
});

test('buttons: active has 4 buttons reflecting mute state', () => {
  const components = buildCallButtons('active', { mutedCaller: true, mutedDiscord: false }).toJSON().components;
  assert.equal(components.length, 4);
  assert.deepEqual(
    components.map((c) => c.custom_id),
    ['call:hangup', 'call:mute-caller', 'call:mute-discord', 'call:keypad'],
  );
  assert.equal(components[1]?.label, 'Unmute caller');
  assert.equal(components[2]?.label, 'Mute Discord mic');
});

test('buttons: ended is a single disabled button', () => {
  const components = buildCallButtons('ended').toJSON().components;
  assert.equal(components.length, 1);
  assert.equal(components[0]?.custom_id, 'call:ended');
  assert.equal(components[0]?.label, 'Call ended');
  assert.equal(components[0]?.disabled, true);
});

test('keypad: 12 digits in 3 rows of 4 with digit custom ids', () => {
  assert.equal(KEYPAD_DIGITS.length, 12);
  const rows = buildKeypadButtons();
  assert.equal(rows.length, 3);
  const ids = rows.flatMap((row) => row.toJSON().components.map((c) => c.custom_id));
  assert.deepEqual(
    ids,
    KEYPAD_DIGITS.map((d) => `call:keypad:${d}`),
  );
});

function fakeMember(opts: { admin?: boolean; roles?: string[] }): GuildMember {
  return {
    permissions: { has: () => opts.admin ?? false },
    roles: { cache: new Map((opts.roles ?? []).map((id) => [id, {}])) },
  } as unknown as GuildMember;
}

function profile(allowedRoleIds: string[]): SipProfileConfig {
  return {
    id: 'default',
    enabled: true,
    guildId: 'g1',
    voiceChannelId: '',
    notificationChannelId: '',
    autoAnswer: false,
    answerWhenEmpty: false,
    ringTimeoutSeconds: 30,
    disconnectDelaySeconds: 3,
    allowedRoleIds,
    showCallerId: true,
    maskCallerId: false,
  };
}

test('canControlCall: administrators always allowed, even with empty allowed roles', () => {
  assert.equal(isAdminMember(fakeMember({ admin: true }), profile([])), true);
  assert.equal(canControlCall(fakeMember({ admin: true }), profile([])), true);
  assert.equal(canControlCall(fakeMember({ admin: true }), profile(['r999'])), true);
});

test('canControlCall: non-admin needs a matching allowed role', () => {
  assert.equal(isAdminMember(fakeMember({ admin: false, roles: ['r1'] }), profile(['r1'])), false);
  assert.equal(canControlCall(fakeMember({ roles: ['r1'] }), profile(['r1', 'r2'])), true);
  assert.equal(canControlCall(fakeMember({ roles: ['rX'] }), profile(['r1'])), false);
});

test('canControlCall: empty allowedRoleIds means administrators only', () => {
  assert.equal(canControlCall(fakeMember({ roles: ['r1'] }), profile([])), false);
  assert.equal(canControlCall(fakeMember({}), profile([])), false);
});
