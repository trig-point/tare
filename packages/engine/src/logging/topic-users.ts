import type { Database } from "better-sqlite3";
import { selectUserByUsername } from "../queries/select-user-by-username.ts";

export function resolveTopicUsers(
  database: Database,
  usernames: Record<string, string>,
  variable: string,
) {
  const users = new Map<string, number>();
  for (const [slug, username] of Object.entries(usernames)) {
    const user = selectUserByUsername(database, { username });
    if (!user) throw new Error(`${variable} names an unknown username`);
    users.set(slug, user.id);
  }
  return users;
}
