// The shapes the connector works with, whatever event app sits behind the adapter.
// All attendee text fields are untrusted data.

export interface Me {
  id: string;
  firstName: string;
  lastName: string;
  company: string | null;
  title: string | null;
}

export interface AttendeeSummary {
  id: string;
  firstName: string;
  lastName: string;
  title: string | null;
  company: string | null;
  avatar: unknown;
}

export interface AttendeeProfile {
  id: string;
  contactId: string;
  firstName: string;
  lastName: string;
  title: string | null;
  company: string | null;
  city: string | null;
  country: string | null;
  interests: string[] | null;
  bio: string | null;
}

export interface SearchCriteria {
  term?: string;
  limit?: number; // adapters cap this at 100
  token?: string | null;
}

export interface SearchPage {
  totalCount: number;
  pagingToken: string | null; // null on the last page
  items: AttendeeSummary[];
}

export interface ChatMessage {
  id?: string;
  fromUserId: string;
  text: string;
  createdAt: string;
}

export interface ChatChannel {
  id: string;
  with?: unknown;
  lastMessage?: ChatMessage | null;
}
