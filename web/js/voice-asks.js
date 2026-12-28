/*
 * What we've asked of the server about our own place in voice, and what it
 * still has to say about it (PROTOCOL.md › Voice › Your own `voice` echo can
 * be late). It answers in order: a join of another channel with two places
 * (out, then in), a leave with one, a join it refuses with an `error`, and
 * what changes nothing not at all. So the answers still to come follow from
 * the last place it told us, and until they're all here, what it says is from
 * before our last click. Plain logic (test/voice.test.mjs); js/app/voice-ui.js
 * uses it, and the apps have the same (desktop `core/voice.rs`, `VoiceAsks.swift`).
 */

export class VoiceAsks {
  /** Sent on this connection and not answered yet: a join is its channel's id, a leave null. */
  list = [];

  clear() {
    this.list = [];
  }

  /** The places still to come after `place` (the last one we were told), each with how many of `list` it settles. */
  coming(place) {
    const places = [];
    this.list.forEach((to, i) => {
      if (to === place) return;
      if (to && place) places.push({ place: null, settles: i }); // (on the way out; the join itself is still to be answered)
      places.push({ place: to, settles: i + 1 });
      place = to;
    });
    return places;
  }

  /** The server moved us from `prev` to `place`: had we asked for that? (What it never answered, before that, is passed over.) */
  heard(prev, place) {
    if (place === prev) return false;
    const answer = this.coming(prev).find((next) => next.place === place);
    this.list.splice(0, answer ? answer.settles : Infinity);
    return Boolean(answer);
  }

  /**
   * An `error` answered one of our joins: its channel (null: one that's settled already).
   * A channel that's gone is gone from `channels` too: its `channel.archived` came first.
   * With any other `code` it's about the first join that had an answer coming.
   */
  refused(place, code, channels) {
    const i = code === 'no_channel'
      ? this.list.findIndex((to) => to && !channels.has(to))
      : (this.coming(place).find((next) => next.place)?.settles ?? 0) - 1;
    return i < 0 ? null : this.list.splice(i, 1)[0];
  }
}
