import * as fs from 'fs';
import * as path from 'path';
import {
  AppConfig,
  DEFAULT_PROFILE,
  SipProfileConfig,
} from '../core/types';
import type { Logger } from '../util/logger';

/**
 * Persistent non-sensitive configuration (spec §10).
 * Single profile for v1; the schema (sipProfiles[]) leaves room for
 * multiple profiles/routing later without a breaking redesign.
 * Writes are atomic: write to a temp file in the same directory, then rename.
 */
export class ConfigStore {
  private readonly filePath: string;
  private readonly logger: Logger;
  private config: AppConfig;

  constructor(configPath: string, logger: Logger) {
    this.filePath = path.resolve(configPath);
    this.logger = logger;
    this.config = { version: 1, sipProfiles: [{ ...DEFAULT_PROFILE }] };
  }

  load(): AppConfig {
    try {
      const raw = fs.readFileSync(this.filePath, 'utf8');
      const parsed = JSON.parse(raw) as Partial<AppConfig>;
      if (parsed && Array.isArray(parsed.sipProfiles) && parsed.sipProfiles.length > 0) {
        this.config = {
          version: 1,
          sipProfiles: parsed.sipProfiles.map((p) => sanitizeProfile(p)),
        };
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT') {
        this.logger.warn(`Config load failed (${(err as Error).message}); using defaults`);
      }
    }
    return this.config;
  }

  get profile(): SipProfileConfig {
    return this.config.sipProfiles[0];
  }

  /** Apply a patch to the (single) current profile, persist atomically, return the new profile. */
  async updateProfile(patch: Partial<SipProfileConfig>): Promise<SipProfileConfig> {
    const merged: SipProfileConfig = sanitizeProfile({ ...this.profile, ...patch, id: this.profile.id });
    this.config.sipProfiles[0] = merged;
    await this.save();
    return merged;
  }

  async save(): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.promises.mkdir(dir, { recursive: true });
    const tmp = `${this.filePath}.tmp-${process.pid}`;
    const data = JSON.stringify(this.config, null, 2) + '\n';
    await fs.promises.writeFile(tmp, data, 'utf8');
    await fs.promises.rename(tmp, this.filePath);
  }
}

function sanitizeProfile(input: Partial<SipProfileConfig>): SipProfileConfig {
  const p: SipProfileConfig = { ...DEFAULT_PROFILE, ...(input ?? {}) };
  p.id = typeof p.id === 'string' && p.id ? p.id : 'default';
  p.enabled = p.enabled !== false;
  p.guildId = typeof p.guildId === 'string' ? p.guildId : '';
  p.voiceChannelId = typeof p.voiceChannelId === 'string' ? p.voiceChannelId : '';
  p.notificationChannelId = typeof p.notificationChannelId === 'string' ? p.notificationChannelId : '';
  p.autoAnswer = p.autoAnswer === true;
  p.answerWhenEmpty = p.answerWhenEmpty === true;
  p.ringTimeoutSeconds = clampInt(p.ringTimeoutSeconds, 5, 300, 30);
  p.disconnectDelaySeconds = clampInt(p.disconnectDelaySeconds, 0, 60, 3);
  p.allowedRoleIds = Array.isArray(p.allowedRoleIds)
    ? p.allowedRoleIds.filter((x): x is string => typeof x === 'string' && /^\d{5,}$/.test(x))
    : [];
  p.showCallerId = p.showCallerId !== false;
  p.maskCallerId = p.maskCallerId === true;
  return p;
}

function clampInt(v: unknown, min: number, max: number, fallback: number): number {
  const n = typeof v === 'number' ? Math.floor(v) : NaN;
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
