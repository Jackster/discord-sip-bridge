/**
 * Standalone capability diagnostic: `npm run diag`
 *
 * Modes:
 *   (default)                Full PASS/FAIL/WARNING/NOT TESTED report.
 *   --listen <seconds>       Register with the SIP provider and wait for an
 *                            incoming INVITE. Dial the number during the
 *                            window: this is the ONLY way to prove inbound
 *                            signalling reaches this host. Calls are rejected
 *                            with 486 on purpose (listen-only mode).
 *   --voice-check G C        Log in to Discord, join voice channel C in
 *                            guild G, verify the DAVE session, then leave.
 *   --report                 Also write the sanitised report to diag-report.txt
 *                            (safe to share; contains no credentials).
 *
 * Exit code 0 iff all critical checks pass (or, in --listen mode, an INVITE
 * was actually received).
 */
import * as fs from 'fs';
import { loadEnv, sipConfigured } from '../config/env';
import { parseLogLevel, createLogger, redactSecrets } from '../util/logger';
import { runDiagnostics, formatReport, DiagCheck } from './diagnostics';
import { maskCallerId } from '../core/types';

function argValue(flag: string): string | undefined {
  const argv = process.argv.slice(2);
  const i = argv.indexOf(flag);
  if (i >= 0 && i + 1 < argv.length) return argv[i + 1];
  return undefined;
}

function flagPresent(flag: string): boolean {
  return process.argv.slice(2).includes(flag);
}

async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(parseLogLevel(env.logLevel), [env.discordToken, env.sipPassword]);
  const listenSecondsRaw = argValue('--listen');
  const voiceGuild = argValue('--voice-check');
  const voiceChannel = process.argv.slice(2)[process.argv.slice(2).indexOf('--voice-check') + 2];

  if (listenSecondsRaw !== undefined) {
    const seconds = Math.min(600, Math.max(5, parseInt(listenSecondsRaw, 10) || 60));
    process.exit(await runListenMode(env, seconds, logger));
  }

  logger.info('discord-sip-bridge diagnostic starting');
  logger.info(`SIP configured: ${sipConfigured(env) ? 'yes' : 'no (set SIP_HOST/SIP_USERNAME/SIP_PASSWORD in .env)'}`);
  logger.info(`SIP target: ${env.sipTransport.toUpperCase()} ${env.sipHost || '(unset)'}:${env.sipPort}`);

  const report = await runDiagnostics(env, {
    voiceCheck: voiceGuild && voiceChannel ? { guildId: voiceGuild, channelId: voiceChannel } : null,
  });

  for (const line of report.lines) console.log(line);
  console.log(
    report.ok
      ? '[PASS] Summary: all critical checks passed. NOT TESTED items above still need the operator steps shown.'
      : '[FAIL] Summary: one or more critical checks failed — see FAIL lines above before proceeding.',
  );

  const formatted = formatReport(report, env);
  if (flagPresent('--report')) {
    try {
      fs.writeFileSync('diag-report.txt', formatted + '\n', 'utf8');
      console.log('Sanitised report written to diag-report.txt (safe to share — no credentials inside).');
    } catch (err) {
      console.log(`Could not write diag-report.txt: ${(err as Error).message} (copy the block below instead)`);
    }
  }
  console.log('');
  console.log(formatted);

  process.exit(report.ok ? 0 : 1);
}

/** Register (real UA) and wait for an INVITE. Returns process exit code. */
async function runListenMode(
  env: ReturnType<typeof loadEnv>,
  seconds: number,
  logger: ReturnType<typeof createLogger>,
): Promise<number> {
  if (!sipConfigured(env)) {
    console.log('[FAIL] Incoming SIP INVITE reception: cannot listen — SIP_HOST/SIP_USERNAME/SIP_PASSWORD not all set in .env');
    return 1;
  }
  const { SipUa } = await import('../sip/sip-ua');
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
    log: logger,
  });

  let registered = false;
  // Holder object: TS control-flow cannot see assignments made inside event
  // closures, so a plain `let` would narrow to `null` at the summary site.
  const inviteState: { seen: { at: string; callerMasked: string } | null } = { seen: null };
  ua.on('registered', () => {
    registered = true;
    console.log(`[PASS] SIP registration succeeded — now listening ${seconds}s. Dial the number now.`);
  });
  ua.on('register-failed', (err: Error) => {
    console.log(`[FAIL] SIP registration failed: ${redactSecrets(err.message, [env.sipPassword])}`);
  });
  ua.on('incoming-call', (handle: { caller: { number: string; displayName: string }; reject: (c?: number) => void }) => {
    inviteState.seen = {
      at: new Date().toISOString(),
      callerMasked: maskCallerId(handle.caller.number || ''),
    };
    console.log(
      `[INFO] Incoming INVITE received at ${inviteState.seen.at} from caller ${inviteState.seen.callerMasked} — inbound signalling reaches this host. Rejecting with 486 (listen-only mode).`,
    );
    handle.reject(486);
  });

  try {
    await ua.start();
  } catch (err) {
    console.log(`[FAIL] Could not start SIP listener: ${redactSecrets((err as Error).message, [env.sipPassword])}`);
    console.log('       Common cause: SIP_LOCAL_PORT already in use (bot already running) — stop the bot first, or leave it running and use /sip test instead.');
    return 1;
  }

  console.log(`Listening for ${seconds}s for an incoming INVITE on SIP_LOCAL_PORT=${env.sipLocalPort} (${env.sipTransport.toUpperCase()} ${env.sipHost}:${env.sipPort})...`);
  await new Promise((r) => setTimeout(r, seconds * 1000));
  try {
    await ua.stop();
  } catch {
    /* best effort */
  }

  const lines: string[] = [];
  lines.push(
    registered
      ? '[PASS] SIP registration (listen mode)'
      : '[FAIL] SIP registration (listen mode): never registered during the window — see register-failed lines above',
  );
  const seenNow = inviteState.seen;
  if (seenNow) {
    lines.push(
      `[PASS] Incoming SIP INVITE reception: INVITE arrived at ${seenNow.at} from caller ${seenNow.callerMasked} — inbound SIP signalling reaches this host (486 was returned because listen mode never answers)`,
    );
  } else {
    lines.push(
      `[FAIL] Incoming SIP INVITE reception: no INVITE arrived in ${seconds}s` +
        (registered
          ? ' although registration succeeded. Dial again and retry once; if it persists, this host almost certainly blocks inbound UDP — set SIP_TRANSPORT=tcp (or tls), restart this diagnostic, and dial again. RTP still needs its own inbound path (see deployment guide "Ports").'
          : ' and registration never succeeded — fix registration first (see lines above), then re-run --listen and dial.'),
    );
  }
  console.log('');
  for (const l of lines) console.log(l);
  console.log('[NT  ] Incoming/outgoing RTP: not tested in listen mode (calls are never answered here). Prove RTP with a live answered call via the bot + /sip status counters.');
  return inviteState.seen ? 0 : 1;
}

main().catch((err) => {
  console.error(`[FAIL] diagnostic crashed: ${redactSecrets((err as Error).message, [])}`);
  process.exit(1);
});

// Referenced type for consumers that want to build custom reports.
export type { DiagCheck };
