import assert from "node:assert/strict";
import test from "node:test";
import { egressVideoLimit, isEgressLevel, updateVoiceBandwidth, voiceBitrate } from "../src/app/libs/call/voiceBandwidth";

function publisher() {
  const changes: Array<number | undefined> = [];
  const track = { kind: "audio", contentHint: "speech" };
  const sender = {
    track,
    getParameters: () => ({ encodings: [{ maxBitrate: changes.at(-1), active: true }] }),
    setParameters: async (params: RTCRtpSendParameters) => {
      assert.equal(params.encodings[0].active, true);
      changes.push(params.encodings[0].maxBitrate);
    },
  };
  const pc = {
    signalingState: "stable",
    getSenders: () => [{ ...sender, track: { kind: "video" } }, sender],
  } as unknown as RTCPeerConnection;
  return { pc, changes, sender };
}

const loss = (fractionLost: number, kind = "audio") => new Map([
  ["report", { type: "remote-inbound-rtp", kind, fractionLost }],
]) as unknown as RTCStatsReport;

test("voice adapts to room growth and shrinkage without repeating writes or changing video", async () => {
  const { pc, changes } = publisher();
  for (const count of [2, 6, 7, 10, 11, 15, 16, 20, 3]) await updateVoiceBandwidth(pc, count);
  assert.deepEqual(changes, [32000, 24000, 20000, 16000, 32000]);
});

test("shared pressure caps voice and video without overriding a stricter local limit", async () => {
  const { pc, changes } = publisher();
  for (const level of [0, 1, 2, 3, 2, 1, 0] as const) {
    await updateVoiceBandwidth(pc, 15, undefined, level);
  }
  assert.deepEqual(changes, [20000, 16000, 12000, 10000, 12000, 16000, 20000]);
  await updateVoiceBandwidth(pc, 15, loss(0.1), 3);
  await updateVoiceBandwidth(pc, 15, undefined, 0);
  assert.deepEqual(changes.slice(-2), [10000, 16000]);
  assert.equal(egressVideoLimit(0, 15), null);
  assert.equal(egressVideoLimit(1, 16), 80000);
  assert.equal(egressVideoLimit(1, 16, 2), 40000);
  assert.equal(egressVideoLimit(3, 20), 24000);
  assert.ok(!isEgressLevel("3") && !isEgressLevel(-1) && !isEgressLevel(4));
});

test("only critical pressure with many potential streams uses the emergency voice limit", async () => {
  const { pc, changes } = publisher();
  for (const [level, mics] of [[2, 5], [3, 4], [3, 5], [3, 6], [3, 4], [2, 5], [0, 20]] as const) {
    await updateVoiceBandwidth(pc, 20, undefined, level, mics);
  }
  assert.deepEqual(changes, [12000, 10000, 8000, 10000, 12000, 16000]);
  assert.equal(voiceBitrate(15, false, 3, 6), 10000);
});

test("pressure updates coalesce to the latest target during a sender write", async () => {
  const { pc, changes, sender } = publisher();
  const apply = sender.setParameters;
  let release!: () => void;
  const held = new Promise<void>((done) => { release = done; });
  sender.setParameters = async (p) => { await held; await apply(p); };
  const first = updateVoiceBandwidth(pc, 15);
  await updateVoiceBandwidth(pc, 15, undefined, 1);
  await updateVoiceBandwidth(pc, 15, undefined, 3);
  release();
  await first;
  assert.deepEqual(changes, [20000, 10000]);
});

test("uplink audio loss reduces bitrate promptly and recovery needs three healthy samples", async () => {
  const { pc, changes } = publisher();
  for (const sample of [loss(0.12, "video"), loss(0.09), loss(0), loss(0), loss(0.04), loss(0), loss(0)]) {
    await updateVoiceBandwidth(pc, 8, sample);
  }
  assert.deepEqual(changes, [24000, 16000]);
  await updateVoiceBandwidth(pc, 8, loss(0));
  assert.deepEqual(changes, [24000, 16000, 24000]);
  assert.equal(voiceBitrate(2, true), 16000);
});

test("music, renegotiation and unsupported senders do not interrupt publishing", async () => {
  const { pc, changes, sender } = publisher();
  sender.track.contentHint = "music";
  await updateVoiceBandwidth(pc, 20);
  sender.track.contentHint = "speech";
  Object.assign(pc, { signalingState: "have-local-offer" });
  await updateVoiceBandwidth(pc, 20);
  assert.deepEqual(changes, []);
  Object.assign(pc, { signalingState: "stable" });
  await updateVoiceBandwidth(pc, 20);
  sender.track.contentHint = "music";
  await updateVoiceBandwidth(pc, 20);
  assert.deepEqual(changes, [16000, undefined]);
  sender.track.contentHint = "speech";
  sender.setParameters = async () => { throw new Error("Unsupported"); };
  await assert.doesNotReject(updateVoiceBandwidth(pc, 2));
});
