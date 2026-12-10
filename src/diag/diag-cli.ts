/**
 * Standalone capability diagnostic: `npm run diag`
 * Upload `dist/` (or this repo) to Wispbyte and run this to test runtime,
 * native modules, UDP binds, SIP provider reachability, STUN/NAT behaviour
 * and Discord reachability. Exit code 0 iff all critical checks pass.
 */
import { loadEnv, sipConfigured } from '../config/env';
import { parseLogLevel, createLogger } from '../util/logger';
import { runDiagnostics } from './diagnostics';

async function main(): Promise<void> {
  const env = loadEnv();
  const logger = createLogger(parseLogLevel(env.logLevel), [env.discordToken, env.sipPassword]);
  logger.info('discord-sip-bridge diagnostic starting');
  logger.info(`SIP configured: ${sipConfigured(env) ? 'yes' : 'no (set SIP_HOST/SIP_USERNAME/SIP_PASSWORD in .env)'}`);
  logger.info(`SIP target: ${env.sipTransport.toUpperCase()} ${env.sipHost || '(unset)'}:${env.sipPort}`);

  const report = await runDiagnostics(env);
  for (const line of report.lines) console.log(line);
  console.log(
    report.ok
      ? '[OK  ] Summary: all critical checks passed. Inbound-call reachability still needs a live dial test.'
      : '[FAIL] Summary: one or more critical checks failed — see above before proceeding.',
  );
  process.exit(report.ok ? 0 : 1);
}

main().catch((err) => {
  console.error(`[FAIL] diagnostic crashed: ${(err as Error).message}`);
  process.exit(1);
});
