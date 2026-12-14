// The member's profile (Settings › Profile): a name and a colour, kept in this window's
// localStorage until accounts exist. It draws the member's picture in the rail, a person's circle,
// and names and draws them as the sender of their messages in the conversations and in search; with
// no name yet the picture is the person icon and they are You.
import { type AgentColor, agentColor } from "@yourterms/protocol";
import { useSyncExternalStore } from "react";
import { t } from "./messages.ts";

export type Profile = { name: string; color: AgentColor };

/** The profile saved in `storage`, or none yet: no name, on stone. */
export function savedProfile(storage: Pick<Storage, "getItem">): Profile {
  return {
    name: storage.getItem("profileName") ?? "",
    color:
      agentColor.safeParse(storage.getItem("profileColor")).data ?? "stone",
  };
}

// Read once, on first use.
let current: Profile | null = null;
const listeners = new Set<() => void>();

/** Saves the profile and shows it wherever the window draws the member. */
export function saveProfile(profile: Profile): void {
  localStorage.setItem("profileName", profile.name);
  localStorage.setItem("profileColor", profile.color);
  current = profile;
  for (const listener of listeners) listener();
}

/** The member's profile, re-rendering when it is saved. */
export function useProfile(): Profile {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    () => {
      current ??= savedProfile(localStorage);
      return current;
    },
  );
}

/** What the member is called: their profile's name (or a sender's), or You while there is none. */
export function memberName({ name }: Pick<Profile, "name">): string {
  return name === "" ? t("chat.you") : name;
}
