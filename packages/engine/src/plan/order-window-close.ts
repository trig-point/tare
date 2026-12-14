import type { Database } from "better-sqlite3";

export function createOrderWindowCloseJob(_options: {
  database: Database;
  clock: { now(): Date };
}) {
  return {
    name: "plan-order-window-close",
    schedule: "* * * * *",
    run() {
      return "order_windows_closed:0";
    },
  };
}
