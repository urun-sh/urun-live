// H.264 RTP packetization (RFC 6184, packetization-mode 1, the only mode the SFU's router takes):
// one Annex-B access unit becomes single-NAL-unit packets, with FU-A fragments for a NAL unit over
// MAX_PAYLOAD, the marker bit on the unit's last packet. Access unit delimiters are dropped.

/** RTP payload budget per packet: a 1200-byte datagram less the header, extensions and SRTP tag. */
const MAX_PAYLOAD = 1100;
const NAL_FU_A = 28;
const NAL_AUD = 9;
const PAYLOAD_TYPE = 96;

/** The NAL units of an Annex-B buffer, start codes removed. */
export function nalUnits(annexB) {
	const units = [];
	let start = -1;
	for (let i = 0; i + 2 < annexB.length; i++) {
		if (annexB[i] !== 0 || annexB[i + 1] !== 0) continue;
		const three = annexB[i + 2] === 1;
		const four = annexB[i + 2] === 0 && annexB[i + 3] === 1;
		if (!three && !four) continue;
		if (start >= 0) units.push(annexB.subarray(start, i));
		i += three ? 2 : 3;
		start = i + 1;
	}
	if (start >= 0 && start < annexB.length) units.push(annexB.subarray(start));
	return units.filter(unit => unit.length > 0);
}

/** The RTP packets for one access unit, numbered from `sequenceNumber`, all stamped `timestamp` (90 kHz). */
export function packetize(accessUnit, { timestamp, sequenceNumber }) {
	const payloads = [];
	for (const nal of nalUnits(accessUnit)) {
		if ((nal[0] & 0x1f) === NAL_AUD) continue;
		if (nal.length <= MAX_PAYLOAD) {
			payloads.push(nal);
			continue;
		}
		const indicator = (nal[0] & 0xe0) | NAL_FU_A;
		const type = nal[0] & 0x1f;
		for (let offset = 1; offset < nal.length; offset += MAX_PAYLOAD - 2) {
			const end = Math.min(offset + MAX_PAYLOAD - 2, nal.length);
			const header = (offset === 1 ? 0x80 : 0) | (end === nal.length ? 0x40 : 0) | type;
			payloads.push(Buffer.concat([Buffer.from([indicator, header]), nal.subarray(offset, end)]));
		}
	}
	return payloads.map((payload, index) => {
		const header = Buffer.alloc(12);
		header[0] = 0x80;
		header[1] = (index === payloads.length - 1 ? 0x80 : 0) | PAYLOAD_TYPE;
		header.writeUInt16BE((sequenceNumber + index) & 0xffff, 2);
		header.writeUInt32BE(timestamp >>> 0, 4);
		return Buffer.concat([header, payload]);
	});
}
