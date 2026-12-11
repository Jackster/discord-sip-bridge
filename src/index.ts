import { Events } from 'discord.js';
import { loadEnv, sipConfigured } from './config/env';
import { ConfigStore } from './config/store';
import { createLogger, parseLogLevel } from './util/logger';
import { Metrics } from './core/metrics';
import { CallController, SipUaLike } from './core/call-controller';
import { SipUa } from './sip/sip-ua';
import { createBot, BotServices } from './discord/client';
import { runDiagnostics } from './diag/diagnostics';

async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(parseLogLevel(env.logLevel), [env.discordToken, env.sipPassword]);

  if (!env.discordToken) {
    logger.error('DISCORD_TOKEN is not set. Copy .env.example to .env and fill it in (never commit .env).');
    process.exit(1);
  }

  const store = new ConfigStore(env.configPath, logger);
  store.load();
  logger.info('Configuration loaded');
  const metrics = new Metrics();

  let clientRef: { user: { id: string } | null } | null = null;

  const createSipUa = (onRtpPacket: (pkt: Buffer) => void): SipUaLike => {
    const ua = new SipUa({
      host: env.sipHost,
      port: env.sipPort,
      username: env.sipUsername,
      authUsername: env.sipAuthUsername,
      password: env.sipPassword,
      domain: env.sipDomain,
      displayName: env.sipDisplayName,
      transport: env.sipTransport,
      outboundProxy: env.sipOutboundProxy,
      localPort: env.sipLocalPort,
      publicAddress: env.sipPublicAddress,
      rtpPortMin: env.rtpPortMin,
      rtpPortMax: env.rtpPortMax,
      registerInterval: env.sipRegisterInterval,
      keepAliveIntervalSeconds: env.sipKeepAliveInterval,
      codecPreference: env.codecPreference,
      onRtpPacket: (pkt) => onRtpPacket(pkt),
      log: logger,
    });
    return ua as unknown as SipUaLike;
  };

  const controller = new CallController({
    env,
    store,
    logger,
    metrics,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    getClient: () => clientRef as any,
    createSipUa,
  });

  const services: BotServices = {
    env,
    logger,
    profile: () => store.profile,
    updateProfile: async (patch) => {
      const updated = await store.updateProfile(patch);
      controller.onProfileChanged();
      return updated;
    },
    callState: () => controller.currentState,
    callSummary: () => controller.callSummary(),
    sipRegistered: () => controller.sipRegistered(),
    controllerAnswer: (userTag) => controller.answer(userTag),
    controllerReject: (userTag) => controller.reject(userTag),
    controllerHangup: (userTag) => controller.hangup(userTag),
    controllerSetMuted: async (side, muted) => {
      controller.setMuted(side, muted);
    },
    controllerSendDtmf: (digits) => controller.sendDtmf(digits),
    registerSip: () => controller.registerSip(),
    unregisterSip: () => controller.unregisterSip(),
    runDiagnostics: async () => {
      const report = await runDiagnostics(env);
      return { lines: report.lines };
    },
    audioStats: () => controller.audioStats(),
    metricsSnapshot: () =>
      metrics.snapshot({
        'call.state': controller.currentState,
        'sip.registered': controller.sipRegistered() ? 'yes' : 'no',
        'sip.configured': sipConfigured(env) ? 'yes' : 'no',
      }),
  };

  const { client, registerCommands } = createBot(services);
  clientRef = client as unknown as { user: { id: string } | null };

  let readyOnce = false;
  client.once(Events.ClientReady, async () => {
    if (readyOnce) return;
    readyOnce = true;
    logger.info('Discord bot connected');
    const guildId = env.discordGuildId || undefined;
    try {
      await registerCommands(guildId);
      logger.info(guildId ? `Slash commands registered for guild ${guildId}` : 'Slash commands registered globally (may take up to 1h to appear everywhere)');
    } catch (err) {
      logger.error(`Failed to register slash commands: ${(err as Error).message}`);
    }
    try {
      await controller.start();
      if (!sipConfigured(env)) {
        logger.warn('SIP not configured in .env — set SIP_HOST/SIP_USERNAME/SIP_PASSWORD, then restart (Discord setup can still be completed)');
      }
    } catch (err) {
      logger.error(`SIP start failed: ${(err as Error).message}`);
    }
  });

  const shutdown = async (signal: string): Promise<void> => {
    logger.info(`Received ${signal}; shutting down`);
    const force = setTimeout(() => process.exit(1), 5000);
    force.unref?.();
    try {
      await controller.shutdown();
    } catch {
      /* best effort */
    }
    try {
      client.destroy();
    } catch {
      /* best effort */
    }
    process.exit(0);
  };
  process.once('SIGINT', () => void shutdown('SIGINT'));
  process.once('SIGTERM', () => void shutdown('SIGTERM'));

  await client.login(env.discordToken);
}

main().catch((err) => {
  console.error(`[ERROR] Fatal startup failure: ${(err as Error).message}`);
  process.exit(1);
});
