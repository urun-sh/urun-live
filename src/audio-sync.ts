/**
 * Reply timing against the avatar's lips: the voice session streams audio all call long (silence
 * between replies), so a reply is told apart by its level: it starts at the first voiced chunk and
 * ends after `REPLY_GAP_MS` without one.
 */

/** Mean absolute PCM16 sample at or above which a chunk is speech, not the session's silence. */
export const VOICED_LEVEL = 200;

/** This long without a voiced chunk ends the reply. */
export const REPLY_GAP_MS = 1000;

/** Whether a PCM16 little-endian chunk carries speech. */
export function voiced(pcm: Uint8Array): boolean {
	const samples = pcm.byteLength >> 1;
	if (!samples) return false;
	const view = new DataView(pcm.buffer, pcm.byteOffset, pcm.byteLength);
	let sum = 0;
	for (let i = 0; i < samples; i++) sum += Math.abs(view.getInt16(i * 2, true));
	return sum / samples >= VOICED_LEVEL;
}
