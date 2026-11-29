// The hub adapter: the only part of the connector that knows how a specific event app works.
// Everything else (refresh, find, scoring, batches, approvals, sending, replies) talks to this
// interface, so plugging in a different conference app means writing one new adapter.
import type { AttendeeProfile, ChatChannel, ChatMessage, Me, SearchCriteria, SearchPage } from "./types.js";

export class HubError extends Error {
  constructor(
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = "HubError";
  }
}

export interface HubAdapter {
  /** The logged-in account (the rep). */
  me(): Promise<Me>;
  /** One page of the attendee directory. pagingToken is null on the last page. */
  searchAttendees(criteria?: SearchCriteria): Promise<SearchPage>;
  /** Full profile, or null if the attendee no longer exists. */
  getAttendee(attendeeId: string): Promise<AttendeeProfile | null>;
  /** Opens (or returns the existing) 1:1 conversation with an attendee. */
  openChannel(attendeeId: string): Promise<ChatChannel>;
  listChannels(): Promise<ChatChannel[]>;
  getMessages(channelId: string): Promise<ChatMessage[]>;
  /**
   * Low-level send. It does NOT check test mode, allowlists or approvals: only the outreach
   * engine may call it. An adapter must never retry a send whose outcome is unknown
   * (network error, 5xx), so a message that may have gone through is never sent twice.
   */
  sendMessage(channelId: string, text: string): Promise<ChatMessage>;
}
