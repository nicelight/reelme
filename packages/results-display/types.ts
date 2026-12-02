/** Projection used to arrange and reveal ready cards. Full-size media, user
 * credentials and generation settings stay with the service providing them. */
export interface DisplaySession {
  id: string;
  number: number;
  stage: number;
  label: string;
  error: string | null;
  hideAt: number | null;
  readyAt: number | null;
  simulation?: { status: 'pending' | 'passed' | 'failed'; message: string; detail: string | null } | null;
  card: { frameUrl: string; qrUrl: string } | null;
}
export interface TodayDisplay {
  date: string;
  eventKey?: string | null;
  serverNow: number;
  sessions: DisplaySession[];
  hiddenIds: string[];
}
