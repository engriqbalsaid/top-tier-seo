export type Role = "admin" | "editor" | "viewer";

const RANK: Record<Role, number> = { viewer: 1, editor: 2, admin: 3 };

export function roleAtLeast(role: Role | null | undefined, min: Role): boolean {
  return !!role && role in RANK && RANK[role] >= RANK[min];
}
