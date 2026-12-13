/**
 * Member settings list (`/parents/members`, admins): everyone in the family,
 * each linking to their policy editor.
 */
import { useMemo } from "react";
import { Link } from "react-router";
import { Screen } from "../../components/Screen.tsx";
import { Avatar } from "../../components/ui/avatar.tsx";
import { useChat } from "../../lib/chat-context.tsx";

/** Order of roles in the list: children first. */
const ROLE_ORDER = { kid: 0, teen: 1, parent: 2 } as const;

/** The members list screen. */
export function MembersPage() {
  const directory = useChat((s) => s.directory);
  const members = useMemo(
    () =>
      directory
        .filter((e) => e.kind === "user")
        .sort((a, b) => ROLE_ORDER[a.role ?? "parent"] - ROLE_ORDER[b.role ?? "parent"] || a.displayName.localeCompare(b.displayName)),
    [directory],
  );
  return (
    <Screen title="Member settings" back="/parents">
      <ul className="divide-y divide-neutral-100 px-4">
        {members.map((member) => (
          <li key={member.id}>
            <Link to={`/parents/members/${member.id}`} className="flex min-h-16 items-center gap-3 py-2">
              <Avatar entry={member} />
              <span className="flex-1">
                <span className="block font-medium">{member.displayName}</span>
                <span className="block text-sm text-neutral-500">
                  @{member.handle} · {member.role}
                  {member.active ? "" : " · suspended"}
                </span>
              </span>
            </Link>
          </li>
        ))}
      </ul>
    </Screen>
  );
}
