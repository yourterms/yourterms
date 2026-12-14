import { expect, test } from "vitest";
import { memberName, savedProfile } from "./profile.ts";

const storage = (items: Record<string, string>) => ({
  getItem: (key: string) => items[key] ?? null,
});

// Until the member sets a profile, they have no name, on stone, and are called You.
test("a profile not set yet has no name and says You", () => {
  const profile = savedProfile(storage({}));
  expect(profile).toEqual({ name: "", color: "stone" });
  expect(memberName(profile)).toBe("You");
});

test("a saved profile names the member, and an unknown colour falls back to stone", () => {
  const profile = savedProfile(
    storage({ profileName: "Lena Maes", profileColor: "iris" }),
  );
  expect(profile).toEqual({ name: "Lena Maes", color: "iris" });
  expect(memberName(profile)).toBe("Lena Maes");
  expect(
    savedProfile(storage({ profileName: "Lena", profileColor: "purple" }))
      .color,
  ).toBe("stone");
});
