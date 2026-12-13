// Payload rates only. IP, RTP, encryption and RTCP also consume the SFU uplink.
// Use the existing publisher stats poll. No timers or extra subscriber polling.
export type EgressLevel = 0 | 1 | 2 | 3;
export function isEgressLevel(level: unknown): level is EgressLevel {
  return level === 0 || level === 1 || level === 2 || level === 3;
}

// Account for the copies of each published video sent to other members.
export function egressVideoLimit(level: EgressLevel, members: number, sources = 1): number | null {
  if (!level) return null;
  const pool = [0, 1_200_000, 500_000, 200_000][level];
  return Math.max(24_000, Math.floor(pool / Math.max(1, members - 1) / Math.max(1, sources)));
}

type VoiceState = {
  constrained: boolean; healthySamples: number; applying: boolean;
  pending?: { members: number; level: EgressLevel; openMics: number };
};
const publishers = new WeakMap<RTCPeerConnection, VoiceState>();
const managed = new WeakSet<RTCRtpSender>();

export function voiceBitrate(members: number, constrained: boolean, level: EgressLevel = 0, openMics = 1): number {
  // 95 outgoing audio streams (20 members, 5 speakers) reached ~3.05 Mbps
  // including transport overhead at 10 kbps. Only tighten under actual SFU
  // pressure: an open mic by itself need not be sending speech.
  if (level === 3) return openMics * (members - 1) >= 90 ? 8_000 : 10_000;
  if (level === 2) return 12_000;
  if (level === 1) return 16_000;
  if (constrained || members >= 16) return 16_000;
  if (members >= 11) return 20_000;
  if (members >= 7) return 24_000;
  return 32_000;
}

function sampleVoiceNetwork(state: VoiceState, stats: RTCStatsReport): void {
  let rtt = 0, loss = 0, available = Infinity;
  let measured = false;
  stats.forEach((report) => {
    if (report.type === "candidate-pair" && (report.nominated || report.selected) && report.state === "succeeded") {
      if (report.currentRoundTripTime > 0) {
        rtt = Math.max(rtt, report.currentRoundTripTime);
        measured = true;
      }
      if (report.availableOutgoingBitrate > 0) {
        available = Math.min(available, report.availableOutgoingBitrate);
        measured = true;
      }
    }
    // Loss of our *outgoing* speech is reported by the SFU, not outbound-rtp.
    if (report.type === "remote-inbound-rtp" && (report.kind ?? report.mediaType) === "audio") {
      if (typeof report.fractionLost === "number") {
        loss = Math.max(loss, report.fractionLost);
        measured = true;
      }
      if (report.roundTripTime > 0) {
        rtt = Math.max(rtt, report.roundTripTime);
        measured = true;
      }
    }
  });
  if (loss >= 0.08 || rtt >= 0.6 || available < 64_000) {
    state.constrained = true;
    state.healthySamples = 0;
  } else if (state.constrained && measured && loss < 0.025 && rtt < 0.35 && available >= 96_000) {
    if (++state.healthySamples >= 3) state.constrained = false;
  } else {
    state.healthySamples = 0;
  }
}

export async function updateVoiceBandwidth(pc: RTCPeerConnection, members: number, stats?: RTCStatsReport, level: EgressLevel = 0, openMics = 1): Promise<void> {
  if (pc.signalingState !== "stable" || typeof pc.getSenders !== "function") return;
  const state: VoiceState = publishers.get(pc) ?? { constrained: false, healthySamples: 0, applying: false };
  publishers.set(pc, state);
  if (state.applying) {
    state.pending = { members, level, openMics };
    return;
  }
  state.applying = true;
  try {
    if (stats) sampleVoiceNetwork(state, stats);
    for (const sender of pc.getSenders()) {
      if (sender.track?.kind !== "audio" || !sender.getParameters || !sender.setParameters) continue;
      const music = sender.track.contentHint === "music";
      if (music && !managed.has(sender)) continue;
      const params = sender.getParameters();
      const encoding = params.encodings?.[0];
      if (!encoding || params.encodings.length !== 1) continue;
      const target = music ? undefined : voiceBitrate(members, state.constrained, level, openMics);
      if (encoding.maxBitrate === target) continue;
      if (music) delete encoding.maxBitrate;
      else encoding.maxBitrate = target;
      await sender.setParameters(params);
      if (music) managed.delete(sender);
      else managed.add(sender);
    }
  } catch {
    // Older WebViews may reject audio bitrate changes. Keep the negotiated
    // stream, including when a microphone replacement races this sample.
  } finally {
    state.applying = false;
    const pending = state.pending;
    state.pending = undefined;
    if (pending) await updateVoiceBandwidth(pc, pending.members, undefined, pending.level, pending.openMics);
  }
}
