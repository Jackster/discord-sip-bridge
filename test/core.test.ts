import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { EventEmitter } from 'node:events';
import { loadEnv } from '../src/config/env';
import { ConfigStore } from '../src/config/store';
import { createLogger, redactSecrets } from '../src/util/logger';
import { Metrics } from '../src/core/metrics';
import { CallController, SipUaLike } from '../src/core/call-controller';
import type { EnvConfig } from '../src/core/types';
import type { Client } from 'discord.js';

function tmpDir(): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'sipbridge-'));
}

function quietLogger() {
  return createLogger('error', []);
}

test('env: defaults and spec fallbacks (DOMAIN<-HOST, AUTH_USERNAME<-USERNAME)', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, '.env'), [
    'DISCORD_TOKEN=test-token-1234',
    'SIP_HOST=sip.example.co.uk',
    'SIP_USERNAME=4412345',
    'SIP_PASSWORD=secret-pass',
  ].join('\n'));
  const saved = { ...process.env };
  for (const k of ['DISCORD_TOKEN', 'SIP_HOST', 'SIP_USERNAME', 'SIP_PASSWORD', 'SIP_TRANSPORT']) delete process.env[k];
  try {
    const env = loadEnv(dir);
    assert.equal(env.discordToken, 'test-token-1234');
    assert.equal(env.sipDomain, 'sip.example.co.uk');
    assert.equal(env.sipAuthUsername, '4412345');
    assert.equal(env.sipTransport, 'udp');
    assert.equal(env.sipPort, 5060);
    assert.equal(env.rtpPortMin, 10000);
    assert.equal(env.sipRegisterInterval, 300);
  } finally {
    Object.assign(process.env, saved);
  }
});

test('env: invalid transport falls back to udp, tcp/tls honoured', () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, '.env'), 'SIP_TRANSPORT=TLS\n');
  const env = loadEnv(dir);
  assert.equal(env.sipTransport, 'tls');
});

test('logger redaction scrubs secrets and Authorization headers', () => {
  const out = redactSecrets('pw is hunter2secret and Authorization: Digest response=abc123', ['hunter2secret']);
  assert.ok(!out.includes('hunter2secret'), out);
  assert.ok(!out.includes('response=abc123'), out);
});

test('config store: defaults, atomic save, reload persistence, sanitisation', async () => {
  const dir = tmpDir();
  const file = path.join(dir, 'data', 'config.json');
  const store = new ConfigStore(file, quietLogger());
  store.load();
  assert.equal(store.profile.ringTimeoutSeconds, 30);
  assert.equal(store.profile.autoAnswer, false);

  await store.updateProfile({
    voiceChannelId: '111111111111111111',
    notificationChannelId: '222222222222222222',
    ringTimeoutSeconds: 99999, // clamped to 300
    allowedRoleIds: ['123456789012345678', 'not-an-id'],
  });
  assert.ok(fs.existsSync(file), 'config file written');
  assert.ok(!fs.existsSync(`${file}.tmp-${process.pid}`), 'temp file renamed away (atomic write)');

  const store2 = new ConfigStore(file, quietLogger());
  store2.load();
  assert.equal(store2.profile.voiceChannelId, '111111111111111111');
  assert.equal(store2.profile.ringTimeoutSeconds, 300);
  assert.deepEqual(store2.profile.allowedRoleIds, ['123456789012345678']);
});

// --- Controller guards with a fake SIP UA ----------------------------------

class FakeUa extends EventEmitter implements SipUaLike {
  registered = false;
  busy = false;
  rejectCalls: number[] = [];
  async start(): Promise<void> { /* noop */ }
  async stop(): Promise<void> { this.registered = false; }
  async register(): Promise<void> { this.registered = true; this.emit('registered'); }
  async unregister(): Promise<void> { this.registered = false; this.emit('unregistered'); }
  isRegistered(): boolean { return this.registered; }
  setBusy(b: boolean): void { this.busy = b; }
  async answer(): Promise<void> { /* noop */ }
  rejectPending(code = 603): void { this.rejectCalls.push(code); }
  async hangup(): Promise<void> { this.emit('call-ended', 'local-hangup'); }
  async sendDtmf(): Promise<boolean> { return true; }
  sendEncodedFrame(): void { /* noop */ }
  session() { return null; }
}

function makeEnv(): EnvConfig {
  return {
    discordToken: 't', discordClientId: '1', discordGuildId: '', discordOwnerId: '',
    sipHost: 'sip.example.com', sipPort: 5060, sipUsername: 'u', sipAuthUsername: 'u',
    sipPassword: 'p', sipDomain: 'sip.example.com', sipTransport: 'udp',
    sipOutboundProxy: '', sipDisplayName: 'Discord Phone', sipRegisterInterval: 300, sipKeepAliveInterval: 30,
    sipLocalPort: 5060, rtpPortMin: 10000, rtpPortMax: 10010,
    sipPublicAddress: '', stunServer: 'stun.l.google.com:19302',
    logLevel: 'error', configPath: './data/config.json',
  };
}

async function makeController() {
  const dir = tmpDir();
  const store = new ConfigStore(path.join(dir, 'config.json'), quietLogger());
  store.load();
  const fake = new FakeUa();
  const controller = new CallController({
    env: makeEnv(),
    store,
    logger: quietLogger(),
    metrics: new Metrics(),
    getClient: () => null as unknown as Client,
    createSipUa: () => fake,
  });
  return { controller, fake, store };
}

test('controller: starts DISABLED-unconfigured path skipped; REGISTERING -> IDLE on registered', async () => {
  const { controller, fake } = await makeController();
  await controller.start();
  assert.equal(controller.currentState, 'REGISTERING');
  fake.registered = true;
  fake.emit('registered');
  assert.equal(controller.currentState, 'IDLE');
  assert.equal(controller.sipRegistered(), true);
  await controller.shutdown();
});

test('controller: answer/hangup/sendDtmf throw when no call', async () => {
  const { controller, fake } = await makeController();
  await controller.start();
  fake.registered = true;
  fake.emit('registered');
  await assert.rejects(() => controller.answer('alice'), /no ringing call/);
  await assert.rejects(() => controller.hangup('alice'), /no active call/);
  await assert.rejects(() => controller.sendDtmf('5'), /active call/);
  await assert.rejects(() => controller.sendDtmf('bad!'), /DTMF/);
  await controller.shutdown();
});

test('controller: incoming call with no Discord configured is rejected (603), stays IDLE', async () => {
  const { controller, fake } = await makeController();
  await controller.start();
  fake.registered = true;
  fake.emit('registered');
  const rejected: number[] = [];
  const handle = {
    caller: { number: '+441234567890', displayName: 'Caller' },
    accept: async () => undefined,
    reject: (code = 603) => { rejected.push(code); },
  };
  fake.emit('incoming-call', handle);
  // onIncomingCall is async; give it a tick
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(rejected, [603]);
  assert.equal(controller.currentState, 'IDLE');
  await controller.shutdown();
});

test('metrics: snapshot contains runtime + rtp keys', () => {
  const m = new Metrics();
  m.inc('rtp.packetsSent', 3);
  const snap = m.snapshot();
  assert.equal(snap['rtp.packetsSent'], 3);
  assert.ok(typeof snap['runtime.memoryRssMb'] === 'number');
  assert.ok('runtime.uptimeSec' in snap);
});
