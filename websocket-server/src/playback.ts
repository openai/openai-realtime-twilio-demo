// PCMU at 8 kHz is 8 bytes/ms. Small marks bound the amount of audio
// between acknowledgements, even when Realtime sends a very large delta.
const CHUNK_BYTES = 8 * 40;

type Part = {
  itemId: string;
  contentIndex: number;
  sent: number;
  played: number;
};

export class Playback {
  private parts = new Map<string, Part>();
  private marks = new Map<string, { part: Part; end: number }>();
  private serial = 0;
  // A number is the last acknowledged offset. Null means a truncate was sent.
  private retired = new Map<string, number | null>();
  started = false;

  append(
    itemId: string,
    contentIndex: number,
    audio: Buffer,
    send: (payload: string, mark: string) => void
  ) {
    this.started = true;
    const key = JSON.stringify([itemId, contentIndex]);
    if (this.retired.has(key)) return;
    const part = this.parts.get(key) ?? { itemId, contentIndex, sent: 0, played: 0 };
    this.parts.set(key, part);
    for (let i = 0; i < audio.length; i += CHUNK_BYTES) {
      const chunk = audio.subarray(i, i + CHUNK_BYTES);
      part.sent += chunk.length;
      const name = String(++this.serial);
      this.marks.set(name, { part, end: part.sent });
      send(chunk.toString("base64"), name);
    }
  }

  acknowledge(name: string) {
    // A mark covers all media before it in Twilio's FIFO, including earlier items.
    if (!this.marks.has(name)) return;
    for (const [id, { part, end }] of this.marks) {
      part.played = end;
      this.marks.delete(id);
      if (id === name) break;
    }
  }

  fullyPlayed() {
    return [...this.parts.values()].filter(p => p.played === p.sent).map(p => p.itemId);
  }

  // VAD can win the race with the first delta, or arrive between two
  // deltas with all audio so far acknowledged. Truncate once in either case.
  lateOffset(itemId: string, contentIndex: number) {
    this.started = true;
    const key = JSON.stringify([itemId, contentIndex]);
    const offset = this.retired.get(key);
    this.retired.set(key, null);
    return offset === undefined ? 0 : offset;
  }

  interrupt() {
    // Twilio also echoes pending marks on clear. Invalidate them first so
    // those echoes can never count as audio heard by the caller.
    this.marks.clear();
    const unheard = [];
    for (const [key, part] of this.parts) {
      this.retired.set(key, part.played < part.sent ? null : part.played);
      if (part.played < part.sent) unheard.push(part);
    }
    this.parts.clear();
    return unheard;
  }
}
