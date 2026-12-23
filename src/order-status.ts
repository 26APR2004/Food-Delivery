export const previousStatuses = {
  ACCEPTED: ["PLACED"],
  READY: ["ACCEPTED"],
  PICKED_UP: ["READY"],
  DELIVERED: ["PICKED_UP"],
  CANCELLED: ["PLACED", "ACCEPTED", "READY"]
} as const;

export type NextStatus = keyof typeof previousStatuses;
