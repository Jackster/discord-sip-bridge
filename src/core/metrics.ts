/** Lightweight in-memory metrics (spec §15). No external reporting. */

export class Metrics {
  private counters = new Map<string, number>();
  private gauges = new Map<string, number>();

  inc(name: string, by = 1): void {
    this.counters.set(name, (this.counters.get(name) ?? 0) + by);
  }

  get(name: string): number {
    return this.counters.get(name) ?? 0;
  }

  setGauge(name: string, value: number): void {
    this.gauges.set(name, value);
  }

  snapshot(extra: Record<string, string | number> = {}): Record<string, string | number> {
    const mem = process.memoryUsage();
    const cpu = process.cpuUsage();
    const out: Record<string, string | number> = {
      'rtp.packetsReceived': this.get('rtp.packetsReceived'),
      'rtp.packetsSent': this.get('rtp.packetsSent'),
      'rtp.packetsLost': this.get('rtp.packetsLost'),
      'calls.total': this.get('calls.total'),
      'calls.answered': this.get('calls.answered'),
      'calls.missed': this.get('calls.missed'),
      'calls.rejected': this.get('calls.rejected'),
      'discord.reconnects': this.get('discord.reconnects'),
      'sip.reconnects': this.get('sip.reconnects'),
      'audio.jitterMs': round2(this.gauges.get('audio.jitterMs') ?? 0),
      'audio.bufferDepth': this.gauges.get('audio.bufferDepth') ?? 0,
      'audio.activeSpeakers': this.gauges.get('audio.activeSpeakers') ?? 0,
      'runtime.memoryRssMb': round2(mem.rss / (1024 * 1024)),
      'runtime.memoryHeapMb': round2(mem.heapUsed / (1024 * 1024)),
      'runtime.cpuUserSec': round2(cpu.user / 1e6),
      'runtime.cpuSystemSec': round2(cpu.system / 1e6),
      'runtime.uptimeSec': Math.floor(process.uptime()),
      ...extra,
    };
    return out;
  }

  resetCallCounters(): void {
    for (const k of ['rtp.packetsReceived', 'rtp.packetsSent', 'rtp.packetsLost']) {
      this.counters.delete(k);
    }
    this.gauges.delete('audio.jitterMs');
    this.gauges.delete('audio.bufferDepth');
    this.gauges.delete('audio.activeSpeakers');
  }
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}
