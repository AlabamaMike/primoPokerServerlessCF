// A room's durable state and published counters share one save. Re-sending the
// same cumulative hour replaces the earlier reading, even after a retry.
export type SeatHour = {
  hour: number;
  joins: number;
  dealt: number;
  abandoned: number;
  waitMs: number;
  occupied: number;
  capacity: number;
  disconnects: number;
  reconnects: number;
  connections: number;
  autoFolds: number;
};
export function seatHour(room: { seatHour?: SeatHour }, now = Date.now()) {
  const hour = Math.floor(now / 3600000);
  if (room.seatHour?.hour !== hour)
    room.seatHour = {
      hour,
      joins: 0,
      dealt: 0,
      abandoned: 0,
      waitMs: 0,
      occupied: 0,
      capacity: 0,
      disconnects: 0,
      reconnects: 0,
      connections: 0,
      autoFolds: 0,
    };
  return room.seatHour;
}
